"""Operator-managed theme sessions.

Default means every catalog theme and is what players see outside a custom
window. A custom session stores its own themes plus a start and an end.
"""

from __future__ import annotations

import re
import shutil
import uuid
from collections.abc import Callable
from datetime import datetime, timezone
from pathlib import Path

from fastapi import HTTPException, UploadFile
from pydantic import BaseModel, Field
from sqlalchemy import event, func, select, update
from sqlalchemy.orm import Session

from backend.db.models import SymbolGroup, Theme, ThemeSession, ThemeSessionTheme, utcnow

DEFAULT_SESSION_ID = "default"
DEFAULT_ACRONYM = "DF"
SESSION_ID_PATTERN = re.compile(r"^[a-z][a-z0-9_]*$")
ACRONYM_PATTERN = re.compile(r"^[A-Z]{2}$")
SEASON_POSTER_STEM = "poster"
# Longest side of the stored still. The operator list shows it at 168 CSS pixels.
SEASON_POSTER_MAX_PX = 512
_STILL_EXTENSIONS = (".webp", ".jpg", ".jpeg", ".png")


class ThemeSessionInfo(BaseModel):
    id: str
    label: str
    acronym: str | None = None
    is_default: bool = False
    theme_ids: list[str] = Field(default_factory=list)
    # Explicit pack for this season. None on a custom season follows the game default pack.
    symbol_group_id: str | None = None
    # Pack players get while this season is live (resolves None to the game default).
    effective_symbol_group_id: str | None = None
    starts_at: datetime | None = None
    ends_at: datetime | None = None
    status: str
    is_running: bool = False
    sort_order: int = 0
    # Square still at /seasons/{id}/poster.webp. Null until one is uploaded.
    poster: str | None = None


class CreateThemeSessionRequest(BaseModel):
    id: str = Field(min_length=1, max_length=64)
    label: str = Field(min_length=1, max_length=120)
    acronym: str = Field(min_length=2, max_length=2)
    # Omit or empty to follow the game default pack. Set in the same insert as the season.
    symbol_group_id: str | None = Field(default=None, max_length=64)


class UpdateThemeSessionRequest(BaseModel):
    id: str | None = Field(default=None, max_length=64)
    label: str = Field(min_length=1, max_length=120)
    acronym: str | None = Field(default=None, min_length=2, max_length=2)
    # Omit to keep the current pack. Empty or null on a custom season follows the game default.
    symbol_group_id: str | None = Field(default=None, max_length=64)


class SetThemeSessionThemesRequest(BaseModel):
    theme_ids: list[str] = Field(default_factory=list)


class SetGroupSeasonsRequest(BaseModel):
    season_ids: list[str] = Field(default_factory=list)


class SetThemeSessionWindowRequest(BaseModel):
    starts_at: datetime
    ends_at: datetime


def safe_acronym(value: str) -> str:
    acronym = re.sub(r"[^A-Za-z]", "", value.strip()).upper()
    if not ACRONYM_PATTERN.match(acronym):
        raise HTTPException(status_code=400, detail="Acronym must be 2 letters")
    return acronym


def safe_session_id(value: str) -> str:
    slug = re.sub(r"[^a-z0-9_]+", "_", value.strip().lower()).strip("_")
    if not slug or not SESSION_ID_PATTERN.match(slug):
        raise HTTPException(
            status_code=400,
            detail="Season id must start with a letter and contain only lowercase letters, numbers, and underscores",
        )
    return slug


def _as_utc(value: datetime) -> datetime:
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc)


def ensure_default_theme_session(db: Session) -> ThemeSession:
    row = db.get(ThemeSession, DEFAULT_SESSION_ID)
    if row is None:
        row = ThemeSession(id=DEFAULT_SESSION_ID, label="Default", acronym=DEFAULT_ACRONYM, sort_order=0)
        db.add(row)
        db.flush()
        return row
    if not (row.acronym or "").strip():
        taken = db.scalar(
            select(ThemeSession.id).where(func.lower(ThemeSession.acronym) == DEFAULT_ACRONYM.lower()).limit(1)
        )
        if taken is None:
            row.acronym = DEFAULT_ACRONYM
            db.flush()
    return row


def _status(row: ThemeSession, now: datetime) -> str:
    if row.id == DEFAULT_SESSION_ID:
        return "fallback"
    if row.starts_at is None or row.ends_at is None:
        return "draft"
    if row.ends_at <= now:
        return "ended"
    if row.starts_at > now:
        return "scheduled"
    return "running"


def _running_row(
    rows: list[ThemeSession],
    now: datetime,
    memberships: dict[str, list[str]],
) -> ThemeSession:
    default = next(row for row in rows if row.id == DEFAULT_SESSION_ID)
    candidates = [
        row
        for row in rows
        if row.id != DEFAULT_SESSION_ID
        and memberships.get(row.id)
        and row.starts_at is not None
        and row.ends_at is not None
        and row.starts_at <= now
        and row.ends_at > now
    ]
    if not candidates:
        return default
    return max(candidates, key=lambda row: row.starts_at or now)


def _memberships(db: Session) -> dict[str, list[str]]:
    rows = db.scalars(
        select(ThemeSessionTheme).order_by(
            ThemeSessionTheme.session_id,
            ThemeSessionTheme.sort_order,
            ThemeSessionTheme.theme_id,
        )
    ).all()
    grouped: dict[str, list[str]] = {}
    for row in rows:
        grouped.setdefault(row.session_id, []).append(row.theme_id)
    return grouped


def _default_symbol_group_id(db: Session) -> str | None:
    """Id of the symbol pack flagged as the game default."""
    return db.scalar(select(SymbolGroup.id).where(SymbolGroup.is_default.is_(True)).limit(1))


def find_season_poster(seasons_dir: Path, session_id: str) -> str | None:
    """Public URL for the season still, or None when that season has no poster."""
    from backend.cards import versioned_public_url

    season_dir = seasons_dir / session_id
    if not season_dir.is_dir():
        return None
    for ext in _STILL_EXTENSIONS:
        candidate = season_dir / f"{SEASON_POSTER_STEM}{ext}"
        if candidate.is_file():
            return versioned_public_url(candidate, f"seasons/{session_id}/{SEASON_POSTER_STEM}{ext}")
    return None


def _unlink_season_poster(season_dir: Path) -> bool:
    if not season_dir.is_dir():
        return False
    removed = False
    for ext in _STILL_EXTENSIONS:
        path = season_dir / f"{SEASON_POSTER_STEM}{ext}"
        if path.is_file():
            path.unlink()
            removed = True
    return removed


# Filesystem follow-ups for the current transaction. Applied on commit, reversed
# on rollback, so a failed flush cannot leave the poster under the new id.
_SEASON_FS_JOBS = "season_poster_fs_jobs"


def _schedule_season_fs(
    db: Session,
    *,
    undo: Callable[[], None],
    finish: Callable[[], None],
) -> None:
    jobs: list[tuple[Callable[[], None], Callable[[], None]]] = db.info.setdefault(_SEASON_FS_JOBS, [])
    jobs.append((undo, finish))


def _finish_season_fs(session: Session) -> None:
    jobs = session.info.pop(_SEASON_FS_JOBS, [])
    for _undo, finish in jobs:
        finish()


def _undo_season_fs(session: Session) -> None:
    jobs = session.info.pop(_SEASON_FS_JOBS, [])
    for undo, _finish in reversed(jobs):
        undo()


event.listen(Session, "after_commit", _finish_season_fs)
event.listen(Session, "after_rollback", _undo_season_fs)


def _park(path: Path) -> Path:
    parked = path.with_name(f".{path.name}.{uuid.uuid4().hex}")
    path.rename(parked)
    return parked


def _move_season_dir(db: Session, seasons_dir: Path | None, old_id: str, new_id: str) -> None:
    """Move the poster folder now, and put it back if this transaction rolls back.

    A folder already at the new id is parked, not deleted, until commit.
    """
    if seasons_dir is None or old_id == new_id:
        return
    source = seasons_dir / old_id
    if not source.exists():
        return
    target = seasons_dir / new_id
    parked = _park(target) if target.exists() else None
    source.rename(target)

    def undo() -> None:
        if target.exists() and not source.exists():
            target.rename(source)
        if parked is not None and parked.exists() and not target.exists():
            parked.rename(target)

    def finish() -> None:
        if parked is not None and parked.exists():
            shutil.rmtree(parked, ignore_errors=True)

    _schedule_season_fs(db, undo=undo, finish=finish)


def _remove_season_dir(db: Session, seasons_dir: Path | None, session_id: str) -> None:
    """Hide the poster folder until commit. A rollback renames it back."""
    if seasons_dir is None:
        return
    season_dir = seasons_dir / session_id
    if not season_dir.is_dir():
        return
    parked = _park(season_dir)

    def undo() -> None:
        if parked.exists() and not season_dir.exists():
            parked.rename(season_dir)

    def finish() -> None:
        if parked.exists():
            shutil.rmtree(parked, ignore_errors=True)

    _schedule_season_fs(db, undo=undo, finish=finish)


def _to_info(
    row: ThemeSession,
    theme_ids: list[str],
    now: datetime,
    running_id: str,
    default_group_id: str | None = None,
    *,
    seasons_dir: Path | None = None,
) -> ThemeSessionInfo:
    is_default = row.id == DEFAULT_SESSION_ID
    # The Default season always mirrors the game default pack.
    explicit = default_group_id if is_default else row.symbol_group_id
    return ThemeSessionInfo(
        id=row.id,
        label=row.label,
        acronym=row.acronym,
        is_default=is_default,
        theme_ids=theme_ids,
        symbol_group_id=explicit,
        effective_symbol_group_id=explicit or default_group_id,
        starts_at=row.starts_at,
        ends_at=row.ends_at,
        status=_status(row, now),
        is_running=row.id == running_id,
        sort_order=row.sort_order,
        poster=find_season_poster(seasons_dir, row.id) if seasons_dir is not None else None,
    )


def _sorted_rows(rows: list[ThemeSession]) -> list[ThemeSession]:
    far_future = datetime.max.replace(tzinfo=timezone.utc)

    def key(row: ThemeSession) -> tuple:
        if row.id == DEFAULT_SESSION_ID:
            return (0, far_future, 0, row.id)
        if row.starts_at is None:
            return (2, far_future, row.sort_order, row.id)
        return (1, row.starts_at, row.sort_order, row.id)

    return sorted(rows, key=key)


def list_theme_sessions(db: Session, *, seasons_dir: Path | None = None) -> list[ThemeSessionInfo]:
    ensure_default_theme_session(db)
    rows = _sorted_rows(list(db.scalars(select(ThemeSession)).all()))
    now = utcnow()
    themes = _memberships(db)
    running = _running_row(rows, now, themes)
    default_group_id = _default_symbol_group_id(db)
    return [
        _to_info(
            row,
            themes.get(row.id, []),
            now,
            running.id,
            default_group_id,
            seasons_dir=seasons_dir,
        )
        for row in rows
    ]


def running_symbol_group_id(db: Session, now: datetime | None = None) -> str | None:
    """Symbol group chosen by the season running at `now`.

    None means no season override: the caller uses the game default pack. The
    Default season always follows that pack, so it returns None too.
    """
    ensure_default_theme_session(db)
    moment = now or utcnow()
    rows = list(db.scalars(select(ThemeSession)).all())
    running = _running_row(rows, moment, _memberships(db))
    if running.id == DEFAULT_SESSION_ID or not running.symbol_group_id:
        return None
    return running.symbol_group_id


def _info_for(
    db: Session,
    row: ThemeSession,
    theme_ids: list[str],
    now: datetime,
    *,
    seasons_dir: Path | None = None,
) -> ThemeSessionInfo:
    rows = list(db.scalars(select(ThemeSession)).all())
    running = _running_row(rows, now, _memberships(db))
    return _to_info(
        row,
        theme_ids,
        now,
        running.id,
        _default_symbol_group_id(db),
        seasons_dir=seasons_dir,
    )


def assign_group_seasons(
    db: Session,
    group_id: str,
    request: SetGroupSeasonsRequest,
    *,
    seasons_dir: Path | None = None,
) -> list[ThemeSessionInfo]:
    """Make `group_id` the pack of exactly the listed custom seasons.

    Seasons that pointed at this group but are not listed fall back to the game
    default. The Default season is not listed here; it follows "Set default".
    """
    group = db.get(SymbolGroup, group_id)
    if group is None:
        raise HTTPException(status_code=404, detail=f"Symbol group not found: {group_id}")
    wanted: list[str] = []
    for raw in request.season_ids:
        season_id = raw.strip()
        if not season_id or season_id in wanted:
            continue
        if season_id == DEFAULT_SESSION_ID:
            raise HTTPException(
                status_code=400,
                detail="The default season follows the game default pack; use Set default instead",
            )
        wanted.append(season_id)
    ensure_default_theme_session(db)
    found = {row.id for row in db.scalars(select(ThemeSession).where(ThemeSession.id.in_(wanted))).all()} if wanted else set()
    missing = [season_id for season_id in wanted if season_id not in found]
    if missing:
        raise HTTPException(status_code=400, detail=f"Season not found: {missing[0]}")
    now = utcnow()
    for row in db.scalars(select(ThemeSession).where(ThemeSession.id != DEFAULT_SESSION_ID)).all():
        if row.id in wanted:
            row.symbol_group_id = group.id
            row.updated_at = now
        elif row.symbol_group_id == group.id:
            row.symbol_group_id = None
            row.updated_at = now
    db.flush()
    return list_theme_sessions(db, seasons_dir=seasons_dir)


def set_default_season_symbol_group(db: Session, group_id: str | None) -> None:
    """Make `group_id` the game default pack and mirror it on the Default season.

    Symbols page "Set default" and the Default season's pack picker both land here,
    so the two stay the same pack.
    """
    default = ensure_default_theme_session(db)
    if group_id is not None:
        db.execute(update(SymbolGroup).where(SymbolGroup.id != group_id).values(is_default=False))
        db.execute(update(SymbolGroup).where(SymbolGroup.id == group_id).values(is_default=True))
    default.symbol_group_id = group_id
    db.flush()


def _resolve_symbol_group(db: Session, value: str | None) -> str | None:
    """Validate a requested pack id. Empty means follow the game default."""
    group_id = (value or "").strip()
    if not group_id:
        return None
    if db.get(SymbolGroup, group_id) is None:
        raise HTTPException(status_code=400, detail=f"Unknown symbol group: {group_id}")
    return group_id


def running_theme_ids(db: Session, now: datetime | None = None) -> set[str] | None:
    """Theme ids for the session running at `now`. None means every theme.

    An empty membership (a theme delete removed the last one) is not a filter.
    Players keep seeing the full catalog instead of a blank collection.
    """
    ensure_default_theme_session(db)
    moment = now or utcnow()
    rows = list(db.scalars(select(ThemeSession)).all())
    themes = _memberships(db)
    running = _running_row(rows, moment, themes)
    theme_ids = themes.get(running.id, [])
    if running.id == DEFAULT_SESSION_ID or not theme_ids:
        return None
    return set(theme_ids)


def running_season_acronym(db: Session, now: datetime | None = None) -> str:
    """Two-letter acronym of the season running at `now`.

    Create with n8n captures this when the job is queued so pack folders stay
    tied to the season that was active at click time.
    """
    ensure_default_theme_session(db)
    moment = now or utcnow()
    rows = list(db.scalars(select(ThemeSession)).all())
    themes = _memberships(db)
    running = _running_row(rows, moment, themes)
    acronym = (running.acronym or "").strip().upper()
    if not ACRONYM_PATTERN.match(acronym):
        raise HTTPException(
            status_code=400,
            detail=f"Running season “{running.label}” needs a 2-letter acronym",
        )
    return acronym


def _require(db: Session, session_id: str) -> ThemeSession:
    ensure_default_theme_session(db)
    slug = safe_session_id(session_id)
    row = db.get(ThemeSession, slug)
    if row is None:
        raise HTTPException(status_code=404, detail=f"Season not found: {slug}")
    return row


def _require_custom(db: Session, session_id: str) -> ThemeSession:
    row = _require(db, session_id)
    if row.id == DEFAULT_SESSION_ID:
        raise HTTPException(status_code=400, detail="The default season cannot be changed this way")
    return row


def _reject_ended(row: ThemeSession, now: datetime) -> None:
    if row.ends_at is not None and row.ends_at <= now:
        raise HTTPException(status_code=400, detail="This season has ended")


def _theme_ids_for(db: Session, session_id: str) -> list[str]:
    return _memberships(db).get(session_id, [])


def _reject_acronym_clash(db: Session, acronym: str, *, except_id: str | None = None) -> None:
    query = select(ThemeSession.id).where(func.lower(ThemeSession.acronym) == acronym.lower())
    if except_id is not None:
        query = query.where(ThemeSession.id != except_id)
    clash = db.scalar(query.limit(1))
    if clash is not None:
        raise HTTPException(status_code=409, detail=f"Acronym “{acronym}” is already used")


def create_theme_session(
    db: Session,
    request: CreateThemeSessionRequest,
    *,
    seasons_dir: Path | None = None,
) -> ThemeSessionInfo:
    ensure_default_theme_session(db)
    session_id = safe_session_id(request.id)
    if session_id == DEFAULT_SESSION_ID:
        raise HTTPException(status_code=400, detail="The default season already exists")
    if db.get(ThemeSession, session_id) is not None:
        raise HTTPException(status_code=409, detail=f"Season already exists: {session_id}")
    label = request.label.strip()
    if not label:
        raise HTTPException(status_code=400, detail="Season name is required")
    acronym = safe_acronym(request.acronym)
    _reject_acronym_clash(db, acronym)
    # Validate the pack before insert so a bad id does not leave a season behind.
    group_id = (
        _resolve_symbol_group(db, request.symbol_group_id)
        if "symbol_group_id" in request.model_fields_set
        else None
    )
    max_sort = db.scalar(select(func.max(ThemeSession.sort_order))) or 0
    row = ThemeSession(
        id=session_id,
        label=label,
        acronym=acronym,
        symbol_group_id=group_id,
        sort_order=int(max_sort) + 1,
    )
    db.add(row)
    db.flush()
    return _info_for(db, row, [], utcnow(), seasons_dir=seasons_dir)


def _rename_session(
    db: Session,
    row: ThemeSession,
    new_id: str,
    *,
    seasons_dir: Path | None = None,
) -> ThemeSession:
    if new_id == DEFAULT_SESSION_ID:
        raise HTTPException(status_code=400, detail="The default season already exists")
    if db.get(ThemeSession, new_id) is not None:
        raise HTTPException(status_code=409, detail=f"Season already exists: {new_id}")
    now = utcnow()
    kept_acronym = row.acronym
    row.acronym = None
    db.flush()
    replacement = ThemeSession(
        id=new_id,
        label=row.label,
        acronym=None,
        starts_at=row.starts_at,
        ends_at=row.ends_at,
        symbol_group_id=row.symbol_group_id,
        sort_order=row.sort_order,
        created_at=row.created_at,
        updated_at=now,
    )
    db.add(replacement)
    db.flush()
    db.execute(
        update(ThemeSessionTheme)
        .where(ThemeSessionTheme.session_id == row.id)
        .values(session_id=new_id)
    )
    # Move invites before the old row is deleted, or ON DELETE CASCADE drops the queue.
    from backend.services.season_invites import move_season_invites

    move_season_invites(db, row.id, new_id)
    old_id = row.id
    db.delete(row)
    db.flush()
    replacement.acronym = kept_acronym
    db.flush()
    _move_season_dir(db, seasons_dir, old_id, new_id)
    return replacement


def update_theme_session(
    db: Session,
    session_id: str,
    request: UpdateThemeSessionRequest,
    *,
    seasons_dir: Path | None = None,
) -> ThemeSessionInfo:
    row = _require(db, session_id)
    label = request.label.strip()
    if not label:
        raise HTTPException(status_code=400, detail="Season name is required")
    acronym = safe_acronym(request.acronym) if request.acronym is not None else row.acronym
    if not acronym:
        raise HTTPException(status_code=400, detail="Acronym is required")
    _reject_acronym_clash(db, acronym, except_id=row.id)
    change_group = "symbol_group_id" in request.model_fields_set
    group_id = _resolve_symbol_group(db, request.symbol_group_id) if change_group else None
    if row.id == DEFAULT_SESSION_ID:
        if request.id and safe_session_id(request.id) != DEFAULT_SESSION_ID:
            raise HTTPException(status_code=400, detail="The default season id stays default")
        if change_group and group_id is None:
            raise HTTPException(status_code=400, detail="The default season needs a symbol group")
        row.label = label
        row.acronym = acronym
        if change_group:
            set_default_season_symbol_group(db, group_id)
        row.updated_at = utcnow()
        db.flush()
        return _info_for(db, row, _theme_ids_for(db, row.id), utcnow(), seasons_dir=seasons_dir)
    new_id = safe_session_id(request.id) if request.id else row.id
    if new_id != row.id:
        row = _rename_session(db, row, new_id, seasons_dir=seasons_dir)
    row.label = label
    row.acronym = acronym
    if change_group:
        row.symbol_group_id = group_id
    row.updated_at = utcnow()
    db.flush()
    return _info_for(db, row, _theme_ids_for(db, row.id), utcnow(), seasons_dir=seasons_dir)


def set_theme_session_themes(
    db: Session,
    session_id: str,
    request: SetThemeSessionThemesRequest,
    *,
    seasons_dir: Path | None = None,
) -> ThemeSessionInfo:
    row = _require_custom(db, session_id)
    now = utcnow()
    _reject_ended(row, now)
    requested = [theme_id.strip() for theme_id in request.theme_ids]
    unique_ids: list[str] = []
    seen: set[str] = set()
    for theme_id in requested:
        if not theme_id or theme_id in seen:
            continue
        seen.add(theme_id)
        unique_ids.append(theme_id)
    themes = list(db.scalars(select(Theme).where(Theme.id.in_(unique_ids))).all()) if unique_ids else []
    found = {theme.id for theme in themes}
    missing = [theme_id for theme_id in unique_ids if theme_id not in found]
    if missing:
        raise HTTPException(status_code=400, detail=f"Unknown theme: {missing[0]}")
    if row.starts_at is not None and not themes:
        raise HTTPException(status_code=400, detail="A started season needs at least one theme")
    ordered = sorted(themes, key=lambda theme: (theme.sort_order, theme.label.lower(), theme.id))
    existing = list(
        db.scalars(select(ThemeSessionTheme).where(ThemeSessionTheme.session_id == row.id)).all()
    )
    for item in existing:
        db.delete(item)
    db.flush()
    for index, theme in enumerate(ordered):
        db.add(ThemeSessionTheme(session_id=row.id, theme_id=theme.id, sort_order=index))
    row.updated_at = now
    db.flush()
    return _info_for(db, row, [theme.id for theme in ordered], now, seasons_dir=seasons_dir)


def set_theme_session_window(
    db: Session,
    session_id: str,
    request: SetThemeSessionWindowRequest,
    *,
    seasons_dir: Path | None = None,
) -> list[ThemeSessionInfo]:
    row = _require_custom(db, session_id)
    if not _theme_ids_for(db, row.id):
        raise HTTPException(status_code=400, detail="Add at least one theme before setting dates")
    starts_at = _as_utc(request.starts_at)
    ends_at = _as_utc(request.ends_at)
    if ends_at <= starts_at:
        raise HTTPException(status_code=400, detail="End must be after the start")
    row.starts_at = starts_at
    row.ends_at = ends_at
    row.updated_at = utcnow()
    db.flush()
    return list_theme_sessions(db, seasons_dir=seasons_dir)


def delete_theme_session(
    db: Session,
    session_id: str,
    *,
    seasons_dir: Path | None = None,
) -> list[ThemeSessionInfo]:
    row = _require_custom(db, session_id)
    if _status(row, utcnow()) == "running":
        raise HTTPException(
            status_code=400,
            detail="Move the end date before deleting the season that is live",
        )
    removed_id = row.id
    db.delete(row)
    db.flush()
    _remove_season_dir(db, seasons_dir, removed_id)
    return list_theme_sessions(db, seasons_dir=seasons_dir)


async def upload_season_poster(
    db: Session,
    seasons_dir: Path,
    session_id: str,
    upload: UploadFile,
) -> ThemeSessionInfo:
    from backend.models_store import AVATAR_EXTENSIONS, write_optimized_still

    row = _require(db, session_id)
    original = Path(upload.filename or "").name
    ext = Path(original).suffix.lower()
    if ext not in AVATAR_EXTENSIONS:
        raise HTTPException(status_code=400, detail="Poster must be JPG, PNG, or WebP")
    data = await upload.read()
    if not data:
        raise HTTPException(status_code=400, detail="Uploaded poster is empty")
    write_optimized_still(seasons_dir / row.id, SEASON_POSTER_STEM, data, SEASON_POSTER_MAX_PX)
    return _info_for(db, row, _theme_ids_for(db, row.id), utcnow(), seasons_dir=seasons_dir)


def delete_season_poster(
    db: Session,
    seasons_dir: Path,
    session_id: str,
) -> ThemeSessionInfo:
    row = _require(db, session_id)
    if not _unlink_season_poster(seasons_dir / row.id):
        raise HTTPException(status_code=404, detail=f"Poster not found for season: {row.id}")
    return _info_for(db, row, _theme_ids_for(db, row.id), utcnow(), seasons_dir=seasons_dir)
