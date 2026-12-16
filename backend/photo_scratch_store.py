from __future__ import annotations

import fcntl
import json
import logging
import re
import shutil
import uuid
from collections.abc import Callable
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from fastapi import HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import delete, event, func, select
from sqlalchemy.orm import Session

from backend.cards import (
    CARD_ID_PATTERN,
    CardStatus,
    _slot_display_label,
    list_photo_scratch_thumb_urls,
    optional_card_price,
    photo_scratch_workshop_has_content,
    photo_set_slot_counts,
    public_url,
    safe_card_id,
)
from backend.db.models import Creator, MotionCard, PhotoScratchCard, PhotoSet, Theme
from backend.themes_store import find_theme_intro

logger = logging.getLogger(__name__)

PUBLISHED_ID_PATTERN = re.compile(r"^(?P<set_id>.+)_(?P<slot_id>slot_[0-9]{2})$")
# Workshop URLs from before photo sets: /cards/<id>/photo-scratch/... → /photo-scratch/<id>/...
LEGACY_WORKSHOP_URL = re.compile(r"\bcards/([a-z][a-z0-9_]*)/photo-scratch/")


class PhotoScratchCardInfo(BaseModel):
    id: str
    set_id: str
    slot_id: str
    label: str
    background: str
    bikini: str
    clothes: str
    mesh: str
    model_id: str | None = None
    theme_id: str | None = None
    intro: str | None = None
    card_price: int | None = None
    # published: in the store. unpublished: hidden unless already owned or played.
    status: CardStatus = "published"
    sort_order: int = 0


class PhotoSetInfo(BaseModel):
    id: str
    label: str
    model_id: str | None = None
    theme_id: str | None = None
    sort_order: int = 0
    # Slots with 3 layers + per-slot photo mesh + 16 symbol points.
    done: int = 0
    # Slots with any layer present but not fully done.
    draft: int = 0
    mesh_count: int = 0
    symbols_count: int = 0
    published: int = 0
    # First slot thumbnail, for pickers.
    poster: str | None = None


class CreatePhotoSetRequest(BaseModel):
    # Empty = derived from model + theme.
    id: str = Field(default="", max_length=64)
    label: str = Field(default="", max_length=120)
    model_id: str = Field(min_length=1)
    theme_id: str | None = None


class UpdatePhotoSetRequest(BaseModel):
    label: str | None = Field(default=None, min_length=1, max_length=120)
    theme_id: str | None = None


def photo_sets_dir(root: Path) -> Path:
    return root / "public" / "photo-scratch"


# Workshop files are removed only after the DB transaction commits (see delete_photo_set).
_PHOTO_SET_FS_JOBS = "photo_set_fs_jobs"


def _schedule_photo_set_fs(
    db: Session,
    *,
    undo: Callable[[], None],
    finish: Callable[[], None],
) -> None:
    jobs: list[tuple[Callable[[], None], Callable[[], None]]] = db.info.setdefault(
        _PHOTO_SET_FS_JOBS, []
    )
    jobs.append((undo, finish))


def _finish_photo_set_fs(session: Session) -> None:
    jobs = session.info.pop(_PHOTO_SET_FS_JOBS, [])
    for _undo, finish in jobs:
        finish()


def _undo_photo_set_fs(session: Session) -> None:
    jobs = session.info.pop(_PHOTO_SET_FS_JOBS, [])
    for undo, _finish in reversed(jobs):
        undo()


event.listen(Session, "after_commit", _finish_photo_set_fs)
event.listen(Session, "after_rollback", _undo_photo_set_fs)


def _park_workshop_dir(path: Path) -> Path:
    parked = path.with_name(f".{path.name}.{uuid.uuid4().hex}")
    path.rename(parked)
    return parked


_MIGRATION_LOCK_KEY = "photo_workshop_migration_lock"


def _release_photo_workshop_migration_lock(session: Session) -> None:
    handle = session.info.pop(_MIGRATION_LOCK_KEY, None)
    if handle is None:
        return
    fcntl.flock(handle.fileno(), fcntl.LOCK_UN)
    handle.close()


def release_photo_workshop_migration_lock(session: Session) -> None:
    """Drop the startup migration lock after the boot transaction commits or rolls back."""
    _release_photo_workshop_migration_lock(session)


def _deleted_photo_sets_path(root: Path) -> Path:
    return root / ".tmp" / "deleted_photo_sets.json"


def _deleted_photo_sets_lock(root: Path):
    lock_dir = root / ".tmp"
    lock_dir.mkdir(parents=True, exist_ok=True)
    handle = (lock_dir / "deleted_photo_sets.lock").open("a+")
    fcntl.flock(handle.fileno(), fcntl.LOCK_EX)
    return handle


def _read_deleted_photo_set_ids_file(root: Path) -> set[str]:
    path = _deleted_photo_sets_path(root)
    if not path.is_file():
        return set()
    try:
        data = json.loads(path.read_text())
    except (OSError, ValueError):
        return set()
    if not isinstance(data, list):
        return set()
    return {str(item).strip() for item in data if str(item).strip()}


def _write_deleted_photo_set_ids_file(root: Path, deleted: set[str]) -> None:
    path = _deleted_photo_sets_path(root)
    path.parent.mkdir(parents=True, exist_ok=True)
    if deleted:
        path.write_text(json.dumps(sorted(deleted), indent=2) + "\n")
    elif path.is_file():
        path.unlink(missing_ok=True)


def _load_deleted_photo_set_ids(root: Path) -> set[str]:
    lock = _deleted_photo_sets_lock(root)
    try:
        return _read_deleted_photo_set_ids_file(root)
    finally:
        fcntl.flock(lock.fileno(), fcntl.LOCK_UN)
        lock.close()


def _clear_deleted_photo_set(root: Path, set_id: str) -> None:
    lock = _deleted_photo_sets_lock(root)
    try:
        deleted = _read_deleted_photo_set_ids_file(root)
        if set_id not in deleted:
            return
        deleted.remove(set_id)
        _write_deleted_photo_set_ids_file(root, deleted)
    finally:
        fcntl.flock(lock.fileno(), fcntl.LOCK_UN)
        lock.close()


def _record_deleted_photo_set(root: Path, set_id: str) -> None:
    lock = _deleted_photo_sets_lock(root)
    try:
        deleted = _read_deleted_photo_set_ids_file(root)
        if set_id in deleted:
            return
        deleted.add(set_id)
        _write_deleted_photo_set_ids_file(root, deleted)
    finally:
        fcntl.flock(lock.fileno(), fcntl.LOCK_UN)
        lock.close()


def _is_photo_set_deleted(root: Path, set_id: str) -> bool:
    return set_id in _load_deleted_photo_set_ids(root)


def _relocate_legacy_workshop(root: Path, set_id: str) -> bool:
    """Move a legacy card workshop into photo-scratch/<id> when safe. Returns True if moved."""
    cards_dir = root / "public" / "cards"
    sets_dir = photo_sets_dir(root)
    legacy = cards_dir / set_id / "photo-scratch"
    if not photo_scratch_workshop_has_content(legacy):
        return False
    target = sets_dir / set_id
    if photo_scratch_workshop_has_content(target):
        return False
    lock = _photo_workshop_migration_lock(root)
    try:
        if not photo_scratch_workshop_has_content(legacy):
            return False
        target = sets_dir / set_id
        if photo_scratch_workshop_has_content(target):
            return False
        if target.is_dir():
            shutil.rmtree(target)
        sets_dir.mkdir(parents=True, exist_ok=True)
        shutil.move(str(legacy), str(target))
        _rewrite_json_files(target)
        return True
    finally:
        fcntl.flock(lock.fileno(), fcntl.LOCK_UN)
        lock.close()


def _photo_workshop_migration_lock(root: Path):
    """Serialize startup workshop moves across workers (non-blocking for other work)."""
    lock_dir = root / ".tmp"
    lock_dir.mkdir(parents=True, exist_ok=True)
    lock_path = lock_dir / "photo_workshop_migration.lock"
    handle = lock_path.open("a+")
    fcntl.flock(handle.fileno(), fcntl.LOCK_EX)
    return handle


def _media_public(value: str | None) -> str:
    raw = (value or "").strip()
    if not raw:
        return ""
    if raw.startswith(("http://", "https://", "/", "blob:", "data:")):
        return raw
    return public_url(raw)


def _photo_poster(row: PhotoScratchCard) -> str | None:
    for candidate in (row.clothes, row.bikini, row.background):
        url = _media_public(candidate)
        if url:
            return url
    return None


def photo_shelf_dict(row: PhotoScratchCard) -> dict[str, Any]:
    """Slim player shelf row — no layers, mesh, set_id, or slot_id."""
    return {
        "id": row.id,
        "label": _slot_display_label(row.slot_id, row.label),
        "modelId": row.model_id,
        "themeId": row.theme_id,
        "sortOrder": row.sort_order,
        "price": row.card_price or 0,
        "poster": _photo_poster(row),
    }


def photo_play_dict(row: PhotoScratchCard, themes_dir: Path) -> dict[str, Any]:
    """Player play payload for one published photo card."""
    intro = find_theme_intro(themes_dir, row.theme_id) if row.theme_id else None
    return {
        "id": row.id,
        "label": _slot_display_label(row.slot_id, row.label),
        "modelId": row.model_id,
        "themeId": row.theme_id,
        "background": _media_public(row.background),
        "bikini": _media_public(row.bikini),
        "clothes": _media_public(row.clothes),
        "mesh": _media_public(row.mesh),
        "intro": _media_public(intro) if intro else None,
        "price": row.card_price or 0,
    }


def list_photo_shelf(db: Session) -> list[dict[str, Any]]:
    rows = db.scalars(
        select(PhotoScratchCard)
        .where(PhotoScratchCard.status == "published")
        .order_by(PhotoScratchCard.sort_order, PhotoScratchCard.id)
    ).all()
    return [photo_shelf_dict(row) for row in rows]


def get_photo_play(db: Session, root: Path, photo_id: str) -> dict[str, Any] | None:
    row = db.get(PhotoScratchCard, photo_id)
    if row is None or row.status != "published":
        return None
    return photo_play_dict(row, _themes_dir(root))


def _index_path(root: Path) -> Path:
    return photo_sets_dir(root) / "index.json"


def _themes_dir(root: Path) -> Path:
    return root / "public" / "themes"


def _optional_str(value: Any) -> str | None:
    if not isinstance(value, str):
        return None
    cleaned = value.strip()
    return cleaned or None


def _parse_published_id(entry_id: str) -> tuple[str, str] | None:
    match = PUBLISHED_ID_PATTERN.match(entry_id.strip())
    if match is None:
        return None
    return match.group("set_id"), match.group("slot_id")


def _row_count(db: Session) -> int:
    return int(db.scalar(select(func.count()).select_from(PhotoScratchCard)) or 0)


def _existing_ids(db: Session, table: type, ids: set[str]) -> set[str]:
    if not ids:
        return set()
    found = db.scalars(select(table.id).where(table.id.in_(ids))).all()
    return set(found)


def _read_legacy_index(root: Path) -> list[dict]:
    path = _index_path(root)
    if not path.exists():
        return []
    try:
        data = json.loads(path.read_text())
    except Exception:
        return []
    if not isinstance(data, dict) or not isinstance(data.get("cards"), list):
        return []
    return [entry for entry in data["cards"] if isinstance(entry, dict)]


def _rewrite_catalog_index_file(index: Path, url_rewrite_set_ids: set[str]) -> bool:
    """Rewrite legacy workshop URLs in catalog entries for the given set ids."""
    if not url_rewrite_set_ids:
        return False
    try:
        data = json.loads(index.read_text())
    except (OSError, ValueError):
        return False
    entries: list[dict] | None = None
    envelope: dict | None = None
    if isinstance(data, list):
        entries = [entry for entry in data if isinstance(entry, dict)]
    elif isinstance(data, dict) and isinstance(data.get("cards"), list):
        envelope = data
        entries = [entry for entry in data["cards"] if isinstance(entry, dict)]
    if entries is None:
        return False
    changed = False
    for entry in entries:
        entry_id = _optional_str(entry.get("id"))
        parsed = _parse_published_id(entry_id) if entry_id else None
        entry_set_id = parsed[0] if parsed else None
        if entry_set_id not in url_rewrite_set_ids:
            continue
        blob = json.dumps(entry, sort_keys=True)
        updated_blob = rewrite_legacy_workshop_urls(blob)
        if updated_blob == blob:
            continue
        refreshed = json.loads(updated_blob)
        if isinstance(refreshed, dict):
            entry.clear()
            entry.update(refreshed)
            changed = True
    if not changed:
        return False
    if envelope is not None:
        envelope["cards"] = entries
        index.write_text(json.dumps(envelope, indent=2) + "\n")
    else:
        index.write_text(json.dumps(entries, indent=2) + "\n")
    return True


def _row_to_info(row: PhotoScratchCard, themes_dir: Path) -> PhotoScratchCardInfo:
    intro = find_theme_intro(themes_dir, row.theme_id) if row.theme_id else None
    return PhotoScratchCardInfo(
        id=row.id,
        set_id=row.set_id,
        slot_id=row.slot_id,
        label=_slot_display_label(row.slot_id, row.label),
        background=row.background,
        bikini=row.bikini,
        clothes=row.clothes,
        mesh=row.mesh,
        model_id=row.model_id,
        theme_id=row.theme_id,
        intro=intro,
        card_price=row.card_price,
        status=row.status if row.status in ("published", "unpublished") else "published",
        sort_order=row.sort_order,
    )


def list_photo_scratch_cards(
    db: Session, root: Path, *, player_catalog: bool = False
) -> list[PhotoScratchCardInfo]:
    themes_dir = _themes_dir(root)
    rows = db.scalars(
        select(PhotoScratchCard).order_by(PhotoScratchCard.sort_order, PhotoScratchCard.id)
    ).all()
    infos = [_row_to_info(row, themes_dir) for row in rows]
    if not player_catalog:
        return infos
    return [info for info in infos if info.status == "published"]


def published_slot_statuses(db: Session, set_id: str) -> dict[str, str]:
    rows = db.execute(
        select(PhotoScratchCard.slot_id, PhotoScratchCard.status).where(
            PhotoScratchCard.set_id == set_id
        )
    ).all()
    return {slot_id: status for slot_id, status in rows}


def clear_photo_scratch_backgrounds(db: Session, slots: list[dict[str, str]]) -> int:
    """Drop the background still from a photo card, published or not, so it leaves the theme gallery."""
    cleared = 0
    seen: set[tuple[str, str]] = set()
    for item in slots:
        set_id = str(item.get("set_id") or "").strip()
        slot_id = str(item.get("slot_id") or "").strip()
        if not re.fullmatch(r"[a-z0-9_]+", set_id) or not re.fullmatch(r"slot_[0-9]{2}", slot_id):
            raise HTTPException(status_code=400, detail="Invalid photo set or slot")
        key = (set_id, slot_id)
        if key in seen:
            continue
        seen.add(key)
        row = db.scalar(
            select(PhotoScratchCard).where(
                PhotoScratchCard.set_id == set_id,
                PhotoScratchCard.slot_id == slot_id,
            )
        )
        if row is None or not (row.background or "").strip():
            continue
        row.background = ""
        cleared += 1
    db.flush()
    return cleared


def write_photo_scratch_index(db: Session, root: Path) -> None:
    """No-op: published photo-scratch catalog is Postgres; clients read `/api/photo-scratch`.

    Kept so call sites stay stable. Stale `public/photo-scratch/index.json` may
    still exist as a read-only fallback when the API is down.
    """
    del db, root


# ── Photo sets ────────────────────────────────────────────────────────────────


def _validate_model(db: Session, model_id: str | None) -> str | None:
    cleaned = (model_id or "").strip()
    if not cleaned:
        return None
    if db.get(Creator, cleaned) is None:
        raise HTTPException(status_code=404, detail=f"Model not found: {cleaned}")
    return cleaned


def _validate_theme(db: Session, theme_id: str | None) -> str | None:
    cleaned = (theme_id or "").strip()
    if not cleaned:
        return None
    if db.get(Theme, cleaned) is None:
        raise HTTPException(status_code=404, detail=f"Theme not found: {cleaned}")
    return cleaned


def _next_set_sort_order(db: Session, model_id: str | None) -> int:
    if not model_id:
        return 0
    highest = db.scalar(
        select(func.max(PhotoSet.sort_order)).where(PhotoSet.model_id == model_id)
    )
    return (highest if highest is not None else -1) + 1


def _set_id_taken(db: Session, root: Path, set_id: str) -> bool:
    return db.get(PhotoSet, set_id) is not None or (photo_sets_dir(root) / set_id).exists()


def _unique_set_id(db: Session, root: Path, base: str) -> str:
    candidate = base
    suffix = 2
    while _set_id_taken(db, root, candidate):
        candidate = f"{base}_{suffix}"
        suffix += 1
    return candidate


def _set_info(row: PhotoSet, root: Path, published: int) -> PhotoSetInfo:
    sets_dir = photo_sets_dir(root)
    done, draft, mesh_count, symbols_count = photo_set_slot_counts(sets_dir, row.id)
    poster = next((url for url in list_photo_scratch_thumb_urls(sets_dir, row.id) if url), None)
    return PhotoSetInfo(
        id=row.id,
        label=row.label,
        model_id=row.model_id,
        theme_id=row.theme_id,
        sort_order=row.sort_order,
        done=done,
        draft=draft,
        mesh_count=mesh_count,
        symbols_count=symbols_count,
        published=published,
        poster=poster,
    )


def list_photo_sets(db: Session, root: Path, model_id: str = "") -> list[PhotoSetInfo]:
    query = select(PhotoSet).order_by(PhotoSet.model_id, PhotoSet.sort_order, PhotoSet.id)
    if model_id.strip():
        query = query.where(PhotoSet.model_id == model_id.strip())
    rows = db.scalars(query).all()
    published = dict(
        db.execute(
            select(PhotoScratchCard.set_id, func.count())
            .where(
                PhotoScratchCard.set_id.in_([row.id for row in rows]),
                PhotoScratchCard.status == "published",
            )
            .group_by(PhotoScratchCard.set_id)
        ).all()
    ) if rows else {}
    return [_set_info(row, root, int(published.get(row.id, 0))) for row in rows]


def require_photo_set(db: Session, set_id: str) -> PhotoSet:
    row = db.get(PhotoSet, set_id)
    if row is None:
        raise HTTPException(status_code=404, detail=f"Photo set not found: {set_id}")
    return row


def ensure_photo_set_for_workshop(db: Session, root: Path, set_id: str) -> PhotoSet:
    """Ensure a catalog row exists for an on-disk workshop (motion card, Video Flow, migration)."""
    row = db.get(PhotoSet, set_id)
    if row is not None:
        return row
    if _is_photo_set_deleted(root, set_id):
        raise HTTPException(status_code=404, detail=f"Photo set not found: {set_id}")
    _relocate_legacy_workshop(root, set_id)
    label, model_id, theme_id = _legacy_set_details(db, root, set_id)
    return ensure_photo_set(db, root, set_id, label=label, model_id=model_id, theme_id=theme_id)


def require_or_ensure_photo_set(db: Session, root: Path, set_id: str) -> PhotoSet:
    row = db.get(PhotoSet, set_id)
    if row is not None:
        return row
    if _is_photo_set_deleted(root, set_id):
        raise HTTPException(status_code=404, detail=f"Photo set not found: {set_id}")
    cards_dir = root / "public" / "cards"
    sets_home = photo_sets_dir(root) / set_id
    legacy = cards_dir / set_id / "photo-scratch"
    motion = db.get(MotionCard, set_id)
    flow_draft = root / ".tmp" / "video-flow" / set_id
    has_workshop = (
        photo_scratch_workshop_has_content(sets_home)
        or photo_scratch_workshop_has_content(legacy)
        or flow_draft.is_dir()
    )
    if motion is None and not has_workshop:
        raise HTTPException(status_code=404, detail=f"Photo set not found: {set_id}")
    return ensure_photo_set_for_workshop(db, root, set_id)


def get_photo_set(db: Session, root: Path, set_id: str) -> PhotoSetInfo:
    row = require_photo_set(db, set_id)
    published = int(
        db.scalar(
            select(func.count())
            .select_from(PhotoScratchCard)
            .where(
                PhotoScratchCard.set_id == set_id,
                PhotoScratchCard.status == "published",
            )
        )
        or 0
    )
    return _set_info(row, root, published)


def create_photo_set(db: Session, root: Path, request: CreatePhotoSetRequest) -> PhotoSetInfo:
    model_id = _validate_model(db, request.model_id)
    if model_id is None:
        raise HTTPException(status_code=400, detail="A photo set needs a model")
    theme_id = _validate_theme(db, request.theme_id)
    if request.id.strip():
        set_id = safe_card_id(request.id)
        if _set_id_taken(db, root, set_id):
            raise HTTPException(status_code=409, detail=f"Photo set already exists: {set_id}")
    else:
        base = safe_card_id(f"{model_id}_{theme_id or 'photos'}")
        set_id = _unique_set_id(db, root, base)
    theme_label = db.get(Theme, theme_id).label if theme_id else ""
    label = request.label.strip() or (f"{theme_label} photos" if theme_label else "Photos")
    now = datetime.now(timezone.utc)
    row = PhotoSet(
        id=set_id,
        label=label,
        model_id=model_id,
        theme_id=theme_id,
        sort_order=_next_set_sort_order(db, model_id),
        created_at=now,
        updated_at=now,
    )
    tombstoned = set_id in _load_deleted_photo_set_ids(root)
    db.add(row)
    db.flush()
    workshop = photo_sets_dir(root) / set_id
    created_workshop = False
    if not workshop.is_dir():
        workshop.mkdir(parents=True, exist_ok=True)
        created_workshop = True

    def undo_create() -> None:
        if tombstoned:
            _record_deleted_photo_set(root, set_id)
        if created_workshop and workshop.is_dir():
            shutil.rmtree(workshop, ignore_errors=True)

    def finish_create() -> None:
        if tombstoned:
            _clear_deleted_photo_set(root, set_id)

    _schedule_photo_set_fs(db, undo=undo_create, finish=finish_create)
    return _set_info(row, root, 0)


def ensure_photo_set(
    db: Session,
    root: Path,
    set_id: str,
    *,
    label: str,
    model_id: str | None,
    theme_id: str | None,
) -> PhotoSet:
    """Return the set, creating it with these details when missing (Video Flow, migration)."""
    row = db.get(PhotoSet, set_id)
    if row is not None:
        return row
    valid_model = model_id if model_id and db.get(Creator, model_id) is not None else None
    valid_theme = theme_id if theme_id and db.get(Theme, theme_id) is not None else None
    now = datetime.now(timezone.utc)
    row = PhotoSet(
        id=set_id,
        label=label.strip() or set_id,
        model_id=valid_model,
        theme_id=valid_theme,
        sort_order=_next_set_sort_order(db, valid_model),
        created_at=now,
        updated_at=now,
    )
    db.add(row)
    db.flush()
    workshop = photo_sets_dir(root) / set_id
    legacy = root / "public" / "cards" / set_id / "photo-scratch"
    if not workshop.is_dir() and not legacy.is_dir():
        workshop.mkdir(parents=True, exist_ok=True)
    return row


def update_photo_set(
    db: Session, root: Path, set_id: str, request: UpdatePhotoSetRequest
) -> PhotoSetInfo:
    row = require_photo_set(db, set_id)
    fields = request.model_fields_set
    if "label" in fields and request.label is not None:
        row.label = request.label.strip()
    if "theme_id" in fields:
        row.theme_id = _validate_theme(db, request.theme_id)
        # Published photos carry their own theme for the player shelf.
        for photo in db.scalars(
            select(PhotoScratchCard).where(PhotoScratchCard.set_id == set_id)
        ):
            photo.theme_id = row.theme_id
    row.updated_at = datetime.now(timezone.utc)
    db.flush()
    return get_photo_set(db, root, set_id)


def delete_photo_set(db: Session, root: Path, set_id: str) -> None:
    """Remove the set, its published photos (FK cascade), and its workshop files."""
    row = require_photo_set(db, set_id)
    folders = [
        photo_sets_dir(root) / set_id,
        root / "public" / "cards" / set_id / "photo-scratch",
    ]
    parked_pairs: list[tuple[Path, Path]] = []

    def undo_park() -> None:
        for original, parked in reversed(parked_pairs):
            if parked.is_dir() and not original.is_dir():
                parked.rename(original)

    for folder in folders:
        if folder.is_dir():
            parked_pairs.append((folder, _park_workshop_dir(folder)))

    try:
        db.delete(row)
        db.flush()
    except Exception:
        undo_park()
        raise

    def finish() -> None:
        for _original, parked in parked_pairs:
            if parked.is_dir():
                shutil.rmtree(parked, ignore_errors=True)
        _record_deleted_photo_set(root, set_id)

    if parked_pairs:

        def undo() -> None:
            undo_park()

        _schedule_photo_set_fs(db, undo=undo, finish=finish)
    else:
        _schedule_photo_set_fs(db, undo=lambda: None, finish=finish)


# ── Published catalog ─────────────────────────────────────────────────────────


def _import_legacy_index(db: Session, root: Path) -> int:
    entries = _read_legacy_index(root)
    if not entries:
        return 0

    parsed: list[tuple[str, str, dict]] = []
    model_ids: set[str] = set()
    theme_ids: set[str] = set()
    for entry in entries:
        entry_id = _optional_str(entry.get("id"))
        label = _optional_str(entry.get("label"))
        background = _optional_str(entry.get("background"))
        bikini = _optional_str(entry.get("bikini"))
        clothes = _optional_str(entry.get("clothes"))
        mesh = _optional_str(entry.get("mesh"))
        if not all((entry_id, label, background, bikini, clothes, mesh)):
            continue
        parsed_id = _parse_published_id(entry_id)
        if parsed_id is None:
            continue
        set_id, slot_id = parsed_id
        model_id = _optional_str(entry.get("model_id"))
        theme_id = _optional_str(entry.get("theme_id"))
        if model_id:
            model_ids.add(model_id)
        if theme_id:
            theme_ids.add(theme_id)
        parsed.append((set_id, slot_id, entry))

    known_models = _existing_ids(db, Creator, model_ids)
    known_themes = _existing_ids(db, Theme, theme_ids)

    imported = 0
    now = datetime.now(timezone.utc)
    for index, (set_id, slot_id, entry) in enumerate(parsed):
        entry_id = str(entry["id"]).strip()
        if db.get(PhotoScratchCard, entry_id) is not None:
            continue
        model_id = _optional_str(entry.get("model_id"))
        if model_id not in known_models:
            model_id = None
        theme_id = _optional_str(entry.get("theme_id"))
        if theme_id not in known_themes:
            theme_id = None
        motion = db.get(MotionCard, set_id)
        photo_set = ensure_photo_set(
            db,
            root,
            set_id,
            label=motion.label if motion is not None else set_id,
            model_id=model_id or (motion.model_id if motion is not None else None),
            theme_id=theme_id or (motion.theme_id if motion is not None else None),
        )
        db.add(
            PhotoScratchCard(
                id=entry_id,
                set_id=set_id,
                slot_id=slot_id,
                label=str(entry["label"]).strip(),
                model_id=model_id or photo_set.model_id,
                theme_id=theme_id or photo_set.theme_id,
                background=rewrite_legacy_workshop_urls(str(entry["background"]).strip()),
                bikini=rewrite_legacy_workshop_urls(str(entry["bikini"]).strip()),
                clothes=rewrite_legacy_workshop_urls(str(entry["clothes"]).strip()),
                mesh=rewrite_legacy_workshop_urls(str(entry["mesh"]).strip()),
                card_price=optional_card_price(entry.get("card_price")),
                sort_order=index,
                created_at=now,
                updated_at=now,
            )
        )
        imported += 1
    if imported:
        db.flush()
    return imported


def rewrite_legacy_workshop_urls(text: str) -> str:
    return LEGACY_WORKSHOP_URL.sub(r"photo-scratch/\1/", text)


def _rewrite_json_files(folder: Path) -> None:
    for path in folder.rglob("*.json"):
        try:
            text = path.read_text()
        except (OSError, UnicodeDecodeError):
            continue
        updated = rewrite_legacy_workshop_urls(text)
        if updated != text:
            path.write_text(updated)


def _legacy_set_details(
    db: Session, root: Path, set_id: str
) -> tuple[str, str | None, str | None]:
    """Label, model and theme for a migrated workshop: motion card row, else its Video Flow draft."""
    motion = db.get(MotionCard, set_id)
    if motion is not None:
        return motion.label, motion.model_id, motion.theme_id
    draft: dict = {}
    try:
        loaded = json.loads((root / ".tmp" / "video-flow" / set_id / "draft.json").read_text())
        if isinstance(loaded, dict):
            draft = loaded
    except (OSError, ValueError):
        pass
    theme_text = str(draft.get("theme") or "").strip().lower()
    theme_id = None
    if theme_text:
        theme_id = next(
            (
                theme.id
                for theme in db.scalars(select(Theme))
                if theme_text in (theme.id.lower(), theme.label.strip().lower())
            ),
            None,
        )
    label = str(draft.get("card_label") or "").strip() or set_id
    return label, str(draft.get("model_id") or "").strip() or None, theme_id


def _workshop_urls_safe_to_rewrite(
    cards_dir: Path, sets_dir: Path, set_id: str, *, migrated_here: bool
) -> bool:
    """True when stored URLs may point at photo-scratch/<id> instead of the card path."""
    if migrated_here:
        return True
    legacy = cards_dir / set_id / "photo-scratch"
    target = sets_dir / set_id
    return target.is_dir() and not legacy.is_dir()


def migrate_motion_card_workshops(
    db: Session, root: Path, *, hold_migration_lock: bool = False
) -> int:
    """Move photo workshops out of motion card folders into photo sets.

    public/cards/<id>/photo-scratch/ → public/photo-scratch/<id>/, with a photo set
    row of the same id (so published `<id>_slot_NN` ids keep working). Idempotent.
    """
    cards_dir = root / "public" / "cards"
    sets_dir = photo_sets_dir(root)
    moved = 0
    url_rewrite_set_ids: set[str] = set()

    lock = _photo_workshop_migration_lock(root)
    db.info[_MIGRATION_LOCK_KEY] = lock
    try:
        if cards_dir.is_dir():
            for legacy in sorted(cards_dir.glob("*/photo-scratch")):
                set_id = legacy.parent.name
                if not legacy.is_dir() or not CARD_ID_PATTERN.fullmatch(set_id):
                    continue
                target = sets_dir / set_id
                if target.exists():
                    if legacy.is_dir():
                        logger.warning(
                            "Photo workshop %s not moved: %s already exists",
                            legacy,
                            target,
                        )
                        continue
                    url_rewrite_set_ids.add(set_id)
                    continue
                sets_dir.mkdir(parents=True, exist_ok=True)
                try:
                    shutil.move(str(legacy), str(target))
                except FileNotFoundError:
                    if target.is_dir():
                        url_rewrite_set_ids.add(set_id)
                        continue
                    raise
                except OSError:
                    if target.is_dir() and not legacy.is_dir():
                        url_rewrite_set_ids.add(set_id)
                        continue
                    raise
                _rewrite_json_files(target)
                url_rewrite_set_ids.add(set_id)
                moved += 1

        # Also adopts folders moved by an earlier run that failed before its DB commit.
        if sets_dir.is_dir():
            for folder in sorted(sets_dir.iterdir()):
                set_id = folder.name
                if not folder.is_dir() or not CARD_ID_PATTERN.fullmatch(set_id):
                    continue
                if _workshop_urls_safe_to_rewrite(
                    cards_dir, sets_dir, set_id, migrated_here=set_id in url_rewrite_set_ids
                ):
                    url_rewrite_set_ids.add(set_id)
                if _is_photo_set_deleted(root, set_id):
                    continue
                if db.get(PhotoSet, set_id) is not None:
                    continue
                label, model_id, theme_id = _legacy_set_details(db, root, set_id)
                ensure_photo_set(
                    db, root, set_id, label=label, model_id=model_id, theme_id=theme_id
                )

        for row in db.scalars(select(PhotoScratchCard)):
            if row.set_id not in url_rewrite_set_ids:
                continue
            for field in ("background", "bikini", "clothes", "mesh"):
                value = getattr(row, field) or ""
                updated = rewrite_legacy_workshop_urls(value)
                if updated != value:
                    setattr(row, field, updated)
        db.flush()

        index = _index_path(root)
        if index.is_file():
            _rewrite_catalog_index_file(index, url_rewrite_set_ids)
    except Exception:
        _release_photo_workshop_migration_lock(db)
        raise
    if not hold_migration_lock:
        _release_photo_workshop_migration_lock(db)

    if moved:
        logger.info("Moved %d photo workshop(s) out of motion card folders", moved)
    return moved


def ensure_photo_scratch_bootstrapped(
    db: Session, root: Path, *, migrate_workshops: bool = True
) -> list[PhotoScratchCardInfo]:
    """Move legacy workshops into photo sets, then seed published rows from the legacy index.

    Set ``PHOTO_WORKSHOP_MIGRATION=0`` to skip the move (pytest uses this so real
    cards are not relocated). With migration off, workshop I/O still works via
    ``public/cards/<id>/photo-scratch`` when the set folder is absent; URL rewrites
    in Postgres are also skipped.
    """
    if migrate_workshops:
        migrate_motion_card_workshops(db, root, hold_migration_lock=True)
    if _row_count(db) == 0:
        _import_legacy_index(db, root)
    write_photo_scratch_index(db, root)
    return list_photo_scratch_cards(db, root)


def upsert_published(
    db: Session,
    set_id: str,
    entries: list[dict[str, Any]],
    *,
    slot_id: str | None = None,
) -> int:
    """Replace published rows for one slot or every slot of a photo set."""
    now = datetime.now(timezone.utc)
    if slot_id:
        db.execute(
            delete(PhotoScratchCard).where(
                PhotoScratchCard.set_id == set_id,
                PhotoScratchCard.slot_id == slot_id,
            )
        )
    else:
        db.execute(delete(PhotoScratchCard).where(PhotoScratchCard.set_id == set_id))

    max_order = db.scalar(select(func.max(PhotoScratchCard.sort_order)))
    next_order = (max_order if max_order is not None else -1) + 1
    photo_set = db.get(PhotoSet, set_id)
    for offset, entry in enumerate(entries):
        entry_id = str(entry["id"]).strip()
        parsed = _parse_published_id(entry_id)
        if parsed is None:
            continue
        parsed_set, parsed_slot = parsed
        db.add(
            PhotoScratchCard(
                id=entry_id,
                set_id=parsed_set,
                slot_id=parsed_slot,
                label=str(entry["label"]).strip(),
                model_id=_optional_str(entry.get("model_id"))
                or (photo_set.model_id if photo_set is not None else None),
                theme_id=_optional_str(entry.get("theme_id"))
                or (photo_set.theme_id if photo_set is not None else None),
                background=str(entry["background"]).strip(),
                bikini=str(entry["bikini"]).strip(),
                clothes=str(entry["clothes"]).strip(),
                mesh=str(entry["mesh"]).strip(),
                card_price=optional_card_price(entry.get("card_price")),
                sort_order=next_order + offset,
                created_at=now,
                updated_at=now,
            )
        )
    db.flush()
    return len(entries)


def set_published_card_price(
    db: Session, set_id: str, slot_id: str, card_price: int | None
) -> bool:
    """Update the price on an already-published slot; returns False if not published."""
    row = db.scalars(
        select(PhotoScratchCard).where(
            PhotoScratchCard.set_id == set_id,
            PhotoScratchCard.slot_id == slot_id,
        )
    ).first()
    if row is None:
        return False
    row.card_price = card_price
    db.flush()
    return True


def set_published_card_status(
    db: Session, root: Path, set_id: str, slot_id: str, status: CardStatus
) -> PhotoScratchCardInfo | None:
    """Update status on an already-published slot; returns None if not published."""
    row = db.scalars(
        select(PhotoScratchCard).where(
            PhotoScratchCard.set_id == set_id,
            PhotoScratchCard.slot_id == slot_id,
        )
    ).first()
    if row is None:
        return None
    row.status = status
    db.flush()
    return _row_to_info(row, _themes_dir(root))
