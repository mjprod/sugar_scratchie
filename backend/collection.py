"""Assemble the product collection catalog for GET /api/collection."""

from __future__ import annotations

import re
from pathlib import Path

from backend.cards import CardInfo, public_url
from backend.cards_store import list_cards_standalone
from backend.models_store import (
    PLAYER_MODEL_STATUSES,
    ModelInfo,
    list_models_standalone,
    resolve_model_theme_movie_sticker,
)
from backend.photo_scratch_store import PhotoScratchCardInfo
from backend.themes_store import list_themes_standalone, resolve_theme_id_standalone

CARDS_PER_GROUP = 3

# Aliases so ?theme=cop matches theme_id=police (card ids like julianaval_cop).
_THEME_FILTER_CANONICAL: dict[str, str] = {
    "police": "police",
    "cop": "police",
    "nurse": "nurse",
    "teacher": "teacher",
    "gym": "gym",
    "firefighter": "firegirl",
    "firegirl": "firegirl",
    "fire": "firegirl",
}


def _safe_id_part(value: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", (value or "").strip().lower()).strip("-")
    return slug or "motion"


def _normalize_media_url(value: str | None) -> str:
    raw = (value or "").strip()
    if not raw:
        return ""
    if raw.startswith(("http://", "https://", "/", "blob:", "data:")):
        return raw
    if raw.startswith("public/"):
        return public_url(raw)
    return public_url(raw) if "/" in raw else raw


def _photo_poster_url(photo: PhotoScratchCardInfo) -> str | None:
    for candidate in (photo.clothes, photo.bikini, photo.background):
        url = _normalize_media_url(candidate)
        if url:
            return url
    return None


def _normalize_theme_filter(value: str | None) -> str:
    return re.sub(r"[^a-z0-9]+", "", (value or "").strip().lower())


def _canonical_theme_key(value: str | None) -> str:
    needle = _normalize_theme_filter(value)
    if not needle:
        return ""
    return _THEME_FILTER_CANONICAL.get(needle, needle)


def _theme_filter_matches(
    theme_id: str | None,
    theme_label: str,
    theme_filter: str,
) -> bool:
    """True when theme_filter is empty or matches this card's theme id/label."""
    needle = _canonical_theme_key(theme_filter)
    if not needle:
        return True
    card_keys = {
        _canonical_theme_key(theme_id),
        _canonical_theme_key(theme_label),
    }
    card_keys.discard("")
    return needle in card_keys


def _display_model_name(model: ModelInfo) -> str:
    name = (model.influencerName or "").strip()
    if name:
        return name
    label = (model.label or "").strip()
    return label or model.id


def _format_group_title(theme_label: str, model_name: str, part: int) -> str:
    role = theme_label.strip() or "Motion"
    if part > 1:
        role = f"{role} {part}"
    girl = model_name.strip()
    if not girl:
        return role
    if not role:
        return girl
    if role.lower() == girl.lower():
        return girl
    if role.lower().startswith(f"{girl.lower()} "):
        return role
    return f"{girl} {role}"


def _theme_label_for_card(
    card: CardInfo,
    *,
    themes_by_id: dict[str, str],
    draft_themes: dict[str, str],
    themes_dir: Path,
) -> tuple[str | None, str]:
    """Return (theme_id, theme_label) for grouping."""
    del themes_dir  # kept for call-site compatibility
    if card.theme_id and card.theme_id in themes_by_id:
        return card.theme_id, themes_by_id[card.theme_id]

    draft = (draft_themes.get(card.id) or "").strip()
    if draft:
        resolved = resolve_theme_id_standalone(draft)
        if resolved and resolved in themes_by_id:
            return resolved, themes_by_id[resolved]
        return resolved, draft

    return None, "Motion"


def _theme_label_for_photo(
    photo: PhotoScratchCardInfo,
    *,
    themes_by_id: dict[str, str],
) -> tuple[str | None, str]:
    if photo.theme_id and photo.theme_id in themes_by_id:
        return photo.theme_id, themes_by_id[photo.theme_id]
    return photo.theme_id, "Motion"


def build_collection_catalog(
    root: Path,
    cards_dir: Path,
    mesh_dir: Path,
    models_dir: Path,
    themes_dir: Path,
    *,
    draft_themes: dict[str, str] | None = None,
    model_filter: str | None = None,
    theme_filter: str | None = None,
    allowed_theme_ids: set[str] | None = None,
    player_catalog: bool = False,
    photo_cards: list[PhotoScratchCardInfo] | None = None,
) -> dict:
    if allowed_theme_ids is not None and not allowed_theme_ids:
        allowed_theme_ids = None
    models = list_models_standalone(models_dir)
    if player_catalog:
        models = [model for model in models if model.status in PLAYER_MODEL_STATUSES]
    cards = list_cards_standalone(
        root, cards_dir, mesh_dir, player_catalog=player_catalog
    )
    themes = list_themes_standalone(themes_dir)
    themes_by_id = {theme.id: theme.label for theme in themes}
    themes_info = {theme.id: theme for theme in themes}
    drafts = draft_themes or {}
    photos = [
        photo
        for photo in (photo_cards or [])
        if not player_catalog or photo.status == "published"
    ]

    filter_id = (model_filter or "").strip()
    if filter_id:
        models = [model for model in models if model.id == filter_id]

    theme_needle = (theme_filter or "").strip()
    groups: list[dict] = []
    theme_index: list[dict] = []
    seen_theme_keys: set[str] = set()

    for model in models:
        model_cards = [
            card
            for card in cards
            if card.model_id == model.id and card.id != "original"
        ]
        model_cards.sort(
            key=lambda card: (card.sort_order, card.label.lower(), card.id)
        )
        model_photos = [
            photo for photo in photos if photo.model_id == model.id
        ]
        model_photos.sort(
            key=lambda photo: (photo.sort_order, photo.label.lower(), photo.id)
        )

        cards_by_theme: dict[str, list[tuple[str | None, str, CardInfo]]] = {}
        photos_by_theme: dict[str, list[PhotoScratchCardInfo]] = {}
        theme_order: list[str] = []
        theme_meta: dict[str, tuple[str | None, str]] = {}

        for card in model_cards:
            theme_id, theme_label = _theme_label_for_card(
                card,
                themes_by_id=themes_by_id,
                draft_themes=drafts,
                themes_dir=themes_dir,
            )
            if allowed_theme_ids is not None and (
                theme_id is None or theme_id not in allowed_theme_ids
            ):
                continue
            key = theme_id or theme_label.lower()
            if key not in cards_by_theme:
                cards_by_theme[key] = []
                photos_by_theme[key] = []
                theme_order.append(key)
                theme_meta[key] = (theme_id, theme_label)
            cards_by_theme[key].append((theme_id, theme_label, card))

        for photo in model_photos:
            theme_id, theme_label = _theme_label_for_photo(
                photo, themes_by_id=themes_by_id
            )
            if allowed_theme_ids is not None and (
                theme_id is None or theme_id not in allowed_theme_ids
            ):
                continue
            key = theme_id or theme_label.lower()
            if key not in cards_by_theme and key not in photos_by_theme:
                cards_by_theme[key] = []
                photos_by_theme[key] = []
                theme_order.append(key)
                theme_meta[key] = (theme_id, theme_label)
            elif key not in photos_by_theme:
                photos_by_theme[key] = []
            photos_by_theme[key].append(photo)

        model_name = _display_model_name(model)
        for key in theme_order:
            themed = cards_by_theme.get(key, [])
            theme_photos = photos_by_theme.get(key, [])
            theme_id, theme_label = theme_meta[key]
            index_key = theme_id or key
            if index_key not in seen_theme_keys:
                seen_theme_keys.add(index_key)
                theme_index.append(
                    {
                        "id": theme_id or key,
                        "label": theme_label,
                        "modelId": model.id,
                    }
                )

            if not _theme_filter_matches(theme_id, theme_label, theme_needle):
                continue

            avatar_url = ""
            if theme_id:
                avatar_url = model.theme_avatars.get(theme_id, "")
            theme_info = themes_info.get(theme_id) if theme_id else None
            movie_clip_url: str | None = None
            movie_poster_url: str | None = None
            if theme_id and theme_info is not None:
                resolved_clip, resolved_poster = resolve_model_theme_movie_sticker(
                    model,
                    theme_id,
                    theme_movie_sticker=theme_info.movie_sticker,
                    theme_movie_sticker_poster=theme_info.movie_sticker_poster,
                )
                movie_clip_url = _normalize_media_url(resolved_clip) or None
                movie_poster_url = _normalize_media_url(resolved_poster) or None

            photo_entries = [
                {
                    "id": photo.id,
                    "label": photo.label,
                    "posterUrl": _photo_poster_url(photo),
                }
                for photo in theme_photos
            ]

            if themed:
                for offset in range(0, len(themed), CARDS_PER_GROUP):
                    part = offset // CARDS_PER_GROUP + 1
                    chunk = themed[offset : offset + CARDS_PER_GROUP]
                    title = _format_group_title(theme_label, model_name, part)
                    group_cards = []
                    for _, _label, card in chunk:
                        foreground = _normalize_media_url(card.foreground)
                        background = _normalize_media_url(card.background)
                        trailer = _normalize_media_url(card.trailer)
                        trailer_poster = _normalize_media_url(card.trailerPoster)
                        motion_poster = _normalize_media_url(card.motionPoster)
                        motion = foreground or background
                        group_cards.append(
                            {
                                "id": card.id,
                                "label": card.label,
                                "trailerUrl": trailer or None,
                                "trailerPosterUrl": trailer_poster or None,
                                "motionPosterUrl": motion_poster or None,
                                # Collection face: uploaded trailer when present, else motion clip.
                                "videoUrl": trailer or motion,
                            }
                        )
                    groups.append(
                        {
                            "id": f"{_safe_id_part(model.id)}-{_safe_id_part(theme_id or theme_label)}-{part}",
                            "modelId": model.id,
                            "themeId": theme_id,
                            "themeName": theme_label,
                            "title": title,
                            "avatarUrl": avatar_url or None,
                            "cardOverlayColorStart": theme_info.cardOverlayColorStart if theme_info else None,
                            "cardOverlayColorEnd": theme_info.cardOverlayColorEnd if theme_info else None,
                            "cardLightColor1": theme_info.cardLightColor1 if theme_info else None,
                            "cardLightColor2": theme_info.cardLightColor2 if theme_info else None,
                            "movieStickerUrl": movie_clip_url,
                            "movieStickerPosterUrl": movie_poster_url,
                            "cards": group_cards,
                            # Photos for this theme sit beside motion cards, not nested under them.
                            "photoCards": photo_entries if offset == 0 else [],
                        }
                    )
            elif theme_photos:
                title = _format_group_title(theme_label, model_name, 1)
                groups.append(
                    {
                        "id": f"{_safe_id_part(model.id)}-{_safe_id_part(theme_id or theme_label)}-1",
                        "modelId": model.id,
                        "themeId": theme_id,
                        "themeName": theme_label,
                        "title": title,
                        "avatarUrl": avatar_url or None,
                        "cardOverlayColorStart": theme_info.cardOverlayColorStart if theme_info else None,
                        "cardOverlayColorEnd": theme_info.cardOverlayColorEnd if theme_info else None,
                        "cardLightColor1": theme_info.cardLightColor1 if theme_info else None,
                        "cardLightColor2": theme_info.cardLightColor2 if theme_info else None,
                        "movieStickerUrl": movie_clip_url,
                        "movieStickerPosterUrl": movie_poster_url,
                        "cards": [],
                        "photoCards": photo_entries,
                    }
                )

    return {
        "groups": groups,
        "themes": theme_index,
        "model": filter_id or None,
        "theme": theme_needle or None,
    }
