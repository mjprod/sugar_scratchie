"""Bubble Lottie sets shared by a symbol group, or owned by one theme."""

from __future__ import annotations

import json
import shutil
from pathlib import Path

from fastapi import HTTPException, UploadFile
from pydantic import BaseModel
from sqlalchemy import select
from sqlalchemy.orm import Session

from backend.cards import versioned_public_url
from backend.db.models import SymbolGroup
from backend.theme_sessions_store import running_symbol_group_id

# slot id, filename, operator label
BUBBLE_SLOTS: tuple[tuple[str, str, str], ...] = (
    ("bubble", "lottieScratchieBubble.json", "Bubble"),
    ("blue", "lottieScratchieBubbleBlue.json", "Blue"),
    ("green", "lottieScratchieBubbleGreen.json", "Green"),
    ("orange", "lottieScratchieBubbleOrange.json", "Orange"),
    ("pink", "lottieScratchieBubblePink.json", "Pink"),
    ("pop_error", "lottieScratchieBubblePopError.json", "Pop error"),
)
SEED_DIR_NAME = "_bubbles"


class BubbleSlotInfo(BaseModel):
    slot: str
    label: str
    file: str
    src: str | None = None
    ready: bool = False


def _slot(slot: str) -> tuple[str, str, str]:
    key = slot.strip()
    for entry in BUBBLE_SLOTS:
        if entry[0] == key:
            return entry
    raise HTTPException(status_code=400, detail=f"Unknown bubble slot: {slot}")


def repo_seed_dir() -> Path:
    return Path(__file__).resolve().parents[1] / "public" / "lotties" / SEED_DIR_NAME


def seed_dir(lotties_dir: Path) -> Path:
    local = lotties_dir / SEED_DIR_NAME
    if any((local / filename).is_file() for _, filename, _ in BUBBLE_SLOTS):
        return local
    return repo_seed_dir()


def group_bubble_dir(lotties_dir: Path, group_id: str) -> Path:
    return lotties_dir / group_id / "bubbles"


def theme_bubble_dir(themes_dir: Path, theme_id: str) -> Path:
    return themes_dir / theme_id / "bubbles"


def ensure_group_bubbles(lotties_dir: Path, group_id: str) -> None:
    """Copy any missing slot from the seed pack. Existing files stay."""
    source = seed_dir(lotties_dir)
    if not source.is_dir():
        return
    dest = group_bubble_dir(lotties_dir, group_id)
    dest.mkdir(parents=True, exist_ok=True)
    for _, filename, _ in BUBBLE_SLOTS:
        target = dest / filename
        origin = source / filename
        if target.is_file() or not origin.is_file():
            continue
        shutil.copy2(origin, target)


def copy_bubble_dir(source: Path, dest: Path) -> None:
    if not source.is_dir():
        return
    dest.mkdir(parents=True, exist_ok=True)
    for _, filename, _ in BUBBLE_SLOTS:
        origin = source / filename
        if origin.is_file():
            shutil.copy2(origin, dest / filename)


def read_bubble_slots(directory: Path, url_prefix: str) -> list[BubbleSlotInfo]:
    slots: list[BubbleSlotInfo] = []
    for slot, filename, label in BUBBLE_SLOTS:
        path = directory / filename
        ready = path.is_file()
        src = versioned_public_url(path, f"{url_prefix}/{filename}") if ready else None
        slots.append(BubbleSlotInfo(slot=slot, label=label, file=filename, src=src, ready=ready))
    return slots


def merge_bubble_slots(
    primary: list[BubbleSlotInfo],
    fallback: list[BubbleSlotInfo],
) -> list[BubbleSlotInfo]:
    by_slot = {slot.slot: slot for slot in fallback}
    merged: list[BubbleSlotInfo] = []
    for slot in primary:
        other = by_slot.get(slot.slot)
        if slot.ready or other is None or not other.ready:
            merged.append(slot)
        else:
            merged.append(other)
    return merged


def fallback_group_id(db: Session, explicit: str | None) -> str | None:
    if explicit:
        return explicit
    running = running_symbol_group_id(db)
    if running:
        return running
    return db.scalar(select(SymbolGroup.id).where(SymbolGroup.is_default.is_(True)).limit(1))


def group_bubble_slots(lotties_dir: Path, group_id: str) -> list[BubbleSlotInfo]:
    ensure_group_bubbles(lotties_dir, group_id)
    return read_bubble_slots(
        group_bubble_dir(lotties_dir, group_id),
        f"lotties/{group_id}/bubbles",
    )


async def save_bubble_upload(directory: Path, slot: str, upload: UploadFile) -> None:
    _slot_id, filename, _label = _slot(slot)
    original = Path(upload.filename or "").name
    if Path(original).suffix.lower() != ".json":
        raise HTTPException(status_code=400, detail="File must be a .json Lottie")
    data = await upload.read()
    if not data:
        raise HTTPException(status_code=400, detail="Uploaded bubble is empty")
    try:
        payload = json.loads(data)
    except json.JSONDecodeError as exc:
        raise HTTPException(status_code=400, detail="File must be a Lottie JSON animation") from exc
    if not isinstance(payload, dict) or not isinstance(payload.get("layers"), list):
        raise HTTPException(status_code=400, detail="File must be a Lottie JSON animation")
    directory.mkdir(parents=True, exist_ok=True)
    target = (directory / filename).resolve()
    root = directory.resolve()
    if target != root and root not in target.parents:
        raise HTTPException(status_code=400, detail="Invalid bubble path")
    target.write_bytes(data)
