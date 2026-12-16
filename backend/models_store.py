from __future__ import annotations

import io
import json
import re
import shutil
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Literal

from fastapi import HTTPException, UploadFile
from pydantic import BaseModel, Field
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from backend.cards import public_url, versioned_public_url
from backend.cards_store import delete_card_standalone, list_cards_standalone
from backend.db.models import Creator

MODEL_ID_PATTERN = re.compile(r"^[a-z][a-z0-9_]*$")

AVATAR_EXTENSIONS = {".jpg", ".jpeg", ".png", ".webp"}
# Optimized WebP wins when a legacy original is still next to it.
IMAGE_LOOKUP_ORDER = (".webp", ".jpg", ".jpeg", ".png")
FLAG_EXTENSIONS = {".svg"}
VIDEO_EXTENSIONS = {".mp4", ".webm"}

# Uploaded stills are re-encoded to WebP at most this many px on the long side.
AVATAR_MAX_PX = 512
# 2× the recommended 820×312 cover.
COVER_MAX_PX = 1640
# Source photo used to generate this girl's covers, swipe, trailers, and cards.
MAIN_PICTURE_STEM = "main-picture"
MAIN_PICTURE_MAX_PX = 2048
# Transparent profile dress cutout (1× / 2× portrait).
PROFILE_DRESS_MAX_PX = 626
PROFILE_DRESS_2X_MAX_PX = 1024
PROFILE_DRESS_STEM = "profile-dress"
PROFILE_DRESS_2X_STEM = "profile-dress-2x"
STILL_WEBP_QUALITY = 82
IMAGE_BACKUP_DIRNAME = ".image-backups"

# Stem → ModelInfo field for per-model foil/swipe videos (Global media).
MODEL_VIDEO_STEMS: dict[str, str] = {
    "pack-face": "packFaceVideoUrl",
    "pack-face-2": "packFaceVideoUrl2",
    "swipe": "swipeVideoUrl",
    "ultra-card-trailer": "ultraCardTrailerUrl",
}

# Still images: video-paired posters + standalone model cover / profile dress.
MODEL_POSTER_STEMS: dict[str, str] = {
    "pack-face-poster": "packFacePosterUrl",
    "pack-face-2-poster": "packFacePosterUrl2",
    "swipe-poster": "swipePosterUrl",
    "ultra-card-trailer-poster": "ultraCardTrailerPosterUrl",
    "cover": "coverUrl",
    MAIN_PICTURE_STEM: "mainPictureUrl",
    PROFILE_DRESS_STEM: "profileDressUrl",
    PROFILE_DRESS_2X_STEM: "profileDress2xUrl",
}

# Poster stems that are re-encoded on upload; video-paired posters keep their bytes.
POSTER_MAX_PX: dict[str, int] = {
    "cover": COVER_MAX_PX,
    MAIN_PICTURE_STEM: MAIN_PICTURE_MAX_PX,
    PROFILE_DRESS_STEM: PROFILE_DRESS_MAX_PX,
    PROFILE_DRESS_2X_STEM: PROFILE_DRESS_2X_MAX_PX,
}

# Still image paired with swipe motion video (discovery/admin poster).
SWIPE_POSTER_STEM = "swipe-poster"

# Per girl × theme movie sticker. The theme clip is only a fallback.
MOVIE_STICKER_STEM = "movie-sticker"
MOVIE_STICKER_POSTER_STEM = "movie-sticker-poster"
MOVIE_STICKER_EXTENSIONS = {".mp4"}
MOVIE_STICKER_POSTER_MAX_PX = 1024
MOVIE_STICKER_MAX_BYTES = 50 * 1024 * 1024
_MOVIE_STICKER_READ_CHUNK = 1024 * 1024

INFLUENCER_META_KEYS = (
    "influencerName",
    "influencerCity",
    "influencerCountry",
    "influencerFlag",
    "cardOverlayColorStart",
    "cardOverlayColorEnd",
    "cardLightColor1",
    "cardLightColor2",
    "cardPackName",
    "cardPackName2",
    "instagramUrl",
    "tiktokUrl",
    "xUrl",
    "onlyfansUrl",
)

_INFLUENCER_COLUMNS = {
    "influencerName": "influencer_name",
    "influencerCity": "influencer_city",
    "influencerCountry": "influencer_country",
    "influencerFlag": "influencer_flag",
    "cardOverlayColorStart": "card_overlay_color_start",
    "cardOverlayColorEnd": "card_overlay_color_end",
    "cardLightColor1": "card_light_color_1",
    "cardLightColor2": "card_light_color_2",
    "cardPackName": "card_pack_name",
    "cardPackName2": "card_pack_name_2",
    "instagramUrl": "instagram_url",
    "tiktokUrl": "tiktok_url",
    "xUrl": "x_url",
    "onlyfansUrl": "onlyfans_url",
}

SOCIAL_URL_MAX_LENGTH = 300
# Catalog label and influencer name. Confirm accepts this same limit so a
# public name cannot reach CreateModelRequest and surface as a 500.
CATALOG_LABEL_MAX = 120

# published: store and discovery. unpublished: hidden from players.
# deprecated: no longer with us; hidden from the store, buyers keep owned cards.
INFLUENCER_STATUSES = ("published", "unpublished", "deprecated")
InfluencerStatus = Literal["published", "unpublished", "deprecated"]
PLAYER_MODEL_STATUSES = frozenset({"published", "deprecated"})


class ModelInfo(BaseModel):
    id: str
    label: str
    avatar: str | None = None
    created_at: float | None = None
    influencerName: str | None = None
    influencerCity: str | None = None
    influencerCountry: str | None = None
    influencerFlag: str | None = None
    influencerFlagSvg: str | None = None
    cardOverlayColorStart: str | None = None
    cardOverlayColorEnd: str | None = None
    cardLightColor1: str | None = None
    cardLightColor2: str | None = None
    cardPackName: str | None = None
    cardPackName2: str | None = None
    instagramUrl: str | None = None
    tiktokUrl: str | None = None
    xUrl: str | None = None
    onlyfansUrl: str | None = None
    packFaceVideoUrl: str | None = None
    packFaceVideoUrl2: str | None = None
    packFacePosterUrl: str | None = None
    packFacePosterUrl2: str | None = None
    swipeVideoUrl: str | None = None
    swipePosterUrl: str | None = None
    # Ultra card video trailer, e.g. "/models/julianaval/ultra-card-trailer.mp4".
    ultraCardTrailerUrl: str | None = None
    ultraCardTrailerPosterUrl: str | None = None
    # Landscape model cover (recommended 820×312), e.g. "/models/julianaval/cover.webp".
    coverUrl: str | None = None
    # Source photo for generated content, e.g. "/models/julianaval/main-picture.webp".
    mainPictureUrl: str | None = None
    # Transparent profile dress cutout 1× (347×626), e.g. "/models/julianaval/profile-dress.webp".
    profileDressUrl: str | None = None
    # Transparent profile dress cutout 2× (566×1024).
    profileDress2xUrl: str | None = None
    # theme_id → public URL for model×theme collection avatar.
    theme_avatars: dict[str, str] = Field(default_factory=dict)
    # theme_id → this girl's movie sticker clip and its first-frame still.
    theme_movie_stickers: dict[str, str] = Field(default_factory=dict)
    theme_movie_sticker_posters: dict[str, str] = Field(default_factory=dict)
    tags: list[str] = Field(default_factory=list)
    # Invite-landing demo flag + which of this model's cards the scratch plays.
    defaultModal: bool = False
    defaultModalCardId: str | None = None
    status: InfluencerStatus = "published"


class CreateModelRequest(BaseModel):
    id: str = Field(min_length=1, max_length=64)
    label: str = Field(min_length=1, max_length=CATALOG_LABEL_MAX)
    influencerName: str | None = Field(default=None, max_length=CATALOG_LABEL_MAX)
    influencerCity: str | None = Field(default=None, max_length=120)
    influencerCountry: str | None = Field(default=None, max_length=120)
    influencerFlag: str | None = Field(default=None, max_length=16)
    cardOverlayColorStart: str | None = Field(default=None, max_length=32)
    cardOverlayColorEnd: str | None = Field(default=None, max_length=32)
    cardLightColor1: str | None = Field(default=None, max_length=32)
    cardLightColor2: str | None = Field(default=None, max_length=32)
    cardPackName: str | None = Field(default=None, max_length=120)
    cardPackName2: str | None = Field(default=None, max_length=120)
    instagramUrl: str | None = Field(default=None, max_length=SOCIAL_URL_MAX_LENGTH)
    tiktokUrl: str | None = Field(default=None, max_length=SOCIAL_URL_MAX_LENGTH)
    xUrl: str | None = Field(default=None, max_length=SOCIAL_URL_MAX_LENGTH)
    onlyfansUrl: str | None = Field(default=None, max_length=SOCIAL_URL_MAX_LENGTH)
    tags: list[str] | None = None


class UpdateModelRequest(BaseModel):
    label: str | None = Field(default=None, min_length=1, max_length=CATALOG_LABEL_MAX)
    influencerName: str | None = Field(default=None, max_length=CATALOG_LABEL_MAX)
    influencerCity: str | None = Field(default=None, max_length=120)
    influencerCountry: str | None = Field(default=None, max_length=120)
    influencerFlag: str | None = Field(default=None, max_length=16)
    cardOverlayColorStart: str | None = Field(default=None, max_length=32)
    cardOverlayColorEnd: str | None = Field(default=None, max_length=32)
    cardLightColor1: str | None = Field(default=None, max_length=32)
    cardLightColor2: str | None = Field(default=None, max_length=32)
    cardPackName: str | None = Field(default=None, max_length=120)
    cardPackName2: str | None = Field(default=None, max_length=120)
    instagramUrl: str | None = Field(default=None, max_length=SOCIAL_URL_MAX_LENGTH)
    tiktokUrl: str | None = Field(default=None, max_length=SOCIAL_URL_MAX_LENGTH)
    xUrl: str | None = Field(default=None, max_length=SOCIAL_URL_MAX_LENGTH)
    onlyfansUrl: str | None = Field(default=None, max_length=SOCIAL_URL_MAX_LENGTH)
    tags: list[str] | None = None
    defaultModal: bool | None = None
    defaultModalCardId: str | None = Field(default=None, max_length=80)
    status: InfluencerStatus | None = None


def safe_model_id(value: str) -> str:
    slug = re.sub(r"[^a-z0-9_]+", "_", value.strip().lower()).strip("_")
    if not slug or not MODEL_ID_PATTERN.match(slug):
        raise HTTPException(
            status_code=400,
            detail="Model id must start with a letter and contain only lowercase letters, numbers, and underscores",
        )
    return slug


def _clean_optional_str(value: Any) -> str | None:
    if not isinstance(value, str):
        return None
    cleaned = value.strip()
    return cleaned or None


def _normalize_tags(value: Any) -> list[str]:
    if value is None:
        return []
    if isinstance(value, str):
        raw = value.split(",")
    elif isinstance(value, list):
        raw = value
    else:
        return []
    seen: set[str] = set()
    out: list[str] = []
    for item in raw:
        if not isinstance(item, str):
            continue
        tag = item.strip().lower()
        if not tag or tag in seen:
            continue
        seen.add(tag)
        out.append(tag)
    return out


def _influencer_fields(source: Any) -> dict[str, str | None]:
    return {key: _clean_optional_str(getattr(source, key, None)) for key in INFLUENCER_META_KEYS}


def read_model_meta(model_dir: Path, default_label: str) -> dict:
    """Read legacy meta.json (bootstrap only)."""
    meta = model_dir / "meta.json"
    if not meta.exists():
        return {"label": default_label}
    try:
        data = json.loads(meta.read_text())
        if isinstance(data, dict):
            if not data.get("cardOverlayColorStart") and data.get("influencerColorStart"):
                data["cardOverlayColorStart"] = data.pop("influencerColorStart")
            elif "influencerColorStart" in data:
                data.pop("influencerColorStart", None)
            if not data.get("cardOverlayColorEnd") and data.get("influencerColorEnd"):
                data["cardOverlayColorEnd"] = data.pop("influencerColorEnd")
            elif "influencerColorEnd" in data:
                data.pop("influencerColorEnd", None)
            return data
    except Exception:
        pass
    return {"label": default_label}


def _versioned_url(path: Path, rel: str) -> str:
    return versioned_public_url(path, rel)


def _find_image(directory: Path, stem: str) -> Path | None:
    for ext in IMAGE_LOOKUP_ORDER:
        candidate = directory / f"{stem}{ext}"
        if candidate.is_file():
            return candidate
    return None


def find_avatar(model_dir: Path) -> str | None:
    found = _find_image(model_dir, "avatar")
    if found is None:
        return None
    return _versioned_url(found, f"models/{model_dir.name}/{found.name}")


def _theme_dirs(model_dir: Path) -> list[Path]:
    themes_root = model_dir / "themes"
    if not themes_root.is_dir():
        return []
    return sorted(
        path
        for path in themes_root.iterdir()
        if path.is_dir() and MODEL_ID_PATTERN.match(path.name)
    )


def find_theme_assets(
    model_dir: Path,
) -> tuple[dict[str, str], dict[str, str], dict[str, str]]:
    """One pass over models/{id}/themes/* for avatar, movie clip, and poster URLs."""
    avatars: dict[str, str] = {}
    clips: dict[str, str] = {}
    posters: dict[str, str] = {}
    for theme_dir in _theme_dirs(model_dir):
        theme_id = theme_dir.name
        prefix = f"models/{model_dir.name}/themes/{theme_id}"
        avatar = _find_image(theme_dir, "avatar")
        if avatar is not None:
            avatars[theme_id] = _versioned_url(avatar, f"{prefix}/{avatar.name}")
        for ext in MOVIE_STICKER_EXTENSIONS:
            candidate = theme_dir / f"{MOVIE_STICKER_STEM}{ext}"
            if candidate.is_file():
                clips[theme_id] = _versioned_url(candidate, f"{prefix}/{candidate.name}")
                break
        poster = _find_image(theme_dir, MOVIE_STICKER_POSTER_STEM)
        if poster is not None:
            posters[theme_id] = _versioned_url(poster, f"{prefix}/{poster.name}")
    return avatars, clips, posters


def find_theme_avatars(model_dir: Path) -> dict[str, str]:
    """Discover per-theme avatars under models/{id}/themes/{theme_id}/avatar.*."""
    avatars, _clips, _posters = find_theme_assets(model_dir)
    return avatars


def resolve_model_theme_movie_sticker(
    model: ModelInfo,
    theme_id: str,
    *,
    theme_movie_sticker: str | None,
    theme_movie_sticker_poster: str | None,
) -> tuple[str | None, str | None]:
    """Player-facing clip: this girl's upload wins; otherwise the theme default."""
    girl_clip = model.theme_movie_stickers.get(theme_id)
    if girl_clip:
        return girl_clip, model.theme_movie_sticker_posters.get(theme_id)
    return theme_movie_sticker, theme_movie_sticker_poster


def find_theme_movie_stickers(model_dir: Path) -> tuple[dict[str, str], dict[str, str]]:
    """theme_id → clip URL, theme_id → poster URL for this girl's movies."""
    _avatars, clips, posters = find_theme_assets(model_dir)
    return clips, posters


def _unlink_stem(directory: Path, stem: str, extensions: set[str]) -> bool:
    if not directory.is_dir():
        return False
    removed = False
    for ext in extensions:
        path = directory / f"{stem}{ext}"
        if path.is_file():
            path.unlink()
            removed = True
    return removed


def find_flag_svg(model_dir: Path) -> str | None:
    for ext in FLAG_EXTENSIONS:
        candidate = model_dir / f"flag{ext}"
        if candidate.is_file():
            return versioned_public_url(candidate, f"models/{model_dir.name}/flag{ext}")
    return None


def find_model_video(model_dir: Path, stem: str) -> str | None:
    for ext in VIDEO_EXTENSIONS:
        candidate = model_dir / f"{stem}{ext}"
        if candidate.is_file():
            return versioned_public_url(
                candidate, f"models/{model_dir.name}/{stem}{ext}"
            )
    return None


def find_model_poster(model_dir: Path, stem: str) -> str | None:
    found = _find_image(model_dir, stem)
    if found is None:
        return None
    return _versioned_url(found, f"models/{model_dir.name}/{found.name}")


def find_swipe_poster(model_dir: Path) -> str | None:
    return find_model_poster(model_dir, SWIPE_POSTER_STEM)


def main_picture_file(models_dir: Path, model_id: str) -> Path | None:
    """On-disk source photo for a girl, if one has been uploaded."""
    slug = (model_id or "").strip()
    if not MODEL_ID_PATTERN.match(slug):
        return None
    model_dir = models_dir / slug
    if not model_dir.is_dir():
        return None
    return _find_image(model_dir, MAIN_PICTURE_STEM)


def find_model_videos(model_dir: Path) -> dict[str, str | None]:
    return {
        field: find_model_video(model_dir, stem)
        for stem, field in MODEL_VIDEO_STEMS.items()
    }


def find_model_posters(model_dir: Path) -> dict[str, str | None]:
    return {
        field: find_model_poster(model_dir, stem)
        for stem, field in MODEL_POSTER_STEMS.items()
    }


def _created_at_unix(value: datetime | None) -> float | None:
    if value is None:
        return None
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.timestamp()


def _parse_legacy_created_at(value: Any) -> datetime:
    if isinstance(value, (int, float)) and value > 0:
        return datetime.fromtimestamp(float(value), tz=timezone.utc)
    return datetime.now(timezone.utc)


def _row_to_info(row: Creator, models_dir: Path) -> ModelInfo:
    model_dir = models_dir / row.id
    videos = find_model_videos(model_dir) if model_dir.is_dir() else {}
    posters = find_model_posters(model_dir) if model_dir.is_dir() else {}
    if model_dir.is_dir():
        theme_avatars, movie_clips, movie_posters = find_theme_assets(model_dir)
    else:
        theme_avatars, movie_clips, movie_posters = {}, {}, {}
    return ModelInfo(
        id=row.id,
        label=row.label,
        avatar=find_avatar(model_dir) if model_dir.is_dir() else None,
        created_at=_created_at_unix(row.created_at),
        influencerName=row.influencer_name,
        influencerCity=row.influencer_city,
        influencerCountry=row.influencer_country,
        influencerFlag=row.influencer_flag,
        influencerFlagSvg=find_flag_svg(model_dir) if model_dir.is_dir() else None,
        cardOverlayColorStart=row.card_overlay_color_start,
        cardOverlayColorEnd=row.card_overlay_color_end,
        cardLightColor1=row.card_light_color_1,
        cardLightColor2=row.card_light_color_2,
        cardPackName=row.card_pack_name,
        cardPackName2=row.card_pack_name_2,
        instagramUrl=row.instagram_url,
        tiktokUrl=row.tiktok_url,
        xUrl=row.x_url,
        onlyfansUrl=row.onlyfans_url,
        packFaceVideoUrl=videos.get("packFaceVideoUrl"),
        packFaceVideoUrl2=videos.get("packFaceVideoUrl2"),
        packFacePosterUrl=posters.get("packFacePosterUrl"),
        packFacePosterUrl2=posters.get("packFacePosterUrl2"),
        swipeVideoUrl=videos.get("swipeVideoUrl"),
        swipePosterUrl=posters.get("swipePosterUrl"),
        ultraCardTrailerUrl=videos.get("ultraCardTrailerUrl"),
        ultraCardTrailerPosterUrl=posters.get("ultraCardTrailerPosterUrl"),
        coverUrl=posters.get("coverUrl"),
        mainPictureUrl=posters.get("mainPictureUrl"),
        profileDressUrl=posters.get("profileDressUrl"),
        profileDress2xUrl=posters.get("profileDress2xUrl"),
        theme_avatars=theme_avatars,
        theme_movie_stickers=movie_clips,
        theme_movie_sticker_posters=movie_posters,
        tags=_normalize_tags(row.tags),
        defaultModal=bool(row.default_modal),
        defaultModalCardId=row.default_modal_card_id,
        status=row.status if row.status in INFLUENCER_STATUSES else "published",
    )


def _model_count(db: Session) -> int:
    return int(db.scalar(select(func.count()).select_from(Creator)) or 0)


def _require_creator(db: Session, model_id: str) -> Creator:
    slug = safe_model_id(model_id)
    row = db.get(Creator, slug)
    if row is None:
        raise HTTPException(status_code=404, detail=f"Model not found: {slug}")
    return row


def _import_from_disk(db: Session, models_dir: Path) -> int:
    if not models_dir.is_dir():
        return 0
    imported = 0
    for directory in sorted(path for path in models_dir.iterdir() if path.is_dir()):
        model_id = directory.name
        if not MODEL_ID_PATTERN.match(model_id):
            continue
        if db.get(Creator, model_id) is not None:
            continue
        meta = read_model_meta(directory, model_id.replace("_", " ").title())
        label = meta.get("label")
        if not isinstance(label, str) or not label.strip():
            label = model_id.replace("_", " ").title()
        else:
            label = label.strip()
        kwargs = {
            col: _clean_optional_str(meta.get(key)) for key, col in _INFLUENCER_COLUMNS.items()
        }
        db.add(
            Creator(
                id=model_id,
                label=label,
                created_at=_parse_legacy_created_at(meta.get("created_at")),
                updated_at=datetime.now(timezone.utc),
                tags=_normalize_tags(meta.get("tags")),
                **kwargs,
            )
        )
        imported += 1
    if imported:
        db.flush()
    return imported


def ensure_models_bootstrapped(db: Session, models_dir: Path) -> list[ModelInfo]:
    """Seed models from on-disk meta.json when the table is empty."""
    if _model_count(db) == 0:
        _import_from_disk(db, models_dir)
    return list_models(db, models_dir)


def list_models(db: Session, models_dir: Path) -> list[ModelInfo]:
    rows = db.scalars(select(Creator).order_by(Creator.label, Creator.id)).all()
    return [_row_to_info(row, models_dir) for row in rows]


def get_model(db: Session, models_dir: Path, model_id: str) -> ModelInfo:
    row = _require_creator(db, model_id)
    return _row_to_info(row, models_dir)


def model_exists(db: Session, model_id: str) -> bool:
    try:
        slug = safe_model_id(model_id)
    except HTTPException:
        return False
    return db.get(Creator, slug) is not None


def create_model(db: Session, models_dir: Path, request: CreateModelRequest) -> ModelInfo:
    model_id = safe_model_id(request.id)
    label = request.label.strip()
    if not label:
        raise HTTPException(status_code=400, detail="Model label is required")

    if db.get(Creator, model_id) is not None:
        raise HTTPException(status_code=409, detail=f"Model already exists: {model_id}")

    clash = db.scalar(select(Creator.id).where(func.lower(Creator.label) == label.lower()).limit(1))
    if clash is not None:
        raise HTTPException(status_code=409, detail=f"Model label “{label}” already exists")

    influencer = _influencer_fields(request)
    tags = _normalize_tags(request.tags)
    now = datetime.now(timezone.utc)
    row = Creator(
        id=model_id,
        label=label,
        created_at=now,
        updated_at=now,
        tags=tags,
        **{column: influencer[key] for key, column in _INFLUENCER_COLUMNS.items()},
    )
    db.add(row)
    db.flush()
    (models_dir / model_id).mkdir(parents=True, exist_ok=True)
    return _row_to_info(row, models_dir)


def slugify_model_id(name: str) -> str:
    """Turn a display name into a catalog id: ``Glauco Martins`` → ``glauco_martins``."""
    slug = re.sub(r"[^a-z0-9_]+", "_", name.strip().lower()).strip("_")
    if not slug:
        slug = "influencer"
    if not slug[0].isalpha():
        slug = f"m_{slug}"
    return slug[:64]


def _next_available_model_id(db: Session, base: str) -> str:
    if db.get(Creator, base) is None and MODEL_ID_PATTERN.match(base):
        return base
    n = 2
    while True:
        suffix = f"_{n}"
        candidate = f"{base[: max(1, 64 - len(suffix))]}{suffix}"
        if not MODEL_ID_PATTERN.match(candidate):
            candidate = f"m{candidate}"[:64]
        if db.get(Creator, candidate) is None:
            return candidate
        n += 1


def _fit_catalog_label(base: str, suffix: str = "") -> str:
    """Keep a catalog label inside CATALOG_LABEL_MAX, preserving `suffix`."""
    room = CATALOG_LABEL_MAX - len(suffix)
    if room < 1:
        raise HTTPException(status_code=422, detail="Name is too long.")
    trimmed = base[:room].rstrip()
    if not trimmed:
        trimmed = "Influencer"[:room]
    return f"{trimmed}{suffix}"


def _label_taken(db: Session, label: str) -> bool:
    return (
        db.scalar(select(Creator.id).where(func.lower(Creator.label) == label.lower()).limit(1))
        is not None
    )


def _next_available_label(db: Session, base: str) -> str:
    plain = _fit_catalog_label(base)
    if not _label_taken(db, plain):
        return plain
    n = 2
    while True:
        # " (n)" sits on top of the name and must still fit the 120-char field.
        candidate = _fit_catalog_label(base, f" ({n})")
        if not _label_taken(db, candidate):
            return candidate
        n += 1


def ensure_named_model(
    db: Session,
    models_dir: Path,
    *,
    full_name: str,
    model_id: str | None = None,
) -> str:
    """Create an empty catalog model once for this name, or reuse ``model_id``.

    Used when an AM confirms an invite. The landing-page URL uses this model
    and, once one exists, this model's own card.
    """
    name = " ".join(full_name.split())
    if not name:
        raise HTTPException(status_code=400, detail="Name is required")
    if len(name) > CATALOG_LABEL_MAX:
        raise HTTPException(
            status_code=422,
            detail=f"Name must be at most {CATALOG_LABEL_MAX} characters.",
        )

    preferred: str | None = None
    if model_id:
        try:
            preferred = safe_model_id(model_id)
        except HTTPException:
            preferred = None
        else:
            if db.get(Creator, preferred) is not None:
                return preferred

    new_id = preferred if preferred and db.get(Creator, preferred) is None else None
    if new_id is None:
        new_id = _next_available_model_id(db, slugify_model_id(name))
    label = _next_available_label(db, name)
    create_model(
        db,
        models_dir,
        CreateModelRequest(id=new_id, label=label, influencerName=name),
    )
    return new_id


def update_model(
    db: Session,
    models_dir: Path,
    model_id: str,
    request: UpdateModelRequest,
) -> ModelInfo:
    row = _require_creator(db, model_id)
    set_fields = request.model_fields_set

    if request.label is not None:
        label = request.label.strip()
        if not label:
            raise HTTPException(status_code=400, detail="Model label is required")
        clash = db.scalar(
            select(Creator.id)
            .where(func.lower(Creator.label) == label.lower(), Creator.id != row.id)
            .limit(1)
        )
        if clash is not None:
            raise HTTPException(status_code=409, detail=f"Model label “{label}” already exists")
        row.label = label

    for api_key, column in _INFLUENCER_COLUMNS.items():
        if api_key in set_fields:
            setattr(row, column, _clean_optional_str(getattr(request, api_key)))

    if "tags" in set_fields:
        row.tags = _normalize_tags(request.tags)

    if "status" in set_fields and request.status is not None:
        row.status = request.status
        # Invite demos only scratch a live influencer.
        if row.status != "published":
            row.default_modal = False
            row.default_modal_card_id = None

    if "defaultModal" in set_fields or "defaultModalCardId" in set_fields:
        _apply_default_modal(db, row, request, set_fields)

    row.updated_at = datetime.now(timezone.utc)
    db.flush()
    return _row_to_info(row, models_dir)


def _apply_default_modal(
    db: Session,
    row: Creator,
    request: UpdateModelRequest,
    set_fields: set[str],
) -> None:
    """Add/remove the invite-demo flag. Add requires a published model and its own card."""
    from backend.db.models import MotionCard

    want_flag = row.default_modal
    if "defaultModal" in set_fields:
        want_flag = bool(request.defaultModal)

    card_id: str | None = row.default_modal_card_id
    if "defaultModalCardId" in set_fields:
        card_id = _clean_optional_str(request.defaultModalCardId)

    if not want_flag:
        row.default_modal = False
        row.default_modal_card_id = None
        return

    if row.status != "published":
        raise HTTPException(
            status_code=422,
            detail="Only a published influencer can be an invite demo.",
        )

    if not card_id:
        raise HTTPException(
            status_code=422,
            detail="Pick a motion card on this model before adding it as a default modal.",
        )
    # Ownership only. An unpublished demo card still attaches; play will 403 for
    # strangers until the card is published again.
    owned = (
        db.query(MotionCard.id)
        .filter(MotionCard.id == card_id, MotionCard.model_id == row.id)
        .first()
    )
    if owned is None:
        raise HTTPException(
            status_code=422,
            detail=f"Card “{card_id}” does not belong to model “{row.id}”.",
        )
    row.default_modal = True
    row.default_modal_card_id = card_id


def _linked_card_ids(
    root: Path,
    cards_dir: Path,
    mesh_dir: Path,
    model_id: str,
) -> list[str]:
    """Published cards + video-flow drafts assigned to this model."""
    linked: set[str] = {
        card.id for card in list_cards_standalone(root, cards_dir, mesh_dir) if card.model_id == model_id
    }
    work_root = root / ".tmp" / "video-flow"
    if work_root.is_dir():
        for work in work_root.iterdir():
            if not work.is_dir():
                continue
            draft_file = work / "draft.json"
            if not draft_file.is_file():
                continue
            try:
                data = json.loads(draft_file.read_text(encoding="utf-8"))
            except Exception:
                continue
            if not isinstance(data, dict):
                continue
            draft_model = data.get("model_id")
            if isinstance(draft_model, str) and draft_model.strip() == model_id:
                linked.add(work.name)
    return sorted(linked)


def delete_model(
    db: Session,
    root: Path,
    models_dir: Path,
    cards_dir: Path,
    mesh_dir: Path,
    model_id: str,
) -> None:
    """Delete a model and recursively delete all of its motion cards and photo sets."""
    from backend.db.models import PhotoScratchCard, PhotoSet
    from backend.photo_scratch_store import delete_photo_set

    row = _require_creator(db, model_id)
    slug = row.id
    linked_card_ids = _linked_card_ids(root, cards_dir, mesh_dir, slug)

    def _owned_set_id(set_id: str) -> bool:
        photo_set = db.get(PhotoSet, set_id)
        if photo_set is None:
            return False
        return photo_set.model_id in (None, slug)

    set_ids: set[str] = set(
        db.scalars(select(PhotoSet.id).where(PhotoSet.model_id == slug)).all()
    )
    for card_id in linked_card_ids:
        if _owned_set_id(card_id):
            set_ids.add(card_id)
    for set_id in db.scalars(
        select(PhotoScratchCard.set_id)
        .where(PhotoScratchCard.model_id == slug)
        .distinct()
    ).all():
        if _owned_set_id(set_id):
            set_ids.add(set_id)

    for card_id in linked_card_ids:
        try:
            delete_card_standalone(root, cards_dir, mesh_dir, card_id)
        except HTTPException as exc:
            if exc.status_code != 404:
                raise
    for set_id in set_ids:
        delete_photo_set(db, root, set_id)
    db.delete(row)
    db.flush()
    model_dir = models_dir / slug
    if model_dir.is_dir():
        shutil.rmtree(model_dir, ignore_errors=True)


def _optimize_still(data: bytes, max_px: int) -> bytes:
    """Apply EXIF orientation, downscale to ``max_px`` and encode WebP.

    An already-small WebP is returned unchanged when re-encoding would not shrink it.
    """
    from PIL import Image, ImageOps, UnidentifiedImageError

    try:
        with Image.open(io.BytesIO(data)) as src:
            fits = src.format == "WEBP" and max(src.size) <= max_px
            img = ImageOps.exif_transpose(src)
            img.thumbnail((max_px, max_px), Image.Resampling.LANCZOS)
            if img.mode not in ("RGB", "RGBA"):
                has_alpha = "A" in img.getbands() or "transparency" in img.info
                img = img.convert("RGBA" if has_alpha else "RGB")
            out = io.BytesIO()
            img.save(out, format="WEBP", quality=STILL_WEBP_QUALITY)
    except (UnidentifiedImageError, OSError) as exc:
        raise HTTPException(status_code=400, detail="Uploaded file is not a readable image") from exc
    encoded = out.getvalue()
    if fits and len(encoded) >= len(data):
        return data
    return encoded


def image_backup_dir(models_dir: Path, *parts: str) -> Path:
    """Originals live outside public/ so they are never deployed or served."""
    return models_dir.parent.parent / IMAGE_BACKUP_DIRNAME / models_dir.name / Path(*parts)


def write_optimized_still(
    target_dir: Path,
    stem: str,
    data: bytes,
    max_px: int,
    *,
    backup: Path | None = None,
) -> Path:
    """Write ``{stem}.webp`` and remove any other ``{stem}.*`` still.

    ``backup`` keeps the original upload (replacing older backups of the same stem).
    """
    encoded = _optimize_still(data, max_px)
    if backup is not None:
        backup.parent.mkdir(parents=True, exist_ok=True)
        for old in backup.parent.glob(f"{stem}.*"):
            old.unlink()
        backup.write_bytes(data)
    target_dir.mkdir(parents=True, exist_ok=True)
    target = target_dir / f"{stem}.webp"
    target.write_bytes(encoded)
    for old_ext in AVATAR_EXTENSIONS - {".webp"}:
        old = target_dir / f"{stem}{old_ext}"
        if old.exists():
            old.unlink()
    return target


async def upload_model_avatar(
    db: Session,
    models_dir: Path,
    model_id: str,
    upload: UploadFile,
) -> ModelInfo:
    row = _require_creator(db, model_id)
    model_dir = models_dir / row.id
    original = Path(upload.filename or "").name
    ext = Path(original).suffix.lower()
    if ext not in AVATAR_EXTENSIONS:
        raise HTTPException(status_code=400, detail="Avatar must be JPG, PNG, or WebP")
    data = await upload.read()
    if not data:
        raise HTTPException(status_code=400, detail="Uploaded avatar is empty")
    write_optimized_still(
        model_dir,
        "avatar",
        data,
        AVATAR_MAX_PX,
        backup=image_backup_dir(models_dir, row.id) / f"avatar{ext}",
    )
    return _row_to_info(row, models_dir)


async def upload_model_flag_svg(
    db: Session,
    models_dir: Path,
    model_id: str,
    upload: UploadFile,
) -> ModelInfo:
    row = _require_creator(db, model_id)
    model_dir = models_dir / row.id
    model_dir.mkdir(parents=True, exist_ok=True)
    original = Path(upload.filename or "").name
    ext = Path(original).suffix.lower()
    if ext not in FLAG_EXTENSIONS:
        raise HTTPException(status_code=400, detail="Flag must be an SVG file")
    data = await upload.read()
    if not data:
        raise HTTPException(status_code=400, detail="Uploaded flag is empty")
    head = data[:256].lstrip().lower()
    if b"<svg" not in head and not head.startswith(b"<?xml"):
        raise HTTPException(status_code=400, detail="Flag file does not look like SVG")
    for old_ext in FLAG_EXTENSIONS:
        old = model_dir / f"flag{old_ext}"
        if old.exists():
            old.unlink()
    (model_dir / f"flag{ext}").write_bytes(data)
    return _row_to_info(row, models_dir)


def delete_model_flag_svg(db: Session, models_dir: Path, model_id: str) -> ModelInfo:
    row = _require_creator(db, model_id)
    model_dir = models_dir / row.id
    removed = False
    for ext in FLAG_EXTENSIONS:
        path = model_dir / f"flag{ext}"
        if path.is_file():
            path.unlink()
            removed = True
    if not removed:
        raise HTTPException(status_code=404, detail=f"Flag SVG not found for model {row.id}")
    return _row_to_info(row, models_dir)


async def upload_model_video(
    db: Session,
    models_dir: Path,
    model_id: str,
    stem: str,
    upload: UploadFile,
) -> ModelInfo:
    if stem not in MODEL_VIDEO_STEMS:
        raise HTTPException(status_code=400, detail=f"Unknown video kind: {stem}")
    row = _require_creator(db, model_id)
    model_dir = models_dir / row.id
    model_dir.mkdir(parents=True, exist_ok=True)
    original = Path(upload.filename or "").name
    ext = Path(original).suffix.lower()
    if ext not in VIDEO_EXTENSIONS:
        raise HTTPException(status_code=400, detail="Video must be MP4 or WebM")
    data = await upload.read()
    if not data:
        raise HTTPException(status_code=400, detail="Uploaded video is empty")
    for old_ext in VIDEO_EXTENSIONS:
        old = model_dir / f"{stem}{old_ext}"
        if old.exists():
            old.unlink()
    (model_dir / f"{stem}{ext}").write_bytes(data)
    if stem in ("pack-face", "pack-face-2"):
        try:
            from backend.services.promoter import mark_package_ready_for_model

            mark_package_ready_for_model(row.id)
        except Exception:
            pass
    return _row_to_info(row, models_dir)


async def upload_model_poster(
    db: Session,
    models_dir: Path,
    model_id: str,
    stem: str,
    upload: UploadFile,
) -> ModelInfo:
    if stem not in MODEL_POSTER_STEMS:
        raise HTTPException(status_code=400, detail=f"Unknown model poster kind: {stem}")
    row = _require_creator(db, model_id)
    model_dir = models_dir / row.id
    model_dir.mkdir(parents=True, exist_ok=True)
    original = Path(upload.filename or "").name
    ext = Path(original).suffix.lower()
    if ext not in AVATAR_EXTENSIONS:
        raise HTTPException(status_code=400, detail="Poster must be JPG, PNG, or WebP")
    data = await upload.read()
    if not data:
        raise HTTPException(status_code=400, detail="Uploaded poster is empty")
    max_px = POSTER_MAX_PX.get(stem)
    if max_px is not None:
        write_optimized_still(
            model_dir,
            stem,
            data,
            max_px,
            backup=image_backup_dir(models_dir, row.id) / f"{stem}{ext}",
        )
        return _row_to_info(row, models_dir)
    for old_ext in AVATAR_EXTENSIONS:
        old = model_dir / f"{stem}{old_ext}"
        if old.exists():
            old.unlink()
    (model_dir / f"{stem}{ext}").write_bytes(data)
    return _row_to_info(row, models_dir)


async def upload_model_swipe_poster(
    db: Session,
    models_dir: Path,
    model_id: str,
    upload: UploadFile,
) -> ModelInfo:
    return await upload_model_poster(db, models_dir, model_id, SWIPE_POSTER_STEM, upload)


async def upload_model_profile_dress(
    db: Session,
    models_dir: Path,
    model_id: str,
    upload: UploadFile,
) -> ModelInfo:
    """Write both 1× and 2× profile-dress WebPs from a single upload."""
    row = _require_creator(db, model_id)
    model_dir = models_dir / row.id
    model_dir.mkdir(parents=True, exist_ok=True)
    original = Path(upload.filename or "").name
    ext = Path(original).suffix.lower()
    if ext not in AVATAR_EXTENSIONS:
        raise HTTPException(status_code=400, detail="Profile dress must be JPG, PNG, or WebP")
    data = await upload.read()
    if not data:
        raise HTTPException(status_code=400, detail="Uploaded profile dress is empty")
    backup_root = image_backup_dir(models_dir, row.id)
    write_optimized_still(
        model_dir,
        PROFILE_DRESS_2X_STEM,
        data,
        PROFILE_DRESS_2X_MAX_PX,
        backup=backup_root / f"{PROFILE_DRESS_2X_STEM}{ext}",
    )
    write_optimized_still(
        model_dir,
        PROFILE_DRESS_STEM,
        data,
        PROFILE_DRESS_MAX_PX,
        backup=backup_root / f"{PROFILE_DRESS_STEM}{ext}",
    )
    return _row_to_info(row, models_dir)


async def upload_model_theme_avatar(
    db: Session,
    models_dir: Path,
    model_id: str,
    theme_id: str,
    upload: UploadFile,
) -> ModelInfo:
    row = _require_creator(db, model_id)
    model_dir = models_dir / row.id
    slug = safe_model_id(theme_id)
    original = Path(upload.filename or "").name
    ext = Path(original).suffix.lower()
    if ext not in AVATAR_EXTENSIONS:
        raise HTTPException(status_code=400, detail="Avatar must be JPG, PNG, or WebP")
    data = await upload.read()
    if not data:
        raise HTTPException(status_code=400, detail="Uploaded avatar is empty")
    write_optimized_still(
        model_dir / "themes" / slug,
        "avatar",
        data,
        AVATAR_MAX_PX,
        backup=image_backup_dir(models_dir, row.id, "themes", slug) / f"avatar{ext}",
    )
    return _row_to_info(row, models_dir)


def _model_theme_dir(models_dir: Path, row: Creator, theme_id: str) -> tuple[Path, str]:
    slug = safe_model_id(theme_id)
    return models_dir / row.id / "themes" / slug, slug


def _require_catalog_theme(db: Session, themes_dir: Path, theme_id: str):
    from backend.themes_store import get_theme

    return get_theme(db, themes_dir, theme_id)


def _drop_empty_theme_dir(theme_dir: Path) -> None:
    if theme_dir.is_dir() and not any(theme_dir.iterdir()):
        theme_dir.rmdir()


def _looks_like_mp4(data: bytes) -> bool:
    return len(data) >= 12 and data[4:8] == b"ftyp"


async def _read_movie_sticker_upload(upload: UploadFile) -> bytes:
    chunks: list[bytes] = []
    total = 0
    while True:
        chunk = await upload.read(_MOVIE_STICKER_READ_CHUNK)
        if not chunk:
            break
        total += len(chunk)
        if total > MOVIE_STICKER_MAX_BYTES:
            raise HTTPException(
                status_code=400,
                detail=f"Movie sticker must be at most {MOVIE_STICKER_MAX_BYTES // (1024 * 1024)} MB",
            )
        chunks.append(chunk)
    data = b"".join(chunks)
    if not data:
        raise HTTPException(status_code=400, detail="Uploaded movie sticker is empty")
    if not _looks_like_mp4(data):
        raise HTTPException(status_code=400, detail="Movie sticker must be a valid MP4")
    return data


def _write_movie_sticker_atomically(theme_dir: Path, ext: str, data: bytes) -> None:
    theme_dir.mkdir(parents=True, exist_ok=True)
    dest = theme_dir / f"{MOVIE_STICKER_STEM}{ext}"
    tmp = theme_dir / f"{MOVIE_STICKER_STEM}{ext}.tmp"
    tmp.write_bytes(data)
    tmp.replace(dest)
    for other_ext in MOVIE_STICKER_EXTENSIONS:
        if other_ext == ext:
            continue
        stale = theme_dir / f"{MOVIE_STICKER_STEM}{other_ext}"
        if stale.is_file():
            stale.unlink()


def _clear_movie_sticker_poster_backup(models_dir: Path, model_id: str, theme_slug: str) -> None:
    backup_dir = image_backup_dir(models_dir, model_id, "themes", theme_slug)
    if not backup_dir.is_dir():
        return
    for ext in AVATAR_EXTENSIONS:
        path = backup_dir / f"{MOVIE_STICKER_POSTER_STEM}{ext}"
        if path.is_file():
            path.unlink()


def _model_theme_movie_clip_path(theme_dir: Path) -> Path | None:
    for ext in MOVIE_STICKER_EXTENSIONS:
        candidate = theme_dir / f"{MOVIE_STICKER_STEM}{ext}"
        if candidate.is_file():
            return candidate
    return None


async def upload_model_theme_movie_sticker(
    db: Session,
    models_dir: Path,
    themes_dir: Path,
    model_id: str,
    theme_id: str,
    upload: UploadFile,
) -> ModelInfo:
    row = _require_creator(db, model_id)
    theme = _require_catalog_theme(db, themes_dir, theme_id)
    theme_dir, slug = _model_theme_dir(models_dir, row, theme.id)
    original = Path(upload.filename or "").name
    ext = Path(original).suffix.lower()
    if ext not in MOVIE_STICKER_EXTENSIONS:
        raise HTTPException(status_code=400, detail="Movie sticker must be an MP4")
    data = await _read_movie_sticker_upload(upload)
    _write_movie_sticker_atomically(theme_dir, ext, data)
    # The poster is a frame of this clip. A replacement clip needs a new frame.
    _unlink_stem(theme_dir, MOVIE_STICKER_POSTER_STEM, set(AVATAR_EXTENSIONS))
    _clear_movie_sticker_poster_backup(models_dir, row.id, slug)
    return _row_to_info(row, models_dir)


async def upload_model_theme_movie_sticker_poster(
    db: Session,
    models_dir: Path,
    themes_dir: Path,
    model_id: str,
    theme_id: str,
    upload: UploadFile,
) -> ModelInfo:
    row = _require_creator(db, model_id)
    theme = _require_catalog_theme(db, themes_dir, theme_id)
    theme_dir, _slug = _model_theme_dir(models_dir, row, theme.id)
    if _model_theme_movie_clip_path(theme_dir) is None:
        raise HTTPException(
            status_code=409,
            detail="Upload the movie sticker clip before its poster frame",
        )
    original = Path(upload.filename or "").name
    ext = Path(original).suffix.lower()
    if ext not in AVATAR_EXTENSIONS:
        raise HTTPException(status_code=400, detail="Movie sticker poster must be JPG, PNG, or WebP")
    data = await upload.read()
    if not data:
        raise HTTPException(status_code=400, detail="Uploaded movie sticker poster is empty")
    write_optimized_still(
        theme_dir,
        MOVIE_STICKER_POSTER_STEM,
        data,
        MOVIE_STICKER_POSTER_MAX_PX,
        backup=image_backup_dir(models_dir, row.id, "themes", theme_dir.name)
        / f"{MOVIE_STICKER_POSTER_STEM}{ext}",
    )
    return _row_to_info(row, models_dir)


def delete_model_theme_movie_sticker(
    db: Session,
    models_dir: Path,
    themes_dir: Path,
    model_id: str,
    theme_id: str,
) -> ModelInfo:
    row = _require_creator(db, model_id)
    theme = _require_catalog_theme(db, themes_dir, theme_id)
    theme_dir, slug = _model_theme_dir(models_dir, row, theme.id)
    removed_clip = _unlink_stem(theme_dir, MOVIE_STICKER_STEM, MOVIE_STICKER_EXTENSIONS)
    removed_poster = _unlink_stem(theme_dir, MOVIE_STICKER_POSTER_STEM, set(AVATAR_EXTENSIONS))
    if not (removed_clip or removed_poster):
        raise HTTPException(
            status_code=404,
            detail=f"Movie sticker not found for model {row.id} / theme {slug}",
        )
    _drop_empty_theme_dir(theme_dir)
    return _row_to_info(row, models_dir)


def delete_model_theme_avatar(
    db: Session,
    models_dir: Path,
    model_id: str,
    theme_id: str,
) -> ModelInfo:
    row = _require_creator(db, model_id)
    model_dir = models_dir / row.id
    slug = safe_model_id(theme_id)
    theme_dir = model_dir / "themes" / slug
    removed = False
    for ext in AVATAR_EXTENSIONS:
        path = theme_dir / f"avatar{ext}"
        if path.is_file():
            path.unlink()
            removed = True
    if not removed:
        raise HTTPException(
            status_code=404,
            detail=f"Theme avatar not found for model {row.id} / theme {slug}",
        )
    if theme_dir.is_dir() and not any(theme_dir.iterdir()):
        theme_dir.rmdir()
    return _row_to_info(row, models_dir)


def list_models_standalone(models_dir: Path) -> list[ModelInfo]:
    """List models using a short-lived DB session (non-request call sites)."""
    import backend.db.engine as db_engine

    db_engine.get_engine()
    assert db_engine.SessionLocal is not None
    session = db_engine.SessionLocal()
    try:
        return list_models(session, models_dir)
    finally:
        session.close()
