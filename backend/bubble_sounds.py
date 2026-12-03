"""Sound effects for photo-scratch bubble taps: a rising tone scale, wrong-tap ouches, pop moans,
and combo moans for each finished set of three.

One global set under `public/sounds/bubble-taps/`. The repo ships the files; an operator
can replace any slot with another .mp3.
"""

from __future__ import annotations

from pathlib import Path

from fastapi import HTTPException, UploadFile
from pydantic import BaseModel

from backend.cards import versioned_public_url

SOUNDS_DIR_NAME = "bubble-taps"
URL_PREFIX = f"sounds/{SOUNDS_DIR_NAME}"
MAX_BUBBLE_SOUND_BYTES = 2 * 1024 * 1024

# Scale step (1-based) -> file stem. Correct taps climb this list, then hold the last note.
SCALE_STEMS: tuple[str, ...] = (
    "01_c",
    "02_d",
    "03_e",
    "04_e",
    "05_f",
    "06_g",
    "07_g",
    "08_a",
    "09_c_plus",
    "10_c_plus",
    "11_d_plus",
    "12_e_plus",
)
SCALE_LABELS: tuple[str, ...] = (
    "C",
    "D",
    "E",
    "E",
    "F",
    "G",
    "G",
    "A",
    "C+",
    "C+",
    "D+",
    "E+",
)
WRONG_COUNT = 2
# Scale step -> number of pop-moan takes for that note.
MOAN_TAKES: dict[int, int] = {4: 3, 6: 5, 8: 5}
# Finished-set number -> (slot, label, file). The 1st set has no combo, the last one holds.
COMBO_SLOTS: tuple[tuple[int, str, str, str], ...] = (
    (2, "combo", "Combo (2nd set)", "combos/combo.mp3"),
    (3, "combo_nice", "Nice combo (3rd set)", "combos/nice_combo.mp3"),
    (4, "combo_ultra", "Ultra combo (4th set on)", "combos/ultra_combo.mp3"),
)


class BubbleSoundInfo(BaseModel):
    slot: str
    group: str  # scale | wrong | moan | combo
    label: str
    file: str  # path under public/sounds/bubble-taps
    src: str | None = None
    ready: bool = False
    # Scale step (scale and moan) or finished-set number (combo) this slot belongs to.
    step: int | None = None


def _catalog() -> list[tuple[str, str, str, str, int | None]]:
    """(slot, group, label, relative file, step)."""
    entries: list[tuple[str, str, str, str, int | None]] = []
    for index, stem in enumerate(SCALE_STEMS):
        step = index + 1
        entries.append(
            (f"tone_{step:02d}", "scale", f"{step}. {SCALE_LABELS[index]}", f"tones/{stem}.mp3", step)
        )
    for number in range(1, WRONG_COUNT + 1):
        entries.append((f"fail_{number}", "wrong", f"Ouch {number}", f"fail/ouch_{number}.mp3", None))
    for step, takes in MOAN_TAKES.items():
        stem = SCALE_STEMS[step - 1]
        for take in range(1, takes + 1):
            entries.append(
                (
                    f"moan_{step:02d}_{take}",
                    "moan",
                    f"Moan {SCALE_LABELS[step - 1]} #{take}",
                    f"moans/{stem}/moan_{take}.mp3",
                    step,
                )
            )
    for sets_done, slot, label, relative in COMBO_SLOTS:
        entries.append((slot, "combo", label, relative, sets_done))
    return entries


BUBBLE_SOUND_SLOTS = _catalog()


def sounds_dir(public_dir: Path) -> Path:
    return public_dir / "sounds" / SOUNDS_DIR_NAME


def list_bubble_sounds(public_dir: Path) -> list[BubbleSoundInfo]:
    root = sounds_dir(public_dir)
    sounds: list[BubbleSoundInfo] = []
    for slot, group, label, relative, step in BUBBLE_SOUND_SLOTS:
        path = root / relative
        ready = path.is_file()
        src = versioned_public_url(path, f"{URL_PREFIX}/{relative}") if ready else None
        sounds.append(
            BubbleSoundInfo(slot=slot, group=group, label=label, file=relative, src=src, ready=ready, step=step)
        )
    return sounds


def _looks_like_mp3(data: bytes) -> bool:
    if data[:3] == b"ID3":
        return True
    return len(data) > 2 and data[0] == 0xFF and (data[1] & 0xE0) == 0xE0


async def replace_bubble_sound(public_dir: Path, slot: str, upload: UploadFile) -> list[BubbleSoundInfo]:
    entry = next((item for item in BUBBLE_SOUND_SLOTS if item[0] == slot.strip()), None)
    if entry is None:
        raise HTTPException(status_code=400, detail=f"Unknown bubble sound slot: {slot}")
    original = Path(upload.filename or "").name
    if Path(original).suffix.lower() != ".mp3":
        raise HTTPException(status_code=400, detail="File must be an .mp3")
    data = await upload.read(MAX_BUBBLE_SOUND_BYTES + 1)
    if not data:
        raise HTTPException(status_code=400, detail="Uploaded sound is empty")
    if len(data) > MAX_BUBBLE_SOUND_BYTES:
        raise HTTPException(status_code=400, detail="Sound file is too large")
    if not _looks_like_mp3(data):
        raise HTTPException(status_code=400, detail="File is not an MP3")
    root = sounds_dir(public_dir).resolve()
    target = (root / entry[3]).resolve()
    if root not in target.parents:
        raise HTTPException(status_code=400, detail="Invalid sound path")
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(data)
    return list_bubble_sounds(public_dir)
