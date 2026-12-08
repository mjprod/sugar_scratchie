"""Theme-owned background stills. They are empty scenes, not a girl's card."""

from __future__ import annotations

import hashlib
import io
import json
import re
import threading
import time
from pathlib import Path

from fastapi import HTTPException
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from backend.cards import versioned_public_url
from backend.generation_models_store import list_generation_models
from backend.services.ai_provider import generate_portrait_image, normalize_provider
from backend.services.grok import assign_photo_scratch_variations
from backend.themes_store import get_theme, safe_theme_id


_IMAGE_ID = re.compile(r"^[a-f0-9]{12}$")
_PROMPT_MAX = 2000
_COUNT_MAX = 10
_UPLOAD_MAX_BYTES = 20 * 1024 * 1024
_STILL_MAX_PX = 1344
_GUARD = threading.Lock()
_LOCKS: dict[str, threading.Lock] = {}


class CreateThemeBackgroundRequest(BaseModel):
    theme_id: str = Field(min_length=1, max_length=64)
    image_model: str = Field(min_length=1, max_length=64)
    prompt: str = Field(default="", max_length=_PROMPT_MAX)
    count: int = Field(default=1, ge=1, le=_COUNT_MAX)


class ThemeBackgroundPlan(BaseModel):
    theme_id: str
    theme_label: str
    model_id: str
    provider: str
    prompt: str
    final_prompt: str


def _lock_for(theme_id: str) -> threading.Lock:
    with _GUARD:
        lock = _LOCKS.get(theme_id)
        if lock is None:
            lock = threading.Lock()
            _LOCKS[theme_id] = lock
        return lock


def _folder(themes_dir: Path, theme_id: str) -> Path:
    return themes_dir / theme_id / "backgrounds"


def _index_path(themes_dir: Path, theme_id: str) -> Path:
    return _folder(themes_dir, theme_id) / "index.json"


def _clean_prompt(value: str) -> str:
    return " ".join(value.replace("\x00", " ").split())[:_PROMPT_MAX]


def _read_index(path: Path) -> list[dict]:
    if not path.is_file():
        return []
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return []
    images = data.get("images") if isinstance(data, dict) else None
    if not isinstance(images, list):
        return []
    rows: list[dict] = []
    for item in images:
        if not isinstance(item, dict):
            continue
        image_id = item.get("id")
        if not isinstance(image_id, str) or not _IMAGE_ID.fullmatch(image_id):
            continue
        rows.append(item)
    return rows


def _write_index(path: Path, images: list[dict]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = json.dumps({"images": images}, indent=2) + "\n"
    tmp = path.with_suffix(".json.tmp")
    tmp.write_text(payload, encoding="utf-8")
    tmp.replace(path)


def _public_item(themes_dir: Path, theme_id: str, item: dict) -> dict | None:
    image_id = item["id"]
    path = _folder(themes_dir, theme_id) / f"{image_id}.jpg"
    if not path.is_file():
        return None
    prompt = item.get("prompt")
    model = item.get("model")
    return {
        "id": image_id,
        "theme_id": theme_id,
        "url": versioned_public_url(path, f"themes/{theme_id}/backgrounds/{image_id}.jpg"),
        "prompt": prompt if isinstance(prompt, str) else "",
        "model": model if isinstance(model, str) else "",
        "created_at": item.get("created_at") if isinstance(item.get("created_at"), (int, float)) else 0,
    }


def list_theme_backgrounds(themes_dir: Path) -> list[dict]:
    if not themes_dir.is_dir():
        return []
    rows: list[dict] = []
    for theme_dir in sorted(themes_dir.iterdir()):
        if not theme_dir.is_dir() or theme_dir.name.startswith("."):
            continue
        for item in _read_index(_index_path(themes_dir, theme_dir.name)):
            public = _public_item(themes_dir, theme_dir.name, item)
            if public is not None:
                rows.append(public)
    rows.sort(key=lambda row: row["created_at"], reverse=True)
    return rows


def gallery_room_prompt(theme_label: str, variation: str = "") -> str:
    """Furnished themed room, the photo-scratch plate from before the furniture ban.

    The later Flow line adds "bare themed walls and floor only", which collapses
    a Police or Teacher scene into an empty wall with a logo.
    """
    scenery = (theme_label or "").strip() or "stylish"
    hint = f" {variation.strip()}." if variation.strip() else ""
    return (
        f"Empty {scenery} themed room/scene backdrop only — no people, no faces, no body. "
        f"Photorealistic, soft professional lighting, 9:16 vertical, suitable as a "
        f"scratch-card background plate.{hint}"
    )


def _photo_card_prompt(theme_label: str, custom: str, scene: str) -> str:
    """Theme room plus one lighting variation, unless this single image has its own prompt."""
    if custom:
        return f"{custom}, {scene}" if scene else custom
    return gallery_room_prompt(theme_label, scene)


def plan_theme_backgrounds(
    db: Session,
    themes_dir: Path,
    *,
    theme_id: str,
    image_model: str,
    prompt: str = "",
    count: int = 1,
) -> list[ThemeBackgroundPlan]:
    if count < 1 or count > _COUNT_MAX:
        raise HTTPException(status_code=400, detail="Choose between 1 and 10 backgrounds")
    theme = get_theme(db, themes_dir, theme_id)
    model_id = image_model.strip()
    match = next(
        (
            model
            for model in list_generation_models(db, role="source_image")
            if model.id == model_id and model.enabled
        ),
        None,
    )
    if match is None:
        raise HTTPException(status_code=400, detail="Choose an image model from the catalog")
    custom = "" if count > 1 else _clean_prompt(prompt)
    scenery = theme.label.strip() or theme.id
    provider = match.provider if match.provider in ("xai", "wavespeed", "evolink") else "xai"
    slot_ids = [f"slot_{index:02d}" for index in range(1, count + 1)]
    variations = assign_photo_scratch_variations(slot_ids)
    return [
        ThemeBackgroundPlan(
            theme_id=theme.id,
            theme_label=scenery,
            model_id=match.id,
            provider=provider,
            prompt=custom,
            final_prompt=_photo_card_prompt(scenery, custom, variations[slot_id].scene),
        )
        for slot_id in slot_ids
    ]


def plan_theme_background(
    db: Session,
    themes_dir: Path,
    *,
    theme_id: str,
    image_model: str,
    prompt: str = "",
) -> ThemeBackgroundPlan:
    return plan_theme_backgrounds(
        db,
        themes_dir,
        theme_id=theme_id,
        image_model=image_model,
        prompt=prompt,
        count=1,
    )[0]


def _new_image_id(theme_id: str, source: str) -> str:
    return hashlib.sha256(f"{theme_id}:{source}:{time.time_ns()}".encode()).hexdigest()[:12]


def _jpeg_still(data: bytes) -> bytes:
    from PIL import Image, UnidentifiedImageError

    if not data:
        raise HTTPException(status_code=400, detail="Uploaded background is empty")
    if len(data) > _UPLOAD_MAX_BYTES:
        raise HTTPException(status_code=400, detail="Background image is too large")
    try:
        with Image.open(io.BytesIO(data)) as image:
            rgb = image.convert("RGB")
            rgb.thumbnail((_STILL_MAX_PX, _STILL_MAX_PX), Image.Resampling.LANCZOS)
            out = io.BytesIO()
            rgb.save(out, format="JPEG", quality=92, optimize=True)
    except (UnidentifiedImageError, OSError, ValueError) as exc:
        raise HTTPException(status_code=400, detail="Background must be JPG, PNG, or WebP") from exc
    return out.getvalue()


def _store_still(
    themes_dir: Path,
    theme_id: str,
    image_id: str,
    jpeg: bytes,
    *,
    prompt: str,
    model: str,
) -> dict:
    folder = _folder(themes_dir, theme_id)
    folder.mkdir(parents=True, exist_ok=True)
    path = folder / f"{image_id}.jpg"
    path.write_bytes(jpeg)
    row = {
        "id": image_id,
        "prompt": prompt,
        "model": model,
        "created_at": round(time.time(), 3),
    }
    index = _index_path(themes_dir, theme_id)
    with _lock_for(theme_id):
        rows = _read_index(index)
        rows.append(row)
        _write_index(index, rows)
    saved = _public_item(themes_dir, theme_id, row)
    if saved is None:
        path.unlink(missing_ok=True)
        raise RuntimeError("The background image was not written")
    return saved


def create_theme_background(themes_dir: Path, plan: ThemeBackgroundPlan) -> dict:
    folder = _folder(themes_dir, plan.theme_id)
    folder.mkdir(parents=True, exist_ok=True)
    image_id = _new_image_id(plan.theme_id, plan.model_id)
    out = folder / f"{image_id}.jpg"
    try:
        generate_portrait_image(
            provider=normalize_provider(plan.provider),
            image_model=plan.model_id,
            prompt=plan.final_prompt,
            out=out,
            aspect_ratio="9:16",
        )
    except Exception:
        out.unlink(missing_ok=True)
        raise
    if not out.is_file():
        raise RuntimeError("The background image was not written")
    jpeg = out.read_bytes()
    return _store_still(
        themes_dir,
        plan.theme_id,
        image_id,
        jpeg,
        prompt=plan.prompt,
        model=plan.model_id,
    )


def save_uploaded_theme_background(
    db: Session,
    themes_dir: Path,
    theme_id: str,
    data: bytes,
) -> dict:
    theme = get_theme(db, themes_dir, theme_id)
    jpeg = _jpeg_still(data)
    return _store_still(
        themes_dir,
        theme.id,
        _new_image_id(theme.id, "upload"),
        jpeg,
        prompt="",
        model="",
    )


def create_theme_backgrounds(themes_dir: Path, plans: list[ThemeBackgroundPlan]) -> list[dict]:
    saved: list[dict] = []
    failures: list[str] = []
    total = len(plans)
    for index, plan in enumerate(plans, start=1):
        print(f"Gallery background {index}/{total} starting")
        try:
            saved.append(create_theme_background(themes_dir, plan))
        except Exception as exc:
            print(f"Gallery background {index}/{total} failed: {exc}")
            failures.append(f"{index}: {exc}")
    if failures:
        raise RuntimeError(f"Saved {len(saved)} of {total}. " + "; ".join(failures))
    return saved


def delete_theme_background(themes_dir: Path, theme_id: str, image_id: str) -> None:
    slug = safe_theme_id(theme_id)
    if not _IMAGE_ID.fullmatch(image_id):
        raise HTTPException(status_code=404, detail="Background not found")
    index = _index_path(themes_dir, slug)
    with _lock_for(slug):
        rows = _read_index(index)
        kept = [item for item in rows if item.get("id") != image_id]
        if len(kept) == len(rows):
            raise HTTPException(status_code=404, detail="Background not found")
        (_folder(themes_dir, slug) / f"{image_id}.jpg").unlink(missing_ok=True)
        _write_index(index, kept)
