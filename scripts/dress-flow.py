#!/usr/bin/env python3
"""Run a chained Dress flow from a JSON file and save the stills to each girl's gallery.

    npm run dress-flow -- flows/bikini-cosplay-pose.json

Flow file:

    {
      "models": ["glauco_pereira"],
      "image": "main",
      "image_mode": "720",
      "steps": [
        { "id": "bikini", "action": "auto_bikini", "kind": "bikini", "count": 5 },
        { "id": "police", "from": "bikini", "action": "cosplay", "theme": "police", "count": 1 },
        { "id": "pose", "from": "police", "action": "pose" }
      ]
    }

Each step runs once per result of the step named in "from" ("photo", the default,
is the girl's main picture or the "image" path). Actions: auto_bikini, cosplay,
pose, prompt_dress. Results land in Dress > Gallery. If a run stops or some
images fail, run it again with --resume to make only the missing images. The same flow runs from the
Flow button in Dress; src/sugarDress/lib/dressFlow.ts checks it for both, and
src/sugarDress/lib/dressActions.ts builds the prompts for both.
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import io
import json
import os
import subprocess
import sys
import tempfile
import warnings
from urllib.parse import urlparse
from dataclasses import dataclass
from pathlib import Path

import httpx
from fastapi import HTTPException
from PIL import Image, ImageOps

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from backend.models_store import main_picture_file  # noqa: E402
from backend.services.model_gallery import AddModelGalleryRequest, add_gallery_couple, add_gallery_image  # noqa: E402

MODELS_DIR = ROOT / "public" / "models"
PLANNER_SRC = ROOT / "scripts" / "dress-flow-plan.ts"
POSE_IMAGE = ROOT / "public" / "pose-default.png"
ESBUILD = ROOT / "node_modules" / "esbuild" / "bin" / "esbuild"
DEFAULT_API = "http://127.0.0.1:8090"
PROVIDER = "flux-3-klein"
GENERATE_TIMEOUT_S = 600.0
IMAGE_MODES = {"720", "speed"}
PHOTO = "photo"
RUNS_DIR = ROOT / ".tmp" / "dress-flow-runs"
# Below this alpha a pixel counts as see-through, same as isOpaque on the canvas.
OPAQUE_ALPHA = 250
GENERATE_ACTIONS = frozenset({"auto_bikini", "cosplay", "pose", "prompt_dress"})
FLOW_ACTIONS = GENERATE_ACTIONS | frozenset({"extract_person", "extract_clothes", "save_couple"})
LOCAL_API_HOSTS = frozenset({"localhost", "127.0.0.1", "::1"})
DRESS_TOKEN_HEADER = "X-Dress-Api-Token"


@dataclass
class Flow:
    path: Path
    models: list[str]
    image: str
    image_mode: str
    api: str


@dataclass
class Result:
    """One image a step can feed to the next: the flattened plate and where it came from."""

    flat: str
    scene: bool
    label: str
    # "photo", or the gallery path. Resume counts what each input already made by this.
    key: str
    parent_key: str | None = None
    prompt: str = ""
    kind: str = ""
    theme: str = ""


def fail(message: str) -> None:
    raise SystemExit(f"flow error: {message}")


def api_host(url: str) -> str:
    host = (urlparse(url).hostname or "").lower()
    if host.startswith("[") and host.endswith("]"):
        return host[1:-1]
    return host


def api_is_loopback(url: str) -> bool:
    return api_host(url) in LOCAL_API_HOSTS


def dress_client_headers(api: str) -> dict[str, str]:
    headers: dict[str, str] = {}
    token = os.environ.get("DRESS_API_TOKEN", "").strip()
    if token:
        headers[DRESS_TOKEN_HEADER] = token
    return headers


def check_api_url(api: str) -> None:
    if not api_is_loopback(api):
        token = os.environ.get("DRESS_API_TOKEN", "").strip()
        if not token:
            fail(
                f'api {api!r} is not loopback. Set DRESS_API_TOKEN in the environment '
                "or point api at the local Dress server (e.g. http://127.0.0.1:8090)."
            )
        warnings.warn(
            f"flow api is {api!r}: generated images are requested from that host. "
            "Gallery files are still written under public/models/ on this machine.",
            stacklevel=2,
        )


def flow_run_path(flow: Flow, model_id: str) -> Path:
    digest = hashlib.sha256(str(flow.path.resolve()).encode()).hexdigest()[:12]
    return RUNS_DIR / f"{digest}-{model_id}.json"


def load_flow(path: Path, api_override: str | None = None) -> Flow:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        fail(f"{path} not found")
    except json.JSONDecodeError as exc:
        fail(f"{path} is not valid JSON: {exc}")
    if not isinstance(data, dict):
        fail("the file must be a JSON object")
    models = data.get("models")
    if not isinstance(models, list) or not models or not all(isinstance(m, str) and m.strip() for m in models):
        fail('"models" must be a non-empty list of girl ids')
    image = data.get("image", "main")
    if not isinstance(image, str) or not image.strip():
        fail('"image" must be "main" or a file path')
    image_mode = str(data.get("image_mode", "720"))
    if image_mode not in IMAGE_MODES:
        fail(f'"image_mode" must be one of {sorted(IMAGE_MODES)}')
    api = api_override or data.get("api", DEFAULT_API)
    if not isinstance(api, str) or not api.startswith("http"):
        fail('"api" must be an http(s) URL')
    api = api.rstrip("/")
    check_api_url(api)
    return Flow(
        path=path,
        models=[m.strip() for m in models],
        image=image.strip(),
        image_mode=image_mode,
        api=api,
    )


def known_models(client: httpx.Client, api: str) -> set[str]:
    response = client.get(f"{api}/api/models")
    response.raise_for_status()
    data = response.json()
    rows = data.get("models", []) if isinstance(data, dict) else []
    return {row["id"] for row in rows if isinstance(row, dict) and isinstance(row.get("id"), str)}


def person_photo(flow: Flow, model_id: str) -> Path:
    if flow.image == "main":
        found = main_picture_file(MODELS_DIR, model_id)
        if found is None:
            fail(f"{model_id} has no main picture. Upload one on Models or set \"image\" to a path.")
        return found
    path = Path(flow.image)
    path = path if path.is_absolute() else ROOT / path
    if not path.is_file():
        fail(f"image not found: {path}")
    return path


def flatten_on_white(opened: Image.Image) -> tuple[str, bool]:
    """Same plate the canvas paints before generating: white behind the image.

    Also reports whether the image was opaque, which picks the ground line."""
    image = (ImageOps.exif_transpose(opened) or opened).convert("RGBA")
    alpha = image.getchannel("A")
    scene = alpha.getextrema()[0] >= OPAQUE_ALPHA
    plate = Image.new("RGB", image.size, "white")
    plate.paste(image, mask=alpha)
    buf = io.BytesIO()
    plate.save(buf, format="PNG")
    return "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode("ascii"), scene


def data_uri_image(src: str) -> Image.Image:
    return Image.open(io.BytesIO(base64.b64decode(src.split(",", 1)[1])))


def gallery_file(path: str) -> Path:
    return ROOT / path if path.startswith("public/") else ROOT / path


def result_from_row(row: dict) -> Result:
    path = row["path"]
    with Image.open(gallery_file(path)) as opened:
        flat, scene = flatten_on_white(opened)
    return Result(
        flat=flat,
        scene=scene,
        label=Path(path).stem,
        key=path,
        parent_key=row.get("from"),
        prompt=str(row.get("prompt", "")),
        kind=str(row.get("kind", "")),
        theme=str(row.get("theme", "")),
    )


def result_by_key(results: dict[str, list[Result]], key: str) -> Result | None:
    for rows in results.values():
        for row in rows:
            if row.key == key:
                return row
    if key == PHOTO:
        photo_rows = results.get(PHOTO, [])
        return photo_rows[0] if photo_rows else None
    return None


def flow_ancestor(results: dict[str, list[Result]], row: Result, step_id: str) -> Result | None:
    if step_id == PHOTO:
        rows = results.get(PHOTO, [])
        return rows[0] if rows else None
    targets = {item.key for item in results.get(step_id, [])}
    at: Result | None = row
    for _ in range(32):
        if at is None:
            return None
        if at.key in targets:
            return at
        if not at.parent_key:
            break
        at = result_by_key(results, at.parent_key)
    return None


def image_data_uri(result: Result, photo: Path) -> str:
    if result.key == PHOTO:
        return file_data_uri(photo)
    return file_data_uri(gallery_file(result.key))


def still_request(result: Result, photo: Path) -> AddModelGalleryRequest:
    return AddModelGalleryRequest(
        src=image_data_uri(result, photo),
        prompt=result.prompt,
        kind=result.kind,
        theme=result.theme,
    )


def apply_step_signatures(state: dict, plan_steps: list[dict]) -> None:
    signatures = state.setdefault("signatures", {})
    stale_from: int | None = None
    for index, step in enumerate(plan_steps):
        step_id = step["id"]
        sig = step.get("signature")
        if not isinstance(sig, str) or signatures.get(step_id) != sig:
            stale_from = index
            break
    if stale_from is not None:
        for step in plan_steps[stale_from:]:
            state["steps"].pop(step["id"], None)
        print(
            f"flow steps changed; dropping saved work from {plan_steps[stale_from]['id']} onward",
            flush=True,
        )
    state["signatures"] = {step["id"]: step["signature"] for step in plan_steps if isinstance(step.get("signature"), str)}


def load_run(path: Path, photo: Path, flow: Flow, plan_steps: list[dict]) -> dict:
    """Saved images of an earlier run of this flow, so --resume makes only the missing ones."""
    try:
        state = json.loads(path.read_text(encoding="utf-8"))
    except (FileNotFoundError, json.JSONDecodeError):
        print(f"nothing to resume in {path.relative_to(ROOT)}, starting fresh", flush=True)
        return {
            "photo": str(photo),
            "flow_file": str(flow.path.resolve()),
            "image": flow.image,
            "image_mode": flow.image_mode,
            "steps": {},
            "signatures": {},
        }
    if (
        state.get("photo") != str(photo)
        or state.get("flow_file") != str(flow.path.resolve())
        or state.get("image") != flow.image
        or state.get("image_mode") != flow.image_mode
        or not isinstance(state.get("steps"), dict)
    ):
        fail(f"{path.relative_to(ROOT)} was made from another flow or photo. Run without --resume to start over.")
    apply_step_signatures(state, plan_steps)
    return state


def save_run(path: Path, state: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(state, indent=2), encoding="utf-8")


def file_data_uri(path: Path) -> str:
    return "data:image/png;base64," + base64.b64encode(path.read_bytes()).decode("ascii")


def build_planner(out_dir: Path) -> Path:
    if not ESBUILD.is_file():
        fail(f"esbuild is missing at {ESBUILD}. Run npm install.")
    bundle = out_dir / "dress-flow-plan.mjs"
    built = subprocess.run(
        [str(ESBUILD), str(PLANNER_SRC), "--bundle", "--platform=node", "--format=esm", "--log-level=error", f"--outfile={bundle}"],
        cwd=ROOT,
        capture_output=True,
        text=True,
    )
    if built.returncode != 0:
        fail(built.stderr.strip() or "could not build the flow planner")
    return bundle


def run_planner(bundle: Path, *args: str) -> dict:
    ran = subprocess.run(["node", str(bundle), *args], cwd=ROOT, capture_output=True, text=True)
    if ran.returncode != 0:
        fail(ran.stderr.strip() or "flow planner failed")
    return json.loads(ran.stdout)


def extract_image(client: httpx.Client, flow: Flow, step: dict, source: Result, photo: Path) -> str:
    src = image_data_uri(source, photo)
    with data_uri_image(src) as image:
        width, height = image.size
    if step["action"] == "extract_clothes":
        body: dict = {"src": src}
        path = "extract-clothes"
    else:
        body = {"src": src, "x": 0, "y": 0, "w": width, "h": height, "method": step.get("engine", "modnet")}
        path = "extract-person"
    response = client.post(f"{flow.api}/api/dress-api/{path}", json=body, timeout=GENERATE_TIMEOUT_S)
    try:
        payload = response.json()
    except json.JSONDecodeError:
        payload = {"error": response.text[:300]}
    out = payload.get("src") if isinstance(payload, dict) else None
    if response.status_code != 200 or not isinstance(out, str) or not out.startswith("data:"):
        detail = (payload.get("error") or payload.get("detail")) if isinstance(payload, dict) else response.text[:300]
        raise RuntimeError(f"HTTP {response.status_code}: {detail}")
    return out


def generate(client: httpx.Client, flow: Flow, body: dict) -> str:
    response = client.post(f"{flow.api}/api/dress-api/generate-image", json=body, timeout=GENERATE_TIMEOUT_S)
    try:
        payload = response.json()
    except json.JSONDecodeError:
        payload = {"error": response.text[:300]}
    src = payload.get("src") if isinstance(payload, dict) else None
    if response.status_code != 200 or not isinstance(src, str) or not src.startswith("data:"):
        detail = (payload.get("error") or payload.get("detail")) if isinstance(payload, dict) else response.text[:300]
        raise RuntimeError(f"HTTP {response.status_code}: {detail}")
    return src


def request_body(variant: dict, source: Result, flow: Flow, ground: dict, pose: str | None) -> dict:
    """Mirror of variantRequest in dressActions.ts."""
    prompt = variant["prompt"]
    if variant.get("ground"):
        prompt = f"{prompt}\n{ground['scene'] if source.scene else ground['empty']}"
    images = [source.flat]
    if variant.get("pose"):
        if pose is None:
            raise RuntimeError(f"pose image missing at {POSE_IMAGE}")
        images.append(pose)
    return {
        "prompt": prompt,
        "images": images,
        "aspect_ratio": "9:16",
        "image_mode": flow.image_mode,
        "provider": PROVIDER,
        **variant.get("flags", {}),
    }


def short(text: str) -> str:
    return " ".join(text.split())[:110]


def run_model(
    client: httpx.Client,
    flow: Flow,
    bundle: Path,
    plan: dict,
    model_id: str,
    photo: Path,
    pose: str | None,
    resume: bool,
) -> tuple[int, int]:
    saved = failed = 0
    with Image.open(photo) as opened:
        flat, scene = flatten_on_white(opened)
    run_file = flow_run_path(flow, model_id)
    plan_steps = plan["steps"]
    if resume:
        state = load_run(run_file, photo, flow, plan_steps)
    else:
        state = {
            "photo": str(photo),
            "flow_file": str(flow.path.resolve()),
            "image": flow.image,
            "image_mode": flow.image_mode,
            "steps": {},
            "signatures": {step["id"]: step["signature"] for step in plan_steps if isinstance(step.get("signature"), str)},
        }
    results: dict[str, list[Result]] = {PHOTO: [Result(flat=flat, scene=scene, label="photo", key=PHOTO)]}
    for step in plan["steps"]:
        step_id = step["id"]
        inputs = results.get(step["from"], [])
        def row_kept(row: dict) -> bool:
            if row.get("couple"):
                return True
            path = row.get("path")
            return isinstance(path, str) and gallery_file(path).is_file()

        done = [row for row in state["steps"].setdefault(step_id, []) if row_kept(row)]
        state["steps"][step_id] = done
        results[step_id] = [result_from_row(row) for row in done if "path" in row]
        if not inputs:
            print(f"{model_id} {step_id} skipped: no results from {step['from']}", flush=True)
            continue
        action = step["action"]
        if action == "save_couple":
            pair_from = run_planner(bundle, "coupleSource", str(flow.path), step_id)["source"]
            todo_couples = []
            for source in inputs:
                if any(row.get("from") == source.key for row in done):
                    continue
                todo_couples.append(source)
            if done:
                print(f"{model_id} {step_id}: {len(done)} couples already saved, {len(todo_couples)} to make", flush=True)
            for made, source in enumerate(todo_couples, start=1):
                head = f"{model_id} {step_id} {made}/{len(todo_couples)} (from {source.label})"
                print(f"{head} Save couple", flush=True)
                try:
                    first = flow_ancestor(results, source, pair_from)
                    if first is None:
                        raise RuntimeError("no before picture to pair with")
                    middle = flow_ancestor(results, source, step["middle"]) if step.get("middle") else None
                    if step.get("middle") and middle is None:
                        raise RuntimeError("no middle picture to save with")
                    add_gallery_couple(
                        models_dir=MODELS_DIR,
                        model_id=model_id,
                        first=still_request(first, photo),
                        second=still_request(source, photo),
                        third=still_request(middle, photo) if middle else None,
                    )
                except (RuntimeError, httpx.HTTPError, HTTPException, OSError, ValueError) as exc:
                    failed += 1
                    print(f"{head} failed: {exc}", file=sys.stderr, flush=True)
                    continue
                saved += 1
                done.append({"from": source.key, "couple": True})
                save_run(run_file, state)
                print(f"{head} saved couple", flush=True)
            expected = len(inputs)
            status = "DONE" if len(done) >= expected else f"{len(done)}/{expected}"
            print(f"{model_id} {step_id}: {status}", flush=True)
            continue
        if action in ("extract_person", "extract_clothes"):
            todo_extract = []
            for source in inputs:
                have = sum(1 for row in done if row.get("from") == source.key)
                if have < 1:
                    todo_extract.append(source)
            if done:
                print(f"{model_id} {step_id}: {len(done)} already saved, {len(todo_extract)} to make", flush=True)
            for made, source in enumerate(todo_extract, start=1):
                head = f"{model_id} {step_id} {made}/{len(todo_extract)} (from {source.label})"
                print(f"{head} {action.replace('_', ' ')}", flush=True)
                try:
                    src = extract_image(client, flow, step, source, photo)
                    label = "Extract person" if action == "extract_person" else "Extract clothes"
                    row = add_gallery_image(
                        models_dir=MODELS_DIR,
                        model_id=model_id,
                        src=src,
                        prompt=label,
                    )
                except (RuntimeError, httpx.HTTPError, HTTPException, OSError, ValueError) as exc:
                    failed += 1
                    print(f"{head} failed: {exc}", file=sys.stderr, flush=True)
                    continue
                saved += 1
                with data_uri_image(src) as image:
                    next_flat, next_scene = flatten_on_white(image)
                path = str(row["path"])
                meta = Result(
                    flat=next_flat,
                    scene=next_scene,
                    label=Path(path).stem,
                    key=path,
                    parent_key=source.key,
                    prompt=label,
                )
                results[step_id].append(meta)
                done.append(
                    {
                        "path": path,
                        "from": source.key,
                        "prompt": label,
                    },
                )
                save_run(run_file, state)
                print(f"{head} saved {path}", flush=True)
            expected = len(inputs)
            status = "DONE" if len(done) >= expected else f"{len(done)}/{expected}"
            print(f"{model_id} {step_id}: {status}", flush=True)
            continue
        if action not in GENERATE_ACTIONS:
            fail(f"step {step_id} uses unsupported action {action!r} in the CLI")
        batches = run_planner(bundle, "variants", str(flow.path), step_id, str(len(inputs)))["batches"]
        todo = []
        for source, batch in zip(inputs, batches):
            have = sum(1 for row in done if row["from"] == source.key)
            todo.extend((source, variant) for variant in batch[have:])
        if done:
            print(f"{model_id} {step_id}: {len(done)} already saved, {len(todo)} to make", flush=True)
        for made, (source, variant) in enumerate(todo, start=1):
            head = f"{model_id} {step_id} {made}/{len(todo)} (from {source.label})"
            print(f"{head} {short(str(variant.get('note', '')))}", flush=True)
            try:
                src = generate(client, flow, request_body(variant, source, flow, plan["ground"], pose))
                save = variant["save"]
                row = add_gallery_image(
                    models_dir=MODELS_DIR,
                    model_id=model_id,
                    src=src,
                    prompt=save["prompt"],
                    kind=save.get("kind", ""),
                    theme=save.get("theme", ""),
                )
            except (RuntimeError, httpx.HTTPError, HTTPException, OSError, ValueError) as exc:
                failed += 1
                print(f"{head} failed: {exc}", file=sys.stderr, flush=True)
                continue
            saved += 1
            with data_uri_image(src) as image:
                next_flat, next_scene = flatten_on_white(image)
            path = str(row["path"])
            save_meta = variant["save"]
            meta = Result(
                flat=next_flat,
                scene=next_scene,
                label=Path(path).stem,
                key=path,
                parent_key=source.key,
                prompt=str(save_meta.get("prompt", "")),
                kind=str(save_meta.get("kind", "")),
                theme=str(save_meta.get("theme", "")),
            )
            results[step_id].append(meta)
            done.append(
                {
                    "path": path,
                    "from": source.key,
                    "prompt": meta.prompt,
                    "kind": meta.kind,
                    "theme": meta.theme,
                },
            )
            save_run(run_file, state)
            print(f"{head} saved {path}", flush=True)
        expected = sum(len(batch) for batch in batches)
        status = "DONE" if len(done) >= expected else f"{len(done)}/{expected}"
        print(f"{model_id} {step_id}: {status}", flush=True)
    if failed:
        print(f"{model_id}: {failed} failed. Run again with --resume to make only the missing images.", flush=True)
    return saved, failed


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("flow", type=Path, help="Path to the flow JSON file")
    parser.add_argument("--plan", action="store_true", help="Check the flow and print image counts without generating")
    parser.add_argument(
        "--resume",
        action="store_true",
        help="Continue the last run of this flow: keep the images it saved and make only the missing ones",
    )
    parser.add_argument(
        "--api",
        metavar="URL",
        help=f"Override the flow file api (default {DEFAULT_API})",
    )
    args = parser.parse_args()
    flow = load_flow(args.flow.resolve(), args.api)

    saved = failed = 0
    headers = dress_client_headers(flow.api)
    with httpx.Client(timeout=httpx.Timeout(30.0), headers=headers) as client, tempfile.TemporaryDirectory(
        prefix="dress-flow-",
    ) as tmp:
        bundle = build_planner(Path(tmp))
        plan = run_planner(bundle, "plan", str(flow.path))
        unknown = [step["id"] for step in plan["steps"] if step.get("action") not in FLOW_ACTIONS]
        if unknown:
            fail(f"unsupported step action(s) in {flow.path.name}: {', '.join(unknown)}")
        for step in plan["steps"]:
            print(f"{step['id']}: {step['label']} from {step['from']}, {step['inputs']} x {step['perInput']} = {step['total']}", flush=True)
        print(f"{plan['total']} images per girl, {plan['total'] * len(flow.models)} in all", flush=True)
        if args.plan:
            return 0

        if not api_is_loopback(flow.api):
            fail(
                "Gallery stills are saved under public/models/ on this machine, so api must be a loopback "
                f"Dress server (e.g. {DEFAULT_API}). Override with --api or change the flow file."
            )

        try:
            known = known_models(client, flow.api)
        except httpx.HTTPError as exc:
            fail(f"API not reachable at {flow.api}: {exc}")
        missing = [m for m in flow.models if m not in known]
        if missing:
            fail(f"unknown girl id(s): {', '.join(missing)}")
        photos = {m: person_photo(flow, m) for m in flow.models}
        pose = file_data_uri(POSE_IMAGE) if POSE_IMAGE.is_file() else None

        for model_id in flow.models:
            photo = photos[model_id]
            print(f"{model_id}: person {photo.relative_to(ROOT) if photo.is_relative_to(ROOT) else photo}", flush=True)
            made, lost = run_model(client, flow, bundle, plan, model_id, photo, pose, args.resume)
            saved += made
            failed += lost

    print(f"done: {saved} saved, {failed} failed", flush=True)
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
