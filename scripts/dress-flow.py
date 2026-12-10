#!/usr/bin/env python3
"""Run a Dress flow from a JSON file and save the stills to each girl's gallery.

    npm run dress-flow -- flows/auto-bikini-5.json

Flow file:

    {
      "models": ["glauco_pereira"],
      "image": "main",
      "image_mode": "720",
      "steps": [
        { "action": "auto_bikini", "kind": "bikini", "count": 5 },
        { "action": "auto_bikini", "kind": "lingerie", "count": 3 },
        { "action": "auto_bikini", "kind": "bikini", "count": 1, "color": "red" }
      ]
    }

Each step does Dress > image menu > Auto Bikini, starting from the same photo
("main" is her main picture, or give a path). Results land in Dress > Gallery.
The same "steps" run from the Flow button in Dress. Steps are checked by
src/sugarDress/lib/dressFlow.ts for both.
"""

from __future__ import annotations

import argparse
import base64
import io
import json
import subprocess
import sys
import tempfile
from dataclasses import dataclass
from pathlib import Path

import httpx
from PIL import Image, ImageOps

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from backend.models_store import main_picture_file  # noqa: E402
from backend.services.model_gallery import add_gallery_image  # noqa: E402

MODELS_DIR = ROOT / "public" / "models"
LOOKS_SRC = ROOT / "scripts" / "auto-bikini-looks.ts"
ESBUILD = ROOT / "node_modules" / "esbuild" / "bin" / "esbuild"
DEFAULT_API = "http://127.0.0.1:8090"
GENERATE_TIMEOUT_S = 600.0
IMAGE_MODES = {"720", "speed"}


@dataclass
class Flow:
    path: Path
    models: list[str]
    image: str
    image_mode: str
    api: str


def fail(message: str) -> None:
    raise SystemExit(f"flow error: {message}")


def load_flow(path: Path) -> Flow:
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
    api = data.get("api", DEFAULT_API)
    if not isinstance(api, str) or not api.startswith("http"):
        fail('"api" must be an http(s) URL')
    return Flow(
        path=path,
        models=[m.strip() for m in models],
        image=image.strip(),
        image_mode=image_mode,
        api=api.rstrip("/"),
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


def flatten_on_white(path: Path) -> str:
    """Same plate the canvas paints before Auto Bikini: white behind the photo."""
    with Image.open(path) as opened:
        image = ImageOps.exif_transpose(opened) or opened
        image = image.convert("RGBA")
    plate = Image.new("RGB", image.size, "white")
    plate.paste(image, mask=image.getchannel("A"))
    buf = io.BytesIO()
    plate.save(buf, format="PNG")
    return "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode("ascii")


def build_picker(out_dir: Path) -> Path:
    if not ESBUILD.is_file():
        fail(f"esbuild is missing at {ESBUILD}. Run npm install.")
    bundle = out_dir / "looks.mjs"
    built = subprocess.run(
        [str(ESBUILD), str(LOOKS_SRC), "--bundle", "--platform=node", "--format=esm", "--log-level=error", f"--outfile={bundle}"],
        cwd=ROOT,
        capture_output=True,
        text=True,
    )
    if built.returncode != 0:
        fail(built.stderr.strip() or "could not build the bikini look picker")
    return bundle


def plan_steps(bundle: Path, flow: Flow) -> list[dict]:
    """Checks the steps and picks fresh looks. Called once per girl."""
    picked = subprocess.run(["node", str(bundle), str(flow.path)], cwd=ROOT, capture_output=True, text=True)
    if picked.returncode != 0:
        fail(picked.stderr.strip() or "could not pick bikini looks")
    steps = json.loads(picked.stdout).get("steps")
    if not isinstance(steps, list) or not steps:
        fail("look picker returned no steps")
    return steps


def generate(client: httpx.Client, flow: Flow, person: str, prompt: str) -> str:
    response = client.post(
        f"{flow.api}/api/dress-api/generate-image",
        json={
            "prompt": prompt,
            "images": [person],
            "aspect_ratio": "9:16",
            "image_mode": flow.image_mode,
            "provider": "flux-3-klein",
            "gray": True,
            "eight": True,
        },
        timeout=GENERATE_TIMEOUT_S,
    )
    try:
        payload = response.json()
    except json.JSONDecodeError:
        payload = {"error": response.text[:300]}
    src = payload.get("src") if isinstance(payload, dict) else None
    if response.status_code != 200 or not isinstance(src, str) or not src.startswith("data:"):
        detail = (payload.get("error") or payload.get("detail")) if isinstance(payload, dict) else response.text[:300]
        raise RuntimeError(f"HTTP {response.status_code}: {detail}")
    return src


def short(costume: str) -> str:
    return " ".join(costume.split())[:110]


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("flow", type=Path, help="Path to the flow JSON file")
    args = parser.parse_args()
    flow = load_flow(args.flow.resolve())

    saved = failed = 0
    with httpx.Client(timeout=httpx.Timeout(30.0)) as client, tempfile.TemporaryDirectory(prefix="dress-flow-") as tmp:
        try:
            known = known_models(client, flow.api)
        except httpx.HTTPError as exc:
            fail(f"API not reachable at {flow.api}: {exc}")
        missing = [m for m in flow.models if m not in known]
        if missing:
            fail(f"unknown girl id(s): {', '.join(missing)}")
        photos = {m: person_photo(flow, m) for m in flow.models}
        bundle = build_picker(Path(tmp))
        planned = plan_steps(bundle, flow)

        for order, model_id in enumerate(flow.models):
            steps = planned if order == 0 else plan_steps(bundle, flow)
            photo = photos[model_id]
            print(f"{model_id}: person {photo.relative_to(ROOT) if photo.is_relative_to(ROOT) else photo}", flush=True)
            person = flatten_on_white(photo)
            for number, step in enumerate(steps, start=1):
                kind = step["kind"]
                label = "Lingerie" if kind == "lingerie" else "Bikini"
                looks = step["looks"]
                for index, look in enumerate(looks, start=1):
                    head = f"{model_id} step {number} {label.lower()} {index}/{len(looks)}"
                    print(f"{head} {short(str(look.get('costume', '')))}", flush=True)
                    try:
                        src = generate(client, flow, person, str(look["prompt"]))
                        row = add_gallery_image(
                            models_dir=MODELS_DIR,
                            model_id=model_id,
                            src=src,
                            prompt=label,
                            kind="bikini" if kind == "bikini" else "",
                        )
                    except (RuntimeError, httpx.HTTPError) as exc:
                        failed += 1
                        print(f"{head} failed: {exc}", file=sys.stderr, flush=True)
                        continue
                    saved += 1
                    print(f"{head} saved {row['path']}", flush=True)

    print(f"done: {saved} saved, {failed} failed", flush=True)
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
