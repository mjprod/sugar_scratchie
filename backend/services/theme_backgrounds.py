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


def _lock_for(theme_id: str, collection: str = "backgrounds") -> threading.Lock:
    key = f"{collection}:{theme_id}"
    with _GUARD:
        lock = _LOCKS.get(key)
        if lock is None:
            lock = threading.Lock()
            _LOCKS[key] = lock
        return lock


def _folder(themes_dir: Path, theme_id: str, collection: str = "backgrounds") -> Path:
    return themes_dir / theme_id / collection


def _index_path(themes_dir: Path, theme_id: str, collection: str = "backgrounds") -> Path:
    return _folder(themes_dir, theme_id, collection) / "index.json"


def _clean_prompt(value: str) -> str:
    return " ".join(value.replace("\x00", " ").split())[:_PROMPT_MAX]


def _read_index(path: Path) -> list[dict]:
    if not path.is_file():
        return []
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise HTTPException(
            status_code=409,
            detail="The gallery index could not be read, so nothing was changed.",
        ) from exc
    images = data.get("images") if isinstance(data, dict) else None
    if not isinstance(images, list):
        raise HTTPException(
            status_code=409,
            detail="The gallery index could not be read, so nothing was changed.",
        )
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


def _public_item(
    themes_dir: Path,
    theme_id: str,
    item: dict,
    collection: str = "backgrounds",
) -> dict | None:
    image_id = item["id"]
    path = _folder(themes_dir, theme_id, collection) / f"{image_id}.jpg"
    if not path.is_file():
        return None
    prompt = item.get("prompt")
    model = item.get("model")
    return {
        "id": image_id,
        "theme_id": theme_id,
        "url": versioned_public_url(path, f"themes/{theme_id}/{collection}/{image_id}.jpg"),
        "prompt": prompt if isinstance(prompt, str) else "",
        "model": model if isinstance(model, str) else "",
        "created_at": item.get("created_at") if isinstance(item.get("created_at"), (int, float)) else 0,
    }


def list_theme_stills(themes_dir: Path, collection: str = "backgrounds") -> list[dict]:
    if not themes_dir.is_dir():
        return []
    rows: list[dict] = []
    for theme_dir in sorted(themes_dir.iterdir()):
        if not theme_dir.is_dir() or theme_dir.name.startswith("."):
            continue
        for item in _read_index(_index_path(themes_dir, theme_dir.name, collection)):
            public = _public_item(themes_dir, theme_dir.name, item, collection)
            if public is not None:
                rows.append(public)
    rows.sort(key=lambda row: row["created_at"], reverse=True)
    return rows


def list_theme_backgrounds(themes_dir: Path) -> list[dict]:
    return list_theme_stills(themes_dir, "backgrounds")


def list_theme_biquinis(themes_dir: Path) -> list[dict]:
    return list_theme_stills(themes_dir, "biquinis")


def list_theme_dresses(themes_dir: Path) -> list[dict]:
    return list_theme_stills(themes_dir, "dresses")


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


def gallery_biquini_prompt(theme_label: str, variation: str = "") -> str:
    """Swimsuit reference only. A later game copies the suit, not a girl."""
    scenery = (theme_label or "").strip() or "stylish"
    hint = f" {variation.strip()}." if variation.strip() else ""
    return (
        f"A single {scenery} themed bikini swimsuit, front view, product reference photo. "
        f"No person, no face, no body, no mannequin. "
        f"The full swimsuit is visible on a plain light background: top and bottom, "
        f"colours, pattern, straps, ties, and trims. "
        f"Photorealistic, soft studio lighting, 9:16 vertical, suitable as a "
        f"scratch-card bikini reference.{hint}"
    )


def _photo_card_prompt(theme_label: str, custom: str, scene: str) -> str:
    """Theme room plus one lighting variation, unless this single image has its own prompt."""
    if custom:
        return f"{custom}, {scene}" if scene else custom
    return gallery_room_prompt(theme_label, scene)


def gallery_dress_prompt(theme_label: str, variation: str = "") -> str:
    """Costume reference only. A later game copies the outfit, not a girl."""
    scenery = (theme_label or "").strip() or "stylish"
    hint = f" {variation.strip()}." if variation.strip() else ""
    return (
        f"A single {scenery} themed costume, front view, product reference photo. "
        f"No person, no face, no body, no mannequin. "
        f"The full outfit is visible on a plain light background: top, skirt or trousers, "
        f"colours, pattern, and trims. "
        f"Photorealistic, soft studio lighting, 9:16 vertical, suitable as a "
        f"scratch-card clothes reference.{hint}"
    )


def _reference_prompt(theme_label: str, custom: str, scene: str, blank) -> str:
    if custom:
        return f"{custom}, {scene}" if scene else custom
    return blank(theme_label, scene)


def _biquini_prompt(theme_label: str, custom: str, scene: str) -> str:
    return _reference_prompt(theme_label, custom, scene, gallery_biquini_prompt)


def _dress_prompt(theme_label: str, custom: str, scene: str) -> str:
    return _reference_prompt(theme_label, custom, scene, gallery_dress_prompt)


def _plan_stills(
    db: Session,
    themes_dir: Path,
    *,
    theme_id: str,
    image_model: str,
    prompt: str,
    count: int,
    noun: str,
    prompt_for,
    plural: str = "",
) -> list[ThemeBackgroundPlan]:
    if count < 1 or count > _COUNT_MAX:
        raise HTTPException(status_code=400, detail=f"Choose between 1 and 10 {plural or noun + 's'}")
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
            final_prompt=prompt_for(scenery, custom, variations[slot_id].scene),
        )
        for slot_id in slot_ids
    ]


def plan_theme_backgrounds(
    db: Session,
    themes_dir: Path,
    *,
    theme_id: str,
    image_model: str,
    prompt: str = "",
    count: int = 1,
) -> list[ThemeBackgroundPlan]:
    return _plan_stills(
        db,
        themes_dir,
        theme_id=theme_id,
        image_model=image_model,
        prompt=prompt,
        count=count,
        noun="background",
        prompt_for=_photo_card_prompt,
    )


def plan_theme_biquinis(
    db: Session,
    themes_dir: Path,
    *,
    theme_id: str,
    image_model: str,
    prompt: str = "",
    count: int = 1,
) -> list[ThemeBackgroundPlan]:
    return _plan_stills(
        db,
        themes_dir,
        theme_id=theme_id,
        image_model=image_model,
        prompt=prompt,
        count=count,
        noun="biquini",
        prompt_for=_biquini_prompt,
    )


def plan_theme_dresses(
    db: Session,
    themes_dir: Path,
    *,
    theme_id: str,
    image_model: str,
    prompt: str = "",
    count: int = 1,
) -> list[ThemeBackgroundPlan]:
    return _plan_stills(
        db,
        themes_dir,
        theme_id=theme_id,
        image_model=image_model,
        prompt=prompt,
        count=count,
        noun="dress",
        prompt_for=_dress_prompt,
        plural="dresses",
    )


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


def _jpeg_still(data: bytes, *, noun: str = "background") -> bytes:
    from PIL import Image, UnidentifiedImageError

    label = noun[:1].upper() + noun[1:]
    if not data:
        raise HTTPException(status_code=400, detail=f"Uploaded {noun} is empty")
    if len(data) > _UPLOAD_MAX_BYTES:
        raise HTTPException(status_code=400, detail=f"{label} image is too large")
    try:
        with Image.open(io.BytesIO(data)) as image:
            rgb = image.convert("RGB")
            rgb.thumbnail((_STILL_MAX_PX, _STILL_MAX_PX), Image.Resampling.LANCZOS)
            out = io.BytesIO()
            rgb.save(out, format="JPEG", quality=92, optimize=True)
    except (UnidentifiedImageError, OSError, ValueError) as exc:
        raise HTTPException(status_code=400, detail=f"{label} must be JPG, PNG, or WebP") from exc
    return out.getvalue()


def _store_still(
    themes_dir: Path,
    theme_id: str,
    image_id: str,
    jpeg: bytes,
    *,
    prompt: str,
    model: str,
    collection: str = "backgrounds",
    noun: str = "background",
) -> dict:
    folder = _folder(themes_dir, theme_id, collection)
    folder.mkdir(parents=True, exist_ok=True)
    path = folder / f"{image_id}.jpg"
    row = {
        "id": image_id,
        "prompt": prompt,
        "model": model,
        "created_at": round(time.time(), 3),
    }
    index = _index_path(themes_dir, theme_id, collection)
    with _lock_for(theme_id, collection):
        rows = _read_index(index)
        try:
            path.write_bytes(jpeg)
            rows.append(row)
            _write_index(index, rows)
        except Exception:
            path.unlink(missing_ok=True)
            raise
    saved = _public_item(themes_dir, theme_id, row, collection)
    if saved is None:
        path.unlink(missing_ok=True)
        raise RuntimeError(f"The {noun} image was not written")
    return saved


def _generate_and_store(
    themes_dir: Path,
    plan: ThemeBackgroundPlan,
    *,
    collection: str = "backgrounds",
    noun: str = "background",
) -> dict:
    """Generate one still, then index it. A bad index is checked before the model runs.

    If indexing fails after the JPEG is written, that file is removed so it cannot
    sit on disk outside index.json.
    """
    folder = _folder(themes_dir, plan.theme_id, collection)
    folder.mkdir(parents=True, exist_ok=True)
    _read_index(_index_path(themes_dir, plan.theme_id, collection))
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
        if not out.is_file():
            raise RuntimeError(f"The {noun} image was not written")
        return _store_still(
            themes_dir,
            plan.theme_id,
            image_id,
            out.read_bytes(),
            prompt=plan.prompt,
            model=plan.model_id,
            collection=collection,
            noun=noun,
        )
    except Exception:
        out.unlink(missing_ok=True)
        raise


def create_theme_background(themes_dir: Path, plan: ThemeBackgroundPlan) -> dict:
    return _generate_and_store(themes_dir, plan)


def _save_upload(
    db: Session,
    themes_dir: Path,
    theme_id: str,
    data: bytes,
    *,
    collection: str,
    noun: str,
) -> dict:
    theme = get_theme(db, themes_dir, theme_id)
    jpeg = _jpeg_still(data, noun=noun)
    return _store_still(
        themes_dir,
        theme.id,
        _new_image_id(theme.id, "upload"),
        jpeg,
        prompt="",
        model="",
        collection=collection,
        noun=noun,
    )


def save_uploaded_theme_background(
    db: Session,
    themes_dir: Path,
    theme_id: str,
    data: bytes,
) -> dict:
    return _save_upload(
        db,
        themes_dir,
        theme_id,
        data,
        collection="backgrounds",
        noun="background",
    )


def save_uploaded_theme_biquini(
    db: Session,
    themes_dir: Path,
    theme_id: str,
    data: bytes,
) -> dict:
    return _save_upload(
        db,
        themes_dir,
        theme_id,
        data,
        collection="biquinis",
        noun="biquini",
    )


def save_uploaded_theme_dress(
    db: Session,
    themes_dir: Path,
    theme_id: str,
    data: bytes,
) -> dict:
    return _save_upload(
        db,
        themes_dir,
        theme_id,
        data,
        collection="dresses",
        noun="dress",
    )


def _create_many(
    themes_dir: Path,
    plans: list[ThemeBackgroundPlan],
    *,
    noun: str,
    create_one,
) -> list[dict]:
    saved: list[dict] = []
    failures: list[str] = []
    total = len(plans)
    stopped = False
    last_index = 0
    for index, plan in enumerate(plans, start=1):
        last_index = index
        print(f"Gallery {noun} {index}/{total} starting")
        try:
            saved.append(create_one(themes_dir, plan))
        except HTTPException as exc:
            detail = exc.detail if isinstance(exc.detail, str) else str(exc.detail)
            print(f"Gallery {noun} {index}/{total} failed: {detail}")
            failures.append(f"{index}: {detail}")
            if exc.status_code == 409:
                stopped = True
                break
        except Exception as exc:
            print(f"Gallery {noun} {index}/{total} failed: {exc}")
            failures.append(f"{index}: {exc}")
    if failures:
        message = f"Saved {len(saved)} of {total}. " + "; ".join(failures)
        if stopped and last_index < total:
            message += f" Did not start {total - last_index} more."
        raise RuntimeError(message)
    return saved


def create_theme_backgrounds(themes_dir: Path, plans: list[ThemeBackgroundPlan]) -> list[dict]:
    return _create_many(themes_dir, plans, noun="background", create_one=create_theme_background)


def _create_reference(
    themes_dir: Path,
    plan: ThemeBackgroundPlan,
    *,
    collection: str,
    noun: str,
) -> dict:
    return _generate_and_store(themes_dir, plan, collection=collection, noun=noun)


def create_theme_biquini(themes_dir: Path, plan: ThemeBackgroundPlan) -> dict:
    return _create_reference(themes_dir, plan, collection="biquinis", noun="biquini")


def create_theme_biquinis(themes_dir: Path, plans: list[ThemeBackgroundPlan]) -> list[dict]:
    return _create_many(themes_dir, plans, noun="biquini", create_one=create_theme_biquini)


def create_theme_dress(themes_dir: Path, plan: ThemeBackgroundPlan) -> dict:
    return _create_reference(themes_dir, plan, collection="dresses", noun="dress")


def create_theme_dresses(themes_dir: Path, plans: list[ThemeBackgroundPlan]) -> list[dict]:
    return _create_many(themes_dir, plans, noun="dress", create_one=create_theme_dress)


def _delete_still(themes_dir: Path, theme_id: str, image_id: str, *, collection: str, label: str) -> None:
    slug = safe_theme_id(theme_id)
    if not _IMAGE_ID.fullmatch(image_id):
        raise HTTPException(status_code=404, detail=f"{label} not found")
    index = _index_path(themes_dir, slug, collection)
    with _lock_for(slug, collection):
        rows = _read_index(index)
        kept = [item for item in rows if item.get("id") != image_id]
        if len(kept) == len(rows):
            raise HTTPException(status_code=404, detail=f"{label} not found")
        (_folder(themes_dir, slug, collection) / f"{image_id}.jpg").unlink(missing_ok=True)
        _write_index(index, kept)


def delete_theme_background(themes_dir: Path, theme_id: str, image_id: str) -> None:
    _delete_still(themes_dir, theme_id, image_id, collection="backgrounds", label="Background")


def delete_theme_biquini(themes_dir: Path, theme_id: str, image_id: str) -> None:
    _delete_still(themes_dir, theme_id, image_id, collection="biquinis", label="Biquini")


def delete_theme_dress(themes_dir: Path, theme_id: str, image_id: str) -> None:
    _delete_still(themes_dir, theme_id, image_id, collection="dresses", label="Dress")
