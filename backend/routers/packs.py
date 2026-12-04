from __future__ import annotations

import random
import uuid
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, Header, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import or_, select
from sqlalchemy.orm import Session

from backend.auth.sessions import current_user
from backend.db.engine import get_session
from backend.db.models import (
    Creator,
    MotionCard,
    Pack,
    PackInstance,
    PackOpening,
    PackOpeningCard,
    PackPurchase,
    PhotoScratchCard,
    User,
    UserCard,
    utcnow,
)

# (card_id, photo_slot_id) — photo slot is None for motion cards.
DealCandidate = tuple[str, str | None]
from backend.db.wallet import InsufficientFunds, apply_delta, ensure_wallet

router = APIRouter(tags=["packs"])

RARITIES: list[str] = ["Rare", "Rare", "Super Rare", "Rare", "Ultra Rare"]


class PurchaseBody(BaseModel):
    quantity: Literal[1, 5] = 1


class OpeningPatch(BaseModel):
    stage: str | None = None
    card_index: int | None = Field(default=None, ge=0)


def _pack_public(pack: Pack) -> dict:
    return {
        "id": pack.id,
        "modelId": pack.model_id,
        "themeId": pack.theme_id,
        "name": pack.name,
        "packTitle": pack.pack_title,
        "coverUrl": pack.cover_url,
        "diamondCost": pack.diamond_cost,
        "cardCount": pack.card_count,
        "isNew": pack.is_new,
        "isLimited": pack.is_limited,
        "isHot": pack.is_hot,
        "available": pack.available,
        "sortOrder": pack.sort_order,
    }


def _instance_public(inst: PackInstance, pack: Pack | None) -> dict:
    pack = pack or Pack(id=inst.pack_id, name=inst.pack_id, pack_title=inst.pack_id)
    return {
        "instanceId": str(inst.id),
        "catalogPackId": inst.pack_id,
        "packName": pack.pack_title,
        "creator": pack.name,
        "creatorId": pack.model_id or pack.id,
        "themeName": pack.pack_title,
        "coverUrl": pack.cover_url or "",
        "status": inst.status,
        "purchaseId": str(inst.pack_purchase_id),
        "savedAt": int(inst.created_at.timestamp() * 1000),
    }


def _opening_session(opening: PackOpening, cards: list[PackOpeningCard], quantity: int) -> dict:
    return {
        "quantity": 1 if quantity == 1 else 5,
        "diamondCost": opening.diamond_cost,
        "cards": [
            {
                "id": str(card.id),
                "cardKind": card.card_kind,
                "cardId": card.card_id,
                "photoSlotId": card.photo_slot_id,
                "rarity": card.rarity,
                "reward": card.reward_diamonds,
                "faceUrl": card.face_url,
            }
            for card in sorted(cards, key=lambda c: c.slot_index)
        ],
        "foilFaceUrl": opening.foil_face_url,
        "foilLabel": opening.foil_label,
    }


def _deal_pools(db: Session, pack: Pack) -> dict[str, list[DealCandidate]]:
    """Standard-tier catalog cards of the pack's creator. Premium / ultra are bought, not dealt.

    Unpublished motion/photo rows are excluded so a sealed pack never deals
    cards that are off the store shelf.
    """
    if not pack.model_id:
        return {"motion": [], "photo": []}
    # Only published catalog cards enter new packs. Owners still open what they bought.
    standard = (
        MotionCard.model_id == pack.model_id,
        MotionCard.tier == "standard",
        MotionCard.status == "published",
    )
    motion = [(card_id, None) for card_id in db.scalars(select(MotionCard.id).where(*standard))]
    # Photos are siblings under the pack's creator — do not join through a motion parent.
    photo = [
        (photo_id, slot_id)
        for photo_id, slot_id in db.execute(
            select(PhotoScratchCard.id, PhotoScratchCard.slot_id).where(
                PhotoScratchCard.model_id == pack.model_id,
                PhotoScratchCard.status == "published",
            )
        )
    ]
    return {"motion": motion, "photo": photo}


def _pick(
    pool: list[DealCandidate], owned: set[str], dealt: set[str]
) -> DealCandidate | None:
    for candidates in (
        [c for c in pool if c[0] not in owned and c[0] not in dealt],
        [c for c in pool if c[0] not in dealt],
        pool,
    ):
        if candidates:
            return random.choice(candidates)
    return None


def _deal_cards(
    db: Session, opening: PackOpening, pack: Pack, user_id: uuid.UUID
) -> list[PackOpeningCard]:
    """Slot 0 is a motion card, the rest are photo cards; unowned cards are preferred."""
    count = pack.card_count if pack.card_count else 3
    pools = _deal_pools(db, pack)
    owned = set(db.scalars(select(UserCard.card_id).where(UserCard.user_id == user_id)))
    dealt: set[str] = set()
    rows: list[PackOpeningCard] = []
    for index in range(count):
        kind = "motion" if index == 0 else "photo"
        other = "photo" if kind == "motion" else "motion"
        pick = _pick(pools[kind], owned, dealt)
        if pick is None:
            pick = _pick(pools[other], owned, dealt)
            kind = other if pick is not None else kind
        if pick is None:
            # No catalog cards for this pack (e.g. legacy promo packs).
            pick = (f"{pack.id}-card-{index + 1}", None)
        card_id, photo_slot_id = pick
        dealt.add(card_id)
        rows.append(
            PackOpeningCard(
                opening_id=opening.id,
                slot_index=index,
                card_kind=kind,
                card_id=card_id,
                photo_slot_id=photo_slot_id,
                rarity=RARITIES[index] if index < len(RARITIES) else "Rare",
                reward_diamonds=50 if index == count - 1 else 10 + index * 5,
                reveal_status="unscratched",
            )
        )
    return rows


def _card_model_theme(db: Session, card: PackOpeningCard, pack: Pack | None) -> tuple[str | None, str | None]:
    pack_model = pack.model_id if pack else None
    pack_theme = pack.theme_id if pack else None
    if card.card_kind == "photo":
        photo = db.get(PhotoScratchCard, card.card_id)
        if photo is not None:
            # Legacy rows can still have null stamps; pack fills the holes.
            return photo.model_id or pack_model, photo.theme_id or pack_theme
        return pack_model, pack_theme
    motion = db.get(MotionCard, card.card_id)
    if motion is not None:
        return motion.model_id or pack_model, motion.theme_id or pack_theme
    return pack_model, pack_theme


@router.get("/api/packs")
def list_packs(db: Annotated[Session, Depends(get_session)]):
    # Packs with no influencer stay listed. Unpublished and deprecated
    # influencers are not for sale; owned instances still open from /api/me/packs.
    rows = (
        db.query(Pack)
        .outerjoin(Creator, Creator.id == Pack.model_id)
        .filter(Pack.available.is_(True))
        .filter(or_(Pack.model_id.is_(None), Creator.status == "published"))
        .order_by(Pack.sort_order)
        .all()
    )
    return {"packs": [_pack_public(p) for p in rows]}


@router.post("/api/packs/{pack_id}/purchase")
def purchase_pack(
    pack_id: str,
    body: PurchaseBody,
    db: Annotated[Session, Depends(get_session)],
    user: Annotated[User, Depends(current_user)],
    idempotency_key: Annotated[str | None, Header(alias="Idempotency-Key")] = None,
):
    pack_row = db.execute(
        select(Pack, Creator.status)
        .outerjoin(Creator, Creator.id == Pack.model_id)
        .where(Pack.id == pack_id)
    ).one_or_none()
    if pack_row is None or not pack_row[0].available:
        raise HTTPException(status_code=404, detail="Pack not found.")
    pack, creator_status = pack_row
    key = idempotency_key or f"pack-buy:{user.id}:{pack_id}:{utcnow().isoformat()}"
    existing = db.query(PackPurchase).filter(PackPurchase.idempotency_key == key).one_or_none()
    if existing:
        instances = db.query(PackInstance).filter(PackInstance.pack_purchase_id == existing.id).all()
        wallet = ensure_wallet(db, user.id)
        return {
            "purchaseId": str(existing.id),
            "instances": [_instance_public(i, pack) for i in instances],
            "wallet": {"diamonds": wallet.diamonds, "coins": wallet.coins},
        }

    # After the idempotent return above. A purchase that already committed
    # must still replay its response once the influencer leaves the store.
    if pack.model_id and creator_status != "published":
        raise HTTPException(status_code=404, detail="Pack not found.")

    unit = pack.diamond_cost
    cost = unit if body.quantity == 1 else unit * 3
    try:
        apply_delta(
            db,
            user_id=user.id,
            currency="diamonds",
            delta=-cost,
            reason="pack_purchase",
            idempotency_key=f"{key}:spend",
            ref_type="pack_purchase",
            ref_id=pack_id,
        )
    except InsufficientFunds:
        raise HTTPException(status_code=400, detail="insufficient")

    purchase = PackPurchase(
        user_id=user.id,
        pack_id=pack.id,
        quantity=body.quantity,
        diamond_cost=cost,
        idempotency_key=key,
    )
    db.add(purchase)
    db.flush()
    instances: list[PackInstance] = []
    for _ in range(body.quantity):
        inst = PackInstance(user_id=user.id, pack_id=pack.id, pack_purchase_id=purchase.id, status="unopened")
        db.add(inst)
        instances.append(inst)
    db.flush()
    wallet = ensure_wallet(db, user.id)
    return {
        "purchaseId": str(purchase.id),
        "instances": [_instance_public(i, pack) for i in instances],
        "wallet": {"diamonds": wallet.diamonds, "coins": wallet.coins},
    }


@router.get("/api/me/packs")
def list_my_packs(db: Annotated[Session, Depends(get_session)], user: Annotated[User, Depends(current_user)]):
    instances = (
        db.query(PackInstance)
        .filter(PackInstance.user_id == user.id)
        .order_by(PackInstance.created_at.desc())
        .all()
    )
    packs = {p.id: p for p in db.query(Pack).all()}
    return {"packs": [_instance_public(i, packs.get(i.pack_id)) for i in instances]}


@router.post("/api/me/packs/{instance_id}/open")
def open_pack(
    instance_id: str,
    db: Annotated[Session, Depends(get_session)],
    user: Annotated[User, Depends(current_user)],
):
    inst = db.get(PackInstance, instance_id)
    if inst is None or inst.user_id != user.id:
        raise HTTPException(status_code=404, detail="Pack not found.")
    pack = db.get(Pack, inst.pack_id)
    if pack is None:
        raise HTTPException(status_code=404, detail="Pack catalog missing.")
    opening = db.query(PackOpening).filter(PackOpening.pack_instance_id == inst.id).one_or_none()
    if opening is None:
        inst.status = "opened"
        inst.opened_at = utcnow()
        opening = PackOpening(pack_instance_id=inst.id, stage="ready", diamond_cost=pack.diamond_cost)
        db.add(opening)
        db.flush()
        db.add_all(_deal_cards(db, opening, pack, user.id))
        db.flush()
    cards = db.query(PackOpeningCard).filter(PackOpeningCard.opening_id == opening.id).all()
    return {
        "instance": _instance_public(inst, pack),
        "openingId": str(opening.id),
        "stage": opening.stage,
        "cardIndex": opening.card_index,
        "session": _opening_session(opening, cards, 1),
        "scratched": [str(c.id) for c in cards if c.reveal_status == "revealed"],
    }


@router.patch("/api/me/openings/{opening_id}")
def patch_opening(
    opening_id: str,
    body: OpeningPatch,
    db: Annotated[Session, Depends(get_session)],
    user: Annotated[User, Depends(current_user)],
):
    opening = db.get(PackOpening, opening_id)
    if opening is None:
        raise HTTPException(status_code=404, detail="Opening not found.")
    inst = db.get(PackInstance, opening.pack_instance_id)
    if inst is None or inst.user_id != user.id:
        raise HTTPException(status_code=404, detail="Opening not found.")
    if body.stage:
        opening.stage = body.stage
        if body.stage == "complete":
            opening.completed_at = utcnow()
    if body.card_index is not None:
        opening.card_index = body.card_index
    opening.updated_at = utcnow()
    return {"ok": True, "stage": opening.stage, "cardIndex": opening.card_index}


@router.post("/api/me/openings/{opening_id}/cards/{card_id}/reveal")
def reveal_card(
    opening_id: str,
    card_id: str,
    db: Annotated[Session, Depends(get_session)],
    user: Annotated[User, Depends(current_user)],
):
    opening = db.get(PackOpening, opening_id)
    if opening is None:
        raise HTTPException(status_code=404, detail="Opening not found.")
    inst = db.get(PackInstance, opening.pack_instance_id)
    if inst is None or inst.user_id != user.id:
        raise HTTPException(status_code=404, detail="Opening not found.")
    card = db.get(PackOpeningCard, card_id)
    if card is None or card.opening_id != opening.id:
        raise HTTPException(status_code=404, detail="Card not found.")
    pack = db.get(Pack, inst.pack_id)
    if card.reveal_status != "revealed":
        card.reveal_status = "revealed"
        card.revealed_at = utcnow()
        if card.reward_diamonds:
            apply_delta(
                db,
                user_id=user.id,
                currency="diamonds",
                delta=card.reward_diamonds,
                reason="pack_reward",
                idempotency_key=f"reveal:{card.id}",
                ref_type="pack_opening_card",
                ref_id=str(card.id),
            )
        existing = (
            db.query(UserCard)
            .filter(
                UserCard.user_id == user.id,
                UserCard.card_kind == card.card_kind,
                UserCard.card_id == card.card_id,
                UserCard.photo_slot_id == card.photo_slot_id,
            )
            .one_or_none()
        )
        if existing:
            existing.duplicates += 1
        else:
            model_id, theme_id = _card_model_theme(db, card, pack)
            db.add(
                UserCard(
                    user_id=user.id,
                    card_kind=card.card_kind,
                    card_id=card.card_id,
                    photo_slot_id=card.photo_slot_id,
                    model_id=model_id,
                    theme_id=theme_id,
                    rarity=card.rarity,
                    source_opening_card_id=card.id,
                )
            )
    cards = db.query(PackOpeningCard).filter(PackOpeningCard.opening_id == opening.id).all()
    return {
        "card": {"id": str(card.id), "revealStatus": card.reveal_status, "reward": card.reward_diamonds},
        "scratched": [str(c.id) for c in cards if c.reveal_status == "revealed"],
        "wallet": {"diamonds": ensure_wallet(db, user.id).diamonds, "coins": ensure_wallet(db, user.id).coins},
    }
