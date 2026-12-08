from __future__ import annotations

import json
import re
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from fastapi import HTTPException
from pydantic import BaseModel
from sqlalchemy import delete, func, or_, select
from sqlalchemy.orm import Session

from backend.cards import CardStatus, _slot_display_label, optional_card_price, public_url
from backend.db.models import Creator, MotionCard, PhotoScratchCard, Theme
from backend.themes_store import find_theme_intro

PUBLISHED_ID_PATTERN = re.compile(r"^(?P<card_id>.+)_(?P<slot_id>slot_[0-9]{2})$")


class PhotoScratchCardInfo(BaseModel):
    id: str
    card_id: str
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
    """Slim player shelf row — no layers, mesh, parent card_id, or slot_id."""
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
    return root / "public" / "photo-scratch" / "index.json"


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
    return match.group("card_id"), match.group("slot_id")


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


def _row_to_info(row: PhotoScratchCard, themes_dir: Path) -> PhotoScratchCardInfo:
    intro = find_theme_intro(themes_dir, row.theme_id) if row.theme_id else None
    return PhotoScratchCardInfo(
        id=row.id,
        card_id=row.card_id,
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
    # Player shelf: the photo's own publish flag. Parent motion status is ignored.
    return [info for info in infos if info.status == "published"]


def clear_photo_scratch_backgrounds(db: Session, slots: list[dict[str, str]]) -> int:
    """Drop the background still from published photo cards so it leaves the theme gallery."""
    cleared = 0
    seen: set[tuple[str, str]] = set()
    for item in slots:
        card_id = str(item.get("card_id") or "").strip()
        slot_id = str(item.get("slot_id") or "").strip()
        if not re.fullmatch(r"[a-z0-9_]+", card_id) or not re.fullmatch(r"slot_[0-9]{2}", slot_id):
            raise HTTPException(status_code=400, detail="Invalid card or slot")
        key = (card_id, slot_id)
        if key in seen:
            continue
        seen.add(key)
        row = db.scalar(
            select(PhotoScratchCard).where(
                PhotoScratchCard.card_id == card_id,
                PhotoScratchCard.slot_id == slot_id,
                PhotoScratchCard.status == "published",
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


def _import_legacy_index(db: Session, root: Path) -> int:
    entries = _read_legacy_index(root)
    if not entries:
        return 0

    parsed: list[tuple[str, str, dict]] = []
    card_ids: set[str] = set()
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
        card_id, slot_id = parsed_id
        card_ids.add(card_id)
        model_id = _optional_str(entry.get("model_id"))
        theme_id = _optional_str(entry.get("theme_id"))
        if model_id:
            model_ids.add(model_id)
        if theme_id:
            theme_ids.add(theme_id)
        parsed.append((card_id, slot_id, entry))

    known_cards = _existing_ids(db, MotionCard, card_ids)
    known_models = _existing_ids(db, Creator, model_ids)
    known_themes = _existing_ids(db, Theme, theme_ids)
    card_rows = {
        row.id: row
        for row in db.scalars(select(MotionCard).where(MotionCard.id.in_(known_cards))).all()
    }

    imported = 0
    now = datetime.now(timezone.utc)
    for index, (card_id, slot_id, entry) in enumerate(parsed):
        if card_id not in known_cards:
            continue
        entry_id = str(entry["id"]).strip()
        if db.get(PhotoScratchCard, entry_id) is not None:
            continue
        motion = card_rows.get(card_id)
        model_id = _optional_str(entry.get("model_id"))
        if model_id not in known_models:
            model_id = motion.model_id if motion is not None else None
        theme_id = _optional_str(entry.get("theme_id"))
        if theme_id not in known_themes:
            theme_id = motion.theme_id if motion is not None else None
        db.add(
            PhotoScratchCard(
                id=entry_id,
                card_id=card_id,
                slot_id=slot_id,
                label=str(entry["label"]).strip(),
                model_id=model_id,
                theme_id=theme_id,
                background=str(entry["background"]).strip(),
                bikini=str(entry["bikini"]).strip(),
                clothes=str(entry["clothes"]).strip(),
                mesh=str(entry["mesh"]).strip(),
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


def ensure_photo_scratch_bootstrapped(db: Session, root: Path) -> list[PhotoScratchCardInfo]:
    """Seed published photo-scratch rows from the legacy index when the table is empty."""
    if _row_count(db) == 0:
        _import_legacy_index(db, root)
    write_photo_scratch_index(db, root)
    return list_photo_scratch_cards(db, root)


def upsert_published(
    db: Session,
    card_id: str,
    entries: list[dict[str, Any]],
    *,
    slot_id: str | None = None,
) -> int:
    """Replace published rows for one slot or every slot of a motion card."""
    now = datetime.now(timezone.utc)
    if slot_id:
        db.execute(
            delete(PhotoScratchCard).where(
                PhotoScratchCard.card_id == card_id,
                PhotoScratchCard.slot_id == slot_id,
            )
        )
    else:
        db.execute(delete(PhotoScratchCard).where(PhotoScratchCard.card_id == card_id))

    max_order = db.scalar(select(func.max(PhotoScratchCard.sort_order)))
    next_order = (max_order if max_order is not None else -1) + 1
    motion = db.get(MotionCard, card_id)
    for offset, entry in enumerate(entries):
        entry_id = str(entry["id"]).strip()
        parsed = _parse_published_id(entry_id)
        if parsed is None:
            continue
        parsed_card, parsed_slot = parsed
        # Stamp model + theme from the workshop motion card so player APIs
        # treat the photo as a sibling under the same model.
        db.add(
            PhotoScratchCard(
                id=entry_id,
                card_id=parsed_card,
                slot_id=parsed_slot,
                label=str(entry["label"]).strip(),
                model_id=_optional_str(entry.get("model_id"))
                or (motion.model_id if motion is not None else None),
                theme_id=_optional_str(entry.get("theme_id"))
                or (motion.theme_id if motion is not None else None),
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
    db: Session, card_id: str, slot_id: str, card_price: int | None
) -> bool:
    """Update the price on an already-published slot; returns False if not published."""
    row = db.scalars(
        select(PhotoScratchCard).where(
            PhotoScratchCard.card_id == card_id,
            PhotoScratchCard.slot_id == slot_id,
        )
    ).first()
    if row is None:
        return False
    row.card_price = card_price
    db.flush()
    return True


def set_published_card_status(
    db: Session, root: Path, card_id: str, slot_id: str, status: CardStatus
) -> PhotoScratchCardInfo | None:
    """Update status on an already-published slot; returns None if not published."""
    row = db.scalars(
        select(PhotoScratchCard).where(
            PhotoScratchCard.card_id == card_id,
            PhotoScratchCard.slot_id == slot_id,
        )
    ).first()
    if row is None:
        return None
    row.status = status
    db.flush()
    return _row_to_info(row, _themes_dir(root))


def prune_published_photo_scratch(db: Session, root: Path, card_id: str) -> int:
    """Remove published game entries for a motion card."""
    prefix = f"{card_id}_"
    rows = list(
        db.scalars(
            select(PhotoScratchCard).where(
                or_(
                    PhotoScratchCard.card_id == card_id,
                    # Literal prefix: SQL LIKE would treat `_` in card ids as a wildcard.
                    PhotoScratchCard.id.startswith(prefix, autoescape=True),
                )
            )
        ).all()
    )
    removed = len(rows)
    if removed:
        for row in rows:
            db.delete(row)
        db.flush()
    write_photo_scratch_index(db, root)
    return removed
