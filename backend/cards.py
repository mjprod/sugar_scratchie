from __future__ import annotations

import json
import re
import shutil
import uuid
from pathlib import Path
from typing import Literal
from urllib.parse import quote

from fastapi import HTTPException, UploadFile
from pydantic import BaseModel, Field

from backend.services.video_prep import hd_variant_path


CARD_ID_PATTERN = re.compile(r"^[a-z][a-z0-9_]*$")
# Postgres INTEGER ceiling for card prices.
CARD_PRICE_MAX = 2_147_483_647

CardTier = Literal["standard", "premium", "ultra"]
CardStatus = Literal["published", "unpublished"]
CARD_STATUSES = ("published", "unpublished")

ORIGINAL_ID = "original"
ORIGINAL_BACKGROUND = "public/cards/ai girl 2.mp4"
ORIGINAL_FOREGROUND = "public/cards/Green bg sample 2 swap.mp4"
ORIGINAL_MESH = "tracked-mesh.json"


class PhotoInfo(BaseModel):
    id: str
    src: str


class CardInfo(BaseModel):
    id: str
    label: str
    background: str
    foreground: str
    # Player "HD videos" twins; set only when both exist (same timing as the pair above).
    background_hd: str | None = None
    foreground_hd: str | None = None
    mesh: str
    has_mesh: bool
    model_id: str | None = None
    sort_order: int = 0
    photos: list[PhotoInfo] = Field(default_factory=list)
    # Catalog theme id (e.g. "police"), persisted on card meta.
    theme_id: str | None = None
    # Collection trailer preview clip (separate from game background/foreground).
    trailer: str | None = None
    # Still first-frame poster for the trailer (Safari-friendly collection face).
    trailerPoster: str | None = None
    # Still first-frame poster for the motion clip (foreground/background face).
    motionPoster: str | None = None
    # Diamonds. `price` is the first play (the unlock for premium / ultra cards).
    price: int = 0
    tier: CardTier = "standard"
    replay_price: int = 0
    max_win: int = 0
    # published: in the store. unpublished: hidden unless already owned or played.
    status: CardStatus = "published"


class CreateCardRequest(BaseModel):
    id: str = Field(min_length=1, max_length=64)
    label: str = Field(min_length=1, max_length=120)
    background: str
    foreground: str
    model_id: str | None = None
    theme_id: str | None = None
    price: int = Field(default=0, ge=0, le=CARD_PRICE_MAX)
    tier: CardTier = "standard"
    replay_price: int = Field(default=0, ge=0, le=CARD_PRICE_MAX)
    max_win: int = Field(default=0, ge=0, le=CARD_PRICE_MAX)


class UpdateCardRequest(BaseModel):
    label: str | None = Field(default=None, min_length=1, max_length=120)
    background: str | None = None
    foreground: str | None = None
    model_id: str | None = None
    theme_id: str | None = None
    sort_order: int | None = None
    price: int | None = Field(default=None, ge=0, le=CARD_PRICE_MAX)
    tier: CardTier | None = None
    replay_price: int | None = Field(default=None, ge=0, le=CARD_PRICE_MAX)
    max_win: int | None = Field(default=None, ge=0, le=CARD_PRICE_MAX)
    status: CardStatus | None = None


class ReorderCardsRequest(BaseModel):
    card_ids: list[str] = Field(min_length=1)


PHOTO_EXTENSIONS = {".jpg", ".jpeg", ".png", ".webp"}
TRAILER_EXTENSIONS = {".mp4", ".webm"}
TRAILER_POSTER_STEM = "trailer-poster"
MOTION_POSTER_STEM = "motion-poster"


def relative(root: Path, path: Path) -> str:
    return path.resolve().relative_to(root.resolve()).as_posix()


def safe_card_id(value: str) -> str:
    slug = re.sub(r"[^a-z0-9_]+", "_", value.strip().lower()).strip("_")
    if not slug or not CARD_ID_PATTERN.match(slug):
        raise HTTPException(
            status_code=400,
            detail="Card id must start with a letter and contain only lowercase letters, numbers, and underscores",
        )
    return slug


def strip_media_query(value: str) -> str:
    """Drop a ``?v=`` cache-bust (or any query/fragment) from a media path or URL."""
    return re.split(r"[?#]", value, maxsplit=1)[0].strip()


def public_url(workspace_path: str) -> str:
    trimmed = workspace_path.strip()
    cut = re.search(r"[?#]", trimmed)
    path_part, suffix = (trimmed[: cut.start()], trimmed[cut.start() :]) if cut else (trimmed, "")
    if path_part.startswith("public/"):
        path_part = path_part.removeprefix("public/")
    parts = [part for part in path_part.split("/") if part]
    encoded = "/".join(quote(part) for part in parts)
    return f"/{encoded}{suffix}"


def media_mtime_version(path: Path) -> int:
    try:
        return int(path.stat().st_mtime)
    except OSError:
        return 0


def versioned_public_url(path: Path, workspace_rel: str) -> str:
    """Site URL (/cards/...) with ?v=mtime when the file exists."""
    url = public_url(workspace_rel)
    version = media_mtime_version(path) if path.is_file() else 0
    if version > 0:
        return f"{url}?v={version}"
    return url


def versioned_workspace_path(root: Path, path: Path) -> str:
    """Workspace path (public/cards/...) with ?v=mtime for motion-card video fields."""
    rel = relative(root, path)
    version = media_mtime_version(path) if path.is_file() else 0
    if version > 0:
        return f"{rel}?v={version}"
    return rel


def version_public_src(root: Path, src: str | None) -> str | None:
    """Refresh ?v= from disk for a stored public media URL (photo-scratch index entries)."""
    if not src:
        return None
    base = strip_media_query(src)
    if not base:
        return None
    path = _resolve_public_media(root, base)
    if not path.is_file():
        return base
    url = base if base.startswith("/") else public_url(base)
    version = media_mtime_version(path)
    if version > 0:
        return f"{url}?v={version}"
    return url


def find_card_trailer(card_dir: Path, card_id: str) -> str | None:
    for ext in TRAILER_EXTENSIONS:
        candidate = card_dir / f"trailer{ext}"
        if candidate.is_file():
            return versioned_public_url(candidate, f"cards/{card_id}/trailer{ext}")
    return None


def find_card_trailer_poster(card_dir: Path, card_id: str) -> str | None:
    for ext in PHOTO_EXTENSIONS:
        candidate = card_dir / f"{TRAILER_POSTER_STEM}{ext}"
        if candidate.is_file():
            return versioned_public_url(
                candidate, f"cards/{card_id}/{TRAILER_POSTER_STEM}{ext}"
            )
    return None


def remove_card_trailer_poster_files(card_dir: Path) -> bool:
    removed = False
    for ext in PHOTO_EXTENSIONS:
        path = card_dir / f"{TRAILER_POSTER_STEM}{ext}"
        if path.is_file():
            path.unlink()
            removed = True
    return removed


def find_card_motion_poster(card_dir: Path, card_id: str) -> str | None:
    for ext in PHOTO_EXTENSIONS:
        candidate = card_dir / f"{MOTION_POSTER_STEM}{ext}"
        if candidate.is_file():
            return versioned_public_url(
                candidate, f"cards/{card_id}/{MOTION_POSTER_STEM}{ext}"
            )
    return None


def remove_card_motion_poster_files(card_dir: Path) -> bool:
    removed = False
    for ext in PHOTO_EXTENSIONS:
        path = card_dir / f"{MOTION_POSTER_STEM}{ext}"
        if path.is_file():
            path.unlink()
            removed = True
    return removed


def mesh_names(mesh_dir: Path) -> set[str]:
    if not mesh_dir.exists():
        return set()
    return {path.name for path in mesh_dir.glob("*.json") if path.name != "index.json"}


def resolve_source(root: Path, value: str) -> Path:
    path = Path(strip_media_query(value))
    if not path.is_absolute():
        path = root / path
    resolved = path.resolve()
    if root.resolve() not in resolved.parents and resolved != root.resolve():
        raise HTTPException(status_code=400, detail=f"Path is outside the project: {value}")
    if not resolved.is_file():
        raise HTTPException(status_code=404, detail=f"Video not found: {value}")
    return resolved


def copy_video(source: Path, target: Path) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(source, target)


def card_paths(root: Path, cards_dir: Path, card_id: str) -> tuple[Path, Path]:
    if card_id == ORIGINAL_ID:
        return root / ORIGINAL_BACKGROUND, root / ORIGINAL_FOREGROUND
    card_dir = cards_dir / card_id
    return card_dir / "background.mp4", card_dir / "foreground.mp4"


def card_hd_paths(root: Path, cards_dir: Path, card_id: str) -> tuple[Path, Path] | None:
    """The card's HD video twins, or None unless both exist."""
    background, foreground = card_paths(root, cards_dir, card_id)
    hd_background, hd_foreground = hd_variant_path(background), hd_variant_path(foreground)
    if hd_background.is_file() and hd_foreground.is_file():
        return hd_background, hd_foreground
    return None


def card_directory(cards_dir: Path, card_id: str) -> Path:
    if card_id == ORIGINAL_ID:
        return cards_dir
    return cards_dir / card_id


def card_photos_dir(cards_dir: Path, card_id: str) -> Path:
    if card_id == ORIGINAL_ID:
        raise HTTPException(status_code=400, detail="Cannot add photos to the original card")
    return cards_dir / card_id / "photos"


def compress_card(
    root: Path,
    cards_dir: Path,
    card_id: str,
    *,
    write_webm: bool = False,
    compress_preset: str = "mobile",
) -> None:
    """Re-encode a card's background/foreground with VideoSquash, same as Finalize.

    Originals are backed up under .video-backups/ before being overwritten (a
    wider existing backup is kept). SD replaces the card MP4s. HD is written
    beside them as `*.hd.mp4`. `write_webm` and `compress_preset` are ignored.
    """
    del write_webm, compress_preset
    from backend.services.video_prep import (
        backup_video,
        drop_out_of_sync_hd_variants,
        install_squash_clip,
        require_delivery_aspect,
    )
    from backend.services.videosquash import encode_files, result_for

    background, foreground = card_paths(root, cards_dir, card_id)
    if not background.is_file() or not foreground.is_file():
        raise HTTPException(status_code=404, detail=f"Card videos not found: {card_id}")

    backup_dir = root / ".video-backups"
    output_dir = root / ".tmp" / "videosquash" / card_id / uuid.uuid4().hex
    output_dir.mkdir(parents=True)
    try:
        encoded = encode_files([background, foreground], output_dir)
        background_encoded = result_for(encoded, background)
        foreground_encoded = result_for(encoded, foreground)
        require_delivery_aspect(Path(str(background_encoded["sd"])), role="SD background")
        require_delivery_aspect(Path(str(foreground_encoded["sd"])), role="SD foreground")
        backup_video(background, backup_dir)
        backup_video(foreground, backup_dir)
        # The original card's demo files never grew HD twins.
        publish_hd = card_id != ORIGINAL_ID
        install_squash_clip(
            encoded=background_encoded, dst=background, role="background", write_hd=publish_hd
        )
        install_squash_clip(
            encoded=foreground_encoded, dst=foreground, role="foreground", write_hd=publish_hd
        )
        if publish_hd:
            drop_out_of_sync_hd_variants(background, foreground)
    finally:
        shutil.rmtree(output_dir, ignore_errors=True)


def backfill_card_hd_variants(root: Path, cards_dir: Path, card_id: str) -> dict:
    """Build a published card's HD twins from its pre-finalize originals in
    .video-backups/. Kept only if they match the live clips' footage, fps and
    frame count."""
    from backend.services.video_prep import (
        align_clip_to_reference,
        drop_out_of_sync_hd_variants,
        write_hd_variants,
    )

    background, foreground = card_paths(root, cards_dir, card_id)
    if card_id == ORIGINAL_ID or not background.is_file() or not foreground.is_file():
        return {"card_id": card_id, "available": False, "reason": "card videos missing"}
    backup_dir = root / ".video-backups"
    background_src = backup_dir / f"{card_id}_{background.name}"
    foreground_src = backup_dir / f"{card_id}_{foreground.name}"
    if not background_src.is_file() or not foreground_src.is_file():
        return {"card_id": card_id, "available": False, "reason": "no originals in .video-backups"}

    work_dir = root / ".tmp" / "hd-backfill" / card_id
    try:
        aligned_fg = align_clip_to_reference(
            background_src, foreground_src, work_dir / "foreground-aligned.mp4"
        )
        report = write_hd_variants(
            background_src=background_src,
            foreground_src=aligned_fg,
            background_dst=background,
            foreground_dst=foreground,
            work_dir=work_dir,
        )
    finally:
        shutil.rmtree(work_dir, ignore_errors=True)
    available = drop_out_of_sync_hd_variants(background, foreground)
    reason = report.get("reason") or ("" if available else "originals don't match the live clips")
    return {"card_id": card_id, "available": available, "reason": reason}


PHOTO_SCRATCH_SLOT_COUNT = 10
# Must match PHOTO_SYMBOL_POINT_COUNT in backend/services/mesh_symbols.py.
PHOTO_SYMBOL_POINT_COUNT = 16
PHOTO_SCRATCH_LAYER_NAMES = {"background", "bikini", "clothes"}

# Maps logical layer → (approved_field, pending_field)
PHOTO_SCRATCH_PENDING_FIELDS = {
    "background": ("background", "pending_bg"),
    "bikini": ("bikini", "pending_bikini"),
    "clothes": ("clothes", "pending_clothes"),
}


class PhotoScratchImageChoice(BaseModel):
    """One Grok or Seedream still waiting for the operator to pick it."""

    model: str
    label: str
    src: str


class PhotoScratchSlot(BaseModel):
    id: str
    label: str
    background: str | None = None
    bikini: str | None = None
    clothes: str | None = None
    pending_bg: str | None = None
    pending_bikini: str | None = None
    pending_clothes: str | None = None
    pending_bg_choices: list[PhotoScratchImageChoice] = Field(default_factory=list)
    pending_bikini_choices: list[PhotoScratchImageChoice] = Field(default_factory=list)
    pending_clothes_choices: list[PhotoScratchImageChoice] = Field(default_factory=list)
    # Optional per-layer custom AI prompts for this slot.
    prompt_background: str | None = None
    prompt_bikini: str | None = None
    prompt_clothes: str | None = None
    # Optional clothes reference image (workspace path or URL) captioned into the top prompt.
    clothes_ref: str | None = None
    # Whole-number price shown in the game UI; copied to the catalog on publish.
    card_price: int | None = None
    # Per-slot static photo mesh (not the motion-card video mesh).
    mesh: str | None = None
    has_symbols: bool = False
    # Bikini + clothes are RGBA cutouts (girl without background) for the game.
    has_cutout: bool = False
    # Derived cutout PNG URLs (not stored in index — originals stay on bikini/clothes).
    bikini_cutout: str | None = None
    clothes_cutout: str | None = None
    # Pristine pre-zoom cutouts (Zooming live preview source).
    bikini_cutout_src: str | None = None
    clothes_cutout_src: str | None = None
    # Top warped onto bikini pose (before cutout).
    has_match: bool = False
    clothes_matched: str | None = None
    # Difference |bikini − matched| + 50/50 blend (Picture Flow Match QA).
    match_overlay: str | None = None
    match_blend: str | None = None
    match_pose_ok: bool = False
    match_iou: float | None = None
    # How Match produced the plates ("as-is" = approved layers used untouched).
    match_method: str | None = None
    # Picture Flow Adjust step confirmed (or cutout already exists — legacy).
    has_adjust: bool = False
    # Last manual nudge applied during match (from match_meta.json).
    match_nudge_scale: float | None = None
    match_nudge_tx: float | None = None
    match_nudge_ty: float | None = None
    # Picture Flow Zooming step confirmed (or mesh already exists — legacy).
    has_zoom: bool = False
    # Last zoom applied to cutouts (from zoom_meta.json).
    zoom_scale: float | None = None
    zoom_tx: float | None = None
    zoom_ty: float | None = None


PHOTO_SCRATCH_PROMPT_FIELDS = {
    "background": "prompt_background",
    "bikini": "prompt_bikini",
    "clothes": "prompt_clothes",
}

PHOTO_SCRATCH_CHOICE_FIELDS = {
    "background": "pending_bg_choices",
    "bikini": "pending_bikini_choices",
    "clothes": "pending_clothes_choices",
}


def _photo_choice_list(root: Path, raw: object) -> list[PhotoScratchImageChoice]:
    if not isinstance(raw, list):
        return []
    choices: list[PhotoScratchImageChoice] = []
    for item in raw:
        if not isinstance(item, dict):
            continue
        src = version_public_src(root, _optional_str(item.get("src")))
        model = _optional_str(item.get("model"))
        if not src or not model:
            continue
        label = _optional_str(item.get("label")) or model
        choices.append(PhotoScratchImageChoice(model=model, label=label, src=src))
    return choices


def _optional_str(value: object) -> str | None:
    if value is None:
        return None
    text = str(value).strip()
    return text or None


def optional_card_price(value: object) -> int | None:
    if isinstance(value, bool) or not isinstance(value, int):
        return None
    if value < 0 or value > CARD_PRICE_MAX:
        return None
    return value


def _legacy_photo_scratch_dir(sets_dir: Path, set_id: str) -> Path:
    return _photo_scratch_root(sets_dir) / "public" / "cards" / set_id / "photo-scratch"


def photo_scratch_workshop_has_content(path: Path) -> bool:
    """True when a workshop folder exists and is not an empty mkdir placeholder."""
    if not path.is_dir():
        return False
    try:
        return any(path.iterdir())
    except OSError:
        return False


def _photo_scratch_dir(sets_dir: Path, set_id: str) -> Path:
    """Workshop root for one set (prefers photo-scratch/<id>, else legacy card folder)."""
    new_home = sets_dir / set_id
    legacy = _legacy_photo_scratch_dir(sets_dir, set_id)
    new_has = photo_scratch_workshop_has_content(new_home)
    legacy_has = photo_scratch_workshop_has_content(legacy)
    if legacy_has and not new_has:
        return legacy
    if new_has:
        return new_home
    if legacy.is_dir():
        return legacy
    return new_home


def _photo_scratch_public_prefix(sets_dir: Path, set_id: str) -> str:
    home = _photo_scratch_dir(sets_dir, set_id)
    if home == _legacy_photo_scratch_dir(sets_dir, set_id):
        return f"cards/{set_id}/photo-scratch"
    return f"photo-scratch/{set_id}"


def _photo_scratch_public_rel(sets_dir: Path, set_id: str, *parts: str) -> str:
    return "/".join((_photo_scratch_public_prefix(sets_dir, set_id), *parts))


def _photo_scratch_index_path(sets_dir: Path, set_id: str) -> Path:
    return _photo_scratch_dir(sets_dir, set_id) / "index.json"


def _default_slot_label(slot_id: str, theme: str = "") -> str:
    """Generic photo name — not tied to a motion-card theme."""
    del theme
    num = slot_id.replace("slot_", "")
    base = str(int(num)) if num.isdigit() else num
    return f"Photo {base}"


_THEME_SLOT_LABEL = re.compile(r"^.+\s+[–-]\s*\d+$")


def _slot_display_label(slot_id: str, stored: object, theme: str = "") -> str:
    """Prefer Photo N; rewrite legacy theme-prefixed labels like 'Nurse – 1'."""
    generic = _default_slot_label(slot_id, theme)
    text = stored.strip() if isinstance(stored, str) else ""
    if not text or _THEME_SLOT_LABEL.fullmatch(text):
        return generic
    return text


def _read_photo_scratch_index(sets_dir: Path, set_id: str) -> list[dict]:
    path = _photo_scratch_index_path(sets_dir, set_id)
    if not path.exists():
        return []
    try:
        data = json.loads(path.read_text())
        if isinstance(data, list):
            return data
    except Exception:
        pass
    return []


def list_photo_scratch_thumb_urls(sets_dir: Path, set_id: str) -> list[str]:
    """Fast collection thumbs from index.json only (no per-slot FS probes)."""
    raw = {
        entry["id"]: entry
        for entry in _read_photo_scratch_index(sets_dir, set_id)
        if isinstance(entry, dict) and isinstance(entry.get("id"), str)
    }
    urls: list[str] = []
    for index in range(PHOTO_SCRATCH_SLOT_COUNT):
        slot_id = f"slot_{index + 1:02d}"
        entry = raw.get(slot_id) or {}
        thumb = (
            entry.get("clothes")
            or entry.get("pending_clothes")
            or entry.get("bikini")
            or entry.get("pending_bikini")
            or entry.get("background")
            or entry.get("pending_bg")
            or ""
        )
        urls.append(thumb.strip() if isinstance(thumb, str) else "")
    return urls


_PHOTO_SCRATCH_LAYER_KEYS = (
    "background",
    "bikini",
    "clothes",
    "pending_bg",
    "pending_bikini",
    "pending_clothes",
)


def _slot_entry_layers_complete(entry: dict) -> bool:
    return bool(entry.get("background") and entry.get("bikini") and entry.get("clothes"))


def _slot_entry_has_any_layer(entry: dict) -> bool:
    return any(entry.get(key) for key in _PHOTO_SCRATCH_LAYER_KEYS)


def photo_scratch_slot_mesh_path(sets_dir: Path, set_id: str, slot_id: str) -> Path:
    return _photo_scratch_dir(sets_dir, set_id) / slot_id / "mesh.json"


def photo_scratch_slot_mesh_url(
    sets_dir: Path, set_id: str, slot_id: str
) -> str:
    rel = _photo_scratch_public_rel(sets_dir, set_id, slot_id, "mesh.json")
    return public_url(rel)


def _photo_scratch_root(sets_dir: Path) -> Path:
    return sets_dir.parent.parent


def photo_scratch_slot_has_mesh(sets_dir: Path, set_id: str, slot_id: str) -> bool:
    return photo_scratch_slot_mesh_path(sets_dir, set_id, slot_id).is_file()


def photo_scratch_slot_layers_complete(slot: PhotoScratchSlot) -> bool:
    return bool(slot.background and slot.bikini and slot.clothes)


def photo_scratch_slot_matched_clothes_path(
    sets_dir: Path, set_id: str, slot_id: str
) -> Path:
    return _photo_scratch_dir(sets_dir, set_id) / slot_id / "clothes_matched.jpg"


def photo_scratch_slot_matched_clothes_url(
    sets_dir: Path, set_id: str, slot_id: str
) -> str:
    path = photo_scratch_slot_matched_clothes_path(sets_dir, set_id, slot_id)
    rel = _photo_scratch_public_rel(sets_dir, set_id, slot_id, "clothes_matched.jpg")
    return versioned_public_url(path, rel)


def photo_scratch_slot_matched_bikini_path(
    sets_dir: Path, set_id: str, slot_id: str
) -> Path:
    return _photo_scratch_dir(sets_dir, set_id) / slot_id / "bikini_matched.jpg"


def photo_scratch_slot_match_overlay_path(
    sets_dir: Path, set_id: str, slot_id: str
) -> Path:
    return _photo_scratch_dir(sets_dir, set_id) / slot_id / "match_overlay.jpg"


def photo_scratch_slot_match_overlay_url(
    sets_dir: Path, set_id: str, slot_id: str
) -> str:
    path = photo_scratch_slot_match_overlay_path(sets_dir, set_id, slot_id)
    rel = _photo_scratch_public_rel(sets_dir, set_id, slot_id, "match_overlay.jpg")
    return versioned_public_url(path, rel)


def photo_scratch_slot_match_blend_path(
    sets_dir: Path, set_id: str, slot_id: str
) -> Path:
    return _photo_scratch_dir(sets_dir, set_id) / slot_id / "match_blend.jpg"


def photo_scratch_slot_match_blend_url(
    sets_dir: Path, set_id: str, slot_id: str
) -> str:
    path = photo_scratch_slot_match_blend_path(sets_dir, set_id, slot_id)
    rel = _photo_scratch_public_rel(sets_dir, set_id, slot_id, "match_blend.jpg")
    return versioned_public_url(path, rel)


def photo_scratch_slot_match_meta_path(
    sets_dir: Path, set_id: str, slot_id: str
) -> Path:
    return _photo_scratch_dir(sets_dir, set_id) / slot_id / "match_meta.json"


def photo_scratch_slot_garment_mask_path(
    sets_dir: Path, set_id: str, slot_id: str
) -> Path:
    return _photo_scratch_dir(sets_dir, set_id) / slot_id / "garment_mask.png"


def photo_scratch_slot_has_match(sets_dir: Path, set_id: str, slot_id: str) -> bool:
    return photo_scratch_slot_matched_clothes_path(sets_dir, set_id, slot_id).is_file()


def _read_match_meta(sets_dir: Path, set_id: str, slot_id: str) -> dict:
    path = photo_scratch_slot_match_meta_path(sets_dir, set_id, slot_id)
    if not path.is_file():
        return {}
    try:
        data = json.loads(path.read_text())
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _write_match_meta(sets_dir: Path, set_id: str, slot_id: str, meta: dict) -> None:
    path = photo_scratch_slot_match_meta_path(sets_dir, set_id, slot_id)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(meta, indent=2) + "\n")


def photo_scratch_slot_has_adjust(sets_dir: Path, set_id: str, slot_id: str) -> bool:
    """Adjust step done when confirmed, or cutout already exists (legacy slots)."""
    if photo_scratch_slot_has_cutout(sets_dir, set_id, slot_id):
        return True
    if not photo_scratch_slot_has_match(sets_dir, set_id, slot_id):
        return False
    return bool(_read_match_meta(sets_dir, set_id, slot_id).get("adjust_ok"))


def confirm_photo_scratch_slot_adjust(
    sets_dir: Path, set_id: str, slot_id: str, theme: str = ""
) -> PhotoScratchSlot:
    """Mark Match alignment as good enough to proceed to Cutout."""
    slots = list_photo_scratch_slots(sets_dir, set_id, theme)
    slot = _get_slot(slots, slot_id)
    if slot is None:
        raise HTTPException(status_code=404, detail=f"Slot not found: {slot_id}")
    if not photo_scratch_slot_has_match(sets_dir, set_id, slot_id):
        raise HTTPException(status_code=400, detail="Match bikini + top first")
    meta = _read_match_meta(sets_dir, set_id, slot_id)
    meta["adjust_ok"] = True
    _write_match_meta(sets_dir, set_id, slot_id, meta)
    return next(
        s for s in list_photo_scratch_slots(sets_dir, set_id, theme) if s.id == slot_id
    )


def photo_scratch_slot_cutout_path(
    sets_dir: Path, set_id: str, slot_id: str, layer: str
) -> Path:
    return _photo_scratch_dir(sets_dir, set_id) / slot_id / f"{layer}.png"


def photo_scratch_slot_cutout_src_path(
    sets_dir: Path, set_id: str, slot_id: str, layer: str
) -> Path:
    """Pristine cutout used as Zooming source (never overwritten by Apply scale)."""
    return _photo_scratch_dir(sets_dir, set_id) / slot_id / f"{layer}_src.png"


def photo_scratch_slot_cutout_url(
    sets_dir: Path, set_id: str, slot_id: str, layer: str
) -> str:
    path = photo_scratch_slot_cutout_path(sets_dir, set_id, slot_id, layer)
    rel = _photo_scratch_public_rel(sets_dir, set_id, slot_id, f"{layer}.png")
    return versioned_public_url(path, rel)


def photo_scratch_slot_cutout_src_url(
    sets_dir: Path, set_id: str, slot_id: str, layer: str
) -> str:
    path = photo_scratch_slot_cutout_src_path(sets_dir, set_id, slot_id, layer)
    rel = _photo_scratch_public_rel(sets_dir, set_id, slot_id, f"{layer}_src.png")
    return versioned_public_url(path, rel)


def photo_scratch_slot_zoom_meta_path(
    sets_dir: Path, set_id: str, slot_id: str
) -> Path:
    return _photo_scratch_dir(sets_dir, set_id) / slot_id / "zoom_meta.json"


def _read_zoom_meta(sets_dir: Path, set_id: str, slot_id: str) -> dict:
    path = photo_scratch_slot_zoom_meta_path(sets_dir, set_id, slot_id)
    if not path.is_file():
        return {}
    try:
        data = json.loads(path.read_text())
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _write_zoom_meta(sets_dir: Path, set_id: str, slot_id: str, meta: dict) -> None:
    path = photo_scratch_slot_zoom_meta_path(sets_dir, set_id, slot_id)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(meta, indent=2) + "\n")


def _protected_photo_scratch_layer_paths(
    root: Path | None, slot: PhotoScratchSlot | None
) -> set[Path]:
    """Filesystem paths that hold approved bikini/top uploads — never delete as cutouts."""
    if root is None or slot is None:
        return set()
    protected: set[Path] = set()
    for layer in ("bikini", "clothes"):
        src = getattr(slot, layer) or ""
        if not str(src).strip():
            continue
        path = _resolve_public_media(root, src)
        if path.is_file():
            protected.add(path.resolve())
    return protected


def _invalidate_photo_scratch_match_pipeline(
    sets_dir: Path,
    set_id: str,
    slot_id: str,
    *,
    root: Path | None = None,
    slot: PhotoScratchSlot | None = None,
) -> None:
    """Drop match/cutout/zoom/mesh artifacts when girl layers change."""
    protected = _protected_photo_scratch_layer_paths(root, slot)
    photo_scratch_slot_match_meta_path(sets_dir, set_id, slot_id).unlink(
        missing_ok=True
    )
    for path in (
        photo_scratch_slot_matched_clothes_path(sets_dir, set_id, slot_id),
        photo_scratch_slot_matched_bikini_path(sets_dir, set_id, slot_id),
        photo_scratch_slot_match_overlay_path(sets_dir, set_id, slot_id),
        photo_scratch_slot_match_blend_path(sets_dir, set_id, slot_id),
        photo_scratch_slot_garment_mask_path(sets_dir, set_id, slot_id),
        photo_scratch_slot_mesh_path(sets_dir, set_id, slot_id),
    ):
        path.unlink(missing_ok=True)
    for layer in ("bikini", "clothes"):
        cutout = photo_scratch_slot_cutout_path(sets_dir, set_id, slot_id, layer)
        if cutout.resolve() in protected:
            continue
        cutout.unlink(missing_ok=True)
    _clear_zoom_artifacts(sets_dir, set_id, slot_id)


def _clear_zoom_artifacts(sets_dir: Path, set_id: str, slot_id: str) -> None:
    photo_scratch_slot_zoom_meta_path(sets_dir, set_id, slot_id).unlink(
        missing_ok=True
    )
    for layer in ("bikini", "clothes"):
        photo_scratch_slot_cutout_src_path(sets_dir, set_id, slot_id, layer).unlink(
            missing_ok=True
        )


def _invalidate_mesh_after_zoom(sets_dir: Path, set_id: str, slot_id: str) -> None:
    """Zoom changes cutout geometry — mesh + embedded symbols must be rebuilt."""
    photo_scratch_slot_mesh_path(sets_dir, set_id, slot_id).unlink(missing_ok=True)


def photo_scratch_slot_has_cutout(
    sets_dir: Path, set_id: str, slot_id: str, *, validate_alpha: bool = True
) -> bool:
    """True when bikini + clothes RGBA cutout PNGs exist (girl without scene).

    Set validate_alpha=False for cheap card-list counts (file presence only).
    """
    bikini = photo_scratch_slot_cutout_path(sets_dir, set_id, slot_id, "bikini")
    clothes = photo_scratch_slot_cutout_path(sets_dir, set_id, slot_id, "clothes")
    if not (bikini.is_file() and clothes.is_file()):
        return False
    if not validate_alpha:
        return True
    try:
        from PIL import Image

        for path in (bikini, clothes):
            with Image.open(path) as img:
                if img.mode not in ("RGBA", "LA"):
                    return False
                alpha = img.getchannel("A")
                # Need real transparency — not an opaque PNG rename.
                extrema = alpha.getextrema()
                if extrema is None or extrema[0] >= 250:
                    return False
        return True
    except Exception:
        return False


def photo_scratch_slot_has_zoom(
    sets_dir: Path, set_id: str, slot_id: str, *, validate_cutout: bool = True
) -> bool:
    """Zooming done when confirmed, or legacy (mesh + no pristine src yet)."""
    if not photo_scratch_slot_has_cutout(
        sets_dir, set_id, slot_id, validate_alpha=validate_cutout
    ):
        return False
    if bool(_read_zoom_meta(sets_dir, set_id, slot_id).get("zoom_ok")):
        return True
    # Pre-Zooming slots: already meshed and never wrote bikini_src.png.
    bikini_src = photo_scratch_slot_cutout_src_path(sets_dir, set_id, slot_id, "bikini")
    return photo_scratch_slot_has_mesh(sets_dir, set_id, slot_id) and not bikini_src.is_file()


def _mesh_has_complete_symbols(mesh_path: Path) -> bool:
    """True when a photo mesh.json has 16 symbolPoints — without importing mesh_symbols."""
    if not mesh_path.is_file():
        return False
    try:
        data = json.loads(mesh_path.read_text(encoding="utf-8"))
        points = data.get("symbolPoints")
        return isinstance(points, list) and len(points) == PHOTO_SYMBOL_POINT_COUNT
    except Exception:
        return False


def photo_scratch_slot_has_symbols(sets_dir: Path, set_id: str, slot_id: str) -> bool:
    return _mesh_has_complete_symbols(
        photo_scratch_slot_mesh_path(sets_dir, set_id, slot_id)
    )


def photo_scratch_slot_is_done(sets_dir: Path, set_id: str, slot: PhotoScratchSlot) -> bool:
    """Done = layers + match + cutouts + zoom + mesh + symbols.

    Prefer flags already computed on `slot` (from list_photo_scratch_slots) so
    card listings don't re-open every cutout PNG / remesh JSON.
    """
    del sets_dir, set_id
    return bool(
        slot.background
        and slot.bikini
        and slot.clothes
        and slot.has_match
        and slot.has_cutout
        and slot.has_zoom
        and slot.mesh
        and slot.has_symbols
    )


def photo_set_slot_counts(sets_dir: Path, set_id: str) -> tuple[int, int, int, int]:
    """Cheap (done, draft, mesh, symbols) counts — no PIL decode of cutouts."""
    raw = {
        entry["id"]: entry
        for entry in _read_photo_scratch_index(sets_dir, set_id)
        if isinstance(entry, dict) and entry.get("id")
    }
    done = 0
    draft = 0
    mesh_count = 0
    symbols_count = 0
    for i in range(1, PHOTO_SCRATCH_SLOT_COUNT + 1):
        slot_id = f"slot_{i:02d}"
        entry = raw.get(slot_id, {})
        has_layers = _slot_entry_layers_complete(entry)
        has_any_layer = _slot_entry_has_any_layer(entry)
        has_match = photo_scratch_slot_has_match(sets_dir, set_id, slot_id)
        has_cutout = photo_scratch_slot_has_cutout(
            sets_dir, set_id, slot_id, validate_alpha=False
        )
        has_mesh = photo_scratch_slot_has_mesh(sets_dir, set_id, slot_id)
        has_zoom = photo_scratch_slot_has_zoom(
            sets_dir, set_id, slot_id, validate_cutout=False
        )
        has_symbols = _mesh_has_complete_symbols(
            photo_scratch_slot_mesh_path(sets_dir, set_id, slot_id)
        )
        if has_mesh:
            mesh_count += 1
        if has_symbols:
            symbols_count += 1
        is_done = (
            has_layers
            and has_match
            and has_cutout
            and has_zoom
            and has_mesh
            and has_symbols
        )
        if is_done:
            done += 1
        elif has_any_layer:
            draft += 1
    return done, draft, mesh_count, symbols_count


def count_layers_complete_photo_scratch_slots(sets_dir: Path, set_id: str) -> int:
    return sum(
        1
        for entry in _read_photo_scratch_index(sets_dir, set_id)
        if isinstance(entry, dict) and _slot_entry_layers_complete(entry)
    )


def count_photo_scratch_mesh_slots(sets_dir: Path, set_id: str) -> int:
    return photo_set_slot_counts(sets_dir, set_id)[2]


def count_photo_scratch_symbols_slots(sets_dir: Path, set_id: str) -> int:
    return photo_set_slot_counts(sets_dir, set_id)[3]


def count_done_photo_scratch_slots(sets_dir: Path, set_id: str, mesh_dir: Path | None = None) -> int:
    """Count slots that are playable: 3 layers + per-slot mesh + symbols."""
    del mesh_dir  # kept for call-site compatibility; motion-card mesh is unused
    return photo_set_slot_counts(sets_dir, set_id)[0]


def count_draft_photo_scratch_slots(sets_dir: Path, set_id: str, mesh_dir: Path | None = None) -> int:
    """Count slots with any layer present but not fully done."""
    del mesh_dir
    return photo_set_slot_counts(sets_dir, set_id)[1]


def _write_photo_scratch_index(sets_dir: Path, set_id: str, slots: list[dict]) -> None:
    ps_dir = _photo_scratch_dir(sets_dir, set_id)
    ps_dir.mkdir(parents=True, exist_ok=True)
    _photo_scratch_index_path(sets_dir, set_id).write_text(
        json.dumps(slots, indent=2) + "\n"
    )


def list_photo_scratch_slots(
    sets_dir: Path, set_id: str, theme: str = ""
) -> list[PhotoScratchSlot]:
    """Always returns exactly PHOTO_SCRATCH_SLOT_COUNT slots, filling gaps with empties."""
    root = _photo_scratch_root(sets_dir)
    raw = {entry["id"]: entry for entry in _read_photo_scratch_index(sets_dir, set_id) if isinstance(entry, dict)}
    slots: list[PhotoScratchSlot] = []
    for i in range(1, PHOTO_SCRATCH_SLOT_COUNT + 1):
        slot_id = f"slot_{i:02d}"
        entry = raw.get(slot_id, {})
        label = _slot_display_label(slot_id, entry.get("label"), theme)
        mesh_path = photo_scratch_slot_mesh_path(sets_dir, set_id, slot_id)
        mesh_url = (
            photo_scratch_slot_mesh_url(sets_dir, set_id, slot_id)
            if mesh_path.is_file()
            else None
        )
        has_cutout = photo_scratch_slot_has_cutout(sets_dir, set_id, slot_id)
        has_match = photo_scratch_slot_has_match(sets_dir, set_id, slot_id)
        match_meta = _read_match_meta(sets_dir, set_id, slot_id) if has_match else {}
        zoom_meta = _read_zoom_meta(sets_dir, set_id, slot_id) if has_cutout else {}
        overlay_path = photo_scratch_slot_match_overlay_path(sets_dir, set_id, slot_id)
        blend_path = photo_scratch_slot_match_blend_path(sets_dir, set_id, slot_id)
        slots.append(
            PhotoScratchSlot(
                id=slot_id,
                label=label,
                background=version_public_src(root, entry.get("background")),
                bikini=version_public_src(root, entry.get("bikini")),
                clothes=version_public_src(root, entry.get("clothes")),
                pending_bg=version_public_src(root, entry.get("pending_bg")),
                pending_bikini=version_public_src(root, entry.get("pending_bikini")),
                pending_clothes=version_public_src(root, entry.get("pending_clothes")),
                pending_bg_choices=_photo_choice_list(root, entry.get("pending_bg_choices")),
                pending_bikini_choices=_photo_choice_list(root, entry.get("pending_bikini_choices")),
                pending_clothes_choices=_photo_choice_list(root, entry.get("pending_clothes_choices")),
                prompt_background=_optional_str(entry.get("prompt_background")),
                prompt_bikini=_optional_str(entry.get("prompt_bikini")),
                prompt_clothes=_optional_str(entry.get("prompt_clothes")),
                clothes_ref=_optional_str(entry.get("clothes_ref")),
                card_price=optional_card_price(entry.get("card_price")),
                mesh=mesh_url,
                has_symbols=photo_scratch_slot_has_symbols(sets_dir, set_id, slot_id),
                has_cutout=has_cutout,
                bikini_cutout=(
                    photo_scratch_slot_cutout_url(sets_dir, set_id, slot_id, "bikini")
                    if has_cutout
                    else None
                ),
                clothes_cutout=(
                    photo_scratch_slot_cutout_url(sets_dir, set_id, slot_id, "clothes")
                    if has_cutout
                    else None
                ),
                bikini_cutout_src=(
                    photo_scratch_slot_cutout_src_url(
                        sets_dir, set_id, slot_id, "bikini"
                    )
                    if has_cutout
                    and photo_scratch_slot_cutout_src_path(
                        sets_dir, set_id, slot_id, "bikini"
                    ).is_file()
                    else None
                ),
                clothes_cutout_src=(
                    photo_scratch_slot_cutout_src_url(
                        sets_dir, set_id, slot_id, "clothes"
                    )
                    if has_cutout
                    and photo_scratch_slot_cutout_src_path(
                        sets_dir, set_id, slot_id, "clothes"
                    ).is_file()
                    else None
                ),
                has_match=has_match,
                clothes_matched=(
                    photo_scratch_slot_matched_clothes_url(sets_dir, set_id, slot_id)
                    if has_match
                    else None
                ),
                match_overlay=(
                    photo_scratch_slot_match_overlay_url(sets_dir, set_id, slot_id)
                    if has_match and overlay_path.is_file()
                    else None
                ),
                match_blend=(
                    photo_scratch_slot_match_blend_url(sets_dir, set_id, slot_id)
                    if has_match and blend_path.is_file()
                    else None
                ),
                match_pose_ok=bool(match_meta.get("pose_ok", False)),
                match_iou=(
                    float(match_meta["iou"])
                    if isinstance(match_meta.get("iou"), (int, float))
                    else None
                ),
                match_method=_optional_str(match_meta.get("method")),
                has_adjust=has_cutout or bool(match_meta.get("adjust_ok")),
                match_nudge_scale=(
                    float(match_meta["nudge_scale"])
                    if isinstance(match_meta.get("nudge_scale"), (int, float))
                    else None
                ),
                match_nudge_tx=(
                    float(match_meta["nudge_tx"])
                    if isinstance(match_meta.get("nudge_tx"), (int, float))
                    else None
                ),
                match_nudge_ty=(
                    float(match_meta["nudge_ty"])
                    if isinstance(match_meta.get("nudge_ty"), (int, float))
                    else None
                ),
                has_zoom=photo_scratch_slot_has_zoom(sets_dir, set_id, slot_id),
                zoom_scale=(
                    float(zoom_meta["scale"])
                    if isinstance(zoom_meta.get("scale"), (int, float))
                    else None
                ),
                zoom_tx=(
                    float(zoom_meta["tx"])
                    if isinstance(zoom_meta.get("tx"), (int, float))
                    else None
                ),
                zoom_ty=(
                    float(zoom_meta["ty"])
                    if isinstance(zoom_meta.get("ty"), (int, float))
                    else None
                ),
            )
        )
    return slots


def _save_photo_scratch_slots(
    sets_dir: Path, set_id: str, slots: list[PhotoScratchSlot]
) -> None:
    # Derived fields — never persist them in index.json.
    skip = {
        "mesh",
        "has_symbols",
        "has_cutout",
        "bikini_cutout",
        "clothes_cutout",
        "bikini_cutout_src",
        "clothes_cutout_src",
        "has_match",
        "clothes_matched",
        "match_overlay",
        "match_blend",
        "match_pose_ok",
        "match_iou",
        "match_method",
        "has_adjust",
        "match_nudge_scale",
        "match_nudge_tx",
        "match_nudge_ty",
        "has_zoom",
        "zoom_scale",
        "zoom_tx",
        "zoom_ty",
    }
    data = []
    for slot in slots:
        item = {}
        for key, value in slot.model_dump().items():
            if key in skip or value is None:
                continue
            if isinstance(value, list) and len(value) == 0:
                continue
            item[key] = value
        data.append(item)
    _write_photo_scratch_index(sets_dir, set_id, data)


def _get_slot(slots: list[PhotoScratchSlot], slot_id: str) -> PhotoScratchSlot | None:
    return next((s for s in slots if s.id == slot_id), None)


def _remove_photo_scratch_layer_files(layer_dir: Path, layer: str) -> None:
    """Remove on-disk files for one layer, including as-is preserved copies."""
    for pattern in (f"{layer}.*", f"{layer}_layer.*"):
        for path in layer_dir.glob(pattern):
            path.unlink(missing_ok=True)


async def upload_photo_scratch_layer(
    root: Path,
    sets_dir: Path,
    set_id: str,
    slot_id: str,
    layer: str,
    upload: UploadFile,
    theme: str = "",
) -> PhotoScratchSlot:
    if layer not in PHOTO_SCRATCH_LAYER_NAMES:
        raise HTTPException(status_code=400, detail=f"Layer must be one of: {', '.join(sorted(PHOTO_SCRATCH_LAYER_NAMES))}")
    slots = list_photo_scratch_slots(sets_dir, set_id, theme)
    slot = _get_slot(slots, slot_id)
    if slot is None:
        raise HTTPException(status_code=404, detail=f"Slot not found: {slot_id}")

    original = Path(upload.filename or "").name
    ext = Path(original).suffix.lower()
    if ext not in PHOTO_EXTENSIONS:
        raise HTTPException(status_code=400, detail="Image must be JPG, PNG, or WebP")
    data = await upload.read()
    if not data:
        raise HTTPException(status_code=400, detail="Uploaded file is empty")

    layer_dir = _photo_scratch_dir(sets_dir, set_id) / slot_id
    layer_dir.mkdir(parents=True, exist_ok=True)
    # Replace any existing file for this layer.
    _remove_photo_scratch_layer_files(layer_dir, layer)
    target = layer_dir / f"{layer}{ext}"
    target.write_bytes(data)

    src = versioned_public_url(
        target, _photo_scratch_public_rel(sets_dir, set_id, slot_id, f"{layer}{ext}")
    )
    setattr(slot, layer, src)
    if layer in ("bikini", "clothes"):
        _invalidate_photo_scratch_match_pipeline(
            sets_dir, set_id, slot_id, root=root, slot=slot
        )
    _save_photo_scratch_slots(sets_dir, set_id, slots)
    return slot


def delete_photo_scratch_layer(
    root: Path,
    sets_dir: Path,
    set_id: str,
    slot_id: str,
    layer: str,
    theme: str = "",
) -> PhotoScratchSlot:
    if layer not in PHOTO_SCRATCH_LAYER_NAMES:
        raise HTTPException(status_code=400, detail=f"Layer must be one of: {', '.join(sorted(PHOTO_SCRATCH_LAYER_NAMES))}")
    slots = list_photo_scratch_slots(sets_dir, set_id, theme)
    slot = _get_slot(slots, slot_id)
    if slot is None:
        raise HTTPException(status_code=404, detail=f"Slot not found: {slot_id}")

    layer_dir = _photo_scratch_dir(sets_dir, set_id) / slot_id
    _remove_photo_scratch_layer_files(layer_dir, layer)
    setattr(slot, layer, None)
    if layer in ("bikini", "clothes"):
        _invalidate_photo_scratch_match_pipeline(
            sets_dir, set_id, slot_id, root=root, slot=slot
        )
    _save_photo_scratch_slots(sets_dir, set_id, slots)
    return slot


def set_photo_scratch_pending_layer(
    sets_dir: Path,
    set_id: str,
    slot_id: str,
    layer_type: str,
    pending_src: str,
    theme: str = "",
) -> None:
    """Write a pending_<layer> URL into the slot index (called from the generation job)."""
    fields = PHOTO_SCRATCH_PENDING_FIELDS.get(layer_type)
    if fields is None:
        raise HTTPException(
            status_code=400,
            detail=f"Layer must be one of: {', '.join(sorted(PHOTO_SCRATCH_PENDING_FIELDS))}",
        )
    _, pending_field = fields
    slots = list_photo_scratch_slots(sets_dir, set_id, theme)
    slot = _get_slot(slots, slot_id)
    if slot is None:
        return
    setattr(slot, pending_field, pending_src)
    _save_photo_scratch_slots(sets_dir, set_id, slots)


def set_photo_scratch_pending_choices(
    sets_dir: Path,
    set_id: str,
    slot_id: str,
    layer_type: str,
    choices: list[dict[str, str]],
    theme: str = "",
) -> None:
    """Store the Grok and Seedream stills for one layer. The first stays on pending_*."""
    fields = PHOTO_SCRATCH_PENDING_FIELDS.get(layer_type)
    choice_field = PHOTO_SCRATCH_CHOICE_FIELDS.get(layer_type)
    if fields is None or choice_field is None:
        raise HTTPException(
            status_code=400,
            detail=f"Layer must be one of: {', '.join(sorted(PHOTO_SCRATCH_PENDING_FIELDS))}",
        )
    _, pending_field = fields
    slots = list_photo_scratch_slots(sets_dir, set_id, theme)
    slot = _get_slot(slots, slot_id)
    if slot is None:
        return
    stored = [
        PhotoScratchImageChoice(
            model=str(item.get("model") or "").strip(),
            label=str(item.get("label") or "").strip() or str(item.get("model") or "").strip(),
            src=str(item.get("src") or "").strip(),
        )
        for item in choices
        if str(item.get("src") or "").strip() and str(item.get("model") or "").strip()
    ]
    setattr(slot, choice_field, stored)
    setattr(slot, pending_field, stored[0].src if stored else None)
    _save_photo_scratch_slots(sets_dir, set_id, slots)


def approve_photo_scratch_layer(
    sets_dir: Path,
    set_id: str,
    slot_id: str,
    layer_type: str,
    theme: str = "",
    choice: str = "",
    root: Path | None = None,
) -> PhotoScratchSlot:
    """Promote one pending still into the approved layer field.

    When Grok and Seedream both finished, ``choice`` is the model id to keep.
    """
    fields = PHOTO_SCRATCH_PENDING_FIELDS.get(layer_type)
    choice_field = PHOTO_SCRATCH_CHOICE_FIELDS.get(layer_type)
    if fields is None or choice_field is None:
        raise HTTPException(
            status_code=400,
            detail=f"Layer must be one of: {', '.join(sorted(PHOTO_SCRATCH_PENDING_FIELDS))}",
        )
    approved_field, pending_field = fields
    slots = list_photo_scratch_slots(sets_dir, set_id, theme)
    slot = _get_slot(slots, slot_id)
    if slot is None:
        raise HTTPException(status_code=404, detail=f"Slot not found: {slot_id}")
    choices: list[PhotoScratchImageChoice] = list(getattr(slot, choice_field) or [])
    pending = getattr(slot, pending_field)
    picked = ""
    if choices:
        wanted = choice.strip()
        match = next((item for item in choices if item.model == wanted), None)
        if match is None and not wanted and len(choices) == 1:
            match = choices[0]
        if match is None:
            labels = " or ".join(item.label or item.model for item in choices)
            raise HTTPException(status_code=400, detail=f"Pick one picture: {labels}")
        picked = match.src
    elif pending:
        picked = pending
    else:
        raise HTTPException(status_code=400, detail=f"No pending {layer_type} to approve")
    setattr(slot, approved_field, picked)
    setattr(slot, pending_field, None)
    setattr(slot, choice_field, [])
    if layer_type in ("bikini", "clothes"):
        _invalidate_photo_scratch_match_pipeline(
            sets_dir, set_id, slot_id, root=root, slot=slot
        )
    _save_photo_scratch_slots(sets_dir, set_id, slots)
    return slot


def reject_photo_scratch_layer(
    sets_dir: Path, set_id: str, slot_id: str, layer_type: str, theme: str = ""
) -> PhotoScratchSlot:
    """Clear pending_<layer> without promoting it."""
    fields = PHOTO_SCRATCH_PENDING_FIELDS.get(layer_type)
    if fields is None:
        raise HTTPException(
            status_code=400,
            detail=f"Layer must be one of: {', '.join(sorted(PHOTO_SCRATCH_PENDING_FIELDS))}",
        )
    _, pending_field = fields
    choice_field = PHOTO_SCRATCH_CHOICE_FIELDS.get(layer_type)
    slots = list_photo_scratch_slots(sets_dir, set_id, theme)
    slot = _get_slot(slots, slot_id)
    if slot is None:
        raise HTTPException(status_code=404, detail=f"Slot not found: {slot_id}")
    setattr(slot, pending_field, None)
    if choice_field:
        setattr(slot, choice_field, [])
    _save_photo_scratch_slots(sets_dir, set_id, slots)
    return slot


def set_photo_scratch_slot_prompt(
    sets_dir: Path,
    set_id: str,
    slot_id: str,
    layer: str,
    prompt: str,
    theme: str = "",
) -> PhotoScratchSlot:
    """Persist an optional per-slot, per-layer custom prompt (empty clears it)."""
    field = PHOTO_SCRATCH_PROMPT_FIELDS.get(layer)
    if field is None:
        raise HTTPException(
            status_code=400,
            detail=f"Layer must be one of: {', '.join(sorted(PHOTO_SCRATCH_PROMPT_FIELDS))}",
        )
    slots = list_photo_scratch_slots(sets_dir, set_id, theme)
    slot = _get_slot(slots, slot_id)
    if slot is None:
        raise HTTPException(status_code=404, detail=f"Slot not found: {slot_id}")
    setattr(slot, field, prompt.strip() or None)
    _save_photo_scratch_slots(sets_dir, set_id, slots)
    return slot


def set_photo_scratch_clothes_ref(
    sets_dir: Path,
    set_id: str,
    image: str,
    slot_id: str | None = None,
    theme: str = "",
) -> list[PhotoScratchSlot]:
    """Set (or clear, when empty) the clothes reference on one slot or on every slot.

    Returns the slots that were updated.
    """
    slots = list_photo_scratch_slots(sets_dir, set_id, theme)
    if slot_id:
        slot = _get_slot(slots, slot_id)
        if slot is None:
            raise HTTPException(status_code=404, detail=f"Slot not found: {slot_id}")
        targets = [slot]
    else:
        targets = slots
    value = image.strip() or None
    for slot in targets:
        slot.clothes_ref = value
    _save_photo_scratch_slots(sets_dir, set_id, slots)
    return targets


def set_photo_scratch_slot_price(
    sets_dir: Path,
    set_id: str,
    slot_id: str,
    card_price: int | None,
    theme: str = "",
) -> PhotoScratchSlot:
    """Persist the per-slot card price (None clears it)."""
    if card_price is not None and not 0 <= card_price <= CARD_PRICE_MAX:
        raise HTTPException(
            status_code=400, detail=f"card_price must be between 0 and {CARD_PRICE_MAX}"
        )
    slots = list_photo_scratch_slots(sets_dir, set_id, theme)
    slot = _get_slot(slots, slot_id)
    if slot is None:
        raise HTTPException(status_code=404, detail=f"Slot not found: {slot_id}")
    slot.card_price = card_price
    _save_photo_scratch_slots(sets_dir, set_id, slots)
    return slot


def slot_layer_prompt(slot: PhotoScratchSlot, layer: str) -> str:
    field = PHOTO_SCRATCH_PROMPT_FIELDS.get(layer)
    if not field:
        return ""
    return (getattr(slot, field, None) or "").strip()


def _resolve_public_media(root: Path, src: str) -> Path:
    """Map a public URL like /photo-scratch/<set>/... to a filesystem path."""
    trimmed = strip_media_query(src)
    if trimmed.startswith("/"):
        trimmed = trimmed[1:]
    if trimmed.startswith("public/"):
        path = root / trimmed
    else:
        path = root / "public" / trimmed
    return path


def validate_photo_scratch_match_options(
    *,
    as_is: bool = False,
    relock: bool = False,
    confirm_adjust: bool = False,
    scale: float = 1.0,
    tx: float = 0.0,
    ty: float = 0.0,
) -> None:
    """Reject API combinations that as-is match cannot honor."""
    if as_is and (
        relock
        or confirm_adjust
        or scale != 1.0
        or tx != 0.0
        or ty != 0.0
    ):
        raise HTTPException(
            status_code=400,
            detail="as_is cannot be combined with relock, nudge or confirm_adjust",
        )


def match_photo_scratch_slot(
    root: Path,
    sets_dir: Path,
    set_id: str,
    slot_id: str,
    theme: str = "",
    *,
    relock: bool = False,
    nudge_scale: float = 1.0,
    nudge_tx: float = 0.0,
    nudge_ty: float = 0.0,
    confirm_adjust: bool = False,
) -> PhotoScratchSlot:
    """Register bikini + top on the game canvas for cutout.

    Default: ORB similarity + face polish (AI tops still drift scale/framing).
    ``relock=True``: optional AI re-dress when limbs clearly drifted pose.
    Optional ``nudge_*`` applies a final manual affine to every match.
    ``confirm_adjust=True`` marks the Adjust step done (Picture Flow).
    """
    import shutil

    from backend.services.photo_match import match_clothes_to_bikini, relock_clothes_from_bikini

    slots = list_photo_scratch_slots(sets_dir, set_id, theme)
    slot = _get_slot(slots, slot_id)
    if slot is None:
        raise HTTPException(status_code=404, detail=f"Slot not found: {slot_id}")
    if not (slot.bikini and slot.clothes):
        raise HTTPException(
            status_code=400,
            detail="Approve bikini and top first — match needs both girl layers",
        )

    bikini_path = _resolve_public_media(root, slot.bikini)
    clothes_path = _resolve_public_media(root, slot.clothes)
    if not bikini_path.is_file():
        raise HTTPException(status_code=404, detail=f"Bikini image not found: {slot.bikini}")
    if not clothes_path.is_file():
        raise HTTPException(status_code=404, detail=f"Top image not found: {slot.clothes}")

    slot_dir = _photo_scratch_dir(sets_dir, set_id) / slot_id
    slot_dir.mkdir(parents=True, exist_ok=True)
    # Always refresh composites from the approved index URLs (avoid stale *_full).
    bikini_full = slot_dir / f"bikini_full{bikini_path.suffix.lower()}"
    clothes_full = slot_dir / f"clothes_full{clothes_path.suffix.lower()}"
    if bikini_path.resolve() != bikini_full.resolve():
        shutil.copy2(bikini_path, bikini_full)
    if clothes_path.resolve() != clothes_full.resolve():
        shutil.copy2(clothes_path, clothes_full)

    clothes_for_match = clothes_full
    ai_relock = False
    if relock:
        provider = "xai"
        image_model = "grok-imagine"
        try:
            from backend.services.video_flow import read_flow_draft

            draft = read_flow_draft(set_id) or {}
            provider = str(draft.get("ai_provider") or provider)
            image_model = str(draft.get("source_image_model") or image_model)
        except Exception:
            pass
        clothes_locked = slot_dir / "clothes_locked.jpg"
        try:
            relock_clothes_from_bikini(
                bikini_full,
                clothes_full,
                clothes_locked,
                provider=provider,
                image_model=image_model,
                theme=theme or "",
            )
            clothes_for_match = clothes_locked
            ai_relock = True
        except Exception as exc:
            print(
                f"AI pose-lock failed ({exc}); registering approved top as-is",
                flush=True,
            )

    out = photo_scratch_slot_matched_clothes_path(sets_dir, set_id, slot_id)
    bikini_matched = photo_scratch_slot_matched_bikini_path(sets_dir, set_id, slot_id)
    overlay = photo_scratch_slot_match_overlay_path(sets_dir, set_id, slot_id)
    blend = photo_scratch_slot_match_blend_path(sets_dir, set_id, slot_id)
    garment_mask = photo_scratch_slot_garment_mask_path(sets_dir, set_id, slot_id)
    meta_path = photo_scratch_slot_match_meta_path(sets_dir, set_id, slot_id)
    try:
        stats = match_clothes_to_bikini(
            bikini_full,
            clothes_for_match,
            out,
            overlay,
            bikini_matched_path=bikini_matched,
            blend_path=blend,
            garment_mask_path=garment_mask,
            mode="register",
            nudge_scale=nudge_scale,
            nudge_tx=nudge_tx,
            nudge_ty=nudge_ty,
        )
        stats["ai_relock"] = ai_relock
        if ai_relock:
            stats["method"] = f"ai-relock + {stats.get('method', 'geom')}"
        # Match step clears Adjust; Adjust step re-confirms after a nudge.
        stats["adjust_ok"] = bool(confirm_adjust)
        meta_path.write_text(json.dumps(stats, indent=2) + "\n")
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    # Rematch invalidates both cutouts + zoom sources.
    photo_scratch_slot_cutout_path(sets_dir, set_id, slot_id, "clothes").unlink(
        missing_ok=True
    )
    photo_scratch_slot_cutout_path(sets_dir, set_id, slot_id, "bikini").unlink(
        missing_ok=True
    )
    _clear_zoom_artifacts(sets_dir, set_id, slot_id)

    return next(
        s for s in list_photo_scratch_slots(sets_dir, set_id, theme) if s.id == slot_id
    )


def _has_real_alpha(image) -> bool:
    if image.mode not in ("RGBA", "LA", "PA") and "transparency" not in image.info:
        return False
    extrema = image.convert("RGBA").getchannel("A").getextrema()
    return extrema is not None and extrema[0] < 250


def use_photo_scratch_slot_layers_as_is(
    root: Path, sets_dir: Path, set_id: str, slot_id: str, theme: str = ""
) -> PhotoScratchSlot:
    """Use the approved bikini + top untouched (no registration, no re-matting).

    Both layers are only cover-cropped to the match canvas. When both already
    carry transparency (Dress Flow PNGs) the cutouts are written directly and
    Cutout is skipped; the top is composited over the bikini so a garment-only
    top still covers the full bikini silhouette. Opaque sources get matched
    plates only and still go through Cutout.
    """
    from PIL import Image

    from backend.services.photo_canvas import MATCH_HEIGHT, MATCH_WIDTH, cover_to_canvas

    slots = list_photo_scratch_slots(sets_dir, set_id, theme)
    slot = _get_slot(slots, slot_id)
    if slot is None:
        raise HTTPException(status_code=404, detail=f"Slot not found: {slot_id}")
    if not (slot.bikini and slot.clothes):
        raise HTTPException(
            status_code=400,
            detail="Approve bikini and top first — match needs both girl layers",
        )
    bikini_path = _resolve_public_media(root, slot.bikini)
    clothes_path = _resolve_public_media(root, slot.clothes)
    if not bikini_path.is_file():
        raise HTTPException(status_code=404, detail=f"Bikini image not found: {slot.bikini}")
    if not clothes_path.is_file():
        raise HTTPException(status_code=404, detail=f"Top image not found: {slot.clothes}")

    with Image.open(bikini_path) as src:
        bikini_alpha = _has_real_alpha(src)
        bikini = cover_to_canvas(
            src, width=MATCH_WIDTH, height=MATCH_HEIGHT, keep_alpha=True
        )
    with Image.open(clothes_path) as src:
        clothes_alpha = _has_real_alpha(src)
        clothes = cover_to_canvas(
            src, width=MATCH_WIDTH, height=MATCH_HEIGHT, keep_alpha=True
        )
    both_transparent = bikini_alpha and clothes_alpha
    only_clothes_transparent = clothes_alpha and not bikini_alpha
    clothes_for_plates = clothes
    if both_transparent:
        clothes_for_plates = Image.alpha_composite(bikini, clothes)
    elif only_clothes_transparent:
        bikini_rgba = bikini if bikini.mode == "RGBA" else bikini.convert("RGBA")
        clothes_for_plates = Image.alpha_composite(bikini_rgba, clothes)
    source_alpha_layers: list[str] = []
    if bikini_alpha:
        source_alpha_layers.append("bikini")
    if clothes_alpha:
        source_alpha_layers.append("clothes")

    slot_dir = _photo_scratch_dir(sets_dir, set_id) / slot_id
    slot_dir.mkdir(parents=True, exist_ok=True)

    # Uploaded PNG layers live at slot_XX/{layer}.png — the cutout path. Move
    # them aside so writing cutouts never destroys the approved originals.
    import shutil

    moved = False
    for layer, source in (("bikini", bikini_path), ("clothes", clothes_path)):
        occupied = {
            photo_scratch_slot_cutout_path(sets_dir, set_id, slot_id, layer).resolve(),
            photo_scratch_slot_cutout_src_path(sets_dir, set_id, slot_id, layer).resolve(),
        }
        if source.resolve() not in occupied:
            continue
        for stale in slot_dir.glob(f"{layer}_layer.*"):
            stale.unlink(missing_ok=True)
        kept = slot_dir / f"{layer}_layer{source.suffix.lower()}"
        shutil.copy2(source, kept)
        setattr(
            slot,
            layer,
            versioned_public_url(
                kept,
                _photo_scratch_public_rel(sets_dir, set_id, slot_id, kept.name),
            ),
        )
        moved = True
    if moved:
        _save_photo_scratch_slots(sets_dir, set_id, slots)

    def _flatten(image, *, bg=(255, 255, 255)):
        plate = Image.new("RGB", image.size, bg)
        if image.mode == "RGBA":
            plate.paste(image, mask=image.getchannel("A"))
        else:
            plate.paste(image)
        return plate

    _flatten(clothes_for_plates).save(
        photo_scratch_slot_matched_clothes_path(sets_dir, set_id, slot_id),
        format="JPEG",
        quality=95,
        optimize=True,
    )
    _flatten(bikini).save(
        photo_scratch_slot_matched_bikini_path(sets_dir, set_id, slot_id),
        format="JPEG",
        quality=95,
        optimize=True,
    )
    for stale in (
        photo_scratch_slot_match_overlay_path(sets_dir, set_id, slot_id),
        photo_scratch_slot_match_blend_path(sets_dir, set_id, slot_id),
        photo_scratch_slot_garment_mask_path(sets_dir, set_id, slot_id),
        photo_scratch_slot_cutout_path(sets_dir, set_id, slot_id, "bikini"),
        photo_scratch_slot_cutout_path(sets_dir, set_id, slot_id, "clothes"),
        photo_scratch_slot_mesh_path(sets_dir, set_id, slot_id),
    ):
        stale.unlink(missing_ok=True)
    _clear_zoom_artifacts(sets_dir, set_id, slot_id)

    cutout_writes: list[tuple[str, Image.Image]] = []
    if both_transparent:
        cutout_writes = [("bikini", bikini), ("clothes", clothes_for_plates)]
    else:
        if bikini_alpha:
            cutout_writes.append(("bikini", bikini))
        if clothes_alpha:
            base = bikini if bikini.mode == "RGBA" else bikini.convert("RGBA")
            cutout_writes.append(("clothes", Image.alpha_composite(base, clothes)))

    for layer, image in cutout_writes:
        out = photo_scratch_slot_cutout_path(sets_dir, set_id, slot_id, layer)
        image.save(out, format="PNG", optimize=True)
        image.save(
            photo_scratch_slot_cutout_src_path(sets_dir, set_id, slot_id, layer),
            format="PNG",
            optimize=True,
        )

    _write_match_meta(
        sets_dir,
        set_id,
        slot_id,
        {
            "method": "as-is",
            "pose_ok": True,
            "adjust_ok": True,
            "cutout_from_source": both_transparent,
            "source_alpha_layers": source_alpha_layers,
        },
    )
    return next(
        s for s in list_photo_scratch_slots(sets_dir, set_id, theme) if s.id == slot_id
    )


def cutout_photo_scratch_slot(
    root: Path, sets_dir: Path, set_id: str, slot_id: str, theme: str = ""
) -> PhotoScratchSlot:
    """Cut girl out of matched bikini + clothes into RGBA PNGs.

    Keeps the approved original composites on the slot (bikini/clothes URLs
    unchanged). Cutouts live beside them as slot_XX/{bikini,clothes}.png and are
    detected via has_cutout / used at publish time.

    Uses a shared BiRefNet matte from the bikini plate so hair/skin edges match
    byte-for-byte; the top only extends alpha where the garment grows past the
    bikini silhouette (skirts / loose sleeves).
    """
    from backend.services.photo_cutout import (
        cutout_matched_pair,
        cutout_matched_pair_with_preserved_alpha,
    )

    slots = list_photo_scratch_slots(sets_dir, set_id, theme)
    slot = _get_slot(slots, slot_id)
    if slot is None:
        raise HTTPException(status_code=404, detail=f"Slot not found: {slot_id}")
    if not (slot.bikini and slot.clothes):
        raise HTTPException(
            status_code=400,
            detail="Approve bikini and top first — cutout needs both girl layers",
        )
    if not photo_scratch_slot_has_match(sets_dir, set_id, slot_id):
        raise HTTPException(
            status_code=400,
            detail="Match bikini + top first — cutout needs aligned layers",
        )

    slot_dir = _photo_scratch_dir(sets_dir, set_id) / slot_id
    slot_dir.mkdir(parents=True, exist_ok=True)
    matched_clothes = photo_scratch_slot_matched_clothes_path(sets_dir, set_id, slot_id)
    matched_bikini = photo_scratch_slot_matched_bikini_path(sets_dir, set_id, slot_id)
    if not matched_clothes.is_file() or not matched_bikini.is_file():
        raise HTTPException(
            status_code=400,
            detail="Match bikini + top first — cutout needs aligned layers",
        )

    garment_mask = photo_scratch_slot_garment_mask_path(sets_dir, set_id, slot_id)
    bikini_out = photo_scratch_slot_cutout_path(sets_dir, set_id, slot_id, "bikini")
    clothes_out = photo_scratch_slot_cutout_path(sets_dir, set_id, slot_id, "clothes")
    match_meta = _read_match_meta(sets_dir, set_id, slot_id)
    source_alpha_layers = match_meta.get("source_alpha_layers")
    if source_alpha_layers is None and match_meta.get("cutout_from_source"):
        source_alpha_layers = ["bikini", "clothes"]
    preserve = set(source_alpha_layers or [])
    garment = garment_mask if garment_mask.is_file() else None
    if preserve:
        cutout_matched_pair_with_preserved_alpha(
            matched_bikini,
            matched_clothes,
            bikini_out,
            clothes_out,
            preserve_bikini="bikini" in preserve,
            preserve_clothes="clothes" in preserve,
            garment_mask_path=garment,
        )
    else:
        cutout_matched_pair(
            matched_bikini,
            matched_clothes,
            bikini_out,
            clothes_out,
            garment_mask_path=garment,
        )

    # Pristine sources for Zooming; reset any prior zoom.
    import shutil

    bikini_src = photo_scratch_slot_cutout_src_path(sets_dir, set_id, slot_id, "bikini")
    clothes_src = photo_scratch_slot_cutout_src_path(
        sets_dir, set_id, slot_id, "clothes"
    )
    shutil.copy2(bikini_out, bikini_src)
    shutil.copy2(clothes_out, clothes_src)
    photo_scratch_slot_zoom_meta_path(sets_dir, set_id, slot_id).unlink(
        missing_ok=True
    )

    # Do not rewrite bikini/clothes — originals stay in the index.
    return next(
        s for s in list_photo_scratch_slots(sets_dir, set_id, theme) if s.id == slot_id
    )


def zoom_photo_scratch_slot(
    sets_dir: Path,
    set_id: str,
    slot_id: str,
    theme: str = "",
    *,
    scale: float = 1.0,
    tx: float = 0.0,
    ty: float = 0.0,
    confirm: bool = False,
    apply: bool = False,
) -> PhotoScratchSlot:
    """Scale cutouts about canvas center (Picture Flow Zooming).

    ``apply=True`` rewrites active PNGs from pristine sources and clears mesh.
    ``confirm=True`` (or apply) marks the step done.
    """
    import shutil

    from backend.services.photo_zoom import zoom_cutout_pair

    if not apply and not confirm:
        raise HTTPException(
            status_code=400, detail="Pass apply=true and/or confirm=true"
        )
    slots = list_photo_scratch_slots(sets_dir, set_id, theme)
    slot = _get_slot(slots, slot_id)
    if slot is None:
        raise HTTPException(status_code=404, detail=f"Slot not found: {slot_id}")
    if not photo_scratch_slot_has_cutout(sets_dir, set_id, slot_id):
        raise HTTPException(status_code=400, detail="Cut out girl first")

    bikini_out = photo_scratch_slot_cutout_path(sets_dir, set_id, slot_id, "bikini")
    clothes_out = photo_scratch_slot_cutout_path(sets_dir, set_id, slot_id, "clothes")
    bikini_src = photo_scratch_slot_cutout_src_path(sets_dir, set_id, slot_id, "bikini")
    clothes_src = photo_scratch_slot_cutout_src_path(
        sets_dir, set_id, slot_id, "clothes"
    )

    # Legacy cutouts (pre-Zooming): seed pristine from the current active PNGs.
    if not bikini_src.is_file() and bikini_out.is_file():
        shutil.copy2(bikini_out, bikini_src)
    if not clothes_src.is_file() and clothes_out.is_file():
        shutil.copy2(clothes_out, clothes_src)
    if not (bikini_src.is_file() and clothes_src.is_file()):
        raise HTTPException(
            status_code=400,
            detail="Cutout sources missing — re-run Cut out girl",
        )

    meta = _read_zoom_meta(sets_dir, set_id, slot_id)

    if apply:
        prev_scale = float(meta["scale"]) if isinstance(meta.get("scale"), (int, float)) else 1.0
        prev_tx = float(meta["tx"]) if isinstance(meta.get("tx"), (int, float)) else 0.0
        prev_ty = float(meta["ty"]) if isinstance(meta.get("ty"), (int, float)) else 0.0
        try:
            applied = zoom_cutout_pair(
                bikini_src,
                clothes_src,
                bikini_out,
                clothes_out,
                scale=scale,
                tx=tx,
                ty=ty,
            )
        except Exception as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        meta.update(applied)
        # Rebuild mesh when geometry changes (or first non-identity bake).
        changed = (
            abs(scale - prev_scale) >= 1e-4
            or abs(tx - prev_tx) >= 1e-3
            or abs(ty - prev_ty) >= 1e-3
        )
        non_identity = (
            abs(scale - 1.0) >= 1e-4 or abs(tx) >= 1e-3 or abs(ty) >= 1e-3
        )
        if changed or non_identity:
            _invalidate_mesh_after_zoom(sets_dir, set_id, slot_id)

    if apply or confirm:
        meta["zoom_ok"] = True
        if "scale" not in meta:
            meta["scale"] = round(float(scale), 4)
            meta["tx"] = round(float(tx), 2)
            meta["ty"] = round(float(ty), 2)
        _write_zoom_meta(sets_dir, set_id, slot_id, meta)

    return next(
        s for s in list_photo_scratch_slots(sets_dir, set_id, theme) if s.id == slot_id
    )


def generate_photo_scratch_slot_mesh(
    root: Path, sets_dir: Path, set_id: str, slot_id: str, theme: str = ""
) -> PhotoScratchSlot:
    """Build a static identity mesh for one photo-scratch slot from its TOP (or bikini)."""
    from backend.services.photo_mesh import generate_static_photo_mesh

    slots = list_photo_scratch_slots(sets_dir, set_id, theme)
    slot = _get_slot(slots, slot_id)
    if slot is None:
        raise HTTPException(status_code=404, detail=f"Slot not found: {slot_id}")
    if not photo_scratch_slot_has_cutout(sets_dir, set_id, slot_id):
        raise HTTPException(
            status_code=400,
            detail="Cut out girl first — mesh needs RGBA cutouts",
        )
    if not photo_scratch_slot_has_zoom(sets_dir, set_id, slot_id):
        raise HTTPException(
            status_code=400,
            detail="Finish Zooming first (Apply scale or Looks good)",
        )
    # Prefer TOP cutout PNG when present (cleaner person boundary), else the
    # approved original composite. Bikini stills often under-detect clothing.
    cutout_clothes = photo_scratch_slot_cutout_path(sets_dir, set_id, slot_id, "clothes")
    cutout_bikini = photo_scratch_slot_cutout_path(sets_dir, set_id, slot_id, "bikini")
    if cutout_clothes.is_file():
        image_path = cutout_clothes
        layer_src = photo_scratch_slot_cutout_url(
            sets_dir, set_id, slot_id, "clothes"
        )
    elif cutout_bikini.is_file():
        image_path = cutout_bikini
        layer_src = photo_scratch_slot_cutout_url(
            sets_dir, set_id, slot_id, "bikini"
        )
    else:
        layer_src = slot.clothes or slot.bikini
        if not layer_src:
            raise HTTPException(
                status_code=400,
                detail="Approve top (clothes) on this card before creating a mesh",
            )
        image_path = _resolve_public_media(root, layer_src)
    if not image_path.is_file():
        raise HTTPException(status_code=404, detail=f"Layer image not found: {layer_src}")

    out = photo_scratch_slot_mesh_path(sets_dir, set_id, slot_id)
    zoom_meta = _read_zoom_meta(sets_dir, set_id, slot_id)
    zoom_payload = None
    if zoom_meta:
        zoom_payload = {
            "scale": float(zoom_meta.get("scale", 1.0)),
            "tx": float(zoom_meta.get("tx", 0.0)),
            "ty": float(zoom_meta.get("ty", 0.0)),
        }
    generate_static_photo_mesh(
        image_path,
        out,
        source_label=f"photo-scratch {set_id}/{slot_id}",
        zoom=zoom_payload,
    )
    # Refresh derived fields.
    return next(
        s for s in list_photo_scratch_slots(sets_dir, set_id, theme) if s.id == slot_id
    )


def read_photo_scratch_slot_symbols(
    sets_dir: Path, set_id: str, slot_id: str
) -> list[dict[str, float]]:
    from backend.services.mesh_symbols import read_symbol_points

    path = photo_scratch_slot_mesh_path(sets_dir, set_id, slot_id)
    if not path.is_file():
        raise HTTPException(status_code=404, detail="Mesh not found — create mesh first")
    return read_symbol_points(path)


def write_photo_scratch_slot_symbols(
    sets_dir: Path, set_id: str, slot_id: str, points: list[dict[str, float]]
) -> PhotoScratchSlot:
    from backend.services.mesh_symbols import write_symbol_points

    path = photo_scratch_slot_mesh_path(sets_dir, set_id, slot_id)
    if not path.is_file():
        raise HTTPException(status_code=404, detail="Mesh not found — create mesh first")
    try:
        write_symbol_points(path, points, PHOTO_SYMBOL_POINT_COUNT)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return next(s for s in list_photo_scratch_slots(sets_dir, set_id) if s.id == slot_id)


def publish_photo_scratch_game(
    root: Path,
    sets_dir: Path,
    set_id: str,
    mesh_dir: Path | None = None,
    slot_id: str | None = None,
    themes_dir: Path | None = None,
) -> dict[str, object]:
    """Publish fully-done photo-scratch slot(s) into the Postgres catalog.

    Pass `slot_id` to publish one finished card; omit it to publish every done slot.
    Model and theme come from the photo set row.
    """
    del mesh_dir, themes_dir
    if not _photo_scratch_dir(sets_dir, set_id).is_dir():
        raise HTTPException(status_code=404, detail=f"Photo set not found: {set_id}")

    slots = list_photo_scratch_slots(sets_dir, set_id)
    if slot_id:
        slot = _get_slot(slots, slot_id)
        if slot is None:
            raise HTTPException(status_code=404, detail=f"Slot not found: {slot_id}")
        if not photo_scratch_slot_is_done(sets_dir, set_id, slot):
            raise HTTPException(
                status_code=400,
                detail=(
                    f"{slot_id} is not done yet "
                    "(need layers + Match + Cutout + Zooming + Create mesh + 16 symbols)"
                ),
            )
        done = [slot]
    else:
        done = [slot for slot in slots if photo_scratch_slot_is_done(sets_dir, set_id, slot)]
        if not done:
            raise HTTPException(
                status_code=400,
                detail=(
                    "No fully done photo-scratch slots "
                    "(need layers + Match + Cutout + Zooming + Create mesh + 16 symbols per card)"
                ),
            )

    import backend.db.engine as db_engine
    from backend.db.models import PhotoSet
    from backend.photo_scratch_store import upsert_published

    db_engine.get_engine()
    assert db_engine.SessionLocal is not None
    session = db_engine.SessionLocal()
    try:
        photo_set = session.get(PhotoSet, set_id)
        if photo_set is None:
            raise HTTPException(status_code=404, detail=f"Photo set not found: {set_id}")
        model_id, theme_id = photo_set.model_id, photo_set.theme_id
        new_entries = []
        for slot in done:
            bikini_url = photo_scratch_slot_cutout_url(
                sets_dir, set_id, slot.id, "bikini"
            )
            clothes_url = photo_scratch_slot_cutout_url(
                sets_dir, set_id, slot.id, "clothes"
            )
            new_entries.append(
                {
                    "id": f"{set_id}_{slot.id}",
                    "label": slot.label,
                    **({"model_id": model_id} if model_id else {}),
                    **({"theme_id": theme_id} if theme_id else {}),
                    "background": slot.background,
                    "bikini": bikini_url,
                    "clothes": clothes_url,
                    "mesh": slot.mesh
                    or photo_scratch_slot_mesh_url(sets_dir, set_id, slot.id),
                    "card_price": slot.card_price,
                }
            )
        upsert_published(session, set_id, new_entries, slot_id=slot_id)
        session.commit()
    except Exception:
        session.rollback()
        raise
    finally:
        session.close()
    return {
        "published": len(new_entries),
        "set_id": set_id,
        "first_id": new_entries[0]["id"] if new_entries else None,
        "slot_id": slot_id,
    }


def set_photo_scratch_pending_bg(
    sets_dir: Path, set_id: str, slot_id: str, pending_src: str, theme: str = ""
) -> None:
    """Thin wrapper — prefer set_photo_scratch_pending_layer."""
    set_photo_scratch_pending_layer(sets_dir, set_id, slot_id, "background", pending_src, theme)


def approve_photo_scratch_bg(
    sets_dir: Path, set_id: str, slot_id: str, theme: str = ""
) -> PhotoScratchSlot:
    """Thin wrapper — prefer approve_photo_scratch_layer."""
    return approve_photo_scratch_layer(sets_dir, set_id, slot_id, "background", theme)


def reject_photo_scratch_bg(
    sets_dir: Path, set_id: str, slot_id: str, theme: str = ""
) -> PhotoScratchSlot:
    """Thin wrapper — prefer reject_photo_scratch_layer."""
    return reject_photo_scratch_layer(sets_dir, set_id, slot_id, "background", theme)
