from __future__ import annotations

import json
import os
import re
import shutil
import time
from pathlib import Path
from typing import Literal

from fastapi import HTTPException

from backend.cards import CreateCardRequest, UpdateCardRequest, card_paths
from backend.services.ai_provider import (
    edit_image_scenery,
    edit_photo_scratch_layer,
    edit_video,
    generate_portrait_image,
    image_to_video,
    lock_setup_face,
    normalize_background_video_model,
    normalize_dress_video_model,
    normalize_provider,
    normalize_source_image_model,
    swap_face_on_image,
    uses_flux_klein,
    xai_key_available,
)
from backend.services.grok import (
    DRESS_ENHANCE_SYSTEM,
    DEFAULT_PORTRAIT_PROMPT,
    PhotoScratchVariation,
    api_key,
    describe_outfit,
    is_stock_portrait_prompt,
    normalize_background_motion_prompt,
    output_video_ready,
    apply_photo_scratch_variation_overrides,
    assign_photo_scratch_variations,
    photo_scratch_background_prompt,
    photo_scratch_background_prompt_locked,
    motion_source_bikini_prompt,
    motion_source_style_prompt,
    photo_scratch_bikini_prompt,
    photo_scratch_bikini_ref_clause,
    photo_scratch_clothes_prompt,
    photo_scratch_custom_locks_source_pose,
    photo_scratch_face_ref_clause,
    photo_scratch_placement_clause,
    photo_scratch_prompt_with_background,
    extract_video_still,
    probe_video,
    request_id_sidecar,
)
from backend.services.garment_mask import generate_garment_mask
from backend.services.mesh_symbols import clear_symbol_points, symbol_points_complete
from backend.services.mesh_tracking import generate_mesh
from backend.services.mesh_tune import build_mesh_tracking_env, mesh_tune_from_dict
from backend.services.video_prep import (
    BOOMERANG_DEFAULT_SECONDS,
    align_clip_to_reference,
    ensure_pair_fps_match,
    finalize_card_videos,
    make_boomerang,
    normalize_compress_preset,
)

ROOT = Path(__file__).resolve().parents[2]
CARDS_DIR = ROOT / "public" / "cards"
PHOTO_SETS_DIR = ROOT / "public" / "photo-scratch"
MESH_DIR = ROOT / "public" / "mesh"
WORK_DIR = ROOT / ".tmp" / "video-flow"
STEP1_STYLE_MODEL = "seedream-v5-lite"
PICTURE_CHOICE_COUNT = 3
# Hot polls treat a clip as written once its mtime is this old (plus a moov box).
VIDEO_SETTLE_SECONDS = 1.0
# Same woman, framing, and even light on her body. Only the background light changes.
PICTURE_SCENERY_VARIATIONS = (
    "bright daylight in the background only",
    "warm sunset color in the background only",
    "soft overcast light in the background only",
)


def clamp_picture_variation_count(value: int | None) -> int:
    try:
        count = int(value if value is not None else PICTURE_CHOICE_COUNT)
    except (TypeError, ValueError):
        count = PICTURE_CHOICE_COUNT
    return min(PICTURE_CHOICE_COUNT, max(1, count))


def with_uploaded_image_tokens(
    prompt: str,
    *,
    has_main: bool,
    has_bikini: bool,
    has_picked: bool = False,
    has_uniform: bool = False,
) -> str:
    """Name the uploaded photos on the woman, her bikini, and the uniform.

    @image1 is the main photo. @image2 is the bikini. @image3 is the picture
    the operator picked. @image4 is the theme uniform. Tokens left at the end
    are moved onto those phrases. A photo with no file is left out.
    """
    text = re.sub(r"(?:\s+@image[1-4]\b)+$", "", prompt or "", flags=re.IGNORECASE).strip()
    # Drop the ghost run. "this same woman" contains "Same woman", so tagging
    # that inner phrase stacks " in @image1 in @image3" forever.
    text = re.sub(
        r"(\bin\s+@image[1-4]\b)(?:\s+in\s+@image[1-4]\b)+",
        r"\1",
        text,
        flags=re.IGNORECASE,
    )
    if has_main and re.search(r"behind the person(?! in @image1\b)", text, re.IGNORECASE):
        text = re.sub(
            r"behind the person(?! in @image1\b)",
            "behind the person in @image1",
            text,
            count=1,
            flags=re.IGNORECASE,
        )
    if has_main and re.search(
        r"(?<!this )(?<!the )Same woman(?! in @image1\b)", text, re.IGNORECASE
    ):
        text = re.sub(
            r"(?<!this )(?<!the )Same woman(?! in @image1\b)",
            "Same woman in @image1",
            text,
            count=1,
            flags=re.IGNORECASE,
        )
    if has_bikini and "bikini/outfit" in text:
        text = text.replace("bikini/outfit", "bikini in @image2", 1)
    if has_bikini and re.search(r"entire bikini(?! in @image2\b)", text, re.IGNORECASE):
        text = re.sub(
            r"entire bikini(?! in @image2\b)",
            "entire bikini in @image2",
            text,
            count=1,
            flags=re.IGNORECASE,
        )
    if has_picked and re.search(r"this same woman(?! in @image3\b)", text, re.IGNORECASE):
        text = re.sub(
            r"this same woman(?! in @image3\b)",
            "this same woman in @image3",
            text,
            count=1,
            flags=re.IGNORECASE,
        )
    if has_uniform and re.search(r"dress reference image(?! @image4\b)", text, re.IGNORECASE):
        text = re.sub(
            r"dress reference image(?! @image4\b)",
            "dress reference image @image4",
            text,
            count=1,
            flags=re.IGNORECASE,
        )
    if has_uniform and re.search(r"costume(?! in @image4\b)", text, re.IGNORECASE):
        text = re.sub(
            r"costume(?! in @image4\b)",
            "costume in @image4",
            text,
            count=1,
            flags=re.IGNORECASE,
        )
    missing: list[str] = []
    if has_main and not re.search(r"@image1\b", text, re.IGNORECASE):
        missing.append("@image1")
    if has_bikini and not re.search(r"@image2\b", text, re.IGNORECASE):
        missing.append("@image2")
    if has_picked and not re.search(r"@image3\b", text, re.IGNORECASE):
        missing.append("@image3")
    if has_uniform and not re.search(r"@image4\b", text, re.IGNORECASE):
        missing.append("@image4")
    if not missing:
        return text
    lead = " ".join(missing)
    return f"{lead}\n\n{text}" if text else lead


def picture_take_prompts(
    picture_prompts: list[str] | None,
    picture_prompt: str,
    theme: str,
    *,
    count: int | None = None,
    overlap_prompt: str = "",
) -> list[str]:
    """Exact text for each still. Empty slots fall back to the theme plus that take's lighting.

    A non-empty overlap prompt is sent as typed. Nothing else is added to it.
    """
    from backend.services.grok import resolve_scenery_prompt, scenery_edit_prompt, with_body_light

    take_count = clamp_picture_variation_count(count)
    overlap = (overlap_prompt or "").strip()
    if overlap:
        return [overlap] * take_count
    raw = [str(item or "").strip() for item in (picture_prompts or [])]
    while len(raw) < take_count:
        raw.append("")
    shared = (picture_prompt or "").strip()
    resolved: list[str] = []
    for text, hint in zip(raw[:take_count], PICTURE_SCENERY_VARIATIONS[:take_count], strict=True):
        if text:
            resolved.append(with_body_light(text))
        elif shared:
            resolved.append(resolve_scenery_prompt(theme, hint, shared))
        else:
            resolved.append(scenery_edit_prompt(theme, hint))
    return resolved

VideoFlowStep = Literal[
    "picture",
    "background",
    "dress",
    "boomerang",
    "card",
    "mesh",
    "symbols",
    "compress",
]
MeshTracker = Literal["bootstapir", "cotracker", "blend"]
MeshTrackerChoice = Literal["bootstapir", "cotracker", "blend", "all"]

MESH_TRACKERS: tuple[MeshTracker, MeshTracker, MeshTracker] = (
    "bootstapir",
    "cotracker",
    "blend",
)

# Picture still → bikini video → dress edit → boomerang → publish → finalize →
# track delivery FG once → symbols. Mesh after compress so lite/Leo don't pay
# for a 720p track that compress would invalidate.
STEP_ORDER: list[VideoFlowStep] = [
    "picture",
    "background",
    "dress",
    "boomerang",
    "card",
    "compress",
    "mesh",
    "symbols",
]

STEP_DEPS: dict[VideoFlowStep, list[VideoFlowStep]] = {
    "picture": [],
    "background": ["picture"],
    "dress": ["background"],
    "boomerang": ["dress"],
    "card": ["boomerang"],
    "compress": ["card"],
    "mesh": ["compress"],
    "symbols": ["mesh"],
}

REVIEW_STEPS = frozenset({"picture", "background", "dress", "boomerang"})

STEP_LABELS: dict[VideoFlowStep, str] = {
    "picture": "Create picture",
    "background": "Background bikini (image to video)",
    "dress": "Foreground dress-up (video edit)",
    "boomerang": "Boomerang (forward + reverse)",
    "card": "Create card",
    "mesh": "Generate mesh",
    "symbols": "Place symbol points",
    "compress": "Finalize delivery videos",
}


def work_dir(card_id: str) -> Path:
    work = WORK_DIR / card_id
    work.mkdir(parents=True, exist_ok=True)
    return work


def record_game_feedback(card_id: str, message: str) -> None:
    """Append a "not happy with this game" note to the flow's work folder (one JSON per line)."""
    if not (WORK_DIR / card_id).is_dir():
        raise RuntimeError("Unknown card — no flow to attach feedback to.")
    entry = {"at": int(time.time() * 1000), "message": message}
    with (work_dir(card_id) / "feedback.jsonl").open("a", encoding="utf-8") as handle:
        handle.write(json.dumps(entry) + "\n")


def mesh_candidate_path(work: Path, tracker: MeshTracker) -> Path:
    return work / f"mesh-{tracker}.json"


def read_mesh_tracker(mesh_path: Path) -> MeshTracker | None:
    if not mesh_path.exists():
        return None
    try:
        data = json.loads(mesh_path.read_text(encoding="utf-8"))
    except json.JSONDecodeError:
        return None
    tracker = data.get("tracker")
    if tracker in MESH_TRACKERS:
        return tracker
    return None


def ensure_active_mesh_snapshotted(work: Path, card_id: str) -> MeshTracker | None:
    """Copy the published mesh into work/mesh-<tracker>.json so it can be compared."""
    canonical = MESH_DIR / f"{card_id}.json"
    if not canonical.exists():
        return None
    tracker = read_mesh_tracker(canonical)
    if tracker not in MESH_TRACKERS:
        return None
    dest = mesh_candidate_path(work, tracker)
    if not dest.exists():
        shutil.copy2(canonical, dest)
    return tracker


def mesh_candidates_ready(work: Path) -> bool:
    return all(mesh_candidate_path(work, tracker).exists() for tracker in MESH_TRACKERS)


# shortcut: duration match is a weak "same clip" proxy; upgrade to a content hash if it misfires.
MESH_DURATION_TOLERANCE_S = 0.1


def mesh_tracked_on(mesh_path: Path, clip: Path) -> bool:
    """True when the mesh was tracked on a clip of the same length as `clip`."""
    try:
        tracked = float(json.loads(mesh_path.read_text(encoding="utf-8"))["durationSeconds"])
        return abs(tracked - float(probe_video(clip)["duration"])) <= MESH_DURATION_TOLERANCE_S
    except (OSError, ValueError, KeyError, TypeError, RuntimeError):
        return False


def publish_mesh_choice(work: Path, card_id: str, tracker: MeshTracker) -> Path:
    src = mesh_candidate_path(work, tracker)
    if not src.exists():
        raise RuntimeError(f"Mesh candidate '{tracker}' not found — regenerate the mesh step.")
    dst = MESH_DIR / f"{card_id}.json"
    dst.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(src, dst)
    print(f"Published mesh: {tracker} -> {dst.name}")
    return dst


def mesh_artifact_paths(work: Path, card_id: str) -> list[str]:
    candidates = [
        str(mesh_candidate_path(work, tracker).relative_to(ROOT))
        for tracker in MESH_TRACKERS
        if mesh_candidate_path(work, tracker).exists()
    ]
    if candidates:
        return candidates
    mesh_out = MESH_DIR / f"{card_id}.json"
    if mesh_out.exists():
        return [str(mesh_out.relative_to(ROOT))]
    return []


def mesh_compare_entries(work: Path, card_id: str) -> list[dict[str, str | bool]]:
    ensure_active_mesh_snapshotted(work, card_id)
    active = read_mesh_tracker(MESH_DIR / f"{card_id}.json")
    entries: list[dict[str, str | bool]] = []
    for tracker in MESH_TRACKERS:
        candidate = mesh_candidate_path(work, tracker)
        if not candidate.exists():
            continue
        entries.append(
            {
                "path": str(candidate.relative_to(ROOT)),
                "tracker": tracker,
                "active": tracker == active,
            }
        )
    return entries


def state_path(work: Path) -> Path:
    return work / "state.json"


def timings_path(work: Path) -> Path:
    return work / "timings.json"


def read_timings(work: Path) -> dict:
    path = timings_path(work)
    if not path.exists():
        return {"steps": {}}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError:
        return {"steps": {}}
    if not isinstance(data, dict) or not isinstance(data.get("steps"), dict):
        return {"steps": {}}
    return data


def write_timings(work: Path, data: dict) -> None:
    timings_path(work).write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")


def record_step_started(work: Path, step: VideoFlowStep) -> None:
    data = read_timings(work)
    stamp = time.time()
    data["steps"][step] = {"started_at": stamp}
    if not data.get("flow_started_at"):
        data["flow_started_at"] = stamp
    # A step re-run invalidates any previous completion stamp.
    if step != "compress":
        data.pop("completed_at", None)
    write_timings(work, data)


def record_step_finished(work: Path, step: VideoFlowStep) -> None:
    data = read_timings(work)
    entry = data["steps"].get(step) or {}
    stamp = time.time()
    entry["ended_at"] = stamp
    started = entry.get("started_at")
    if isinstance(started, (int, float)):
        entry["duration_seconds"] = round(stamp - started, 3)
    data["steps"][step] = entry
    write_timings(work, data)


def record_step_approved(work: Path, step: VideoFlowStep) -> None:
    data = read_timings(work)
    entry = data["steps"].get(step) or {}
    stamp = time.time()
    entry.setdefault("started_at", stamp)
    entry.setdefault("ended_at", stamp)
    entry["approved_at"] = stamp
    data["steps"][step] = entry
    if not data.get("flow_started_at"):
        data["flow_started_at"] = stamp
    if step == STEP_ORDER[-1]:
        data["completed_at"] = stamp
    write_timings(work, data)


def clear_step_timing(work: Path, step: VideoFlowStep) -> None:
    data = read_timings(work)
    if step in data["steps"]:
        del data["steps"][step]
    data.pop("completed_at", None)
    write_timings(work, data)


def timings_summary(work: Path) -> dict:
    """Per-step datetimes plus total time to create the card, for the dashboard."""
    data = read_timings(work)
    steps: dict[str, dict] = {}
    total_duration = 0.0
    for step in STEP_ORDER:
        entry = data["steps"].get(step)
        if not isinstance(entry, dict):
            continue
        duration = entry.get("duration_seconds")
        if isinstance(duration, (int, float)):
            total_duration += float(duration)
        steps[step] = {
            "started_at": entry.get("started_at"),
            "ended_at": entry.get("ended_at"),
            "approved_at": entry.get("approved_at"),
            "duration_seconds": duration,
        }
    flow_started = data.get("flow_started_at")
    completed = data.get("completed_at")
    elapsed = None
    if isinstance(flow_started, (int, float)) and isinstance(completed, (int, float)):
        elapsed = round(float(completed) - float(flow_started), 3)
    return {
        "steps": steps,
        "flow_started_at": flow_started,
        "completed_at": completed,
        "total_duration_seconds": round(total_duration, 3) if steps else None,
        "total_elapsed_seconds": elapsed,
    }


def default_state() -> dict:
    return {"approved": []}


def read_state(work: Path) -> dict:
    path = state_path(work)
    if not path.exists():
        return default_state()
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError:
        return default_state()
    approved = data.get("approved")
    if not isinstance(approved, list):
        return default_state()
    return normalize_state({"approved": [step for step in approved if step in STEP_ORDER]})


def normalize_state(state: dict) -> dict:
    """Drop stale approvals from older pipeline versions or skipped dependencies."""
    raw = [step for step in state["approved"] if step in STEP_ORDER]
    # Cards animated before the picture gate existed — keep the video steps unlocked.
    if "background" in raw and "picture" not in raw:
        raw.append("picture")
    # Cards created before boomerang was its own step — keep Create card unlocked.
    after_boomerang = {"card", "mesh", "symbols", "compress"}
    if (
        "dress" in raw
        and "boomerang" not in raw
        and any(step in after_boomerang for step in raw)
    ):
        insert_at = raw.index("dress") + 1
        raw = [*raw[:insert_at], "boomerang", *raw[insert_at:]]
    approved: list[VideoFlowStep] = []
    for step in STEP_ORDER:
        if step not in raw:
            continue
        if all(dep in approved for dep in STEP_DEPS[step]):
            approved.append(step)
    if approved != state["approved"]:
        state = {**state, "approved": approved}
    return state


def write_state(work: Path, state: dict) -> None:
    state = normalize_state(state)
    path = state_path(work)
    payload = json.dumps(state, indent=2) + "\n"
    # Skip no-op writes — every GET /state used to rewrite this file, which
    # bounced uvicorn --reload and starved the rest of the API (incl. auth).
    try:
        if path.is_file() and path.read_text(encoding="utf-8") == payload:
            return
    except OSError:
        pass
    path.write_text(payload, encoding="utf-8")


def video_file_present(path: Path) -> bool:
    """Fast existence check — no ffprobe."""
    try:
        return path.is_file() and path.stat().st_size > 0
    except OSError:
        return False


def video_looks_playable(path: Path) -> bool:
    """ffprobe stand-in for hot polls: settled mtime and complete top-level MP4 boxes incl. moov.

    A clip ffmpeg (or a download) is still writing has a recent mtime, no moov yet, or a
    box that runs past the end of the file.
    """
    try:
        stat = path.stat()
        if not path.is_file() or stat.st_size == 0:
            return False
        if time.time() - stat.st_mtime < VIDEO_SETTLE_SECONDS:
            return False
        size = stat.st_size
        has_moov = False
        pos = 0
        with path.open("rb") as fh:
            while pos < size:
                fh.seek(pos)
                header = fh.read(16)
                if len(header) < 8:
                    return False
                box_size = int.from_bytes(header[:4], "big")
                if box_size == 1:
                    if len(header) < 16:
                        return False
                    box_size = int.from_bytes(header[8:16], "big")
                elif box_size == 0:
                    box_size = size - pos
                if box_size < 8 or pos + box_size > size:
                    return False
                has_moov = has_moov or header[4:8] == b"moov"
                pos += box_size
        return has_moov
    except OSError:
        return False


def _work_background_clip(work: Path) -> Path | None:
    """Prefer the canonical raw clip; fall back to the Grok-compatible resize."""
    raw = work / "background-raw.mp4"
    if raw.exists():
        return raw
    compat = work / "background-raw-grok-compatible.mp4"
    return compat if compat.exists() else None


def artifact_paths(
    work: Path,
    card_id: str,
    state: dict | None = None,
    *,
    probe_videos: bool = True,
) -> dict[VideoFlowStep, list[str]]:
    mesh_out = MESH_DIR / f"{card_id}.json"
    card_bg = CARDS_DIR / card_id / "background.mp4"
    card_fg = CARDS_DIR / card_id / "foreground.mp4"
    approved = state["approved"] if state else []
    background_clip = _work_background_clip(work)
    foreground_dressed = work / "foreground-dressed.mp4"
    compress_report = work / "compress-report.json"
    video_ok = output_video_ready if probe_videos else video_looks_playable
    # Prefer work-dir clips; fall back to published card videos so previews still
    # show after cleanup / remake / recovery.
    background_preview = ""
    if background_clip and video_ok(background_clip):
        background_preview = str(background_clip.relative_to(ROOT))
    elif video_ok(card_bg) and "background" in approved:
        background_preview = str(card_bg.relative_to(ROOT))

    dress_preview = ""
    if video_ok(foreground_dressed) and "background" in approved:
        dress_preview = str(foreground_dressed.relative_to(ROOT))
    elif video_ok(card_fg) and "dress" in approved:
        dress_preview = str(card_fg.relative_to(ROOT))
    boomerang_clips = [background_preview, dress_preview] if background_preview and dress_preview else []
    return {
        "picture": picture_preview_paths(work, approved),
        "background": [background_preview],
        "dress": [dress_preview],
        "boomerang": boomerang_clips,
        "card": [
            str(card_bg.relative_to(ROOT)) if video_ok(card_bg) else "",
            str(card_fg.relative_to(ROOT)) if video_ok(card_fg) else "",
        ],
        "mesh": mesh_artifact_paths(work, card_id),
        "symbols": [
            str(mesh_out.relative_to(ROOT))
            if mesh_out.exists() and symbol_points_complete(mesh_out)
            else ""
        ],
        "compress": [
            str(card_bg.relative_to(ROOT)) if video_ok(card_bg) else "",
            str(card_fg.relative_to(ROOT)) if video_ok(card_fg) else "",
            str(compress_report.relative_to(ROOT)) if compress_report.exists() else "",
        ],
    }


def preview_paths(
    work: Path,
    card_id: str,
    state: dict | None = None,
    *,
    probe_videos: bool = True,
) -> dict[VideoFlowStep, list[str]]:
    artifacts = artifact_paths(work, card_id, state, probe_videos=probe_videos)
    return {step: [path for path in paths if path] for step, paths in artifacts.items()}


def step_artifact_ready(
    work: Path,
    card_id: str,
    step: VideoFlowStep,
    state: dict | None = None,
    *,
    probe_videos: bool = True,
) -> bool:
    if step == "mesh":
        if mesh_candidates_ready(work):
            return True
        mesh_out = MESH_DIR / f"{card_id}.json"
        return mesh_out.exists()
    if step == "symbols":
        mesh_out = MESH_DIR / f"{card_id}.json"
        return mesh_out.exists() and symbol_points_complete(mesh_out)
    if step == "compress":
        # Delivery videos must be playable; the JSON report is metadata only.
        card_bg = CARDS_DIR / card_id / "background.mp4"
        card_fg = CARDS_DIR / card_id / "foreground.mp4"
        report = work / "compress-report.json"
        video_ok = output_video_ready if probe_videos else video_looks_playable
        return video_ok(card_bg) and video_ok(card_fg) and report.exists()
    if step == "picture":
        if picture_preview_paths(work, state["approved"] if state else []):
            return True
        # Pipelines that animated before this step existed stay done.
        approved = state["approved"] if state else []
        return "background" in approved
    if step == "boomerang":
        paths = _paths(work)
        video_ok = output_video_ready if probe_videos else video_looks_playable
        clips_ok = video_ok(paths["background_raw"]) and video_ok(paths["foreground_dressed"])
        if not clips_ok:
            card_bg = CARDS_DIR / card_id / "background.mp4"
            card_fg = CARDS_DIR / card_id / "foreground.mp4"
            clips_ok = video_ok(card_bg) and video_ok(card_fg)
        if not clips_ok:
            return False
        if read_boomerang_report(work):
            return True
        # Pipelines that passed Create card before this step existed stay done.
        approved = state["approved"] if state else []
        return "boomerang" in approved
    paths = preview_paths(work, card_id, state, probe_videos=probe_videos)[step]
    if not paths:
        return False
    for rel in paths:
        path = ROOT / rel
        if step in ("background", "dress", "card"):
            video_ok = output_video_ready if probe_videos else video_looks_playable
            if not video_ok(path):
                return False
        elif not path.exists():
            return False
    return True


def step_unlocked(state: dict, step: VideoFlowStep) -> bool:
    return all(dep in state["approved"] for dep in STEP_DEPS[step])


def validate_step_enqueue(
    card_id: str,
    step: VideoFlowStep,
    *,
    force: bool = False,
    image: str | Path | None = None,
) -> None:
    """Reject out-of-order step runs before a job is queued."""
    work = work_dir(card_id)
    state = read_state(work)
    prev = STEP_DEPS[step]
    if prev and not step_unlocked(state, step):
        missing = next(dep for dep in prev if dep not in state["approved"])
        raise RuntimeError(
            f"Approve the {STEP_LABELS[missing]} result before running this step."
        )
    if (
        step == "background"
        and image
        and _picture_inputs_are_stale(work, _paths(work), image)
        and not (step in state["approved"] and not force)
    ):
        raise RuntimeError(
            "No approved picture exists, or the source/bikini/face inputs changed since it was created. "
            "Remake Create picture and approve it before image-to-video."
        )
    if step in state["approved"] and not force:
        return
    stale_source_image = (
        step == "background"
        and image
        and _source_image_newer_than_background(work, _paths(work), image)
    )
    if (
        step_artifact_ready(work, card_id, step, state)
        and not force
        and step in REVIEW_STEPS
        and not stale_source_image
    ):
        raise RuntimeError(
            "Result already exists — approve or reject it in the dashboard before re-running."
        )
    if (
        step == "mesh"
        and mesh_candidates_ready(work)
        and not force
        and step not in state["approved"]
    ):
        raise RuntimeError("Pick a mesh tracker in the dashboard before re-running this step.")


def previous_step(step: VideoFlowStep) -> VideoFlowStep | None:
    index = STEP_ORDER.index(step)
    return STEP_ORDER[index - 1] if index > 0 else None


def downstream_steps(step: VideoFlowStep) -> list[VideoFlowStep]:
    affected = {step}
    changed = True
    while changed:
        changed = False
        for candidate in STEP_ORDER:
            if candidate in affected:
                continue
            if any(dep in affected for dep in STEP_DEPS[candidate]):
                affected.add(candidate)
                changed = True
    return [entry for entry in STEP_ORDER if entry in affected]


def clear_step_outputs(work: Path, card_id: str, step: VideoFlowStep) -> None:
    paths = _paths(work)
    files_by_step: dict[VideoFlowStep, list[Path]] = {
        "picture": [
            paths["picture"],
            *picture_choice_paths(work),
            picture_uploaded_marker(work),
            paths["scenery_source"],
            paths["styled_source"],
            paths["styled_bikini"],
            paths["styled_face"],
        ],
        "background": [
            paths["background_raw"],
            work / "background-raw-grok-compatible.mp4",
        ],
        "dress": [paths["foreground_dressed"], _dress_reference_record(work)],
        "boomerang": [],
        "compress": [
            work / "foreground-aligned-for-compress.mp4",
            work / "compress-bg-tmp.mp4",
            work / "compress-fg-tmp.mp4",
            work / "compress-report.json",
        ],
        "card": [],
        "mesh": [],
        "symbols": [],
    }
    for rel_path in files_by_step.get(step, []):
        rel_path.unlink(missing_ok=True)
        request_id_sidecar(rel_path).unlink(missing_ok=True)

    if step == "background":
        # Drop boomerang originals with the bikini clip so a later clear cannot
        # copy them back over a background that was just rejected.
        _clear_boomerang_backups(work, card_id)

    if step == "boomerang":
        # Clips were restored before this reject deleted upstream files.
        # Restoring again would put the dress clip back after dress clear removed it.
        _clear_boomerang_backups(work, card_id)

    if step == "card":
        # Keep published card videos on disk so a failed remake (or dress remake)
        # does not blank the live gallery. Re-running Create card overwrites them.
        # A plain Create card remake republishes the boomerang clips, so keep its
        # undo copies; drop them once dress or background replaced the clips.
        if not _boomerang_still_applied(work):
            _clear_boomerang_backups(work, card_id)

    if step == "mesh":
        for _live, backup in _boomerang_mesh_pairs(work, card_id):
            backup.unlink(missing_ok=True)
        for tracker in MESH_TRACKERS:
            mesh_candidate_path(work, tracker).unlink(missing_ok=True)
        mesh_out = MESH_DIR / f"{card_id}.json"
        mesh_out.unlink(missing_ok=True)

    if step == "symbols":
        clear_symbol_points(MESH_DIR / f"{card_id}.json")

    if step == "compress":
        card_dir = CARDS_DIR / card_id
        if card_dir.exists():
            for sidecar in (card_dir / "background.webm", card_dir / "foreground.webm"):
                sidecar.unlink(missing_ok=True)


def _invalidate_after_mesh_switch(state: dict) -> None:
    for step in ("symbols",):
        if step in state["approved"]:
            state["approved"].remove(step)


def approve_flow_step(
    card_id: str,
    step: VideoFlowStep,
    *,
    mesh_tracker: MeshTracker | None = None,
    picture_choice: int | None = None,
) -> dict:
    work = work_dir(card_id)
    state = read_state(work)
    if step == "mesh" and mesh_tracker:
        if mesh_tracker not in MESH_TRACKERS:
            raise RuntimeError(
                "Pick bootstapir, cotracker, or blend before approving the mesh step."
            )
        if not mesh_candidate_path(work, mesh_tracker).exists():
            raise RuntimeError(
                f"Mesh candidate '{mesh_tracker}' not found — generate it for comparison first."
            )
        switching = step in state["approved"]
        publish_mesh_choice(work, card_id, mesh_tracker)
        if switching:
            mesh_out = MESH_DIR / f"{card_id}.json"
            if mesh_out.exists():
                clear_symbol_points(mesh_out)
            _invalidate_after_mesh_switch(state)
            # Compress is upstream of mesh and did not re-run; keep its timing.
            clear_step_timing(work, "symbols")
        if step not in state["approved"]:
            state["approved"].append(step)
        record_step_approved(work, step)
        write_state(work, state)
        return flow_state(card_id)
    picture_switched = False
    if step == "picture":
        already_approved = step in state["approved"]
        picture_switched = already_approved and _picture_choice_replaces_winner(
            work, picture_choice
        )
        _publish_picture_choice(work, picture_choice, already_approved=already_approved)
        if picture_switched:
            for downstream in downstream_steps("picture"):
                if downstream == "picture":
                    continue
                if downstream in state["approved"]:
                    state["approved"].remove(downstream)
                clear_step_outputs(work, card_id, downstream)
                clear_step_timing(work, downstream)
    if not step_artifact_ready(work, card_id, step, state):
        raise RuntimeError(f"Step '{step}' has no result to approve yet.")
    prev = STEP_DEPS[step]
    if prev and not step_unlocked(state, step):
        missing = next(dep for dep in prev if dep not in state["approved"])
        raise RuntimeError(f"Approve '{STEP_LABELS[missing]}' before '{STEP_LABELS[step]}'.")
    if step == "mesh" and mesh_candidates_ready(work):
        if mesh_tracker not in MESH_TRACKERS:
            raise RuntimeError(
                "Pick bootstapir, cotracker, or blend before approving the mesh step."
            )
        publish_mesh_choice(work, card_id, mesh_tracker)
    if step not in state["approved"]:
        state["approved"].append(step)
        record_step_approved(work, step)
        if step == "background" and "dress" not in state["approved"]:
            dressed = work / "foreground-dressed.mp4"
            dressed.unlink(missing_ok=True)
            request_id_sidecar(dressed).unlink(missing_ok=True)
        write_state(work, state)
    elif picture_switched:
        write_state(work, state)
    return flow_state(card_id)


def reject_flow_step(card_id: str, step: VideoFlowStep) -> dict:
    if step == "boomerang":
        # Undo the cut without wiping a mesh that was mirrored onto it.
        return reset_boomerang_step(card_id, card_label="")
    work = work_dir(card_id)
    state = read_state(work)
    affected = downstream_steps(step)
    # Work-dir clips are often deleted after publish. Put the originals back
    # before a dress clear removes files and the boomerang backups.
    if step != "background" and "boomerang" in affected:
        _restore_boomerang_clips_if_current(work)
    for downstream in affected:
        if downstream in state["approved"]:
            state["approved"].remove(downstream)
        clear_step_outputs(work, card_id, downstream)
        clear_step_timing(work, downstream)
    write_state(work, state)
    return flow_state(card_id)


def step_status(
    work: Path,
    card_id: str,
    step: VideoFlowStep,
    state: dict,
    *,
    probe_videos: bool = True,
) -> str:
    if not step_unlocked(state, step):
        return "locked"
    if step in state["approved"]:
        if not step_artifact_ready(work, card_id, step, state, probe_videos=probe_videos):
            return "ready"
        return "approved"
    if step == "mesh" and mesh_candidates_ready(work):
        return "review"
    if step in REVIEW_STEPS and step_artifact_ready(
        work, card_id, step, state, probe_videos=probe_videos
    ):
        return "review"
    return "ready"


def _sync_foreground_to_background(work: Path, paths: dict[str, Path]) -> None:
    """Force foreground to match background resolution and timing after Grok edit."""
    if not output_video_ready(paths["background_raw"]) or not output_video_ready(
        paths["foreground_dressed"]
    ):
        return
    bg_meta = probe_video(paths["background_raw"])
    fg_meta = probe_video(paths["foreground_dressed"])
    if (
        bg_meta["width"] == fg_meta["width"]
        and bg_meta["height"] == fg_meta["height"]
        and abs(float(bg_meta["duration"]) - float(fg_meta["duration"])) < 0.05
    ):
        return
    aligned = work / "foreground-dressed-aligned.mp4"
    print(
        f"Foreground mismatch ({fg_meta['width']}x{fg_meta['height']} "
        f"{fg_meta['duration']:.2f}s) — aligning to background "
        f"({bg_meta['width']}x{bg_meta['height']} {bg_meta['duration']:.2f}s)"
    )
    align_clip_to_reference(paths["background_raw"], paths["foreground_dressed"], aligned)
    shutil.move(str(aligned), str(paths["foreground_dressed"]))
    synced = probe_video(paths["foreground_dressed"])
    print(
        f"Foreground synced: {synced['width']}x{synced['height']} "
        f"{synced['duration']:.2f}s"
    )


def _draft_model_id(work: Path) -> str | None:
    draft_file = draft_path(work)
    if not draft_file.exists():
        return None
    try:
        data = json.loads(draft_file.read_text(encoding="utf-8"))
        model_id = data.get("model_id")
        if isinstance(model_id, str) and model_id.strip():
            return model_id.strip()
    except Exception:
        pass
    return None


def import_manual_clips(
    *,
    card_id: str,
    card_label: str,
    background: str | Path,
    foreground: str | Path,
    model_id: str | None = None,
) -> dict:
    """Skip Grok steps 0–3 by publishing hand-picked background + foreground clips.

    Copies both videos into the work dir and public/cards/<id>/, then marks
    background, dress, and card as approved so mesh can run next.
    """
    if not re.fullmatch(r"[a-z0-9_]+", card_id):
        raise RuntimeError("Invalid card id")
    label = card_label.strip()
    if not label:
        raise RuntimeError("Card label is required")

    background_src = Path(background)
    foreground_src = Path(foreground)
    if not background_src.is_absolute():
        background_src = ROOT / background_src
    if not foreground_src.is_absolute():
        foreground_src = ROOT / foreground_src
    background_src = background_src.resolve()
    foreground_src = foreground_src.resolve()
    if ROOT.resolve() not in background_src.parents and background_src != ROOT.resolve():
        raise RuntimeError(f"Background path is outside the project: {background}")
    if ROOT.resolve() not in foreground_src.parents and foreground_src != ROOT.resolve():
        raise RuntimeError(f"Foreground path is outside the project: {foreground}")
    if not background_src.is_file():
        raise RuntimeError(f"Background video not found: {background}")
    if not foreground_src.is_file():
        raise RuntimeError(f"Foreground video not found: {foreground}")
    if not output_video_ready(background_src):
        raise RuntimeError(f"Background video is unreadable: {background}")
    if not output_video_ready(foreground_src):
        raise RuntimeError(f"Foreground video is unreadable: {foreground}")

    work = work_dir(card_id)
    paths = _paths(work)
    _clear_boomerang_backups(work, card_id)
    shutil.copy2(background_src, paths["background_raw"])
    shutil.copy2(foreground_src, paths["foreground_dressed"])
    _publish_card(
        card_id=card_id,
        card_label=label,
        paths=paths,
        model_id=model_id,
    )

    state = read_state(work)
    state["approved"] = ["picture", "background", "dress", "boomerang", "card"]
    _write_boomerang_report(work, _skipped_boomerang_report())
    # Keep mesh + symbols only if tracked on this delivery clip; otherwise drop the
    # old mesh so nobody thinks its symbols are still saved.
    mesh_out = MESH_DIR / f"{card_id}.json"
    keep_mesh = mesh_out.exists() and mesh_tracked_on(mesh_out, foreground_src)
    if mesh_out.exists() and not keep_mesh:
        clear_step_outputs(work, card_id, "mesh")
    if keep_mesh or (work / "compress-report.json").exists():
        state["approved"].append("compress")
    if keep_mesh:
        state["approved"].append("mesh")
        if symbol_points_complete(mesh_out):
            state["approved"].append("symbols")
    write_state(work, state)
    for approved_step in state["approved"]:
        record_step_approved(work, approved_step)
    print(
        f"Imported manual clips for {card_id} — "
        "background, dress, boomerang, and card marked approved."
    )
    return flow_state(card_id)


def _ensure_dress_input_clip(work: Path, card_id: str, paths: dict[str, Path]) -> None:
    # card_id matches the work directory name; restore reads that path.
    del card_id
    _ensure_background_clip(work, paths)


def import_dress_clip(*, card_id: str, foreground: str | Path) -> dict:
    """Use a hand-made foreground (dress) video as the step 3 result.

    The clip is aligned to the approved background like an AI edit, then left
    in review so the operator approves it with the normal step 3 controls.
    Replacing an earlier dress result resets the steps that depended on it.
    """
    if not re.fullmatch(r"[a-z0-9_]+", card_id):
        raise RuntimeError("Invalid card id")
    foreground_src = Path(foreground)
    if not foreground_src.is_absolute():
        foreground_src = ROOT / foreground_src
    foreground_src = foreground_src.resolve()
    if ROOT.resolve() not in foreground_src.parents:
        raise RuntimeError(f"Foreground path is outside the project: {foreground}")
    if not foreground_src.is_file():
        raise RuntimeError(f"Foreground video not found: {foreground}")

    work = work_dir(card_id)
    state = read_state(work)
    if not step_unlocked(state, "dress"):
        missing = next(dep for dep in STEP_DEPS["dress"] if dep not in state["approved"])
        raise RuntimeError(
            f"Approve the {STEP_LABELS[missing]} result before uploading a dress video."
        )
    if not output_video_ready(foreground_src):
        raise RuntimeError(f"Foreground video is unreadable: {foreground}")

    paths = _paths(work)
    if "dress" in state["approved"] or video_file_present(paths["foreground_dressed"]):
        reject_flow_step(card_id, "dress")
    _ensure_dress_input_clip(work, card_id, paths)

    record_step_started(work, "dress")
    shutil.copy2(foreground_src, paths["foreground_dressed"])
    request_id_sidecar(paths["foreground_dressed"]).unlink(missing_ok=True)
    _sync_foreground_to_background(work, paths)
    record_step_finished(work, "dress")
    print(f"Imported manual dress clip for {card_id} from {foreground_src.name} — ready for review.")
    return flow_state(card_id)


def _dress_publish_stamp_path(work: Path) -> Path:
    return work / "dress-published.json"


def _dress_source_stamp(path: Path) -> dict | None:
    try:
        stat = path.stat()
    except OSError:
        return None
    if stat.st_size <= 0:
        return None
    return {"size": stat.st_size, "mtime_ns": stat.st_mtime_ns}


def _remember_published_dress(work: Path, dressed: Path) -> None:
    stamp = _dress_source_stamp(dressed)
    if stamp is None:
        return
    _dress_publish_stamp_path(work).write_text(
        json.dumps(stamp) + "\n",
        encoding="utf-8",
    )


def _published_dress_is_stale(work: Path, dressed: Path) -> bool:
    """True when the outfit clip changed after the card was published."""
    current = _dress_source_stamp(dressed)
    path = _dress_publish_stamp_path(work)
    if current is None or not path.is_file():
        return False
    try:
        saved = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return True
    if not isinstance(saved, dict):
        return True
    return saved.get("size") != current["size"] or saved.get("mtime_ns") != current["mtime_ns"]


def _invalidate_game_after_dress(work: Path, card_id: str) -> None:
    """Drop the published game so mesh, symbols, and delivery rebuild from this outfit."""
    state = read_state(work)
    for step in STEP_ORDER[STEP_ORDER.index("dress") + 1 :]:
        if step in state["approved"]:
            state["approved"].remove(step)
        clear_step_outputs(work, card_id, step)
        clear_step_timing(work, step)
    _dress_publish_stamp_path(work).unlink(missing_ok=True)
    write_state(work, state)


def _publish_card(
    *,
    card_id: str,
    card_label: str,
    paths: dict[str, Path],
    model_id: str | None = None,
) -> None:
    # The published pair must share one clock (same fps stamp + frame count) or
    # the two free-running <video> elements drift apart during playback. Catch
    # generator fps/padding defects here, before the clips are copied to the card.
    try:
        ensure_pair_fps_match(paths["background_raw"], paths["foreground_dressed"])
    except RuntimeError as exc:
        print(f"Warning: pair fps check failed for {card_id}: {exc}")

    work = paths["background_raw"].parent
    effective_model_id = model_id or _draft_model_id(work)
    background = str(paths["background_raw"].relative_to(ROOT))
    foreground = str(paths["foreground_dressed"].relative_to(ROOT))
    bg_dst, fg_dst = card_paths(ROOT, CARDS_DIR, card_id)
    # Prefer update only when both published videos already exist. An empty or
    # half-written card dir is invisible to list_cards, so update_card 404s and
    # the old "dir exists → update" branch deadlocked Create card forever.
    if bg_dst.is_file() and fg_dst.is_file():
        try:
            import backend.db.engine as db_engine
            from backend.cards_store import update_card as update_card_db

            db_engine.get_engine()
            assert db_engine.SessionLocal is not None
            session = db_engine.SessionLocal()
            try:
                card = update_card_db(
                    session,
                    ROOT,
                    CARDS_DIR,
                    MESH_DIR,
                    card_id,
                    UpdateCardRequest(
                        label=card_label,
                        background=background,
                        foreground=foreground,
                        model_id=effective_model_id,
                    ),
                )
                session.commit()
            except Exception:
                session.rollback()
                raise
            finally:
                session.close()
        except HTTPException as exc:
            raise RuntimeError(str(exc.detail)) from exc
        draft = read_flow_draft(card_id) or {}
        _sync_card_theme_id(card_id, str(draft.get("theme") or ""))
        _remember_published_dress(work, paths["foreground_dressed"])
        print(f"Card updated: {card.id} ({card.label})")
        return
    try:
        import backend.db.engine as db_engine
        from backend.cards_store import create_card as create_card_db

        db_engine.get_engine()
        assert db_engine.SessionLocal is not None
        session = db_engine.SessionLocal()
        try:
            card = create_card_db(
                session,
                ROOT,
                CARDS_DIR,
                MESH_DIR,
                CreateCardRequest(
                    id=card_id,
                    label=card_label,
                    background=background,
                    foreground=foreground,
                    model_id=effective_model_id,
                ),
            )
            session.commit()
        except Exception:
            session.rollback()
            raise
        finally:
            session.close()
    except HTTPException as exc:
        raise RuntimeError(str(exc.detail)) from exc
    draft = read_flow_draft(card_id) or {}
    _sync_card_theme_id(card_id, str(draft.get("theme") or ""))
    _remember_published_dress(work, paths["foreground_dressed"])
    print(f"Card created: {card.id} ({card.label})")


def _ensure_card_published(
    *,
    work: Path,
    card_id: str,
    card_label: str,
    paths: dict[str, Path],
) -> Path:
    card_dir = CARDS_DIR / card_id
    bg_dst, fg_dst = card_paths(ROOT, CARDS_DIR, card_id)
    if card_dir.exists() and output_video_ready(bg_dst) and output_video_ready(fg_dst):
        return card_dir
    if not output_video_ready(paths["background_raw"]) or not output_video_ready(
        paths["foreground_dressed"]
    ):
        raise RuntimeError("Source clips missing — complete Grok steps first.")
    print("Card folder missing or incomplete — re-publishing from approved Grok clips.")
    _sync_foreground_to_background(work, paths)
    _publish_card(card_id=card_id, card_label=card_label, paths=paths)
    if not card_dir.exists():
        raise RuntimeError("Card missing — run create card first.")
    return card_dir


def _approvals_were_lost(work: Path) -> bool:
    """True when state.json is missing or unreadable.

    An explicit empty approval list is a reset (reject or a new picture). That
    must not be rebuilt from published card videos.
    """
    path = state_path(work)
    if not path.is_file():
        return True
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return True
    if not isinstance(data, dict):
        return True
    return not isinstance(data.get("approved"), list)


def recover_stale_approvals(
    work: Path,
    card_id: str,
    state: dict,
    *,
    probe_videos: bool = True,
) -> bool:
    """Restore approvals when artifacts still exist but state.json was cleared."""
    if state["approved"]:
        return False
    if not _approvals_were_lost(work):
        return False
    paths = _paths(work)
    card_dir = CARDS_DIR / card_id
    card_bg = card_dir / "background.mp4"
    card_fg = card_dir / "foreground.mp4"
    video_ok = output_video_ready if probe_videos else video_looks_playable
    background_clip = _work_background_clip(work)
    published = (
        card_dir.exists()
        and video_ok(card_bg)
        and video_ok(card_fg)
    )
    # Published card implies background + dress + card were done, even if the
    # work-dir dress clip was cleaned up or only a grok-compatible bg remains.
    if published:
        restored: list[VideoFlowStep] = [
            "picture",
            "background",
            "dress",
            "boomerang",
            "card",
        ]
    elif background_clip and video_ok(background_clip):
        restored = ["picture", "background"]
        if video_ok(paths["foreground_dressed"]):
            restored.append("dress")
    else:
        return False
    mesh_out = MESH_DIR / f"{card_id}.json"
    if "card" in restored and (work / "compress-report.json").exists():
        card_bg = CARDS_DIR / card_id / "background.mp4"
        card_fg = CARDS_DIR / card_id / "foreground.mp4"
        if video_ok(card_bg) and video_ok(card_fg):
            restored.append("compress")
    if "compress" in restored and mesh_out.exists():
        restored.append("mesh")
    if "mesh" in restored and symbol_points_complete(mesh_out):
        restored.append("symbols")
    state["approved"] = restored
    if not state.get("recovery_notified"):
        print(f"Recovered pipeline approvals from existing artifacts: {', '.join(restored)}")
        state["recovery_notified"] = True
    return True


def read_compress_report(card_id: str) -> dict | None:
    path = work_dir(card_id) / "compress-report.json"
    if not path.exists():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError:
        return None
    return data if isinstance(data, dict) else None


def flow_state(card_id: str, *, probe_videos: bool = True) -> dict:
    work = work_dir(card_id)
    state = read_state(work)
    recovered = recover_stale_approvals(work, card_id, state, probe_videos=probe_videos)
    dirty = recovered
    if "dress" in state["approved"] and _published_dress_is_stale(
        work, _paths(work)["foreground_dressed"]
    ):
        _invalidate_game_after_dress(work, card_id)
        state = read_state(work)
        dirty = True
    if "mesh" in state["approved"]:
        ensure_active_mesh_snapshotted(work, card_id)
    if dirty:
        write_state(work, state)
    previews = preview_paths(work, card_id, state, probe_videos=probe_videos)
    steps = {
        step: {
            "status": step_status(work, card_id, step, state, probe_videos=probe_videos),
            "label": STEP_LABELS[step],
            "artifacts": previews[step],
        }
        for step in STEP_ORDER
    }
    return {
        "card_id": card_id,
        "approved": list(state["approved"]),
        "steps": steps,
        "complete": step_status(
            work, card_id, STEP_ORDER[-1], state, probe_videos=probe_videos
        )
        == "approved",
        "mesh_compare": mesh_compare_entries(work, card_id),
        "compress_report": read_compress_report(card_id),
        "boomerang": read_boomerang_report(work),
        "timings": timings_summary(work),
        "recovered_approvals": recovered,
        "picture_choice": matching_picture_choice(work),
        "picture_uploaded": picture_uploaded_marker(work).is_file(),
    }


def model_main_picture_file(model_id: str) -> Path | None:
    """The girl's uploaded main picture, or None when this model has no source photo."""
    from backend.models_store import main_picture_file

    return main_picture_file(ROOT / "public" / "models", model_id)


def main_picture_workspace_path(model_id: str) -> str:
    """Workspace-relative path of the girl's main picture, or "" when it is missing."""
    found = model_main_picture_file(model_id)
    if found is None:
        return ""
    try:
        return found.resolve().relative_to(ROOT.resolve()).as_posix()
    except ValueError:
        return ""


def _usable_source_image(image: str | Path) -> str:
    """A Setup photo path. The project folder is not a photo.

    An empty path used to resolve to the workspace root and get saved as the
    source image. Re-runs then sent that folder, so a new girl's photo never
    landed and the preview failed.
    """
    text = str(image).strip()
    if not text or text.startswith(("http://", "https://")):
        return text
    path = Path(text)
    if not path.is_absolute():
        path = ROOT / path
    try:
        resolved = path.resolve()
    except OSError:
        return ""
    if resolved == ROOT.resolve() or resolved.is_dir():
        return ""
    return text


def draft_path(work: Path) -> Path:
    return work / "draft.json"


def source_image_path(work: Path) -> Path:
    return work / "source-image.png"


def save_flow_draft(
    *,
    image: str | Path,
    background_motion_prompt: str,
    foreground_motion_prompt: str,
    dress_prompt: str,
    card_id: str,
    card_label: str,
    model: str,
    resolution: str,
    image_field: str,
    endpoint: str,
    video_field: str,
    enhance_dress_prompt: bool,
    tracker: str,
    write_webm: bool,
    dress_reference_image: str = "",
    source_mode: str | None = None,
    source_prompt: str | None = None,
    face_image: str | None = None,
    bikini_image: str | None = None,
    base_image: str | None = None,
    mesh_tune: dict | None = None,
    ai_provider: str = "xai",
    source_image_model: str = "grok-imagine",
    background_video_model: str = "grok-imagine",
    dress_video_model: str = "grok-imagine",
    compress_preset: str = "mobile",
    model_id: str = "",
    theme: str = "",
    picture_prompt: str | None = None,
    picture_prompts: list[str] | None = None,
    picture_variation_count: int | None = None,
    picture_compare_mode: str | None = None,
    picture_models: list[str] | None = None,
    overlap_prompt: str | None = None,
    overlap_prompt_enabled: bool | None = None,
) -> dict:
    work = work_dir(card_id)
    existing = read_flow_draft(card_id) or {}
    saved_theme = (theme or "").strip() or str(existing.get("theme") or "").strip()

    # Step runs re-save without Setup fields — keep what the operator picked.
    def setup_field(value: str | None, key: str, default: str = "") -> str:
        return value if value is not None else str(existing.get(key) or default)

    def saved_picture_prompts() -> list[str]:
        if picture_prompts:
            return [str(item or "").strip() for item in picture_prompts][:PICTURE_CHOICE_COUNT]
        existing_list = existing.get("picture_prompts")
        if isinstance(existing_list, list):
            return [str(item or "").strip() for item in existing_list][:PICTURE_CHOICE_COUNT]
        return []

    def saved_picture_models() -> list[str]:
        if picture_models is not None:
            return [str(item or "").strip() for item in picture_models][:PICTURE_CHOICE_COUNT]
        existing_list = existing.get("picture_models")
        if isinstance(existing_list, list):
            return [str(item or "").strip() for item in existing_list][:PICTURE_CHOICE_COUNT]
        return []

    def saved_picture_compare_mode() -> str:
        raw = (
            picture_compare_mode
            if picture_compare_mode is not None
            else existing.get("picture_compare_mode")
        )
        return "models" if str(raw or "").strip() == "models" else "prompts"

    girl_id = model_id.strip() or str(existing.get("model_id") or "").strip()
    source_image = _usable_source_image(image)
    if not source_image:
        source_image = main_picture_workspace_path(girl_id)
    face_saved = setup_field(face_image, "face_image")
    if not str(face_saved).strip():
        face_saved = main_picture_workspace_path(girl_id) or face_saved

    draft = {
        "image": source_image,
        "theme": saved_theme,
        "picture_prompt": setup_field(picture_prompt, "picture_prompt"),
        "picture_prompts": saved_picture_prompts(),
        "picture_variation_count": clamp_picture_variation_count(
            picture_variation_count
            if picture_variation_count is not None
            else existing.get("picture_variation_count")
        ),
        "picture_compare_mode": saved_picture_compare_mode(),
        "picture_models": saved_picture_models(),
        "overlap_prompt": setup_field(overlap_prompt, "overlap_prompt"),
        "overlap_prompt_enabled": (
            bool(overlap_prompt_enabled)
            if overlap_prompt_enabled is not None
            else bool(existing.get("overlap_prompt_enabled"))
        ),
        "background_motion_prompt": background_motion_prompt,
        "foreground_motion_prompt": foreground_motion_prompt,
        "dress_prompt": dress_prompt,
        "dress_reference_image": dress_reference_image,
        "card_id": card_id,
        "card_label": card_label,
        "model_id": model_id.strip(),
        "model": model,
        "resolution": resolution,
        "image_field": image_field,
        "endpoint": endpoint,
        "video_field": video_field,
        "enhance_dress_prompt": enhance_dress_prompt,
        "tracker": tracker,
        "write_webm": write_webm,
        "compress_preset": normalize_compress_preset(compress_preset),
        "source_mode": setup_field(source_mode, "source_mode", "upload"),
        "source_prompt": setup_field(source_prompt, "source_prompt"),
        "face_image": face_saved,
        "bikini_image": setup_field(bikini_image, "bikini_image"),
        "base_image": setup_field(base_image, "base_image"),
        "mesh_tune": mesh_tune_from_dict(mesh_tune).model_dump(),
        "ai_provider": normalize_provider(ai_provider),
        "source_image_model": normalize_source_image_model(
            source_image_model,
            provider=ai_provider,
        ),
        "background_video_model": normalize_background_video_model(background_video_model),
        "dress_video_model": normalize_dress_video_model(dress_video_model),
        "updated_at": time.time(),
    }
    draft_path(work).write_text(json.dumps(draft, indent=2) + "\n", encoding="utf-8")
    _sync_card_theme_id(card_id, saved_theme)
    return draft


def _sync_card_theme_id(card_id: str, theme_label: str) -> None:
    """Persist catalog theme_id onto the cards table when the card exists."""
    import backend.db.engine as db_engine
    from backend.cards_store import set_card_theme_id
    from backend.themes_store import resolve_theme_id_standalone

    card_dir = CARDS_DIR / card_id
    if not card_dir.is_dir():
        return
    theme_id = resolve_theme_id_standalone(theme_label) if theme_label else None
    if theme_label and theme_id is None:
        # A free-text draft theme ("warm beach") must not clear the catalog theme.
        return
    db_engine.get_engine()
    assert db_engine.SessionLocal is not None
    session = db_engine.SessionLocal()
    try:
        set_card_theme_id(session, ROOT, CARDS_DIR, MESH_DIR, card_id, theme_id)
        session.commit()
    except HTTPException:
        session.rollback()
        # Card may not be in catalog yet during early flow steps.
    except Exception:
        session.rollback()
        raise
    finally:
        session.close()

def patch_flow_draft_model(card_id: str, model_id: str) -> None:
    """Sync an existing flow draft's model_id after a card is re-assigned.

    No-op when the card has no video-flow work dir / draft."""
    draft_file = WORK_DIR / card_id / "draft.json"
    if not draft_file.exists():
        return
    try:
        data = json.loads(draft_file.read_text(encoding="utf-8"))
    except Exception:
        return
    if not isinstance(data, dict):
        return
    data["model_id"] = model_id.strip()
    data["updated_at"] = time.time()
    draft_file.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")


def patch_flow_draft_source(
    card_id: str,
    *,
    image: str | Path,
    source_mode: str,
    source_prompt: str = "",
    face_image: str = "",
    base_image: str = "",
) -> dict:
    work = work_dir(card_id)
    existing = read_flow_draft(card_id) or {}
    new_image = str(image)
    image_changed = new_image != str(existing.get("image", ""))
    draft = {
        **existing,
        "image": new_image,
        "source_mode": source_mode,
        "source_prompt": source_prompt,
        "face_image": face_image,
        "base_image": base_image,
        "card_id": card_id,
        "updated_at": time.time(),
    }
    draft_path(work).write_text(json.dumps(draft, indent=2) + "\n", encoding="utf-8")
    if image_changed:
        invalidate_after_source_image_change(card_id)
    return draft


def _resolve_image_path(image: str | Path) -> Path:
    path = Path(str(image))
    if not path.is_absolute():
        path = ROOT / path
    return path


def _reference_inputs_newer_than(work: Path, image: str | Path, built_at: float) -> bool:
    draft = read_flow_draft(work.name) or {}
    inputs = [_resolve_image_path(image)] + [
        ref
        for ref in (
            _optional_draft_image(draft, "face_image", "Face reference"),
            _optional_draft_image(draft, "bikini_image", "Bikini model"),
        )
        if ref is not None
    ]
    return any(path.is_file() and path.stat().st_mtime > built_at for path in inputs)


def _dress_reference_record(work: Path) -> Path:
    return work / "dress-reference.txt"


def dress_reference_changed(work: Path, reference: str) -> bool:
    """True when the outfit image differs from the one the current outfit clip was made with."""
    record = _dress_reference_record(work)
    if record.is_file():
        return record.read_text(encoding="utf-8").strip() != (reference or "").strip()
    # Clips made before the record existed: an outfit image newer than the clip is a new pick.
    clip = _paths(work)["foreground_dressed"]
    ref = Path(reference.strip()) if reference and reference.strip() else None
    if ref is None or not clip.is_file():
        return False
    if not ref.is_absolute():
        ref = ROOT / ref
    try:
        return ref.stat().st_mtime > clip.stat().st_mtime
    except OSError:
        return False


def _source_image_newer_than_background(
    work: Path,
    paths: dict[str, Path],
    image: str | Path,
) -> bool:
    background = paths["background_raw"]
    if not output_video_ready(background):
        return False
    return _reference_inputs_newer_than(work, image, background.stat().st_mtime)


def _picture_inputs_are_stale(work: Path, paths: dict[str, Path], image: str | Path) -> bool:
    """True when the approved still is missing or older than Setup inputs."""
    picture = paths["picture"]
    if not picture.is_file() or picture.stat().st_size <= 0:
        return True
    return _reference_inputs_newer_than(work, image, picture.stat().st_mtime)


def _clear_background_clip(paths: dict[str, Path]) -> None:
    path = paths["background_raw"]
    path.unlink(missing_ok=True)
    request_id_sidecar(path).unlink(missing_ok=True)
    compat = paths["background_raw"].with_name("background-raw-grok-compatible.mp4")
    compat.unlink(missing_ok=True)
    request_id_sidecar(compat).unlink(missing_ok=True)


def invalidate_after_source_image_change(card_id: str) -> dict:
    work = work_dir(card_id)
    state = read_state(work)
    paths = _paths(work)
    has_picture = paths["picture"].is_file() or "picture" in state.get("approved", [])
    has_background = output_video_ready(paths["background_raw"]) or "background" in state.get(
        "approved", []
    )
    if not has_picture and not has_background:
        return flow_state(card_id)
    print("Source image changed — clearing the picture and downstream steps.")
    return reject_flow_step(card_id, "picture")


def _draft_path_value(value: str | Path) -> str:
    if not value:
        return ""
    path = Path(value)
    if not path.is_absolute():
        return str(value)
    try:
        return path.resolve().relative_to(ROOT).as_posix()
    except ValueError:
        return str(path)


def run_generate_source_image(
    *,
    card_id: str,
    mode: Literal["prompt", "face_swap"],
    prompt: str = "",
    face_image: str | Path = "",
    base_image: str | Path = "",
    aspect_ratio: str = "9:16",
    provider: str = "xai",
    image_model: str = "grok-imagine",
) -> dict:
    work = work_dir(card_id)
    out = source_image_path(work)
    out.unlink(missing_ok=True)
    text = prompt.strip() or DEFAULT_PORTRAIT_PROMPT
    ai_provider = normalize_provider(provider)
    source_image_model = normalize_source_image_model(image_model, provider=provider)
    if mode == "prompt":
        generate_portrait_image(
            provider=ai_provider,
            image_model=source_image_model,
            prompt=text,
            out=out,
            face_image=face_image or None,
            aspect_ratio=aspect_ratio,
            lock_position=True,
        )
        patched = patch_flow_draft_source(
            card_id,
            image=out.relative_to(ROOT).as_posix(),
            source_mode="prompt",
            source_prompt=text,
            face_image=_draft_path_value(face_image) if face_image else "",
            base_image="",
        )
    elif mode == "face_swap":
        if not base_image or not face_image:
            raise RuntimeError("Face swap requires base_image and face_image.")
        swap_face_on_image(
            provider=ai_provider,
            image_model=source_image_model,
            base_image=base_image,
            face_image=face_image,
            out=out,
            prompt=None if is_stock_portrait_prompt(prompt) else prompt.strip(),
            aspect_ratio=aspect_ratio,
        )
        patched = patch_flow_draft_source(
            card_id,
            image=out.relative_to(ROOT).as_posix(),
            source_mode="face_swap",
            source_prompt="" if is_stock_portrait_prompt(prompt) else prompt.strip(),
            face_image=_draft_path_value(face_image),
            base_image=_draft_path_value(base_image),
        )
    else:  # pragma: no cover
        raise RuntimeError(f"Unknown source image mode: {mode}")
    invalidate_after_source_image_change(card_id)
    print(f"Source image written: {out.name}")
    return patched


def _face_swap_photo_scratch_layer(
    layer_path: Path,
    face_path: Path,
    *,
    provider: str,
    image_model: str,
) -> None:
    """Required face swap: swap the Setup face reference onto a generated layer, in place.

    When a face reference is set in Setup, the swap must succeed — a soft identity
    hint is not enough. Disable with PHOTO_SCRATCH_FACE_LOCK=0 (ops escape hatch).
    """
    if os.environ.get("PHOTO_SCRATCH_FACE_LOCK", "1").strip().lower() in ("0", "false", "no"):
        return
    tmp_out = layer_path.with_name(f"{layer_path.stem}_faceswap.png")
    try:
        print(f"Face swap: swapping Setup face onto {layer_path.name} …")
        lock_setup_face(
            base_image=layer_path,
            face_image=face_path,
            out=tmp_out,
            provider=normalize_provider(provider),
            image_model=normalize_source_image_model(image_model, provider=provider),
            aspect_ratio="9:16",
        )
        if not tmp_out.is_file():
            raise RuntimeError("face swap wrote no image")
        from PIL import Image

        rgb = Image.open(tmp_out).convert("RGB")
        if layer_path.suffix.lower() == ".png":
            rgb.save(layer_path, format="PNG", optimize=True)
        else:
            rgb.save(layer_path, format="JPEG", quality=95, optimize=True)
        print(f"Face swap applied: {layer_path.name}")
    except Exception as exc:
        raise RuntimeError(
            f"Face swap failed for {layer_path.name}: {exc}. "
            "Fix the face reference photo or clear it in Setup."
        ) from exc
    finally:
        tmp_out.unlink(missing_ok=True)


def _resolve_photo_scratch_media(src: str) -> Path:
    """Map a public URL like /photo-scratch/<set>/... to a filesystem path.

    Stored slot URLs carry a ``?v=`` cache-bust. That suffix is not part of the filename.
    """
    from urllib.parse import unquote

    from backend.cards import strip_media_query

    trimmed = unquote(strip_media_query(src)).lstrip("/")
    if trimmed.startswith("public/"):
        trimmed = trimmed.removeprefix("public/")
    path = ROOT / "public" / trimmed
    if not path.is_file():
        raise RuntimeError(f"Photo-scratch media not found: {src}")
    return path


def _run_step1_style_edit(label: str, xai_model: str, run) -> None:
    """Step-1 still edits: Seedream on WaveSpeed first (follows refs, lighter moderation),
    then x.ai. Klein, when that is the selected source model, is the only route.
    Raises with a Setup hint when every route fails."""
    if uses_flux_klein(xai_model):
        print(f"Step 1 {label} via FLUX 3 Image Klein ...")
        # Not x.ai, so the bikini photo stays attached instead of caption-only.
        run("bfl", xai_model)
        return
    routes: list[tuple[str, str]] = []
    seedream = normalize_source_image_model(STEP1_STYLE_MODEL)
    if os.environ.get("WAVESPEED_API_KEY") and seedream == STEP1_STYLE_MODEL:
        routes.append(("wavespeed", seedream))
    if xai_key_available():
        routes.append(("xai", xai_model))
    if not routes:
        raise RuntimeError(f"Step 1 {label} needs WAVESPEED_API_KEY or XAI_API_KEY.")
    errors: list[str] = []
    for provider, model in routes:
        print(f"Step 1 {label} via {provider} ({model}) ...")
        try:
            run(provider, model)
            return
        except RuntimeError as exc:
            print(f"Step 1 {label} via {provider} failed: {exc}")
            errors.append(f"{provider}: {exc}")
    raise RuntimeError(
        f"Step 1 {label} failed ({'; '.join(errors)}). Try a different photo in Setup, "
        "or clear it to animate the source as-is."
    )


def _optional_draft_image(draft: dict, key: str, label: str) -> Path | None:
    """Local workspace file from a Setup draft field; URLs and missing files are skipped."""
    raw = str(draft.get(key) or "").strip()
    if not raw or raw.startswith(("http://", "https://")):
        return None
    candidate = Path(raw)
    if not candidate.is_absolute():
        candidate = ROOT / candidate
    if candidate.is_file():
        return candidate
    print(f"{label} not found, skipping: {raw}")
    return None


def _caption_clothes_ref(ref: str, cache: dict[str, str]) -> str:
    """Caption a slot's clothes reference via Grok vision; "" when unavailable or failed."""
    ref = ref.strip()
    if not ref:
        return ""
    if ref in cache:
        return cache[ref]
    caption = ""
    if not xai_key_available():
        print("Clothes reference ignored — XAI_API_KEY not set (needed to caption it).")
    else:
        image: str | Path | None = None
        if ref.startswith(("http://", "https://")):
            image = ref
        else:
            candidate = Path(ref)
            if not candidate.is_absolute():
                candidate = ROOT / candidate
            if candidate.is_file():
                image = candidate
            else:
                try:
                    image = _resolve_photo_scratch_media(ref)
                except RuntimeError:
                    print(f"Clothes reference not found, using random costume: {ref}")
        if image is not None:
            print(f"Captioning clothes reference: {ref}")
            caption = describe_outfit(image, api_key()) or ""
            if caption:
                print(f"Clothes reference caption:\n  {caption}\n")
            else:
                print("Clothes reference caption was empty — using random costume.")
    cache[ref] = caption
    return caption


def _photo_still_routes() -> list[tuple[str, str, str]]:
    """Grok and Seedream only. A missing key drops that one still, not a third model."""
    routes: list[tuple[str, str, str]] = []
    if xai_key_available():
        routes.append(("xai", "grok-imagine", "Grok"))
    if os.environ.get("WAVESPEED_API_KEY"):
        model = normalize_source_image_model("seedream-v5-lite")
        if model == "seedream-v5-lite":
            routes.append(("wavespeed", model, "Seedream"))
    if not routes:
        raise RuntimeError("Image generation needs XAI_API_KEY or WAVESPEED_API_KEY.")
    return routes


def _theme_uniform_path(clothes_ref: str | None, card_id: str) -> Path | None:
    """Local photo for @image4.

    A slot clothes reference wins, including a remote URL: that URL is captioned
    by the caller, not replaced by the dress-step file. The dress uniform is
    used only when this slot has no clothes reference of its own.
    """
    ref = str(clothes_ref or "").strip()
    if ref:
        return _local_image_path(ref)
    saved = read_flow_draft(card_id) or {}
    return _optional_draft_image(saved, "dress_reference_image", "Theme uniform")


def _local_image_path(src: str | Path | None) -> Path | None:
    """Workspace file for an uploaded photo. URLs and missing files are skipped."""
    if src is None:
        return None
    if isinstance(src, Path):
        return src if src.is_file() else None
    text = str(src).strip()
    if not text or text.startswith(("http://", "https://")):
        return None
    candidate = Path(text)
    if not candidate.is_absolute():
        candidate = ROOT / candidate
    if candidate.is_file():
        return candidate
    try:
        return _resolve_photo_scratch_media(text)
    except RuntimeError:
        return None


def _render_photo_choices(
    *,
    set_id: str,
    slot_id: str,
    layer_type: str,
    pending_dir: Path,
    prompt: str,
    named_images: list[Path] | None,
    text_only: bool,
    source_image: Path | None,
    background_image: Path | None,
    bikini_image: Path | None,
    face_path: Path | None,
) -> list[dict[str, str]]:
    """Write one still per available generator. Returns the choice records."""
    from backend.cards import public_url

    choices: list[dict[str, str]] = []
    errors: list[str] = []
    for provider, model, label in _photo_still_routes():
        slug = "seedream" if "seedream" in model else "grok"
        filename = f"{slot_id}_{layer_type}_{slug}.jpg"
        out = pending_dir / filename
        out.unlink(missing_ok=True)
        print(f"Photo-scratch {layer_type} {slot_id} via {label}")
        try:
            if named_images:
                edit_photo_scratch_layer(
                    provider=provider,
                    image_model=model,
                    prompt=prompt,
                    out=out,
                    source_image=named_images[0],
                    images=named_images,
                    aspect_ratio="9:16",
                )
            elif text_only:
                generate_portrait_image(
                    provider=provider,
                    image_model=model,
                    prompt=prompt,
                    out=out,
                    aspect_ratio="9:16",
                )
            else:
                if source_image is None:
                    raise RuntimeError("Source image is missing.")
                edit_photo_scratch_layer(
                    provider=provider,
                    image_model=model,
                    prompt=prompt,
                    out=out,
                    source_image=source_image,
                    background_image=background_image,
                    face_image=face_path,
                    bikini_image=bikini_image,
                    aspect_ratio="9:16",
                )
            if face_path is not None and layer_type != "background":
                _face_swap_photo_scratch_layer(
                    out,
                    face_path,
                    provider=provider,
                    image_model=model,
                )
            choices.append(
                {
                    "model": model,
                    "label": label,
                    "src": public_url(f"photo-scratch/{set_id}/pending/{filename}"),
                }
            )
            print(f"Photo-scratch {layer_type} written: {out.name}")
        except Exception as exc:
            print(f"Photo-scratch {layer_type} {slot_id} via {label} failed: {exc}")
            errors.append(f"{label}: {exc}")
            out.unlink(missing_ok=True)
    if not choices:
        raise RuntimeError("; ".join(errors) or f"No {layer_type} image was generated.")
    return choices


def _photo_set_model_id(set_id: str) -> str:
    import backend.db.engine as db_engine
    from backend.db.models import PhotoSet

    db_engine.get_engine()
    assert db_engine.SessionLocal is not None
    with db_engine.SessionLocal() as session:
        row = session.get(PhotoSet, set_id)
        return (row.model_id or "") if row is not None else ""


def run_generate_photo_scratch_layer(
    *,
    set_id: str,
    layer_type: str = "background",
    theme: str = "",
    count: int = 10,
    provider: str = "xai",
    image_model: str = "grok-imagine",
    source_image: str = "",
    slot_id: str = "",
    prompt: str = "",
    fill_empty_only: bool = True,
    variations: list[dict[str, str]] | None = None,
    approve: bool = True,
) -> dict:
    """Generate still images for one photo-scratch layer type.

    If slot_id is set, only that one slot is generated (one-by-one AI).
    Otherwise generates up to `count` slots (1..10).
    When fill_empty_only is True, only slots missing approved and pending for
    the layer are filled (top-up after deletes).
    `variations` is the operator's review: pose, scene, and placement per slot.
    Empty fields keep the shuffled default.
    """
    from backend.cards import (
        PHOTO_SCRATCH_LAYER_NAMES,
        PHOTO_SCRATCH_PENDING_FIELDS,
        PHOTO_SCRATCH_SLOT_COUNT,
        list_photo_scratch_slots,
        set_photo_scratch_pending_choices,
        slot_layer_prompt,
    )
    from backend.services.image_refs import (
        SLOT_NAMES,
        bind_prompt_images,
        drop_unbound_image_tokens,
        image_slots,
    )

    if layer_type not in PHOTO_SCRATCH_LAYER_NAMES:
        raise RuntimeError(f"Unknown photo-scratch layer: {layer_type}")

    import backend.db.engine as db_engine
    from backend.photo_scratch_store import ensure_photo_set_for_workshop

    db_engine.get_engine()
    assert db_engine.SessionLocal is not None
    with db_engine.SessionLocal() as session:
        try:
            ensure_photo_set_for_workshop(session, ROOT, set_id)
            session.commit()
        except Exception:
            session.rollback()
            raise

    ai_provider = normalize_provider(provider)
    source_image_model = normalize_source_image_model(image_model, provider=provider)

    from backend.cards import _photo_scratch_dir

    workshop = _photo_scratch_dir(PHOTO_SETS_DIR, set_id)
    pending_dir = workshop / "pending"
    pending_dir.mkdir(parents=True, exist_ok=True)

    theme_str = theme.strip()

    slots = list_photo_scratch_slots(PHOTO_SETS_DIR, set_id, theme_str)
    target_slot = (slot_id or "").strip()
    if target_slot:
        slots_to_run = [s for s in slots if s.id == target_slot]
        if not slots_to_run:
            raise RuntimeError(f"Slot not found: {target_slot}")
    elif fill_empty_only:
        approved_field, pending_field = PHOTO_SCRATCH_PENDING_FIELDS[layer_type]
        empty = [
            s
            for s in slots
            if not getattr(s, approved_field, None) and not getattr(s, pending_field, None)
        ]
        if layer_type == "bikini":
            empty = [s for s in empty if s.background]
        elif layer_type == "clothes":
            empty = [s for s in empty if s.bikini]
        if not empty:
            if layer_type == "clothes":
                raise RuntimeError(
                    "No empty top slots with an approved bikini — "
                    "approve bikinis first, or delete tops to refill."
                )
            if layer_type == "bikini":
                raise RuntimeError(
                    "No empty bikini slots with an approved background — "
                    "approve backgrounds first, or delete bikinis to refill."
                )
            raise RuntimeError(
                f"No empty {layer_type} slots to fill — delete some first."
            )
        slots_to_run = empty[: min(count, PHOTO_SCRATCH_SLOT_COUNT)]
    else:
        slots_to_run = slots[: min(count, PHOTO_SCRATCH_SLOT_COUNT)]
        if layer_type == "clothes":
            # Never invent tops without bikini (even on regenerate-all).
            slots_to_run = [s for s in slots_to_run if s.bikini]
            if not slots_to_run:
                raise RuntimeError(
                    "Approve at least one bikini first so top/clothes match the same girl and pose."
                )
        elif layer_type == "bikini":
            slots_to_run = [s for s in slots_to_run if s.background]
            if not slots_to_run:
                raise RuntimeError(
                    "Approve backgrounds first, then generate bikinis."
                )

    written: list[str] = []
    failures: list[str] = []

    girl_path: Path | None = None
    face_path: Path | None = None
    bikini_path: Path | None = None
    if layer_type in ("bikini", "clothes"):
        # A Video Flow draft with the same id (sets made by Video Flow) only
        # supplies optional Setup references; the model comes from the set.
        draft = read_flow_draft(set_id) or {}
        model_id = _photo_set_model_id(set_id) or str(draft.get("model_id") or "")
        raw_source = (source_image or "").strip()
        if not raw_source:
            raw_source = str(draft.get("image") or "").strip()
        if not raw_source:
            raw_source = main_picture_workspace_path(model_id)
        if not raw_source:
            raise RuntimeError(
                "Bikini/clothes generation needs the Flow source image. "
                "Set it in Setup, or upload the model's main picture."
            )
        if raw_source.startswith(("http://", "https://")):
            raise RuntimeError("Source image must be a local workspace path, not a URL.")
        girl_path = Path(raw_source)
        if not girl_path.is_absolute():
            girl_path = ROOT / girl_path
        if not girl_path.is_file():
            raise RuntimeError(f"Source image not found: {raw_source}")
        # Optional Setup face reference — pins her identity across regenerations.
        # A blank face falls back to the model's main picture.
        face_path = _optional_draft_image(draft, "face_image", "Face reference")
        if face_path is None:
            face_path = model_main_picture_file(model_id)
        if layer_type == "bikini":
            bikini_path = _optional_draft_image(draft, "bikini_image", "Bikini model")

    if layer_type == "clothes":
        if target_slot:
            slot0 = slots_to_run[0]
            if not slot0.bikini:
                raise RuntimeError(
                    f"Approve bikini for {target_slot} first so the top matches that pose."
                )
        elif not any(s.bikini for s in slots):
            raise RuntimeError(
                "Approve at least one bikini first so top/clothes match the same girl and pose."
            )

    clothes_captions: dict[str, str] = {}
    # Shuffled first, then replaced by whatever the operator confirmed in the review.
    overrides: dict[str, PhotoScratchVariation] = {}
    for item in variations or []:
        slot_key = str(item.get("slot_id") or "").strip()
        if not slot_key:
            continue
        overrides[slot_key] = PhotoScratchVariation(
            pose=str(item.get("pose") or ""),
            scene=str(item.get("scene") or ""),
            placement=str(item.get("placement") or ""),
        )
    variation_plan = apply_photo_scratch_variation_overrides(
        assign_photo_scratch_variations([slot.id for slot in slots_to_run]),
        overrides,
    )
    print(
        f"Photo-scratch {layer_type}: Grok and Seedream"
        f" (requested {ai_provider}/{source_image_model} is not used)"
    )
    choice_counts: dict[str, int] = {}
    total = len(slots_to_run)
    for index, slot in enumerate(slots_to_run, start=1):
        print(f"Photo-scratch {layer_type} {index}/{total} starting {slot.id}")
        variation = variation_plan[slot.id]
        pose_hint = variation.pose
        scene_hint = variation.scene
        placement_hint = variation.placement
        # Prefer per-slot, per-layer stored prompt; fall back to request-time override.
        custom = slot_layer_prompt(slot, layer_type) or (prompt or "").strip()
        try:
            named_images: list[Path] | None = None
            text_only = False
            edit_source: Path | None = girl_path
            edit_background: Path | None = None
            edit_bikini: Path | None = None
            final_prompt = ""
            if image_slots(custom):
                bikini_still = bikini_path
                if layer_type == "clothes":
                    if not slot.bikini:
                        print(f"Photo-scratch clothes: skip {slot.id} (need bikini)")
                        continue
                    bikini_still = _resolve_photo_scratch_media(slot.bikini)
                final_prompt = custom
                if layer_type == "bikini" and pose_hint and pose_hint.lower() not in final_prompt.lower():
                    final_prompt = (
                        f"{final_prompt} Pose and framing for this card: {pose_hint}. "
                        f"{photo_scratch_placement_clause(placement_hint)}"
                    )
                uniform = _theme_uniform_path(slot.clothes_ref, set_id)
                if layer_type == "clothes" and uniform is not None:
                    # A tagged top prompt still has to see the uniform. Naming it
                    # @image4 attaches the file; the caption path below is only
                    # for a reference that is not a local image.
                    final_prompt = with_uploaded_image_tokens(
                        final_prompt,
                        has_main=bool(re.search(r"@image1\b", final_prompt, re.IGNORECASE)),
                        has_bikini=bool(re.search(r"@image2\b", final_prompt, re.IGNORECASE)),
                        has_picked=bool(re.search(r"@image3\b", final_prompt, re.IGNORECASE)),
                        has_uniform=True,
                    )
                    print(f"Photo-scratch top {slot.id}: theme uniform @image4 ({uniform.name})")
                elif layer_type == "clothes" and (slot.clothes_ref or "").strip():
                    outfit = _caption_clothes_ref(slot.clothes_ref or "", clothes_captions)
                    if outfit:
                        final_prompt = (
                            f"{final_prompt} CRITICAL — the outfit must match the clothes reference "
                            f"exactly: {outfit}"
                        )
                        final_prompt = re.sub(r"@image4\b", "", final_prompt, flags=re.IGNORECASE)
                        final_prompt = re.sub(r"[ \t]{2,}", " ", final_prompt).strip()
                picked = work_dir(set_id) / "picture.png"
                available = {
                    1: girl_path if layer_type != "background" else _local_image_path(source_image),
                    2: bikini_still,
                    3: picked if _image_file_ready(picked) else None,
                    4: uniform,
                }
                # @image2 and @image3 are absent until that photo exists. Drop
                # the name and keep generating, same as Create picture.
                trimmed, dropped = drop_unbound_image_tokens(final_prompt, available)
                for number in dropped:
                    name = SLOT_NAMES.get(number, f"@image{number}")
                    print(
                        f"Photo-scratch {layer_type} {slot.id} names @image{number}, "
                        f"but there is no {name} yet — continuing without it."
                    )
                if image_slots(trimmed):
                    final_prompt = trimmed
                    _, named_images = bind_prompt_images(final_prompt, available)
                else:
                    custom = trimmed
            if named_images is not None:
                pass
            elif layer_type == "bikini":
                assert girl_path is not None
                bg_path = (
                    _resolve_photo_scratch_media(slot.background) if slot.background else None
                )
                with_bg = bg_path is not None
                with_face = face_path is not None
                with_bikini = bikini_path is not None
                bikini_caption = (
                    _caption_clothes_ref(str(bikini_path), clothes_captions) if with_bikini else ""
                )
                bikini_clause = (
                    photo_scratch_bikini_ref_clause(3 if with_bg else 2, bikini_caption)
                    if with_bikini
                    else ""
                )
                if with_bg and (not custom or photo_scratch_custom_locks_source_pose(custom)):
                    final_prompt = photo_scratch_bikini_prompt(
                        theme_str,
                        pose_hint,
                        with_background=True,
                        with_face=with_face,
                        with_bikini=with_bikini,
                        bikini_caption=bikini_caption,
                        placement=placement_hint,
                    )
                elif with_bg:
                    patched = photo_scratch_prompt_with_background(
                        custom,
                        has_background=True,
                        pose=pose_hint,
                        placement=placement_hint,
                    )
                    if patched and bikini_clause:
                        patched = f"{patched} {bikini_clause}"
                    if patched and with_face:
                        patched = f"{patched} {photo_scratch_face_ref_clause()}"
                    final_prompt = patched or photo_scratch_bikini_prompt(
                        theme_str,
                        pose_hint,
                        with_background=True,
                        with_face=with_face,
                        with_bikini=with_bikini,
                        bikini_caption=bikini_caption,
                        placement=placement_hint,
                    )
                elif custom and (
                    "reference 1" in custom.lower()
                    or "second reference" in custom.lower()
                    or "environment" in custom.lower()
                ):
                    final_prompt = photo_scratch_bikini_prompt(
                        theme_str,
                        pose_hint,
                        with_background=False,
                        with_face=with_face,
                        with_bikini=with_bikini,
                        bikini_caption=bikini_caption,
                        placement=placement_hint,
                    )
                elif custom and not photo_scratch_custom_locks_source_pose(custom):
                    final_prompt = (
                        f"{custom} Pose and framing for this card: {pose_hint}. "
                        f"{photo_scratch_placement_clause(placement_hint)}"
                    )
                    if bikini_clause:
                        final_prompt = f"{final_prompt} {bikini_clause}"
                    if with_face:
                        final_prompt = f"{final_prompt} {photo_scratch_face_ref_clause()}"
                else:
                    final_prompt = photo_scratch_bikini_prompt(
                        theme_str,
                        pose_hint,
                        with_background=False,
                        with_face=with_face,
                        with_bikini=with_bikini,
                        bikini_caption=bikini_caption,
                        placement=placement_hint,
                    )
                if with_bg or with_face or with_bikini:
                    refs = "environment+woman" if with_bg else "woman"
                    if with_bikini:
                        refs += "+bikini"
                    if with_face:
                        refs += "+face"
                    print(
                        f"Photo-scratch bikini {slot.id}: {refs} composite, "
                        f"pose={pose_hint[:48]}… placement={placement_hint[:48]}…"
                    )
                edit_source = girl_path
                edit_background = bg_path
                edit_bikini = bikini_path
            elif layer_type == "clothes":
                if not slot.bikini:
                    print(f"Photo-scratch clothes: skip {slot.id} (need bikini)")
                    continue
                # Bikini already has pose+scene; lock them for scratch alignment.
                edit_src = _resolve_photo_scratch_media(slot.bikini)
                outfit = _caption_clothes_ref(slot.clothes_ref or "", clothes_captions)
                if outfit and custom:
                    final_prompt = (
                        f"{custom} CRITICAL — the outfit must match the clothes reference "
                        f"exactly: {outfit}"
                    )
                elif outfit:
                    final_prompt = photo_scratch_clothes_prompt(theme_str, outfit=outfit)
                elif custom:
                    final_prompt = f"{custom} Outfit accent: {scene_hint}."
                else:
                    final_prompt = photo_scratch_clothes_prompt(theme_str, scene_hint)
                print(
                    f"Photo-scratch top {slot.id}: "
                    f"{'clothes reference' if outfit else 'random themed costume'}"
                )
                edit_source = edit_src
            else:  # background — empty scene plate only
                base = (
                    photo_scratch_background_prompt_locked(custom)
                    if custom
                    else photo_scratch_background_prompt(theme_str)
                )
                final_prompt = f"{base}, {scene_hint}"
                text_only = True

            choices = _render_photo_choices(
                set_id=set_id,
                slot_id=slot.id,
                layer_type=layer_type,
                pending_dir=pending_dir,
                prompt=final_prompt,
                named_images=named_images,
                text_only=text_only,
                source_image=edit_source,
                background_image=edit_background,
                bikini_image=edit_bikini,
                face_path=None if text_only else face_path,
            )
            set_photo_scratch_pending_choices(
                PHOTO_SETS_DIR, set_id, slot.id, layer_type, choices, theme_str
            )
            choice_counts[slot.id] = len(choices)
            written.append(slot.id)
        except Exception as exc:
            print(f"Photo-scratch {layer_type} {slot.id} failed: {exc}")
            failures.append(f"{slot.id}: {exc}")
            if target_slot:
                raise

    if not written:
        detail = f"No {layer_type} images were generated."
        if layer_type == "clothes":
            detail += " For tops, approve the bikini on that card first."
        if failures:
            detail += " " + "; ".join(failures)
        raise RuntimeError(detail)

    # One still can land on the tile immediately. Two stills stay pending so
    # the operator can pick Grok or Seedream.
    auto = bool(target_slot and approve and choice_counts.get(target_slot) == 1)
    if auto:
        from backend.cards import approve_photo_scratch_layer

        for sid in written:
            approve_photo_scratch_layer(
                PHOTO_SETS_DIR, set_id, sid, layer_type, theme_str, root=ROOT
            )

    return {
        "set_id": set_id,
        "layer": layer_type,
        "slot_id": target_slot or None,
        "generated": len(written),
        "slots": written,
        "auto_approved": auto,
    }


def run_generate_photo_scratch_backgrounds(
    *,
    set_id: str,
    theme: str = "",
    count: int = 10,
    provider: str = "xai",
    image_model: str = "grok-imagine",
) -> dict:
    """Thin wrapper — prefer run_generate_photo_scratch_layer."""
    return run_generate_photo_scratch_layer(
        set_id=set_id,
        layer_type="background",
        theme=theme,
        count=count,
        provider=provider,
        image_model=image_model,
    )


def read_flow_draft(card_id: str) -> dict | None:
    work = WORK_DIR / card_id
    path = draft_path(work)
    if not path.exists():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError:
        return None
    return data if isinstance(data, dict) else None


def flow_has_progress(work: Path) -> bool:
    if state_path(work).exists():
        return True
    if draft_path(work).exists():
        return True
    return any(work.glob("*.mp4"))


def flow_updated_at(work: Path) -> float:
    times = [path.stat().st_mtime for path in work.iterdir() if path.is_file()]
    return max(times) if times else 0.0


def list_flow_summary(card_id: str) -> dict:
    """Lightweight project row for the dropdown — no ffprobe / mesh JSON parsing."""
    work = WORK_DIR / card_id
    state = read_state(work)
    recover_stale_approvals(work, card_id, state, probe_videos=False)
    write_state(work, state)
    approved = list(state["approved"])
    steps = {}
    for step in STEP_ORDER:
        if not step_unlocked(state, step):
            status = "locked"
        elif step in approved:
            status = "approved"
        else:
            status = "ready"
        steps[step] = {
            "status": status,
            "label": STEP_LABELS[step],
            "artifacts": [],
        }
    return {
        "card_id": card_id,
        "approved": approved,
        "steps": steps,
        "complete": STEP_ORDER[-1] in approved,
        "mesh_compare": [],
        "compress_report": None,
        "recovered_approvals": False,
    }


def list_flows() -> list[dict]:
    if not WORK_DIR.exists():
        return []
    flows: list[dict] = []
    for work in WORK_DIR.iterdir():
        if not work.is_dir():
            continue
        card_id = work.name
        if not re.fullmatch(r"[a-z0-9_]+", card_id):
            continue
        if not flow_has_progress(work):
            continue
        # Dropdown only needs draft + coarse status; full probe happens on open.
        entry = list_flow_summary(card_id)
        draft = read_flow_draft(card_id)
        if draft:
            entry["draft"] = draft
        entry["updated_at"] = flow_updated_at(work)
        flows.append(entry)
    flows.sort(key=lambda item: float(item.get("updated_at") or 0), reverse=True)
    return flows


def _paths(work: Path) -> dict[str, Path]:
    return {
        "background_raw": work / "background-raw.mp4",
        "picture": work / "picture.png",
        "scenery_source": work / "scenery-source.png",
        "styled_source": work / "styled-source.png",
        "styled_bikini": work / "styled-bikini.png",
        "styled_face": work / "styled-face.png",
        "foreground_dressed": work / "foreground-dressed.mp4",
        "background_pre_boomerang": work / "background-pre-boomerang.mp4",
        "foreground_pre_boomerang": work / "foreground-pre-boomerang.mp4",
        "mesh_pre_boomerang": work / "mesh-pre-boomerang.json",
        "boomerang_report": work / "boomerang-report.json",
    }


def _ensure_background_clip(work: Path, paths: dict[str, Path] | None = None) -> Path:
    """Make sure the work-dir bikini clip exists, restoring it from a backup if needed."""
    paths = paths or _paths(work)
    raw = paths["background_raw"]
    if output_video_ready(raw):
        return raw
    backup = paths["background_pre_boomerang"]
    card_bg = CARDS_DIR / work.name / "background.mp4"
    if output_video_ready(backup):
        # The published card is the boomerang cut. Prefer the original edit.
        shutil.copy2(backup, raw)
        print(f"Restored background clip from pre-boomerang backup: {backup.name}")
    elif output_video_ready(card_bg):
        shutil.copy2(card_bg, raw)
        print(f"Restored background clip from published card: {card_bg}")
    else:
        raise RuntimeError("Background clip missing — run the bikini step first.")
    return raw


def read_boomerang_report(work: Path) -> dict | None:
    path = _paths(work)["boomerang_report"]
    if not path.exists():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError:
        return None
    return data if isinstance(data, dict) else None


def _boomerang_mesh_pairs(work: Path, card_id: str) -> list[tuple[Path, Path]]:
    """(live mesh, pre-boomerang backup) for the published mesh and each tracker candidate."""
    pairs = [(MESH_DIR / f"{card_id}.json", _paths(work)["mesh_pre_boomerang"])]
    for tracker in MESH_TRACKERS:
        pairs.append((mesh_candidate_path(work, tracker), work / f"mesh-{tracker}-pre-boomerang.json"))
    return pairs


def _boomerang_still_applied(work: Path) -> bool:
    """True while both work-dir clips are still the last boomerang output."""
    paths = _paths(work)
    report = read_boomerang_report(work)
    if not report:
        return False
    return all(
        paths[key].is_file() and paths[key].stat().st_size == report.get(bytes_key)
        for key, bytes_key in (
            ("background_raw", "background_bytes"),
            ("foreground_dressed", "foreground_bytes"),
        )
    )


def _clear_boomerang_backups(work: Path, card_id: str) -> None:
    paths = _paths(work)
    for key in ("background_pre_boomerang", "foreground_pre_boomerang", "boomerang_report"):
        paths[key].unlink(missing_ok=True)
    for _live, backup in _boomerang_mesh_pairs(work, card_id):
        backup.unlink(missing_ok=True)


def _invalidate_compress(work: Path, card_id: str) -> None:
    state = read_state(work)
    # Mesh/symbols were tracked on the old delivery clip; compress re-run must re-track.
    for step in downstream_steps("compress"):
        if step in state["approved"]:
            state["approved"].remove(step)
        clear_step_outputs(work, card_id, step)
        clear_step_timing(work, step)
    write_state(work, state)


def _boomerang_ready_clip(*candidates: Path | None) -> Path:
    for clip in candidates:
        if clip is not None and output_video_ready(clip):
            return clip
    raise RuntimeError("Background and dress clips are missing — approve Video edit first.")


def _card_label_or_draft(card_id: str, card_label: str) -> str:
    label = card_label.strip()
    if label:
        return label
    draft = read_flow_draft(card_id) or {}
    fallback = str(draft.get("card_label") or "").strip()
    return fallback or card_id


def _clip_matches_report(path: Path, expected: object) -> bool:
    return isinstance(expected, int) and path.is_file() and path.stat().st_size == expected


def _restore_boomerang_clip(live: Path, backup: Path, expected: object) -> None:
    """Copy a pre-boomerang original over a live clip that is still the boomerang cut.

    A missing work-dir file counts. After publish those clips are often deleted,
    and the published card video is the boomerang — dropping the backup would
    make the next dress run reload that cut as the bikini source. A live file
    that already differs from the boomerang cut is left alone.
    """
    if not backup.is_file():
        return
    if live.is_file() and not _clip_matches_report(live, expected):
        return
    shutil.copy2(backup, live)


def _restore_boomerang_clips_if_current(work: Path) -> None:
    """Put work-dir clips back when they are missing or still the boomerang cut."""
    report = read_boomerang_report(work)
    if not report or report.get("skipped"):
        return
    paths = _paths(work)
    _restore_boomerang_clip(
        paths["background_raw"],
        paths["background_pre_boomerang"],
        report.get("background_bytes"),
    )
    _restore_boomerang_clip(
        paths["foreground_dressed"],
        paths["foreground_pre_boomerang"],
        report.get("foreground_bytes"),
    )


def _skipped_boomerang_report() -> dict:
    return {
        "skipped": True,
        "seconds": 0,
        "mesh_cleared": False,
        "applied_at": int(time.time() * 1000),
    }


def _write_boomerang_report(work: Path, report: dict) -> None:
    _paths(work)["boomerang_report"].write_text(
        json.dumps(report, indent=2) + "\n",
        encoding="utf-8",
    )


def _require_boomerang_unlocked(card_id: str) -> tuple[Path, dict]:
    work = work_dir(card_id)
    state = read_state(work)
    if "dress" not in state["approved"] or not step_unlocked(state, "boomerang"):
        raise RuntimeError("Approve Video edit before the boomerang step.")
    return work, state


def _boomerang_cut_still_present(work: Path, card_id: str, report: dict) -> bool:
    """True when a work-dir or published clip is still the boomerang output."""
    if not report or report.get("skipped"):
        return False
    paths = _paths(work)
    candidates = (
        (paths["background_raw"], report.get("background_bytes")),
        (paths["foreground_dressed"], report.get("foreground_bytes")),
        (CARDS_DIR / card_id / "background.mp4", report.get("background_bytes")),
        (CARDS_DIR / card_id / "foreground.mp4", report.get("foreground_bytes")),
    )
    return any(_clip_matches_report(path, expected) for path, expected in candidates)


def _undo_boomerang_media(card_id: str, *, card_label: str) -> None:
    """Restore pre-boomerang clips. Republish and restore meshes when the card exists."""
    work = work_dir(card_id)
    state = read_state(work)
    paths = _paths(work)
    bg_pristine = paths["background_pre_boomerang"]
    fg_pristine = paths["foreground_pre_boomerang"]
    report = read_boomerang_report(work) or {}
    if not (output_video_ready(bg_pristine) and output_video_ready(fg_pristine)):
        if _boomerang_cut_still_present(work, card_id, report):
            raise RuntimeError(
                "Pre-boomerang clips are missing, so this boomerang cannot be undone."
            )
        # Stale report: the reversed cut is no longer on disk.
        _clear_boomerang_backups(work, card_id)
        return
    shutil.copy2(bg_pristine, paths["background_raw"])
    shutil.copy2(fg_pristine, paths["foreground_dressed"])
    card_done = "card" in state["approved"]
    if card_done:
        _publish_card(
            card_id=card_id,
            card_label=_card_label_or_draft(card_id, card_label),
            paths=paths,
        )
    pairs = _boomerang_mesh_pairs(work, card_id)
    canonical_live, canonical_backup = pairs[0]
    mesh_restored = canonical_backup.exists()
    if mesh_restored:
        for live, backup in pairs:
            if backup.exists():
                shutil.copy2(backup, live)
    _clear_boomerang_backups(work, card_id)
    if not mesh_restored and canonical_live.exists() and card_done:
        print("Mesh was generated on the boomerang clip — regenerate it.")
        reject_flow_step(card_id, "mesh")
    if card_done:
        _invalidate_compress(work, card_id)


def _drop_boomerang_approval_before_card(work: Path) -> None:
    state = read_state(work)
    if "card" in state["approved"] or "boomerang" not in state["approved"]:
        return
    state["approved"].remove("boomerang")
    write_state(work, state)


def apply_boomerang_step(
    card_id: str,
    *,
    card_label: str,
    seconds: float = BOOMERANG_DEFAULT_SECONDS,
) -> dict:
    """Play the first `seconds` forward, then the same frames reversed, on both clips.

    Runs after Video edit and before Create card. Re-running starts from the
    pre-boomerang copies. When the card is already published, the new clips are
    republished and compress + mesh are cleared so the new clip gets re-tracked.
    """
    work, state = _require_boomerang_unlocked(card_id)
    record_step_started(work, "boomerang")
    paths = _paths(work)
    card_bg, card_fg = card_paths(ROOT, CARDS_DIR, card_id)
    bg_pristine = paths["background_pre_boomerang"]
    fg_pristine = paths["foreground_pre_boomerang"]
    report = read_boomerang_report(work)
    if not (
        report
        and not report.get("skipped")
        and output_video_ready(bg_pristine)
        and output_video_ready(fg_pristine)
    ):
        bg_src = _boomerang_ready_clip(_work_background_clip(work), card_bg)
        fg_src = _boomerang_ready_clip(paths["foreground_dressed"], card_fg)
        shutil.copy2(bg_src, bg_pristine)
        shutil.copy2(fg_src, fg_pristine)
        ensure_active_mesh_snapshotted(work, card_id)
        for live, backup in _boomerang_mesh_pairs(work, card_id):
            if live.exists():
                shutil.copy2(live, backup)
            else:
                backup.unlink(missing_ok=True)
        print(f"Saved pre-boomerang clips + meshes for {card_id}")

    bg_result = make_boomerang(bg_pristine, paths["background_raw"], seconds=seconds)
    fg_result = make_boomerang(fg_pristine, paths["foreground_dressed"], seconds=seconds)
    if bg_result["frames_after"] != fg_result["frames_after"]:
        print(
            f"Warning: boomerang frame counts differ — background "
            f"{bg_result['frames_after']}, foreground {fg_result['frames_after']}"
        )

    card_done = "card" in state["approved"]
    fps = float(fg_result["fps"])
    mesh_cleared = False
    if card_done:
        _publish_card(
            card_id=card_id,
            card_label=_card_label_or_draft(card_id, card_label),
            paths=paths,
        )
        # The delivery clip changed, so compress and the mesh tracked on it are stale.
        mesh_cleared = (MESH_DIR / f"{card_id}.json").exists()
        _invalidate_compress(work, card_id)
        if mesh_cleared:
            print("Mesh cleared — run Generate mesh again on the new clip.")

    written = {
        "skipped": False,
        "seconds": float(seconds),
        "fps": fps,
        "forward_frames": int(fg_result["forward_frames"]),
        "frames_before": int(fg_result["frames_before"]),
        "frames_after": int(fg_result["frames_after"]),
        "duration_after": float(fg_result["duration_after"]),
        "mesh_cleared": mesh_cleared,
        "background_bytes": paths["background_raw"].stat().st_size,
        "foreground_bytes": paths["foreground_dressed"].stat().st_size,
        "applied_at": int(time.time() * 1000),
    }
    _write_boomerang_report(work, written)
    if not card_done:
        _drop_boomerang_approval_before_card(work)
    record_step_finished(work, "boomerang")
    print(
        f"Boomerang ready for {card_id}: first {written['forward_frames'] / fps:.2f}s "
        f"forward + reverse = {written['duration_after']:.2f}s"
    )
    return flow_state(card_id)


def _record_boomerang_skip(card_id: str, *, card_label: str = "") -> None:
    """Keep the Video edit clips unchanged and write a skipped boomerang report."""
    work, _state = _require_boomerang_unlocked(card_id)
    report = read_boomerang_report(work)
    if report and not report.get("skipped"):
        # Restore first. A missing backup must not be recorded as keep-as-is.
        _undo_boomerang_media(card_id, card_label=card_label)
    else:
        _clear_boomerang_backups(work, card_id)
    record_step_started(work, "boomerang")
    _write_boomerang_report(work, _skipped_boomerang_report())
    state = read_state(work)
    if "boomerang" not in state["approved"]:
        state["approved"].append("boomerang")
        record_step_approved(work, "boomerang")
        write_state(work, state)
    record_step_finished(work, "boomerang")
    print(f"Boomerang skipped for {card_id}")


def skip_boomerang_step(card_id: str, *, card_label: str = "") -> dict:
    """Keep the Video edit clips unchanged so Create card can run."""
    _record_boomerang_skip(card_id, card_label=card_label)
    return flow_state(card_id)


def reset_boomerang_step(card_id: str, *, card_label: str = "") -> dict:
    """Undo the boomerang: restore the original clips and meshes."""
    work = work_dir(card_id)
    report = read_boomerang_report(work)
    if not report:
        raise RuntimeError("No boomerang to undo for this card.")
    if report.get("skipped"):
        _clear_boomerang_backups(work, card_id)
        _drop_boomerang_approval_before_card(work)
        return flow_state(card_id)
    _undo_boomerang_media(card_id, card_label=card_label)
    _drop_boomerang_approval_before_card(work)
    print(f"Boomerang undone for {card_id}")
    return flow_state(card_id)


def run_mesh_candidate_generation(
    *,
    card_id: str,
    card_label: str,
    tracker: MeshTracker,
    mesh_tune: dict | None = None,
    force: bool = False,
) -> None:
    """Generate one mesh candidate for side-by-side comparison (does not change approvals)."""
    if tracker not in MESH_TRACKERS:
        raise RuntimeError(f"Unknown mesh tracker: {tracker}")
    tune = mesh_tune_from_dict(mesh_tune)
    work = work_dir(card_id)
    ensure_active_mesh_snapshotted(work, card_id)
    candidate = mesh_candidate_path(work, tracker)
    if candidate.exists():
        if not force:
            print(f"Mesh candidate already exists: {candidate.name} — use force to regenerate.")
            return
        candidate.unlink()
        print(f"Replacing existing candidate: {candidate.name}")
    paths = _paths(work)
    _ensure_card_published(work=work, card_id=card_id, card_label=card_label, paths=paths)
    card_dir = CARDS_DIR / card_id
    foreground = str((card_dir / "foreground.mp4").relative_to(ROOT))
    print(f"=== Mesh compare candidate: {tracker} ===")
    record_step_started(work, "mesh")
    generate_mesh(
        build_mesh_tracking_env(
            input_video=foreground,
            output_json=str(candidate.relative_to(ROOT)),
            tracker=tracker,
            tune=tune,
        )
    )
    print(f"Candidate written: {candidate.name}")
    record_step_finished(work, "mesh")
    try:
        generate_garment_mask(candidate)
    except Exception as exc:
        print(f"Auto garment mask skipped for {candidate.name}: {exc}")


def _image_file_ready(path: Path) -> bool:
    try:
        return path.is_file() and path.stat().st_size > 0
    except OSError:
        return False


def picture_choice_path(work: Path, index: int) -> Path:
    return work / f"picture-{index}.png"


def picture_uploaded_marker(work: Path) -> Path:
    return work / "picture-uploaded.json"


_PICTURE_UPLOAD_SUFFIXES = {".png", ".jpg", ".jpeg", ".webp", ".gif"}


def import_picture_still(*, card_id: str, image: str | Path) -> dict:
    """Use a still the operator already has as the Create picture result.

    The file is saved as the first take and left in review, so they approve it
    with Use this picture. Replacing an earlier set resets the later steps.
    """
    if not re.fullmatch(r"[a-z0-9_]+", card_id):
        raise RuntimeError("Invalid card id")
    src = Path(image)
    if not src.is_absolute():
        src = ROOT / src
    src = src.resolve()
    if ROOT.resolve() not in src.parents and src != ROOT.resolve():
        raise RuntimeError(f"Picture path is outside the project: {image}")
    if not src.is_file():
        raise RuntimeError(f"Picture not found: {image}")
    if src.suffix.lower() not in _PICTURE_UPLOAD_SUFFIXES:
        raise RuntimeError("Picture must be a PNG, JPEG, WebP, or GIF.")

    from io import BytesIO

    from PIL import Image, ImageOps

    try:
        with Image.open(src) as opened:
            # Phone JPEGs store rotation in EXIF. The browser preview honors it;
            # bake that rotation into the pixels so the still is not sideways.
            oriented = ImageOps.exif_transpose(opened) or opened
            buffer = BytesIO()
            oriented.convert("RGB").save(buffer, format="PNG")
            png_bytes = buffer.getvalue()
    except Exception as exc:
        raise RuntimeError(f"Picture is unreadable: {image}") from exc
    if not png_bytes:
        raise RuntimeError(f"Picture is unreadable: {image}")

    work = work_dir(card_id)
    state = read_state(work)
    paths = _paths(work)
    has_existing = (
        "picture" in state["approved"]
        or _image_file_ready(paths["picture"])
        or any(_image_file_ready(path) for path in picture_choice_paths(work))
    )
    if has_existing:
        reject_flow_step(card_id, "picture")
    else:
        # Persist the empty list before flow_state runs. A missing state file
        # plus published clips would otherwise mark this new still approved.
        write_state(work, read_state(work))

    record_step_started(work, "picture")
    picture_choice_path(work, 1).write_bytes(png_bytes)
    for extra in range(2, PICTURE_CHOICE_COUNT + 1):
        picture_choice_path(work, extra).unlink(missing_ok=True)
    paths["picture"].unlink(missing_ok=True)
    try:
        source = src.relative_to(ROOT.resolve()).as_posix()
    except ValueError:
        source = src.name
    picture_uploaded_marker(work).write_text(
        json.dumps({"source": source}) + "\n",
        encoding="utf-8",
    )
    record_step_finished(work, "picture")
    print(f"Added picture for {card_id} from {src.name} — ready for review.")
    return flow_state(card_id)


def picture_choice_paths(work: Path) -> list[Path]:
    return [picture_choice_path(work, index) for index in range(1, PICTURE_CHOICE_COUNT + 1)]


def first_ready_picture_choice(work: Path) -> int | None:
    """Lowest take that actually saved. CLI auto-approve uses this when take 1 failed."""
    for index, path in enumerate(picture_choice_paths(work), start=1):
        if _image_file_ready(path):
            return index
    return None


def matching_picture_choice(work: Path) -> int | None:
    """Which take was copied to picture.png. copy2 keeps size and mtime."""
    winner = work / "picture.png"
    if not _image_file_ready(winner):
        return None
    try:
        winner_stat = winner.stat()
    except OSError:
        return None
    for index, path in enumerate(picture_choice_paths(work), start=1):
        if not _image_file_ready(path):
            continue
        try:
            stat = path.stat()
        except OSError:
            continue
        if (
            stat.st_size == winner_stat.st_size
            and stat.st_mtime_ns == winner_stat.st_mtime_ns
        ):
            return index
    return None


def _picture_choice_replaces_winner(work: Path, picture_choice: int | None) -> bool:
    """True when this take is not the still already published as picture.png.

    Size and mtime identify a copy2 winner. When those don't match any take, compare
    bytes so an unmatched winner still counts as a switch.
    """
    if picture_choice is None:
        return False
    previous = matching_picture_choice(work)
    if previous is not None:
        return previous != picture_choice
    src = picture_choice_path(work, picture_choice)
    winner = work / "picture.png"
    if not _image_file_ready(src):
        return False
    if not _image_file_ready(winner):
        return True
    try:
        return src.read_bytes() != winner.read_bytes()
    except OSError:
        return True


def picture_preview_paths(work: Path, approved: list) -> list[str]:
    """Every saved take, including after one is chosen, so all models stay visible."""
    del approved
    choices = [path for path in picture_choice_paths(work) if _image_file_ready(path)]
    if choices:
        return [str(path.relative_to(ROOT)) for path in choices]
    winner = work / "picture.png"
    if _image_file_ready(winner):
        return [str(winner.relative_to(ROOT))]
    return []


def _publish_picture_choice(
    work: Path,
    picture_choice: int | None,
    *,
    already_approved: bool,
) -> None:
    choices = [path for path in picture_choice_paths(work) if _image_file_ready(path)]
    winner = work / "picture.png"
    if not choices:
        return
    if picture_choice is None:
        if already_approved and _image_file_ready(winner):
            return
        raise RuntimeError("Pick one of the pictures before continuing.")
    if picture_choice < 1 or picture_choice > PICTURE_CHOICE_COUNT:
        raise RuntimeError("Pick picture 1, 2, or 3.")
    src = picture_choice_path(work, picture_choice)
    if not _image_file_ready(src):
        raise RuntimeError(f"Picture {picture_choice} is missing — generate the set again.")
    if src.resolve() != winner.resolve():
        shutil.copy2(src, winner)
    print(f"Using picture {picture_choice}")


def _write_picture_file(src: str | Path, dest: Path) -> None:
    """Copy a local still or download a URL into the reviewable picture file."""
    source = Path(src) if not isinstance(src, str) else Path(src)
    text = str(src).strip()
    if source.is_file():
        if source.resolve() == dest.resolve():
            return
        shutil.copy2(source, dest)
        return
    if text.startswith(("http://", "https://")):
        import urllib.request

        urllib.request.urlretrieve(text, dest)
        return
    resolved = _resolve_image_path(text)
    if resolved.is_file():
        if resolved.resolve() == dest.resolve():
            return
        shutil.copy2(resolved, dest)
        return
    raise RuntimeError(f"Source image not found: {src}")


def _provider_for_source_image_model(image_model: str) -> str:
    from backend.generation_models_store import resolve_spec

    model = normalize_source_image_model(image_model)
    try:
        provider = str(resolve_spec("source_image", model).provider or "").strip().lower()
    except Exception:
        provider = ""
    if uses_flux_klein(model) or provider == "bfl":
        return "bfl"
    if provider == "evolink":
        return "evolink"
    if provider == "wavespeed" or model == "seedream-v5-lite":
        return "wavespeed"
    return "xai"


def build_picture_still(
    *,
    image: str | Path,
    theme_text: str,
    source_model: str,
    ai_provider: str,
    draft: dict,
    paths: dict[str, Path],
    picture_prompt: str = "",
    picture_prompts: list[str] | None = None,
    picture_variation_count: int | None = None,
    overlap_prompt: str = "",
) -> Path:
    """Bikini, face, then one scenery still from the source model selected in Setup."""
    work = paths["picture"].parent
    if not _usable_source_image(image):
        filled = main_picture_workspace_path(str(draft.get("model_id") or ""))
        if filled:
            image = filled
    i2v_image: str | Path = image
    face_path = _optional_draft_image(draft, "face_image", "Face reference")
    if face_path is None:
        face_path = model_main_picture_file(str(draft.get("model_id") or ""))
    bikini_path = _optional_draft_image(draft, "bikini_image", "Bikini model")
    compare_mode = (
        "models" if str(draft.get("picture_compare_mode") or "").strip() == "models" else "prompts"
    )
    picture_model_ids = [
        str(item or "").strip()
        for item in (draft.get("picture_models") or [])
        if str(item or "").strip()
    ]
    if bikini_path is not None:
        bikini_still = paths["styled_bikini"]
        bikini_caption = _caption_clothes_ref(str(bikini_path), {})
        source_still = i2v_image

        def dress_bikini(provider: str, model: str) -> None:
            # Seedream follows the bikini photo + caption; x.ai keeps the old top's
            # shape with two refs (and trips moderation), so it gets the caption only.
            caption_only = provider == "xai" and bool(bikini_caption)
            edit_photo_scratch_layer(
                provider=provider,
                image_model=model,
                prompt=(
                    motion_source_bikini_prompt(bikini_caption)
                    if caption_only
                    else motion_source_style_prompt(
                        with_bikini=True, with_face=False, bikini_caption=bikini_caption
                    )
                ),
                out=bikini_still,
                source_image=source_still,
                bikini_image=None if caption_only else bikini_path,
                aspect_ratio="9:16",
            )

        _run_step1_style_edit("bikini dress-up", source_model, dress_bikini)
        i2v_image = bikini_still
    if face_path is not None:
        face_still = paths["styled_face"]
        print(f"Face swap: locking Setup face onto {Path(i2v_image).name} …")
        lock_setup_face(
            base_image=i2v_image,
            face_image=face_path,
            out=face_still,
            provider=normalize_provider(ai_provider),
            image_model=normalize_source_image_model(source_model, provider=ai_provider),
            aspect_ratio="9:16",
        )
        i2v_image = face_still
    if i2v_image != image:
        shutil.copy2(i2v_image, paths["styled_source"])
        i2v_image = paths["styled_source"]
    # Image-to-video keeps busy source backdrops. Bake three scenery takes and
    # wait until the operator picks one before animating.
    bake_theme = theme_text.strip() or "warm beach"
    take_count = clamp_picture_variation_count(picture_variation_count)
    overlap = (overlap_prompt or "").strip()
    take_prompts = picture_take_prompts(
        picture_prompts,
        picture_prompt,
        bake_theme,
        count=take_count,
        overlap_prompt=overlap,
    )
    # One still, from the source model selected in Setup.
    take_count = 1
    # Overlap is sent exactly as typed: no photo-name inserts, body light, or framing lock.
    shared_prompt = (
        overlap
        if overlap
        else with_uploaded_image_tokens(
            take_prompts[0] if take_prompts else "",
            has_main=bool(str(image).strip()),
            has_bikini=bikini_path is not None,
        )
    )
    take_prompts = [shared_prompt]
    compare_mode = "models"
    picture_model_ids = [normalize_source_image_model(source_model, provider=ai_provider)]
    # Use this picture copies the winner to picture.png. A new set deletes that
    # file, so keep a copy for @image3 before the unlink.
    picked_picture: Path | None = None
    if _image_file_ready(paths["picture"]):
        picked_picture = work / "picked-picture.png"
        shutil.copy2(paths["picture"], picked_picture)
    paths["picture"].unlink(missing_ok=True)
    picture_uploaded_marker(work).unlink(missing_ok=True)
    for extra in range(take_count + 1, PICTURE_CHOICE_COUNT + 1):
        picture_choice_path(work, extra).unlink(missing_ok=True)
    written: list[Path] = []
    errors: list[str] = []
    for index, (hint, take_prompt) in enumerate(
        zip(PICTURE_SCENERY_VARIATIONS[:take_count], take_prompts, strict=True),
        start=1,
    ):
        dest = picture_choice_path(work, index)
        dest.unlink(missing_ok=True)
        if compare_mode == "models":
            take_model = normalize_source_image_model(
                picture_model_ids[index - 1] if index - 1 < len(picture_model_ids) else source_model,
                provider=ai_provider,
            )
            take_provider = _provider_for_source_image_model(take_model)
        else:
            take_model = source_model
            take_provider = normalize_provider(ai_provider)
        print(
            f"Picture {index}/{take_count} ({hint}) via {take_provider}/{take_model}"
            f"{' [models mode]' if compare_mode == 'models' else ''}"
        )
        print(take_prompt)
        try:
            from backend.services.image_refs import (
                SLOT_NAMES,
                bind_prompt_images,
                drop_unbound_image_tokens,
                image_slots,
            )

            if image_slots(take_prompt):
                bikini_ref = bikini_path
                if bikini_ref is None and paths["styled_bikini"].is_file():
                    bikini_ref = paths["styled_bikini"]
                # @image1 is the still this step edits: the woman after the
                # bikini (and face) are already on her. The raw upload still
                # wears the old outfit, so using it here puts that outfit back.
                prepared = _local_image_path(i2v_image) or _local_image_path(image)
                available = {
                    1: prepared,
                    2: bikini_ref,
                    3: picked_picture,
                    4: _optional_draft_image(draft, "dress_reference_image", "Theme uniform"),
                }
                # @image3 is the still the operator already picked. It does not
                # exist until they click Use this picture, so the first run
                # continues without that name.
                trimmed, dropped = drop_unbound_image_tokens(take_prompt, available)
                for slot in dropped:
                    name = SLOT_NAMES.get(slot, f"@image{slot}")
                    print(
                        f"Picture prompt names @image{slot}, but there is no {name} yet"
                        " — continuing without it."
                    )
                if image_slots(trimmed):
                    _, named = bind_prompt_images(trimmed, available)
                    edit_photo_scratch_layer(
                        provider=take_provider,
                        image_model=take_model,
                        prompt=trimmed,
                        out=dest,
                        source_image=named[0],
                        images=named,
                        aspect_ratio="9:16",
                    )
                elif overlap:
                    edit_photo_scratch_layer(
                        provider=take_provider,
                        image_model=take_model,
                        prompt=trimmed or take_prompt,
                        out=dest,
                        source_image=prepared or i2v_image,
                        aspect_ratio="9:16",
                    )
                else:
                    edit_image_scenery(
                        provider=take_provider,
                        image_model=take_model,
                        image=i2v_image,
                        theme=bake_theme,
                        out=dest,
                        variation="",
                        prompt=trimmed or take_prompt,
                        face_image=face_path,
                    )
            elif overlap:
                prepared = _local_image_path(i2v_image) or _local_image_path(image)
                edit_photo_scratch_layer(
                    provider=take_provider,
                    image_model=take_model,
                    prompt=take_prompt,
                    out=dest,
                    source_image=prepared or i2v_image,
                    aspect_ratio="9:16",
                )
            else:
                edit_image_scenery(
                    provider=take_provider,
                    image_model=take_model,
                    image=i2v_image,
                    theme=bake_theme,
                    out=dest,
                    variation="",
                    prompt=take_prompt,
                    face_image=face_path,
                )
            # Scenery edits drift identity; hard-lock Setup face onto each take
            # the same way photo-scratch does after layer generation.
            if face_path is not None:
                _face_swap_photo_scratch_layer(
                    dest,
                    face_path,
                    provider=take_provider,
                    image_model=take_model,
                )
        except RuntimeError as exc:
            print(f"Picture {index} failed: {exc}")
            errors.append(f"{index}: {exc}")
            dest.unlink(missing_ok=True)
            continue
        written.append(dest)
    if not written:
        detail = "; ".join(errors) if errors else "no stills were written"
        raise RuntimeError(f"Create picture failed ({detail}).")
    if errors:
        print(f"Continuing with {len(written)} picture(s); {len(errors)} failed.")
    print("Pictures ready — pick one in the dashboard, then continue.")
    return written[0]


def run_video_flow_step(
    *,
    step: VideoFlowStep,
    image: str | Path,
    background_motion_prompt: str,
    foreground_motion_prompt: str,
    dress_prompt: str,
    card_id: str,
    card_label: str,
    model: str,
    resolution: str,
    image_field: str,
    endpoint: str,
    video_field: str,
    enhance_dress_prompt: bool = True,
    tracker: str = "bootstapir",
    write_webm: bool = False,
    dress_reference_image: str = "",
    mesh_tune: dict | None = None,
    force: bool = False,
    provider: str = "xai",
    background_video_model: str = "grok-imagine",
    dress_video_model: str = "grok-imagine",
    compress_preset: str = "mobile",
    model_id: str = "",
    theme: str = "",
    picture_prompt: str = "",
    picture_prompts: list[str] | None = None,
    picture_variation_count: int | None = None,
    picture_compare_mode: str | None = None,
    picture_models: list[str] | None = None,
    overlap_prompt: str | None = None,
    overlap_prompt_enabled: bool | None = None,
) -> None:
    del foreground_motion_prompt, provider
    tune = mesh_tune_from_dict(mesh_tune)
    ai_provider = "xai"
    bg_video_model = normalize_background_video_model(background_video_model)
    dress_model = normalize_dress_video_model(dress_video_model)
    delivery_preset = normalize_compress_preset(compress_preset)
    work = work_dir(card_id)
    state = read_state(work)
    paths = _paths(work)
    index = STEP_ORDER.index(step) + 1
    print(f"=== Step {index}/{len(STEP_ORDER)}: {STEP_LABELS[step]} ===")

    save_flow_draft(
        image=image,
        theme=theme,
        background_motion_prompt=background_motion_prompt,
        foreground_motion_prompt=background_motion_prompt,
        dress_prompt=dress_prompt,
        card_id=card_id,
        card_label=card_label,
        model=model,
        resolution=resolution,
        image_field=image_field,
        endpoint=endpoint,
        video_field=video_field,
        enhance_dress_prompt=enhance_dress_prompt,
        tracker=tracker,
        write_webm=write_webm,
        dress_reference_image=dress_reference_image,
        mesh_tune=tune.model_dump(),
        ai_provider=ai_provider,
        source_image_model=str(
            (read_flow_draft(card_id) or {}).get("source_image_model") or "grok-imagine"
        ),
        background_video_model=bg_video_model,
        dress_video_model=dress_model,
        compress_preset=delivery_preset,
        model_id=model_id,
        picture_prompt=picture_prompt,
        picture_prompts=picture_prompts,
        picture_variation_count=picture_variation_count,
        picture_compare_mode=picture_compare_mode,
        picture_models=picture_models,
        overlap_prompt=overlap_prompt,
        overlap_prompt_enabled=overlap_prompt_enabled,
    )

    # Re-read state in case approvals changed while the job was queued.
    state = read_state(work)
    prev = STEP_DEPS[step]
    if prev and not step_unlocked(state, step):
        missing = next(dep for dep in prev if dep not in state["approved"])
        raise RuntimeError(f"Approve the {STEP_LABELS[missing]} result before running this step.")

    if step == "dress" and not force and dress_reference_changed(work, dress_reference_image):
        print("Outfit image changed since the last outfit clip — regenerating.")
        force = True

    if step in state["approved"] and not force:
        if step_artifact_ready(work, card_id, step, state):
            print(f"Already approved — skipping {step}.")
            return
        # Approved in state.json but files were deleted (empty public/cards/<id>/,
        # wiped work dir, etc.). Fall through and rebuild instead of no-op success.
        print(
            f"{STEP_LABELS[step]} is marked approved but artifacts are missing — re-running."
        )
        if step in state["approved"]:
            state["approved"].remove(step)
            write_state(work, state)

    if step_artifact_ready(work, card_id, step, state) and not force and step in REVIEW_STEPS:
        if step == "background" and _picture_inputs_are_stale(work, paths, image):
            raise RuntimeError(
                "Source, bikini model, or face changed after the picture was created. "
                "Remake Create picture and approve it before image-to-video."
            )
        if step == "background" and _source_image_newer_than_background(work, paths, image):
            print("Source image is newer than the saved background clip — regenerating.")
            _clear_background_clip(paths)
        else:
            print(f"Result already exists — open the dashboard to approve or reject it.")
            return

    if (
        step == "mesh"
        and mesh_candidates_ready(work)
        and not force
        and step not in state["approved"]
    ):
        print("Mesh candidates ready — pick one in the dashboard.")
        return

    if force:
        reject_flow_step(card_id, step)
        state = read_state(work)

    record_step_started(work, step)
    step_started = time.time()

    if step == "picture":
        draft = read_flow_draft(card_id) or {}
        theme_text = (theme or "").strip() or str(draft.get("theme") or "").strip()
        source_model = normalize_source_image_model(
            str(draft.get("source_image_model") or "grok-imagine"),
            provider=str(draft.get("ai_provider") or ai_provider),
        )
        build_picture_still(
            image=image,
            theme_text=theme_text,
            source_model=source_model,
            ai_provider=ai_provider,
            draft=draft,
            paths=paths,
            picture_prompt=picture_prompt.strip() or str(draft.get("picture_prompt") or ""),
            picture_prompts=picture_prompts
            if picture_prompts
            else (
                [str(item or "") for item in (draft.get("picture_prompts") or [])]
                if isinstance(draft.get("picture_prompts"), list)
                else []
            ),
            picture_variation_count=clamp_picture_variation_count(
                picture_variation_count
                if picture_variation_count is not None
                else draft.get("picture_variation_count")
            ),
            overlap_prompt=(
                (
                    overlap_prompt
                    if overlap_prompt is not None
                    else str(draft.get("overlap_prompt") or "")
                ).strip()
                if (
                    bool(overlap_prompt_enabled)
                    if overlap_prompt_enabled is not None
                    else bool(draft.get("overlap_prompt_enabled"))
                )
                else ""
            ),
        )
    elif step == "background":
        if _source_image_newer_than_background(work, paths, image):
            _clear_background_clip(paths)
        if _picture_inputs_are_stale(work, paths, image):
            raise RuntimeError(
                "Source, bikini model, or face changed after the picture was created. "
                "Remake Create picture and approve it before image-to-video."
            )
        picture = paths["picture"]
        motion_prompt = normalize_background_motion_prompt(background_motion_prompt)
        from backend.generation_models_store import model_label

        print(f"Background video: {model_label('background_video', bg_video_model)}")
        print(f"Animating approved picture: {picture.name}")
        print("Motion prompt uses locked-camera framing (enhance when XAI_API_KEY is set).")
        image_to_video(
            provider=ai_provider,
            image=picture,
            prompt=motion_prompt,
            out=paths["background_raw"],
            model=model,
            resolution=resolution,
            image_field=image_field,
            endpoint=endpoint,
            background_video_model=bg_video_model,
            enhance_motion_prompt=True,
        )
    elif step == "dress":
        _ensure_dress_input_clip(work, card_id, paths)
        print("Dress edit uses the approved background clip as input.")
        from backend.generation_models_store import model_label, resolve_spec

        print(f"Dress video: {model_label('dress_video', dress_model)}")
        print("Dress prompt:")
        print(dress_prompt)
        identity_still: Path | None = None
        try:
            identity_still = extract_video_still(
                paths["background_raw"], work / "dress-identity.png"
            )
            print(f"Identity still for dress edit: {identity_still.name}")
        except Exception as exc:
            print(f"Could not extract identity still ({exc}); dress edit stays prompt-only.")
        reference = (dress_reference_image or "").strip()
        if not reference:
            raise RuntimeError("Upload the theme uniform (@image4) before the dress step.")
        if resolve_spec("dress_video", dress_model).adapter == "prompt_video_edit":
            print(
                f"Dress reference image on disk ({reference}) — "
                "describe the outfit in the prompt; this edit model is prompt-only."
            )
        else:
            print(f"Using theme uniform (@image4): {reference}")
        from backend.services.image_refs import image_slots as dress_image_slots
        from backend.services.image_refs import replace_image_tokens

        saved = read_flow_draft(card_id) or {}
        dress_prompt = with_uploaded_image_tokens(
            dress_prompt,
            has_main=bool(str(image).strip()),
            has_bikini=_optional_draft_image(saved, "bikini_image", "Bikini") is not None,
            has_picked=_image_file_ready(paths["picture"]),
            has_uniform=True,
        )
        if dress_image_slots(dress_prompt):
            token = (resolve_spec("dress_video", dress_model).reference_token or "").strip() or "Image 1"
            uniform_token = token.replace("1", "2", 1) if identity_still is not None and "1" in token else token
            dress_prompt = replace_image_tokens(
                dress_prompt,
                {
                    1: "the main photo",
                    2: "the bikini",
                    3: "the picture you picked",
                    4: uniform_token,
                },
            )
            print("Dress prompt with @image names:")
            print(dress_prompt)
        edit_video(
            provider=ai_provider,
            video=paths["background_raw"],
            prompt=dress_prompt,
            out=paths["foreground_dressed"],
            model=model,
            resolution=resolution,
            video_field=video_field,
            enhance=enhance_dress_prompt,
            prepare_compatible=True,
            enhance_system=DRESS_ENHANCE_SYSTEM,
            reference_image=reference or None,
            identity_image=identity_still,
            dress_video_model=dress_model,
        )
        _dress_reference_record(work).write_text(reference, encoding="utf-8")
        _sync_foreground_to_background(work, paths)
        _invalidate_game_after_dress(work, card_id)
    elif step == "boomerang":
        # Headless runs keep the clips. The dashboard picks a duration itself.
        skip_boomerang_step(card_id, card_label=card_label)
    elif step == "card":
        if not output_video_ready(paths["background_raw"]) or not output_video_ready(
            paths["foreground_dressed"]
        ):
            raise RuntimeError("Source clips missing — complete Grok steps first.")
        _sync_foreground_to_background(work, paths)
        _publish_card(
            card_id=card_id,
            card_label=card_label,
            paths=paths,
            model_id=model_id or None,
        )
    elif step == "mesh":
        _ensure_card_published(work=work, card_id=card_id, card_label=card_label, paths=paths)
        card_dir = CARDS_DIR / card_id
        card = CreateCardRequest(
            id=card_id,
            label=card_label,
            background=str((card_dir / "background.mp4").relative_to(ROOT)),
            foreground=str((card_dir / "foreground.mp4").relative_to(ROOT)),
        )
        base_env = build_mesh_tracking_env(
            input_video=card.foreground,
            output_json="",
            tracker=tracker if tracker != "all" else "blend",
            tune=tune,
        )
        if tracker == "all":
            for mesh_tracker in MESH_TRACKERS:
                candidate = mesh_candidate_path(work, mesh_tracker)
                print(f"--- Mesh candidate: {mesh_tracker} ---")
                generate_mesh(
                    {
                        **base_env,
                        "OUTPUT_JSON": str(candidate.relative_to(ROOT)),
                        "TRACKER": mesh_tracker,
                    }
                )
                print(f"Candidate written: {candidate.name}")
                try:
                    generate_garment_mask(candidate)
                except Exception as exc:
                    print(f"Auto garment mask skipped for {candidate.name}: {exc}")
            print("All mesh candidates ready — pick bootstapir, cotracker, or blend in the dashboard.")
        else:
            mesh_out = MESH_DIR / f"{card.id}.json"
            generate_mesh(
                {
                    **base_env,
                    "OUTPUT_JSON": str(mesh_out.relative_to(ROOT)),
                    "TRACKER": tracker,
                }
            )
            print(f"Mesh written: {mesh_out.name}")
            try:
                generate_garment_mask(mesh_out)
            except Exception as exc:
                print(f"Auto garment mask skipped for {mesh_out.name}: {exc}")
    elif step == "symbols":
        mesh_out = MESH_DIR / f"{card_id}.json"
        if not mesh_out.exists():
            raise RuntimeError("Mesh missing — generate mesh first.")
        if not symbol_points_complete(mesh_out):
            raise RuntimeError(
                "Place 12 symbol points in the dashboard before continuing."
            )
        print(f"Symbol points verified in {mesh_out.name}")
    elif step == "compress":
        _ensure_card_published(work=work, card_id=card_id, card_label=card_label, paths=paths)
        card_dir = CARDS_DIR / card_id
        bg_dst, fg_dst = card_paths(ROOT, CARDS_DIR, card_id)
        if not output_video_ready(bg_dst) or not output_video_ready(fg_dst):
            raise RuntimeError("Card videos missing — run create card first.")
        # Work-dir raws may be gone after cleanup; published card clips are enough.
        background_clip = _work_background_clip(work) or bg_dst
        foreground_clip = (
            paths["foreground_dressed"]
            if output_video_ready(paths["foreground_dressed"])
            else fg_dst
        )
        report = finalize_card_videos(
            background_src=background_clip,
            foreground_src=foreground_clip,
            background_dst=bg_dst,
            foreground_dst=fg_dst,
            motion_reference=background_clip,
            work_dir=work,
            backup_dir=ROOT / ".video-backups",
            preset=delivery_preset,
            write_webm=write_webm,
            report_path=work / "compress-report.json",
        )
        print(
            f"Delivery ready under {card_dir} "
            f"({report['preset_label']}, saved {report['saved']})"
        )
        # Mesh runs after this step on the delivery foreground — no second track.
    else:  # pragma: no cover
        raise RuntimeError(f"Unknown step: {step}")

    record_step_finished(work, step)
    print(f"Step time: {step} finished in {time.time() - step_started:.1f}s")

    if step in REVIEW_STEPS:
        noun = "picture" if step == "picture" else "clip"
        print(f"Step complete: {step} — preview the {noun} in the dashboard, then continue.")
    elif step == "mesh" and tracker == "all":
        print(f"Step complete: {step} — pick a mesh tracker in the dashboard.")
    else:
        approve_flow_step(card_id, step)
        print(f"Step complete: {step} — ready for next step.")


def video_flow(
    *,
    image: str | Path,
    background_motion_prompt: str,
    foreground_motion_prompt: str,
    dress_prompt: str,
    card_id: str,
    card_label: str,
    model: str,
    resolution: str,
    image_field: str,
    endpoint: str,
    video_field: str,
    enhance_dress_prompt: bool = True,
    tracker: str = "bootstapir",
    write_webm: bool = False,
) -> None:
    """Run every step sequentially (CLI / legacy full pipeline)."""
    shared = {
        "image": image,
        "background_motion_prompt": background_motion_prompt,
        "foreground_motion_prompt": foreground_motion_prompt,
        "dress_prompt": dress_prompt,
        "card_id": card_id,
        "card_label": card_label,
        "model": model,
        "resolution": resolution,
        "image_field": image_field,
        "endpoint": endpoint,
        "video_field": video_field,
        "enhance_dress_prompt": enhance_dress_prompt,
        "tracker": tracker,
        "write_webm": write_webm,
    }
    for step in STEP_ORDER:
        run_video_flow_step(step=step, **shared)
        if step in REVIEW_STEPS:
            approve_flow_step(
                card_id,
                step,
                picture_choice=first_ready_picture_choice(work_dir(card_id))
                if step == "picture"
                else None,
            )
    print(f"Video flow complete: card={card_id}")
