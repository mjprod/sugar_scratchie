"""Theme sessions: a dated window of themes, otherwise Default."""

from __future__ import annotations

import io
import shutil
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path

from PIL import Image

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select
from sqlalchemy.orm import Session

from backend.db.engine import get_engine
from backend.db.models import Creator, MotionCard, Theme, ThemeSession


def _iso(moment: datetime) -> str:
    return moment.astimezone(timezone.utc).isoformat()


def _sessions(client: TestClient) -> list[dict]:
    response = client.get("/api/theme-sessions")
    assert response.status_code == 200, response.text
    return response.json()["sessions"]


def _free_acronym(client: TestClient) -> str:
    used = {(session.get("acronym") or "").upper() for session in _sessions(client)}
    for first in "ABCDEFGHIJKLMNOPQRSTUVWXYZ":
        for second in "ABCDEFGHIJKLMNOPQRSTUVWXYZ":
            code = f"{first}{second}"
            if code not in used:
                return code
    raise AssertionError("no free two-letter acronym")


def _restore_default(client: TestClient, headers: dict[str, str]) -> None:
    """Leave Default running so later tests are not filtered by a custom session."""
    now = datetime.now(timezone.utc)
    for session in _sessions(client):
        if session["is_default"] or not session["is_running"]:
            continue
        response = client.put(
            f"/api/theme-sessions/{session['id']}/schedule",
            headers=headers,
            json={
                "starts_at": _iso(now - timedelta(hours=2)),
                "ends_at": _iso(now - timedelta(minutes=1)),
            },
        )
        assert response.status_code == 200, response.text


@pytest.fixture
def restore_default(client: TestClient, dashboard_headers: dict[str, str]):
    yield
    _restore_default(client, dashboard_headers)


def test_default_session_is_the_fallback(client: TestClient, dashboard_headers: dict[str, str]):
    sessions = _sessions(client)
    default = next(session for session in sessions if session["id"] == "default")
    assert default["is_default"] is True
    assert default["status"] == "fallback"
    assert default["is_running"] is True
    assert default["theme_ids"] == []
    assert default["starts_at"] is None
    assert default["ends_at"] is None
    assert default["acronym"] == "DF"

    code = _free_acronym(client)
    renamed = client.put(
        "/api/theme-sessions/default",
        headers=dashboard_headers,
        json={"id": "default", "label": "Everyday", "acronym": code},
    )
    assert renamed.status_code == 200, renamed.text
    assert renamed.json()["label"] == "Everyday"
    assert renamed.json()["acronym"] == code
    assert renamed.json()["is_default"] is True

    blocked = client.put(
        "/api/theme-sessions/default",
        headers=dashboard_headers,
        json={"id": "everyday", "label": "Everyday", "acronym": code},
    )
    assert blocked.status_code == 400

    restored = client.put(
        "/api/theme-sessions/default",
        headers=dashboard_headers,
        json={"id": "default", "label": "Default", "acronym": "DF"},
    )
    assert restored.status_code == 200, restored.text


def test_session_lifecycle_and_theme_lists(
    client: TestClient,
    dashboard_headers: dict[str, str],
    restore_default: None,
):
    del restore_default
    suffix = uuid.uuid4().hex[:8]
    theme_a = f"sessa_{suffix}"
    theme_b = f"sessb_{suffix}"
    summer = f"summer_{suffix}"
    winter = f"winter_{suffix}"
    with Session(get_engine()) as db:
        db.add_all(
            [
                Theme(id=theme_a, label=f"Summer theme {suffix}", sort_order=10),
                Theme(id=theme_b, label=f"Winter theme {suffix}", sort_order=11),
            ]
        )
        db.commit()

    summer_code = _free_acronym(client)
    unauthorized = client.post(
        "/api/theme-sessions",
        json={"id": summer, "label": "Summer", "acronym": summer_code},
    )
    assert unauthorized.status_code == 401

    created = client.post(
        "/api/theme-sessions",
        headers=dashboard_headers,
        json={"id": summer, "label": "Summer", "acronym": summer_code},
    )
    assert created.status_code == 200, created.text
    assert created.json()["status"] == "draft"
    assert created.json()["acronym"] == summer_code
    assert created.json()["theme_ids"] == []

    empty = client.put(
        f"/api/theme-sessions/{summer}/schedule",
        headers=dashboard_headers,
        json={
            "starts_at": _iso(datetime.now(timezone.utc) - timedelta(hours=1)),
            "ends_at": _iso(datetime.now(timezone.utc) + timedelta(hours=1)),
        },
    )
    assert empty.status_code == 400

    missing = client.put(
        f"/api/theme-sessions/{summer}/themes",
        headers=dashboard_headers,
        json={"theme_ids": ["no_such_theme"]},
    )
    assert missing.status_code == 400

    default_themes = client.put(
        "/api/theme-sessions/default/themes",
        headers=dashboard_headers,
        json={"theme_ids": [theme_a]},
    )
    assert default_themes.status_code == 400

    assigned = client.put(
        f"/api/theme-sessions/{summer}/themes",
        headers=dashboard_headers,
        json={"theme_ids": [theme_b, theme_a]},
    )
    assert assigned.status_code == 200, assigned.text
    assert assigned.json()["theme_ids"] == [theme_a, theme_b]

    renamed_id = f"sum2_{suffix}"
    renamed = client.put(
        f"/api/theme-sessions/{summer}",
        headers=dashboard_headers,
        json={"id": renamed_id, "label": "Summer edit", "acronym": summer_code},
    )
    assert renamed.status_code == 200, renamed.text
    assert renamed.json()["id"] == renamed_id
    assert renamed.json()["label"] == "Summer edit"
    assert renamed.json()["theme_ids"] == [theme_a, theme_b]
    restored = client.put(
        f"/api/theme-sessions/{renamed_id}",
        headers=dashboard_headers,
        json={"id": summer, "label": "Summer", "acronym": summer_code},
    )
    assert restored.status_code == 200, restored.text

    winter_code = _free_acronym(client)
    other = client.post(
        "/api/theme-sessions",
        headers=dashboard_headers,
        json={"id": winter, "label": "Winter", "acronym": winter_code},
    )
    assert other.status_code == 200, other.text
    winter_themes = client.put(
        f"/api/theme-sessions/{winter}/themes",
        headers=dashboard_headers,
        json={"theme_ids": [theme_b]},
    )
    assert winter_themes.status_code == 200, winter_themes.text
    assert winter_themes.json()["theme_ids"] == [theme_b]

    backwards = client.put(
        f"/api/theme-sessions/{summer}/schedule",
        headers=dashboard_headers,
        json={
            "starts_at": _iso(datetime.now(timezone.utc) + timedelta(hours=2)),
            "ends_at": _iso(datetime.now(timezone.utc) - timedelta(hours=2)),
        },
    )
    assert backwards.status_code == 400

    started = client.put(
        f"/api/theme-sessions/{summer}/schedule",
        headers=dashboard_headers,
        json={
            "starts_at": _iso(datetime.now(timezone.utc) - timedelta(hours=2)),
            "ends_at": _iso(datetime.now(timezone.utc) + timedelta(hours=2)),
        },
    )
    assert started.status_code == 200, started.text
    by_id = {session["id"]: session for session in started.json()["sessions"]}
    assert by_id[summer]["status"] == "running"
    assert by_id[summer]["is_running"] is True
    assert by_id["default"]["is_running"] is False

    later = client.put(
        f"/api/theme-sessions/{winter}/schedule",
        headers=dashboard_headers,
        json={
            "starts_at": _iso(datetime.now(timezone.utc) + timedelta(days=2)),
            "ends_at": _iso(datetime.now(timezone.utc) + timedelta(days=3)),
        },
    )
    assert later.status_code == 200, later.text
    by_id = {session["id"]: session for session in later.json()["sessions"]}
    assert by_id[winter]["status"] == "scheduled"
    assert by_id[summer]["is_running"] is True
    assert by_id["default"]["is_running"] is False

    cannot_delete_running = client.delete(
        f"/api/theme-sessions/{summer}",
        headers=dashboard_headers,
    )
    assert cannot_delete_running.status_code == 400
    cannot_delete_default = client.delete("/api/theme-sessions/default", headers=dashboard_headers)
    assert cannot_delete_default.status_code == 400

    ended = client.put(
        f"/api/theme-sessions/{summer}/schedule",
        headers=dashboard_headers,
        json={
            "starts_at": _iso(datetime.now(timezone.utc) - timedelta(hours=3)),
            "ends_at": _iso(datetime.now(timezone.utc) - timedelta(hours=1)),
        },
    )
    assert ended.status_code == 200, ended.text
    by_id = {session["id"]: session for session in ended.json()["sessions"]}
    assert by_id[summer]["status"] == "ended"
    assert by_id["default"]["is_running"] is True


def test_collection_follows_the_running_session(
    client: TestClient,
    dashboard_headers: dict[str, str],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    restore_default: None,
):
    del restore_default
    import backend.app as app_module

    cards_dir = tmp_path / "cards"
    mesh_dir = tmp_path / "mesh"
    mesh_dir.mkdir()
    monkeypatch.setattr(app_module, "ROOT", tmp_path)
    monkeypatch.setattr(app_module, "CARDS_DIR", cards_dir)
    monkeypatch.setattr(app_module, "MESH_DIR", mesh_dir)

    suffix = uuid.uuid4().hex[:8]
    model_id = f"sessmodel_{suffix}"
    theme_a = f"colA_{suffix}"
    theme_b = f"colB_{suffix}"
    card_a = f"sessmodel_{suffix}_a"
    card_b = f"sessmodel_{suffix}_b"
    summer = f"colsummer_{suffix}"
    winter = f"colwinter_{suffix}"
    with Session(get_engine()) as db:
        db.add(Creator(id=model_id, label=f"Session model {suffix}"))
        db.add_all(
            [
                Theme(id=theme_a, label=f"Col A {suffix}", sort_order=1),
                Theme(id=theme_b, label=f"Col B {suffix}", sort_order=2),
            ]
        )
        db.flush()
        db.add_all(
            [
                MotionCard(id=card_a, label="A", model_id=model_id, theme_id=theme_a),
                MotionCard(id=card_b, label="B", model_id=model_id, theme_id=theme_b),
            ]
        )
        db.commit()
    for card_id in (card_a, card_b):
        card_dir = cards_dir / card_id
        card_dir.mkdir(parents=True)
        for name in ("background.mp4", "foreground.mp4"):
            (card_dir / name).write_bytes(b"clip")

    def theme_ids() -> set[str]:
        response = client.get(f"/api/collection?model={model_id}")
        assert response.status_code == 200, response.text
        return {group["themeId"] for group in response.json()["groups"]}

    assert theme_ids() == {theme_a, theme_b}

    for session_id, label, themes in (
        (summer, "Col Summer", [theme_a]),
        (winter, "Col Winter", [theme_b]),
    ):
        created = client.post(
            "/api/theme-sessions",
            headers=dashboard_headers,
            json={"id": session_id, "label": label, "acronym": _free_acronym(client)},
        )
        assert created.status_code == 200, created.text
        saved = client.put(
            f"/api/theme-sessions/{session_id}/themes",
            headers=dashboard_headers,
            json={"theme_ids": themes},
        )
        assert saved.status_code == 200, saved.text

    started = client.put(
        f"/api/theme-sessions/{summer}/schedule",
        headers=dashboard_headers,
        json={
            "starts_at": _iso(datetime.now(timezone.utc) - timedelta(hours=3)),
            "ends_at": _iso(datetime.now(timezone.utc) + timedelta(hours=2)),
        },
    )
    assert started.status_code == 200, started.text
    assert theme_ids() == {theme_a}

    outside = client.put(
        f"/api/theme-sessions/{summer}/schedule",
        headers=dashboard_headers,
        json={
            "starts_at": _iso(datetime.now(timezone.utc) - timedelta(hours=3)),
            "ends_at": _iso(datetime.now(timezone.utc) - timedelta(hours=1)),
        },
    )
    assert outside.status_code == 200, outside.text
    assert theme_ids() == {theme_a, theme_b}

    winter_window = client.put(
        f"/api/theme-sessions/{winter}/schedule",
        headers=dashboard_headers,
        json={
            "starts_at": _iso(datetime.now(timezone.utc) - timedelta(hours=1)),
            "ends_at": _iso(datetime.now(timezone.utc) + timedelta(hours=2)),
        },
    )
    assert winter_window.status_code == 200, winter_window.text
    assert theme_ids() == {theme_b}

    back = client.put(
        f"/api/theme-sessions/{winter}/schedule",
        headers=dashboard_headers,
        json={
            "starts_at": _iso(datetime.now(timezone.utc) - timedelta(hours=3)),
            "ends_at": _iso(datetime.now(timezone.utc) - timedelta(minutes=1)),
        },
    )
    assert back.status_code == 200, back.text
    assert theme_ids() == {theme_a, theme_b}


def test_deleting_the_last_live_theme_keeps_the_catalog(
    client: TestClient,
    dashboard_headers: dict[str, str],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    restore_default: None,
):
    del restore_default
    import backend.app as app_module

    cards_dir = tmp_path / "cards"
    mesh_dir = tmp_path / "mesh"
    mesh_dir.mkdir()
    monkeypatch.setattr(app_module, "ROOT", tmp_path)
    monkeypatch.setattr(app_module, "CARDS_DIR", cards_dir)
    monkeypatch.setattr(app_module, "MESH_DIR", mesh_dir)

    suffix = uuid.uuid4().hex[:8]
    model_id = f"sessmodel_{suffix}"
    gone = f"gone_{suffix}"
    stay = f"stay_{suffix}"
    session_id = f"live_{suffix}"
    with Session(get_engine()) as db:
        db.add(Creator(id=model_id, label=f"Session model {suffix}"))
        db.add_all(
            [
                Theme(id=gone, label=f"Gone {suffix}", sort_order=1),
                Theme(id=stay, label=f"Stay {suffix}", sort_order=2),
            ]
        )
        db.flush()
        db.add_all(
            [
                MotionCard(id=f"{model_id}_gone", label="Gone", model_id=model_id, theme_id=gone),
                MotionCard(id=f"{model_id}_stay", label="Stay", model_id=model_id, theme_id=stay),
            ]
        )
        db.commit()
    for card_id in (f"{model_id}_gone", f"{model_id}_stay"):
        card_dir = cards_dir / card_id
        card_dir.mkdir(parents=True)
        for name in ("background.mp4", "foreground.mp4"):
            (card_dir / name).write_bytes(b"clip")

    created = client.post(
        "/api/theme-sessions",
        headers=dashboard_headers,
        json={"id": session_id, "label": "Live", "acronym": _free_acronym(client)},
    )
    assert created.status_code == 200, created.text
    saved = client.put(
        f"/api/theme-sessions/{session_id}/themes",
        headers=dashboard_headers,
        json={"theme_ids": [gone]},
    )
    assert saved.status_code == 200, saved.text
    started = client.put(
        f"/api/theme-sessions/{session_id}/schedule",
        headers=dashboard_headers,
        json={
            "starts_at": _iso(datetime.now(timezone.utc) - timedelta(hours=1)),
            "ends_at": _iso(datetime.now(timezone.utc) + timedelta(hours=1)),
        },
    )
    assert started.status_code == 200, started.text

    def theme_ids() -> set[str | None]:
        response = client.get(f"/api/collection?model={model_id}")
        assert response.status_code == 200, response.text
        return {group["themeId"] for group in response.json()["groups"]}

    assert theme_ids() == {gone}

    deleted = client.delete(f"/api/themes/{gone}", headers=dashboard_headers)
    assert deleted.status_code == 200, deleted.text

    assert stay in theme_ids()
    sessions = {session["id"]: session for session in _sessions(client)}
    assert sessions["default"]["is_running"] is True
    assert sessions[session_id]["is_running"] is False
    assert sessions[session_id]["theme_ids"] == []


def _symbol_group_ids(client: TestClient) -> list[str]:
    symbols = client.get("/api/symbols")
    assert symbols.status_code == 200, symbols.text
    return sorted({symbol["group_id"] for symbol in symbols.json()["symbols"]})


@pytest.fixture
def symbol_groups(
    client: TestClient,
    dashboard_headers: dict[str, str],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    restore_default: None,
):
    """Two fresh symbol packs. The original game default comes back afterwards."""
    del restore_default
    import backend.app as app_module

    monkeypatch.setattr(app_module, "LOTTIES_DIR", tmp_path / "lotties")
    (tmp_path / "lotties").mkdir()
    groups = client.get("/api/symbol-groups").json()["groups"]
    original = next(group["id"] for group in groups if group["is_default"])
    suffix = uuid.uuid4().hex[:8]
    created: list[str] = []
    for name in ("alpha", "beta"):
        group_id = f"{name}_{suffix}"
        response = client.post(
            "/api/symbol-groups",
            headers=dashboard_headers,
            json={"id": group_id, "label": name.title(), "copy_from": original},
        )
        assert response.status_code == 200, response.text
        created.append(group_id)
    yield created[0], created[1], original
    client.post(f"/api/symbol-groups/{original}/default", headers=dashboard_headers)
    for group_id in created:
        client.delete(f"/api/symbol-groups/{group_id}", headers=dashboard_headers)


def _run_season(
    client: TestClient,
    headers: dict[str, str],
    season_id: str,
    theme_id: str,
    *,
    group_id: str | None,
    live: bool,
) -> None:
    created = client.post(
        "/api/theme-sessions",
        headers=headers,
        json={"id": season_id, "label": season_id, "acronym": _free_acronym(client)},
    )
    assert created.status_code == 200, created.text
    assert created.json()["symbol_group_id"] is None
    if group_id is not None:
        updated = client.put(
            f"/api/theme-sessions/{season_id}",
            headers=headers,
            json={
                "id": season_id,
                "label": season_id,
                "acronym": created.json()["acronym"],
                "symbol_group_id": group_id,
            },
        )
        assert updated.status_code == 200, updated.text
        assert updated.json()["symbol_group_id"] == group_id
    themes = client.put(
        f"/api/theme-sessions/{season_id}/themes",
        headers=headers,
        json={"theme_ids": [theme_id]},
    )
    assert themes.status_code == 200, themes.text
    now = datetime.now(timezone.utc)
    start, end = (
        (now - timedelta(hours=1), now + timedelta(hours=1))
        if live
        else (now - timedelta(hours=3), now - timedelta(hours=1))
    )
    window = client.put(
        f"/api/theme-sessions/{season_id}/schedule",
        headers=headers,
        json={"starts_at": _iso(start), "ends_at": _iso(end)},
    )
    assert window.status_code == 200, window.text


def test_live_season_picks_the_symbol_group(
    client: TestClient,
    dashboard_headers: dict[str, str],
    symbol_groups: tuple[str, str, str],
):
    alpha, beta, original = symbol_groups
    suffix = uuid.uuid4().hex[:8]
    theme_id = f"symtheme_{suffix}"
    with Session(get_engine()) as db:
        db.add(Theme(id=theme_id, label=f"Symbol theme {suffix}", sort_order=20))
        db.commit()

    assert _symbol_group_ids(client) == [original]

    season = f"symlive_{suffix}"
    _run_season(client, dashboard_headers, season, theme_id, group_id=alpha, live=True)
    assert _symbol_group_ids(client) == [alpha]
    by_id = {session["id"]: session for session in _sessions(client)}
    assert by_id[season]["effective_symbol_group_id"] == alpha
    assert by_id["default"]["symbol_group_id"] == original

    explicit = client.get(f"/api/symbols?group_id={beta}")
    assert {symbol["group_id"] for symbol in explicit.json()["symbols"]} == {beta}

    unknown = client.put(
        f"/api/theme-sessions/{season}",
        headers=dashboard_headers,
        json={
            "id": season,
            "label": season,
            "acronym": by_id[season]["acronym"],
            "symbol_group_id": "no_such_group",
        },
    )
    assert unknown.status_code == 400

    deleted = client.delete(f"/api/symbol-groups/{alpha}", headers=dashboard_headers)
    assert deleted.status_code == 200, deleted.text
    assert _symbol_group_ids(client) == [original]
    by_id = {session["id"]: session for session in _sessions(client)}
    assert by_id[season]["symbol_group_id"] is None
    assert by_id[season]["effective_symbol_group_id"] == original


def test_symbol_group_outside_the_window_and_default_season(
    client: TestClient,
    dashboard_headers: dict[str, str],
    symbol_groups: tuple[str, str, str],
):
    alpha, beta, original = symbol_groups
    suffix = uuid.uuid4().hex[:8]
    theme_id = f"symtheme_{suffix}"
    with Session(get_engine()) as db:
        db.add(Theme(id=theme_id, label=f"Symbol theme {suffix}", sort_order=20))
        db.commit()

    season = f"symended_{suffix}"
    _run_season(client, dashboard_headers, season, theme_id, group_id=alpha, live=False)
    assert _symbol_group_ids(client) == [original]

    default = next(session for session in _sessions(client) if session["is_default"])
    moved = client.put(
        "/api/theme-sessions/default",
        headers=dashboard_headers,
        json={
            "id": "default",
            "label": default["label"],
            "acronym": default["acronym"],
            "symbol_group_id": beta,
        },
    )
    assert moved.status_code == 200, moved.text
    assert moved.json()["symbol_group_id"] == beta
    assert _symbol_group_ids(client) == [beta]
    groups = client.get("/api/symbol-groups").json()["groups"]
    assert [group["id"] for group in groups if group["is_default"]] == [beta]

    cleared = client.put(
        "/api/theme-sessions/default",
        headers=dashboard_headers,
        json={
            "id": "default",
            "label": default["label"],
            "acronym": default["acronym"],
            "symbol_group_id": None,
        },
    )
    assert cleared.status_code == 400

    back = client.post(f"/api/symbol-groups/{alpha}/default", headers=dashboard_headers)
    assert back.status_code == 200, back.text
    default = next(session for session in _sessions(client) if session["is_default"])
    assert default["symbol_group_id"] == alpha
    assert _symbol_group_ids(client) == [alpha]


def test_symbol_group_page_links_seasons(
    client: TestClient,
    dashboard_headers: dict[str, str],
    symbol_groups: tuple[str, str, str],
):
    alpha, beta, original = symbol_groups
    suffix = uuid.uuid4().hex[:8]
    theme_id = f"linktheme_{suffix}"
    first = f"linkone_{suffix}"
    second = f"linktwo_{suffix}"
    with Session(get_engine()) as db:
        db.add(Theme(id=theme_id, label=f"Link theme {suffix}", sort_order=30))
        db.commit()
    _run_season(client, dashboard_headers, first, theme_id, group_id=None, live=False)
    _run_season(client, dashboard_headers, second, theme_id, group_id=None, live=False)

    def pack_of(season_id: str) -> str | None:
        by_id = {session["id"]: session for session in _sessions(client)}
        return by_id[season_id]["symbol_group_id"]

    url = f"/api/symbol-groups/{alpha}/seasons"
    anonymous = client.put(url, json={"season_ids": [first]})
    assert anonymous.status_code == 401

    linked = client.put(url, headers=dashboard_headers, json={"season_ids": [first]})
    assert linked.status_code == 200, linked.text
    assert pack_of(first) == alpha
    assert pack_of(second) is None

    # Moving the list to the second season clears the first one back to game default.
    moved = client.put(url, headers=dashboard_headers, json={"season_ids": [second]})
    assert moved.status_code == 200, moved.text
    assert pack_of(first) is None
    assert pack_of(second) == alpha

    # A season on another pack is taken over when it is listed here.
    client.put(
        f"/api/symbol-groups/{beta}/seasons",
        headers=dashboard_headers,
        json={"season_ids": [first]},
    )
    assert pack_of(first) == beta
    assert pack_of(second) == alpha

    default_listed = client.put(
        url, headers=dashboard_headers, json={"season_ids": ["default"]}
    )
    assert default_listed.status_code == 400

    unknown_season = client.put(
        url, headers=dashboard_headers, json={"season_ids": ["no_such_season"]}
    )
    assert unknown_season.status_code == 400

    unknown_group = client.put(
        "/api/symbol-groups/no_such_group/seasons",
        headers=dashboard_headers,
        json={"season_ids": [first]},
    )
    assert unknown_group.status_code == 404

    cleared = client.put(url, headers=dashboard_headers, json={"season_ids": []})
    assert cleared.status_code == 200, cleared.text
    assert pack_of(second) is None
    assert pack_of(first) == beta


def test_set_default_keeps_explicit_season_pins(
    client: TestClient,
    dashboard_headers: dict[str, str],
    symbol_groups: tuple[str, str, str],
):
    """Choosing the fallback pack must not unpin seasons that already point at a pack."""
    alpha, beta, original = symbol_groups
    suffix = uuid.uuid4().hex[:8]
    theme_id = f"keeppin_{suffix}"
    season = f"keeppin_{suffix}"
    with Session(get_engine()) as db:
        db.add(Theme(id=theme_id, label=f"Keep pin {suffix}", sort_order=40))
        db.commit()
    _run_season(client, dashboard_headers, season, theme_id, group_id=alpha, live=False)

    def pack_of(season_id: str) -> str | None:
        by_id = {session["id"]: session for session in _sessions(client)}
        return by_id[season_id]["symbol_group_id"]

    moved = client.post(f"/api/symbol-groups/{beta}/default", headers=dashboard_headers)
    assert moved.status_code == 200, moved.text
    assert pack_of(season) == alpha
    default = next(session for session in _sessions(client) if session["is_default"])
    assert default["symbol_group_id"] == beta

    back = client.post(f"/api/symbol-groups/{alpha}/default", headers=dashboard_headers)
    assert back.status_code == 200, back.text
    assert pack_of(season) == alpha
    default = next(session for session in _sessions(client) if session["is_default"])
    assert default["symbol_group_id"] == alpha

    restored = client.post(f"/api/symbol-groups/{original}/default", headers=dashboard_headers)
    assert restored.status_code == 200, restored.text
    assert pack_of(season) == alpha


def test_create_season_sets_pack_in_one_step(
    client: TestClient,
    dashboard_headers: dict[str, str],
    symbol_groups: tuple[str, str, str],
):
    alpha, _beta, _original = symbol_groups
    suffix = uuid.uuid4().hex[:8]
    season = f"createpack_{suffix}"
    acronym = _free_acronym(client)

    missing = client.post(
        "/api/theme-sessions",
        headers=dashboard_headers,
        json={
            "id": season,
            "label": "Create pack",
            "acronym": acronym,
            "symbol_group_id": "no_such_group",
        },
    )
    assert missing.status_code == 400
    assert all(session["id"] != season for session in _sessions(client))

    created = client.post(
        "/api/theme-sessions",
        headers=dashboard_headers,
        json={
            "id": season,
            "label": "Create pack",
            "acronym": acronym,
            "symbol_group_id": alpha,
        },
    )
    assert created.status_code == 200, created.text
    assert created.json()["symbol_group_id"] == alpha
    assert created.json()["effective_symbol_group_id"] == alpha


def _png(width: int, height: int) -> bytes:
    image = Image.new("RGB", (width, height), (180, 40, 90))
    buffer = io.BytesIO()
    image.save(buffer, format="PNG")
    return buffer.getvalue()


def test_season_poster_is_returned_on_the_session(
    client: TestClient,
    dashboard_headers: dict[str, str],
):
    from backend.app import SEASONS_DIR
    from backend.theme_sessions_store import SEASON_POSTER_MAX_PX

    suffix = uuid.uuid4().hex[:8]
    season_id = f"poster_{suffix}"
    renamed_id = f"posterb_{suffix}"
    acronym = _free_acronym(client)
    used = {(session.get("acronym") or "").upper() for session in _sessions(client)}
    used.add(acronym)
    renamed_code = next(
        f"{first}{second}"
        for first in "ABCDEFGHIJKLMNOPQRSTUVWXYZ"
        for second in "ABCDEFGHIJKLMNOPQRSTUVWXYZ"
        if f"{first}{second}" not in used
    )

    def poster_path(url: str | None) -> str:
        return (url or "").split("?", 1)[0]

    try:
        created = client.post(
            "/api/theme-sessions",
            headers=dashboard_headers,
            json={"id": season_id, "label": "Poster season", "acronym": acronym},
        )
        assert created.status_code == 200, created.text
        assert created.json()["poster"] is None

        denied = client.post(
            f"/api/theme-sessions/{season_id}/poster",
            files={"file": ("poster.png", _png(32, 32), "image/png")},
        )
        assert denied.status_code == 401

        uploaded = client.post(
            f"/api/theme-sessions/{season_id}/poster",
            headers=dashboard_headers,
            files={"file": ("poster.png", _png(800, 800), "image/png")},
        )
        assert uploaded.status_code == 200, uploaded.text
        assert poster_path(uploaded.json()["poster"]) == f"/seasons/{season_id}/poster.webp"
        stored = SEASONS_DIR / season_id / "poster.webp"
        assert stored.is_file()
        with Image.open(stored) as image:
            assert max(image.size) == SEASON_POSTER_MAX_PX
            assert image.format == "WEBP"

        listed = next(session for session in _sessions(client) if session["id"] == season_id)
        assert poster_path(listed["poster"]) == f"/seasons/{season_id}/poster.webp"

        renamed = client.put(
            f"/api/theme-sessions/{season_id}",
            headers=dashboard_headers,
            json={"id": renamed_id, "label": "Poster season", "acronym": renamed_code},
        )
        assert renamed.status_code == 200, renamed.text
        assert poster_path(renamed.json()["poster"]) == f"/seasons/{renamed_id}/poster.webp"
        assert not (SEASONS_DIR / season_id).exists()
        assert (SEASONS_DIR / renamed_id / "poster.webp").is_file()

        cleared = client.delete(
            f"/api/theme-sessions/{renamed_id}/poster",
            headers=dashboard_headers,
        )
        assert cleared.status_code == 200, cleared.text
        assert cleared.json()["poster"] is None
        assert not (SEASONS_DIR / renamed_id / "poster.webp").exists()
    finally:
        client.delete(f"/api/theme-sessions/{season_id}", headers=dashboard_headers)
        client.delete(f"/api/theme-sessions/{renamed_id}", headers=dashboard_headers)
        shutil.rmtree(SEASONS_DIR / season_id, ignore_errors=True)
        shutil.rmtree(SEASONS_DIR / renamed_id, ignore_errors=True)


def test_season_poster_move_is_restored_when_the_transaction_rolls_back(db_session: Session, tmp_path: Path):
    from backend.theme_sessions_store import (
        CreateThemeSessionRequest,
        UpdateThemeSessionRequest,
        create_theme_session,
        update_theme_session,
    )

    used = {code.upper() for code in db_session.scalars(select(ThemeSession.acronym)).all() if code}
    free = [
        f"{first}{second}"
        for first in "ABCDEFGHIJKLMNOPQRSTUVWXYZ"
        for second in "ABCDEFGHIJKLMNOPQRSTUVWXYZ"
        if f"{first}{second}" not in used
    ]
    old_id = f"roll_{uuid.uuid4().hex[:8]}"
    new_id = f"rollb_{uuid.uuid4().hex[:8]}"
    seasons = tmp_path / "seasons"
    create_theme_session(
        db_session,
        CreateThemeSessionRequest(id=old_id, label="Rollback", acronym=free[0]),
        seasons_dir=seasons,
    )
    (seasons / old_id).mkdir(parents=True)
    (seasons / old_id / "poster.webp").write_bytes(b"kept")
    (seasons / new_id).mkdir(parents=True)
    (seasons / new_id / "poster.webp").write_bytes(b"other")

    updated = update_theme_session(
        db_session,
        old_id,
        UpdateThemeSessionRequest(id=new_id, label="Rollback", acronym=free[0]),
        seasons_dir=seasons,
    )
    assert updated.id == new_id
    assert (seasons / new_id / "poster.webp").read_bytes() == b"kept"
    assert any(path.name.startswith(f".{new_id}.") for path in seasons.iterdir())

    db_session.rollback()

    assert (seasons / old_id / "poster.webp").read_bytes() == b"kept"
    assert (seasons / new_id / "poster.webp").read_bytes() == b"other"
    assert not any(path.name.startswith(".") for path in seasons.iterdir())


def test_season_poster_delete_is_restored_when_the_transaction_rolls_back(db_session: Session, tmp_path: Path):
    from backend.theme_sessions_store import (
        CreateThemeSessionRequest,
        create_theme_session,
        delete_theme_session,
    )

    used = {code.upper() for code in db_session.scalars(select(ThemeSession.acronym)).all() if code}
    acronym = next(
        f"{first}{second}"
        for first in "ABCDEFGHIJKLMNOPQRSTUVWXYZ"
        for second in "ABCDEFGHIJKLMNOPQRSTUVWXYZ"
        if f"{first}{second}" not in used
    )
    season_id = f"drop_{uuid.uuid4().hex[:8]}"
    seasons = tmp_path / "seasons"
    create_theme_session(
        db_session,
        CreateThemeSessionRequest(id=season_id, label="Drop", acronym=acronym),
        seasons_dir=seasons,
    )
    poster = seasons / season_id / "poster.webp"
    poster.parent.mkdir(parents=True)
    poster.write_bytes(b"kept")

    delete_theme_session(db_session, season_id, seasons_dir=seasons)
    assert not poster.exists()

    db_session.rollback()

    assert poster.read_bytes() == b"kept"
