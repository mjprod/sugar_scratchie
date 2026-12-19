"""Roster of influencers for one season. Accepting reserves a queue slot to make it."""

from __future__ import annotations

import html
import logging
import secrets
import uuid
from datetime import datetime

from fastapi import HTTPException
from pydantic import BaseModel
from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from backend.auth.sessions import hash_token
from backend.db.models import Creator, PreInfluencer, SeasonInfluencerInvite, ThemeSession, utcnow
from backend.mail import MailNotDelivered, send_season_invite_email
from backend.mail.mailer import ConsoleMailer, get_mailer
from backend.theme_sessions_store import DEFAULT_SESSION_ID

logger = logging.getLogger("sugar.season_invites")

# A published model can be linked to more than one onboarding row. Prefer the
# one furthest along, then the earliest, so the same model is asked once.
_CONTACT_RANK = {"live": 0, "building": 1, "confirmed": 2, "pending": 3}
_DUPLICATE_INVITE_CONSTRAINTS = (
    "season_influencer_invites_model_uq",
    "season_influencer_invites_season_person_uq",
)


class SeasonInviteInfo(BaseModel):
    id: str
    pre_influencer_id: str
    name: str
    email: str
    model_id: str | None = None
    status: str
    queue_position: int | None = None
    email_sent: bool
    invited_at: datetime
    responded_at: datetime | None = None


class SeasonInfluencerChoice(BaseModel):
    model_id: str
    name: str
    email: str


class SeasonRoster(BaseModel):
    invites: list[SeasonInviteInfo]
    available: list[SeasonInfluencerChoice]


class AddSeasonInfluencerRequest(BaseModel):
    model_id: str
    email: str | None = None


class SendSeasonInfluencerRequest(BaseModel):
    email: str | None = None


def season_roster(db: Session, season_id: str) -> SeasonRoster:
    _require_season(db, season_id)
    invites, covered = _roster_invites(db, season_id)
    invites.sort(key=_sort_key)
    contacts = _contacts_by_model(db)
    available: list[SeasonInfluencerChoice] = []
    for model in _published_models(db):
        if model.id in covered:
            continue
        contact = contacts.get(model.id)
        name = (model.influencer_name or model.label or model.id).strip() or model.id
        available.append(
            SeasonInfluencerChoice(
                model_id=model.id,
                name=name,
                email=contact.email.strip() if contact is not None else "",
            )
        )
    available.sort(key=lambda choice: choice.name.lower())
    return SeasonRoster(invites=invites, available=available)


def add_season_influencer(
    db: Session,
    season_id: str,
    model_id: str,
    email: str | None = None,
) -> SeasonRoster:
    """Put one published influencer on this season and email them when an address exists."""
    season = _require_custom_season(db, season_id)
    model = _require_published_model(db, model_id)
    contact = _contacts_by_model(db).get(model.id)
    if _invite_for_model(db, season.id, model.id, contact) is not None:
        raise HTTPException(status_code=409, detail="That influencer is already on this season")
    address = _chosen_email(email, contact.email if contact is not None else None)
    token = secrets.token_urlsafe(32)
    invite = SeasonInfluencerInvite(
        id=uuid.uuid4(),
        season_id=season.id,
        pre_influencer_id=contact.id if contact is not None else None,
        model_id=model.id,
        email=address or None,
        status="invited",
        token_hash=hash_token(token),
    )
    try:
        with db.begin_nested():
            db.add(invite)
            db.flush()
    except IntegrityError as exc:
        if not _is_duplicate_invite(exc):
            raise
        raise HTTPException(
            status_code=409, detail="That influencer is already on this season"
        ) from None
    if address:
        try:
            _deliver(season, invite, address, _display_name(invite, contact, model), token)
        except MailNotDelivered:
            logger.warning(
                "season invite email not sent season=%s invite=%s",
                season.id,
                invite.id,
            )
    return season_roster(db, season.id)


def remove_season_influencer(db: Session, season_id: str, invite_id: str) -> SeasonRoster:
    """Take one influencer off this season and close the gap in the accept queue."""
    _require_custom_season(db, season_id)
    invite = _require_invite(db, season_id, invite_id)
    db.delete(invite)
    db.flush()
    _compact_queue(db, season_id)
    return season_roster(db, season_id)


def send_season_influencer(
    db: Session,
    season_id: str,
    invite_id: str,
    email: str | None = None,
) -> SeasonRoster:
    """Send or resend one invite. A declined influencer is asked again once the email is sent."""
    season = _require_custom_season(db, season_id)
    invite = _require_invite(db, season_id, invite_id)
    person = db.get(PreInfluencer, invite.pre_influencer_id) if invite.pre_influencer_id else None
    creator = db.get(Creator, invite.model_id) if invite.model_id else None
    address = _resolved_email(invite, person, email)
    if invite.status == "accepted":
        raise HTTPException(status_code=400, detail="They already accepted this season")
    token = secrets.token_urlsafe(32)
    try:
        delivered = _deliver(
            season, invite, address, _display_name(invite, person, creator, address), token
        )
    except MailNotDelivered as exc:
        raise HTTPException(status_code=502, detail=exc.detail) from None
    if not delivered:
        if isinstance(get_mailer(), ConsoleMailer):
            raise HTTPException(
                status_code=502,
                detail="No mail provider is configured, so nothing was sent to the inbox.",
            )
        raise HTTPException(status_code=502, detail="The invite email could not be sent")
    if invite.status == "declined":
        invite.status = "invited"
        invite.responded_at = None
        invite.queue_position = None
    return season_roster(db, season.id)


def preview_season_invite(db: Session, token: str, decision: str) -> str:
    """Page for an invite link. A visit does not answer it."""
    _secret, invite, label = _invite_for_reply(db, token, decision)
    if invite.status == "invited":
        return _confirm_page(label, decision, token.strip())
    return _reply_page(label, invite.status, invite.queue_position)


def respond_to_season_invite(db: Session, token: str, decision: str) -> str:
    """Record one answer. The first confirmed choice stays."""
    _secret, invite, label = _invite_for_reply(db, token, decision)
    if invite.status == "invited":
        _record_reply(db, invite, decision)
    return _reply_page(label, invite.status, invite.queue_position)


def move_season_invites(db: Session, old_id: str, new_id: str) -> None:
    rows = list(
        db.scalars(
            select(SeasonInfluencerInvite).where(SeasonInfluencerInvite.season_id == old_id)
        ).all()
    )
    for row in rows:
        row.season_id = new_id
    if rows:
        db.flush()


def _published_models(db: Session) -> list[Creator]:
    return list(
        db.scalars(
            select(Creator)
            .where(Creator.status == "published")
            .order_by(Creator.label.asc(), Creator.id.asc())
        ).all()
    )


def _contacts_by_model(db: Session) -> dict[str, PreInfluencer]:
    people = list(
        db.scalars(select(PreInfluencer).where(PreInfluencer.model_id.is_not(None))).all()
    )
    best: dict[str, PreInfluencer] = {}
    for person in people:
        model_id = (person.model_id or "").strip()
        if not model_id or not (person.email or "").strip():
            continue
        current = best.get(model_id)
        if current is None or _contact_key(person) < _contact_key(current):
            best[model_id] = person
    return best


def _contact_key(person: PreInfluencer) -> tuple:
    return (_CONTACT_RANK.get(person.status, 9), person.created_at, str(person.id))


def _require_season(db: Session, season_id: str) -> ThemeSession:
    row = db.get(ThemeSession, season_id)
    if row is None:
        raise HTTPException(status_code=404, detail="Season not found")
    return row


def _require_custom_season(db: Session, season_id: str) -> ThemeSession:
    row = _require_season(db, season_id)
    if row.id == DEFAULT_SESSION_ID:
        raise HTTPException(status_code=400, detail="The default season does not invite influencers")
    return row


def _require_published_model(db: Session, model_id: str) -> Creator:
    key = model_id.strip()
    model = db.get(Creator, key) if key else None
    if model is None or model.status != "published":
        raise HTTPException(status_code=404, detail="Influencer not found")
    return model


def _require_invite(db: Session, season_id: str, invite_id: str) -> SeasonInfluencerInvite:
    try:
        parsed = uuid.UUID(invite_id)
    except ValueError:
        raise HTTPException(status_code=404, detail="Influencer not on this season") from None
    invite = db.get(SeasonInfluencerInvite, parsed)
    if invite is None or invite.season_id != season_id:
        raise HTTPException(status_code=404, detail="Influencer not on this season")
    return invite


def _is_duplicate_invite(exc: IntegrityError) -> bool:
    orig = getattr(exc, "orig", None)
    diag = getattr(orig, "diag", None)
    name = getattr(diag, "constraint_name", None) if diag is not None else None
    if name in _DUPLICATE_INVITE_CONSTRAINTS:
        return True
    message = str(orig or exc)
    return any(constraint in message for constraint in _DUPLICATE_INVITE_CONSTRAINTS)


def _invite_for_model(
    db: Session,
    season_id: str,
    model_id: str,
    contact: PreInfluencer | None,
) -> SeasonInfluencerInvite | None:
    row = db.scalar(
        select(SeasonInfluencerInvite).where(
            SeasonInfluencerInvite.season_id == season_id,
            SeasonInfluencerInvite.model_id == model_id,
        )
    )
    if row is not None or contact is None:
        return row
    return db.scalar(
        select(SeasonInfluencerInvite).where(
            SeasonInfluencerInvite.season_id == season_id,
            SeasonInfluencerInvite.pre_influencer_id == contact.id,
        )
    )


def _clean_email(value: str) -> str:
    text = value.strip()
    if " " in text or text.count("@") != 1:
        raise HTTPException(status_code=400, detail="Enter a valid email")
    local, domain = text.split("@", 1)
    if not local or "." not in domain or domain.startswith(".") or domain.endswith("."):
        raise HTTPException(status_code=400, detail="Enter a valid email")
    return text


def _chosen_email(typed: str | None, known: str | None) -> str:
    if typed is not None and typed.strip():
        return _clean_email(typed)
    return (known or "").strip()


def _resolved_email(
    invite: SeasonInfluencerInvite,
    person: PreInfluencer | None,
    typed: str | None,
) -> str:
    if typed is not None and typed.strip():
        return _clean_email(typed)
    stored = (invite.email or "").strip()
    if stored:
        return stored
    known = (person.email if person is not None else "") or ""
    if known.strip():
        return known.strip()
    raise HTTPException(status_code=400, detail="Add an email before sending")


def _deliver(
    season: ThemeSession,
    invite: SeasonInfluencerInvite,
    address: str,
    name: str,
    token: str,
) -> bool:
    sent = send_season_invite_email(
        to=address,
        name=name or address,
        season_label=season.label,
        token=token,
    )
    if not sent:
        logger.warning(
            "season invite email not sent season=%s invite=%s",
            season.id,
            invite.id,
        )
        return False
    invite.token_hash = hash_token(token)
    invite.email = address
    invite.email_sent_at = utcnow()
    return True


def _compact_queue(db: Session, season_id: str) -> None:
    rows = list(
        db.scalars(
            select(SeasonInfluencerInvite)
            .where(
                SeasonInfluencerInvite.season_id == season_id,
                SeasonInfluencerInvite.status == "accepted",
            )
            .order_by(
                SeasonInfluencerInvite.queue_position.asc(),
                SeasonInfluencerInvite.invited_at.asc(),
            )
        ).all()
    )
    for index, row in enumerate(rows, start=1):
        if row.queue_position != index:
            row.queue_position = index
            db.flush()


def _roster_invites(
    db: Session, season_id: str
) -> tuple[list[SeasonInviteInfo], set[str]]:
    pairs = db.execute(
        select(SeasonInfluencerInvite, PreInfluencer)
        .outerjoin(PreInfluencer, PreInfluencer.id == SeasonInfluencerInvite.pre_influencer_id)
        .where(SeasonInfluencerInvite.season_id == season_id)
    ).all()
    model_ids = {
        invite.model_id or (person.model_id if person is not None else None)
        for invite, person in pairs
    }
    model_ids.discard(None)
    creators = (
        {
            creator.id: creator
            for creator in db.scalars(select(Creator).where(Creator.id.in_(model_ids))).all()
        }
        if model_ids
        else {}
    )
    infos: list[SeasonInviteInfo] = []
    covered: set[str] = set()
    for invite, person in pairs:
        model_id = invite.model_id or (person.model_id if person is not None else None)
        info = _info(invite, person, creators.get(model_id) if model_id else None)
        infos.append(info)
        if info.model_id:
            covered.add(info.model_id)
    return infos, covered


def _display_name(
    invite: SeasonInfluencerInvite,
    person: PreInfluencer | None,
    creator: Creator | None,
    address: str = "",
) -> str:
    if creator is not None:
        named = (creator.influencer_name or creator.label or creator.id).strip()
        if named:
            return named
    if person is not None and (person.full_name or "").strip():
        return person.full_name.strip()
    return (address or invite.email or invite.model_id or "Influencer").strip()


def _info(
    invite: SeasonInfluencerInvite,
    person: PreInfluencer | None,
    creator: Creator | None,
) -> SeasonInviteInfo:
    email = (invite.email or (person.email if person is not None else "") or "").strip()
    model_id = invite.model_id or (person.model_id if person is not None else None)
    return SeasonInviteInfo(
        id=str(invite.id),
        pre_influencer_id=str(person.id) if person is not None else "",
        name=_display_name(invite, person, creator),
        email=email,
        model_id=model_id,
        status=invite.status,
        queue_position=invite.queue_position,
        email_sent=invite.email_sent_at is not None,
        invited_at=invite.invited_at,
        responded_at=invite.responded_at,
    )


def _sort_key(info: SeasonInviteInfo) -> tuple:
    rank = {"accepted": 0, "invited": 1, "declined": 2}.get(info.status, 3)
    position = info.queue_position if info.queue_position is not None else 0
    return (rank, position, info.invited_at, info.name.lower())


def _invite_for_reply(
    db: Session, token: str, decision: str
) -> tuple[str, SeasonInfluencerInvite, str]:
    secret = token.strip()
    if not secret:
        raise HTTPException(status_code=400, detail="This invite link is not valid")
    if decision not in ("accept", "decline"):
        raise HTTPException(status_code=400, detail="Choose accept or decline")
    invite = db.scalar(
        select(SeasonInfluencerInvite).where(SeasonInfluencerInvite.token_hash == hash_token(secret))
    )
    if invite is None:
        raise HTTPException(status_code=404, detail="This invite link is not valid")
    season = db.get(ThemeSession, invite.season_id)
    label = season.label if season is not None else "this season"
    return secret, invite, label


def _record_reply(db: Session, invite: SeasonInfluencerInvite, decision: str) -> None:
    db.execute(
        select(ThemeSession).where(ThemeSession.id == invite.season_id).with_for_update()
    )
    db.refresh(invite)
    if invite.status != "invited":
        return
    now = utcnow()
    if decision == "accept":
        current = db.scalar(
            select(func.max(SeasonInfluencerInvite.queue_position)).where(
                SeasonInfluencerInvite.season_id == invite.season_id
            )
        )
        invite.status = "accepted"
        invite.queue_position = int(current or 0) + 1
        invite.responded_at = now
    else:
        invite.status = "declined"
        invite.responded_at = now
    db.flush()


def _confirm_page(season_label: str, decision: str, token: str) -> str:
    safe_season = html.escape(season_label)
    safe_token = html.escape(token)
    safe_decision = html.escape(decision)
    if decision == "accept":
        title = "Join this season?"
        message = f"Confirm to join {safe_season}. You will be added to the queue."
        button = "Yes, add me to the queue"
    else:
        title = "Decline this season?"
        message = f"Confirm to sit out {safe_season}."
        button = "No thanks"
    safe_title = html.escape(title)
    safe_button = html.escape(button)
    return (
        "<!DOCTYPE html>"
        '<html lang="en">'
        "<head>"
        '<meta charset="utf-8">'
        '<meta name="viewport" content="width=device-width, initial-scale=1">'
        f"<title>{safe_title}</title>"
        "</head>"
        "<body>"
        "<main>"
        f"<h1>{safe_title}</h1>"
        f"<p>{message}</p>"
        '<form method="post" action="/api/season-invites/respond">'
        f'<input type="hidden" name="token" value="{safe_token}">'
        f'<input type="hidden" name="decision" value="{safe_decision}">'
        f'<button type="submit">{safe_button}</button>'
        "</form>"
        "</main>"
        "</body>"
        "</html>"
    )


def _reply_page(season_label: str, status: str, queue_position: int | None) -> str:
    safe_season = html.escape(season_label)
    if status == "accepted" and queue_position is not None:
        title = "You're in the queue"
        message = (
            f"You're part of {safe_season}. "
            f"You're number {queue_position} in the queue to make it."
        )
    elif status == "declined":
        title = "You declined"
        message = f"You won't be part of {safe_season}."
    else:
        title = "Invite saved"
        message = f"Your answer for {safe_season} is saved."
    safe_title = html.escape(title)
    return (
        "<!DOCTYPE html>"
        '<html lang="en">'
        "<head>"
        '<meta charset="utf-8">'
        '<meta name="viewport" content="width=device-width, initial-scale=1">'
        f"<title>{safe_title}</title>"
        "</head>"
        "<body>"
        "<main>"
        f"<h1>{safe_title}</h1>"
        f"<p>{message}</p>"
        "</main>"
        "</body>"
        "</html>"
    )
