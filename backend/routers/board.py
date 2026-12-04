from __future__ import annotations

from typing import Annotated, Any

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from backend.auth.sessions import current_user
from backend.db.card_plays import is_free_playable
from backend.db.engine import get_session
from backend.db.models import (
    Creator,
    MotionCard,
    Pack,
    PhotoScratchCard,
    Theme,
    User,
    UserCard,
    UserCardPlayed,
)

router = APIRouter(prefix="/api/me/creators", tags=["board"])


def _ms(value) -> int | None:
    return int(value.timestamp() * 1000) if value is not None else None


class _UserCardState:
    """Pack ownership + play ledger of one user, keyed by (card_kind, card_id)."""

    def __init__(self, db: Session, user_id, card_ids: list[str]) -> None:
        self.owned: set[tuple[str, str]] = set()
        self.played: dict[tuple[str, str], UserCardPlayed] = {}
        if not card_ids:
            return
        for kind, card_id in db.execute(
            select(UserCard.card_kind, UserCard.card_id).where(
                UserCard.user_id == user_id, UserCard.card_id.in_(card_ids)
            )
        ):
            self.owned.add((kind, card_id))
        for row in db.scalars(
            select(UserCardPlayed).where(
                UserCardPlayed.user_id == user_id, UserCardPlayed.card_id.in_(card_ids)
            )
        ):
            self.played[(row.card_kind, row.card_id)] = row

    def unlocked(self, kind: str, card_id: str) -> bool:
        return (kind, card_id) in self.owned or (kind, card_id) in self.played

    def describe(self, kind: str, card_id: str, price: int) -> dict[str, Any]:
        owned = (kind, card_id) in self.owned
        row = self.played.get((kind, card_id))
        return {
            "owned": owned,
            "unlocked": owned or row is not None,
            "freePlayable": is_free_playable(row, owned=owned, price=price),
            "playCount": row.play_count if row is not None else 0,
        }


def _visible(status: str, state: _UserCardState, kind: str, card_id: str) -> bool:
    """Published cards always show. Unpublished ones stay for owners / prior plays."""
    return status == "published" or state.unlocked(kind, card_id)


def _theme_entry(
    theme_entries: dict[str | None, dict[str, Any]],
    theme_id: str | None,
    themes_by_id: dict[str, Theme],
) -> dict[str, Any]:
    theme = themes_by_id.get(theme_id) if theme_id else None
    return theme_entries.setdefault(
        theme_id,
        {
            "id": theme_id,
            "label": theme.label if theme else "Other",
            "sortOrder": theme.sort_order if theme else 1_000_000,
            "motionCards": [],
            "photoCards": [],
            "premium": None,
        },
    )


def _photo_card(
    photo: PhotoScratchCard, state: _UserCardState, *, for_sale: bool
) -> dict[str, Any]:
    price = photo.card_price or 0
    return {
        "id": photo.id,
        "label": photo.label,
        "themeId": photo.theme_id,
        "price": price,
        # First-play offer. False when the card or influencer is off the store.
        "forSale": for_sale,
        **state.describe("photo", photo.id, price),
    }


def _motion_card(
    card: MotionCard,
    state: _UserCardState,
    *,
    creator_for_sale: bool,
) -> dict[str, Any]:
    motion_for_sale = creator_for_sale and card.status == "published"
    described = state.describe("motion", card.id, card.price)
    return {
        "id": card.id,
        "label": card.label,
        "tier": card.tier,
        "themeId": card.theme_id,
        "price": card.price,
        "replayPrice": card.replay_price,
        "maxWin": card.max_win,
        # Locked + forSale false is not a purchase. Unlocked cards still replay.
        "forSale": motion_for_sale,
        **described,
        "status": "unlocked" if described["unlocked"] else "locked",
    }


@router.get("/{model_id}/board")
def creator_board(
    model_id: str,
    db: Annotated[Session, Depends(get_session)],
    user: Annotated[User, Depends(current_user)],
):
    """Everything the creator screen needs for one player, in one response.

    Prices are diamonds. A card is `unlocked` once revealed from a pack or
    played (the first play is the purchase / unlock). `forSale` is false when
    the influencer or the card is off the store: locked cards must not offer a
    first play. Unpublished cards are omitted unless this player already owns
    or has played them. `freePlayable` follows the theme free-play rule: played
    once and bought, pack-revealed, or free.

    Motion and photo cards are siblings under the creator, grouped by each
    card's own theme. Photos are not nested under a motion card.
    """
    creator = db.get(Creator, model_id)
    # Unpublished is hidden from buyers too (use deprecated to keep the profile).
    if creator is None or creator.status == "unpublished":
        raise HTTPException(status_code=404, detail="Creator not found.")

    all_cards = list(
        db.scalars(
            select(MotionCard)
            .where(MotionCard.model_id == model_id)
            .order_by(MotionCard.sort_order, MotionCard.id)
        )
    )
    all_photos = list(
        db.scalars(
            select(PhotoScratchCard)
            .where(PhotoScratchCard.model_id == model_id)
            .order_by(PhotoScratchCard.sort_order, PhotoScratchCard.id)
        )
    )
    card_ids = [card.id for card in all_cards]
    photo_ids = [photo.id for photo in all_photos]
    state = _UserCardState(db, user.id, card_ids + photo_ids)

    cards = [
        card
        for card in all_cards
        if _visible(card.status, state, "motion", card.id)
    ]
    photos = [
        photo
        for photo in all_photos
        if _visible(photo.status, state, "photo", photo.id)
    ]

    theme_ids = sorted(
        {
            *(card.theme_id for card in cards if card.theme_id),
            *(photo.theme_id for photo in photos if photo.theme_id),
        }
    )
    themes_by_id = (
        {theme.id: theme for theme in db.scalars(select(Theme).where(Theme.id.in_(theme_ids)))}
        if theme_ids
        else {}
    )
    theme_entries: dict[str | None, dict[str, Any]] = {}
    ultra: dict[str, Any] | None = None
    creator_for_sale = creator.status == "published"
    for card in cards:
        described = _motion_card(card, state, creator_for_sale=creator_for_sale)
        if card.tier == "ultra":
            ultra = described
            continue
        entry = _theme_entry(theme_entries, card.theme_id, themes_by_id)
        if card.tier == "premium":
            entry["premium"] = described
        else:
            entry["motionCards"].append(described)

    for photo in photos:
        entry = _theme_entry(theme_entries, photo.theme_id, themes_by_id)
        entry["photoCards"].append(
            _photo_card(
                photo,
                state,
                for_sale=creator_for_sale and photo.status == "published",
            )
        )

    pack = db.scalar(
        select(Pack)
        .where(Pack.model_id == model_id, Pack.available.is_(True))
        .order_by(Pack.sort_order)
        .limit(1)
    )
    total_motion_owned = db.scalar(
        select(func.count())
        .select_from(UserCard)
        .where(UserCard.user_id == user.id, UserCard.card_kind == "motion")
    )

    return {
        "creator": {
            "id": creator.id,
            "name": creator.influencer_name or creator.label,
            "label": creator.label,
            "instagramUrl": creator.instagram_url,
            "tiktokUrl": creator.tiktok_url,
            "xUrl": creator.x_url,
            "onlyfansUrl": creator.onlyfans_url,
            "joinedAt": _ms(creator.created_at),
        },
        # Deprecated creators keep the board, but the pack is not offered for sale.
        "pack": (
            {"id": pack.id, "price": pack.diamond_cost, "priceAmountCents": pack.price_amount_cents}
            if pack is not None and creator.status == "published"
            else None
        ),
        "motionCardsOwned": sum(1 for card in cards if ("motion", card.id) in state.owned),
        "totalMotionCardsOwned": int(total_motion_owned or 0),
        "themes": sorted(theme_entries.values(), key=lambda t: (t["sortOrder"], t["label"])),
        "ultra": ultra,
    }
