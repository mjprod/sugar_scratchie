"""Per-model stills saved from Dress, reused as Video Flow pictures."""

from __future__ import annotations

import base64
import hashlib
import io
import json
import re
import threading
import time
from pathlib import Path

from fastapi import HTTPException
from pydantic import BaseModel, Field
from PIL import Image, ImageOps, UnidentifiedImageError

from backend.models_store import safe_model_id

_IMAGE_ID = re.compile(r"^[a-f0-9]{12}$")
_MIME = re.compile(r"^image/[a-zA-Z0-9.+-]+$")
_MAX_EDGE = 2048
_MAX_BYTES = 25 * 1024 * 1024
_PROMPT_MAX = 500

_GUARD = threading.Lock()
_LOCKS: dict[str, threading.Lock] = {}


_KINDS = {"bikini", "cosplay"}
_THEME = re.compile(r"^[a-z0-9-]{1,40}$")


class AddModelGalleryRequest(BaseModel):
    src: str = Field(min_length=1, max_length=40_000_000)
    prompt: str = Field(default="", max_length=2000)
    kind: str = Field(default="", max_length=20)
    theme: str = Field(default="", max_length=40)


class AddModelGalleryCoupleRequest(BaseModel):
    """Stills kept as one couple: `first` is the before (e.g. bikini), `second` the after (e.g. dressed),
    optional `third` the clothes cut from the after. Saving the same first and second again sets `third`."""

    first: AddModelGalleryRequest
    second: AddModelGalleryRequest
    third: AddModelGalleryRequest | None = None


def _lock_for(model_id: str) -> threading.Lock:
    with _GUARD:
        lock = _LOCKS.get(model_id)
        if lock is None:
            lock = threading.Lock()
            _LOCKS[model_id] = lock
        return lock


def _gallery_dir(models_dir: Path, model_id: str) -> Path:
    slug = safe_model_id(model_id)
    return models_dir / slug / "gallery"


def _index_path(models_dir: Path, model_id: str) -> Path:
    return _gallery_dir(models_dir, model_id) / "index.json"


def _clean_prompt(value: str) -> str:
    text = " ".join(value.replace("\x00", " ").split())
    return text[:_PROMPT_MAX]


def _read_doc(path: Path) -> tuple[list[dict], list[dict]]:
    if not path.is_file():
        return [], []
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return [], []
    if not isinstance(data, dict):
        return [], []
    images = data.get("images")
    rows: list[dict] = []
    for item in images if isinstance(images, list) else []:
        if not isinstance(item, dict):
            continue
        image_id = item.get("id")
        if not isinstance(image_id, str) or not _IMAGE_ID.fullmatch(image_id):
            continue
        rows.append(item)
    couples = data.get("couples")
    pairs: list[dict] = []
    for item in couples if isinstance(couples, list) else []:
        if not isinstance(item, dict):
            continue
        ids = (item.get("id"), item.get("first"), item.get("second"))
        if not all(isinstance(value, str) and _IMAGE_ID.fullmatch(value) for value in ids):
            continue
        third = item.get("third")
        if third is not None and not (isinstance(third, str) and _IMAGE_ID.fullmatch(third)):
            item = {key: value for key, value in item.items() if key != "third"}
        pairs.append(item)
    return rows, pairs


def _read_index(path: Path) -> list[dict]:
    return _read_doc(path)[0]


def _write_index(path: Path, images: list[dict], couples: list[dict] | None = None) -> None:
    if couples is None:
        couples = _read_doc(path)[1]
    image_ids = {item["id"] for item in images}
    couples = [
        {key: value for key, value in pair.items() if key != "third" or value in image_ids}
        for pair in couples
        if pair["first"] in image_ids and pair["second"] in image_ids
    ]
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = json.dumps({"images": images, "couples": couples}, indent=2) + "\n"
    tmp = path.with_suffix(".json.tmp")
    tmp.write_text(payload, encoding="utf-8")
    tmp.replace(path)


def _item_prompt(item: dict) -> str:
    prompt = item.get("prompt")
    return prompt if isinstance(prompt, str) else ""


def _item_kind(item: dict) -> str:
    kind = item.get("kind")
    if isinstance(kind, str) and kind in _KINDS:
        return kind
    prompt = _item_prompt(item)
    if prompt.startswith("Bikini"):
        return "bikini"
    if prompt.startswith("Cosplay"):
        return "cosplay"
    return ""


def _item_theme(item: dict) -> str:
    if _item_kind(item) != "cosplay":
        return ""
    theme = item.get("theme")
    if isinstance(theme, str) and _THEME.fullmatch(theme):
        return theme
    return ""


def _clean_kind(kind: str, theme: str) -> tuple[str, str]:
    cleaned_kind = kind.strip().lower()
    cleaned_theme = theme.strip().lower()
    if cleaned_kind not in _KINDS and cleaned_kind != "":
        raise HTTPException(status_code=400, detail="Gallery kind must be bikini or cosplay")
    if cleaned_kind != "cosplay":
        return cleaned_kind, ""
    if cleaned_theme and _THEME.fullmatch(cleaned_theme) is None:
        raise HTTPException(status_code=400, detail="Gallery theme is not a costume id")
    return cleaned_kind, cleaned_theme


def _public_item(model_id: str, item: dict) -> dict:
    image_id = item["id"]
    filename = f"{image_id}.png"
    return {
        "id": image_id,
        # `path` is the repo-relative file Video Flow imports. `url` is served by
        # the API: production nginx only exposes the build's dist/ copy of
        # /models/, which does not include stills saved after deploy.
        "path": f"public/models/{model_id}/gallery/{filename}",
        "url": f"/api/models/{model_id}/gallery/{image_id}.png",
        "prompt": _item_prompt(item),
        "kind": _item_kind(item),
        "theme": _item_theme(item),
        "created_at": item.get("created_at") if isinstance(item.get("created_at"), (int, float)) else 0,
        "created": bool(item.get("created")),
    }


def _decode_png(src: str) -> bytes:
    text = src.strip()
    header, separator, encoded = text.partition(";base64,")
    mime = header.removeprefix("data:").split(";", 1)[0]
    if not separator or not header.startswith("data:") or _MIME.fullmatch(mime) is None:
        raise HTTPException(status_code=400, detail="Gallery image must be a data URI")
    try:
        raw = base64.b64decode(re.sub(r"\s+", "", encoded), validate=True)
    except Exception as exc:
        raise HTTPException(status_code=400, detail="Gallery image is not valid base64") from exc
    if not raw or len(raw) > _MAX_BYTES:
        raise HTTPException(status_code=400, detail="Gallery image is empty or too large")
    try:
        with Image.open(io.BytesIO(raw)) as opened:
            image = ImageOps.exif_transpose(opened) or opened
            image.load()
            if max(image.size) > _MAX_EDGE:
                image.thumbnail((_MAX_EDGE, _MAX_EDGE), Image.Resampling.LANCZOS)
            if image.mode not in ("RGB", "RGBA"):
                image = image.convert("RGBA" if "A" in image.getbands() else "RGB")
            out = io.BytesIO()
            image.save(out, format="PNG")
    except (UnidentifiedImageError, OSError) as exc:
        raise HTTPException(status_code=400, detail="Gallery image is unreadable") from exc
    encoded = out.getvalue()
    if not encoded:
        raise HTTPException(status_code=400, detail="Gallery image is unreadable")
    return encoded


def gallery_image_file(models_dir: Path, model_id: str, image_id: str) -> Path:
    slug = safe_model_id(model_id)
    if not _IMAGE_ID.fullmatch(image_id):
        raise HTTPException(status_code=404, detail="Gallery image not found")
    folder = _gallery_dir(models_dir, slug).resolve()
    path = (folder / f"{image_id}.png").resolve()
    if folder not in path.parents or not path.is_file():
        raise HTTPException(status_code=404, detail="Gallery image not found")
    return path


def list_gallery(models_dir: Path, model_id: str) -> list[dict]:
    slug = safe_model_id(model_id)
    folder = _gallery_dir(models_dir, slug)
    rows = []
    for item in _read_index(_index_path(models_dir, slug)):
        if not (folder / f"{item['id']}.png").is_file():
            continue
        rows.append(_public_item(slug, item))
    rows.sort(key=lambda row: row["created_at"], reverse=True)
    for row in rows:
        row.pop("created", None)
    return rows


def _new_id(seed: str, taken: set[str]) -> str:
    value = hashlib.sha256(f"{seed}:{time.time_ns()}".encode()).hexdigest()[:12]
    while value in taken:
        value = hashlib.sha256(f"{value}:{time.time_ns()}".encode()).hexdigest()[:12]
    return value


def _store_png(folder: Path, rows: list[dict], png: bytes, prompt: str, kind: str, theme: str) -> tuple[dict, bool]:
    """Append the still to `rows` (caller holds the lock and writes the index). Returns (row, created)."""
    digest = hashlib.sha256(png).hexdigest()
    for item in rows:
        if item.get("sha256") == digest and (folder / f"{item['id']}.png").is_file():
            return item, False
    image_id = _new_id(digest, {item["id"] for item in rows})
    folder.mkdir(parents=True, exist_ok=True)
    (folder / f"{image_id}.png").write_bytes(png)
    row = {
        "id": image_id,
        "prompt": _clean_prompt(prompt),
        "kind": kind,
        "theme": theme,
        "created_at": round(time.time(), 3),
        "sha256": digest,
    }
    rows.append(row)
    return row, True


def add_gallery_image(
    *,
    models_dir: Path,
    model_id: str,
    src: str,
    prompt: str = "",
    kind: str = "",
    theme: str = "",
) -> dict:
    slug = safe_model_id(model_id)
    kind, theme = _clean_kind(kind, theme)
    png = _decode_png(src)
    folder = _gallery_dir(models_dir, slug)
    index = _index_path(models_dir, slug)
    with _lock_for(slug):
        rows, couples = _read_doc(index)
        row, created = _store_png(folder, rows, png, prompt, kind, theme)
        if created:
            _write_index(index, rows, couples)
    saved = _public_item(slug, row)
    saved["created"] = created
    return saved


def _public_couple(model_id: str, pair: dict, by_id: dict[str, dict]) -> dict:
    return {
        "id": pair["id"],
        "first": _public_item(model_id, by_id[pair["first"]]),
        "second": _public_item(model_id, by_id[pair["second"]]),
        "third": _public_item(model_id, by_id[pair["third"]]) if pair.get("third") in by_id else None,
        "created_at": pair.get("created_at") if isinstance(pair.get("created_at"), (int, float)) else 0,
    }


def list_couples(models_dir: Path, model_id: str) -> list[dict]:
    slug = safe_model_id(model_id)
    folder = _gallery_dir(models_dir, slug)
    rows, couples = _read_doc(_index_path(models_dir, slug))
    by_id = {item["id"]: item for item in rows if (folder / f"{item['id']}.png").is_file()}
    out = [
        _public_couple(slug, pair, by_id)
        for pair in couples
        if pair["first"] in by_id and pair["second"] in by_id
    ]
    out.sort(key=lambda row: row["created_at"], reverse=True)
    for row in out:
        for role in ("first", "second", "third"):
            if row[role]:
                row[role].pop("created", None)
    return out


def add_gallery_couple(
    *,
    models_dir: Path,
    model_id: str,
    first: AddModelGalleryRequest,
    second: AddModelGalleryRequest,
    third: AddModelGalleryRequest | None = None,
) -> dict:
    slug = safe_model_id(model_id)
    first_kind, first_theme = _clean_kind(first.kind, first.theme)
    second_kind, second_theme = _clean_kind(second.kind, second.theme)
    third_kind, third_theme = _clean_kind(third.kind, third.theme) if third else ("", "")
    first_png = _decode_png(first.src)
    second_png = _decode_png(second.src)
    third_png = _decode_png(third.src) if third else None
    first_digest = hashlib.sha256(first_png).hexdigest()
    second_digest = hashlib.sha256(second_png).hexdigest()
    if first_digest == second_digest:
        raise HTTPException(status_code=400, detail="A couple needs different images")
    if third_png:
        third_digest = hashlib.sha256(third_png).hexdigest()
        if third_digest in {first_digest, second_digest}:
            raise HTTPException(status_code=400, detail="A couple needs different images")
    folder = _gallery_dir(models_dir, slug)
    index = _index_path(models_dir, slug)
    with _lock_for(slug):
        rows, couples = _read_doc(index)
        first_row, _ = _store_png(folder, rows, first_png, first.prompt, first_kind, first_theme)
        second_row, _ = _store_png(folder, rows, second_png, second.prompt, second_kind, second_theme)
        third_row = (
            _store_png(folder, rows, third_png, third.prompt, third_kind, third_theme)[0]
            if third and third_png
            else None
        )
        ids = [first_row["id"], second_row["id"]] + ([third_row["id"]] if third_row else [])
        if len(set(ids)) != len(ids):
            raise HTTPException(status_code=400, detail="A couple needs different images")
        pair = next(
            (item for item in couples if item["first"] == first_row["id"] and item["second"] == second_row["id"]),
            None,
        )
        created = pair is None
        if pair is None:
            pair = {
                "id": _new_id(first_row["id"] + second_row["id"], {item["id"] for item in couples}),
                "first": first_row["id"],
                "second": second_row["id"],
                "created_at": round(time.time(), 3),
            }
            couples.append(pair)
        if third_row:
            pair["third"] = third_row["id"]
        _write_index(index, rows, couples)
    by_id = {item["id"]: item for item in rows}
    saved = _public_couple(slug, pair, by_id)
    saved["created"] = created
    return saved


def delete_gallery_couple(*, models_dir: Path, model_id: str, couple_id: str) -> None:
    """Unpair only. Both stills stay in her gallery."""
    slug = safe_model_id(model_id)
    if not _IMAGE_ID.fullmatch(couple_id):
        raise HTTPException(status_code=404, detail="Couple not found")
    index = _index_path(models_dir, slug)
    with _lock_for(slug):
        rows, couples = _read_doc(index)
        kept = [pair for pair in couples if pair["id"] != couple_id]
        if len(kept) == len(couples):
            raise HTTPException(status_code=404, detail="Couple not found")
        _write_index(index, rows, kept)


def delete_gallery_image(*, models_dir: Path, model_id: str, image_id: str) -> None:
    slug = safe_model_id(model_id)
    if not _IMAGE_ID.fullmatch(image_id):
        raise HTTPException(status_code=404, detail="Gallery image not found")
    folder = _gallery_dir(models_dir, slug)
    index = _index_path(models_dir, slug)
    with _lock_for(slug):
        rows = _read_index(index)
        kept = [item for item in rows if item.get("id") != image_id]
        if len(kept) == len(rows):
            raise HTTPException(status_code=404, detail="Gallery image not found")
        target = folder / f"{image_id}.png"
        target.unlink(missing_ok=True)
        _write_index(index, kept)
