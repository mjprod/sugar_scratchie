"""Symbol-group bubble sets, and a theme reusing one or owning its own."""

from __future__ import annotations

import uuid

import backend.app as app_module
from backend.bubbles import MAX_BUBBLE_BYTES
from backend.theme_sessions_store import running_symbol_group_id


LOTTIE = b'{"v":"5.7.0","layers":[]}'


def _patch_dirs(monkeypatch, tmp_path) -> None:
    monkeypatch.setattr(app_module, "LOTTIES_DIR", tmp_path / "lotties")
    monkeypatch.setattr(app_module, "THEMES_DIR", tmp_path / "themes")


def _slot(payload: dict, slot: str) -> dict:
    return next(entry for entry in payload["bubbles"] if entry["slot"] == slot)


def test_symbol_group_seeds_bubbles_and_rejects_a_bad_slot(client, dashboard_headers, monkeypatch, tmp_path):
    _patch_dirs(monkeypatch, tmp_path)
    listed = client.get("/api/symbol-groups")
    assert listed.status_code == 200, listed.text
    group = listed.json()["groups"][0]
    blue = _slot(group, "blue")
    assert blue["ready"] is True
    assert "lottieScratchieBubbleBlue.json" in blue["src"]
    assert _slot(group, "pop_error")["ready"] is True

    unknown = client.post(
        f"/api/symbol-groups/{group['id']}/bubbles/nope",
        headers=dashboard_headers,
        files={"file": ("x.json", LOTTIE, "application/json")},
    )
    assert unknown.status_code == 400

    not_json = client.post(
        f"/api/symbol-groups/{group['id']}/bubbles/blue",
        headers=dashboard_headers,
        files={"file": ("notes.txt", b"hello", "text/plain")},
    )
    assert not_json.status_code == 400

    replaced = client.post(
        f"/api/symbol-groups/{group['id']}/bubbles/blue",
        headers=dashboard_headers,
        files={"file": ("custom.json", LOTTIE, "application/json")},
    )
    assert replaced.status_code == 200, replaced.text
    assert _slot(replaced.json(), "blue")["ready"] is True

    huge = b'{"layers":[]}' + b" " * (MAX_BUBBLE_BYTES + 1)
    oversized = client.post(
        f"/api/symbol-groups/{group['id']}/bubbles/blue",
        headers=dashboard_headers,
        files={"file": ("big.json", huge, "application/json")},
    )
    assert oversized.status_code == 400


def test_theme_reuses_a_group_or_owns_a_bubble(client, dashboard_headers, monkeypatch, tmp_path):
    _patch_dirs(monkeypatch, tmp_path)
    suffix = uuid.uuid4().hex[:8]
    group_id = f"bubbles_{suffix}"
    theme_id = f"bubbletheme_{suffix}"
    created_group = client.post(
        "/api/symbol-groups",
        headers=dashboard_headers,
        json={"id": group_id, "label": f"Bubbles {suffix}"},
    )
    assert created_group.status_code == 200, created_group.text

    created_theme = client.post(
        "/api/themes",
        headers=dashboard_headers,
        json={"id": theme_id, "label": f"Bubble theme {suffix}"},
    )
    assert created_theme.status_code == 200, created_theme.text

    try:
        reused = client.put(
            f"/api/themes/{theme_id}",
            headers=dashboard_headers,
            json={"bubble_mode": "reuse", "bubble_group_id": group_id},
        )
        assert reused.status_code == 200, reused.text
        body = reused.json()
        assert body["bubble_mode"] == "reuse"
        assert body["bubble_group_id"] == group_id
        assert f"/lotties/{group_id}/bubbles/" in _slot(body, "blue")["src"]

        owned = client.post(
            f"/api/themes/{theme_id}/bubbles/pink",
            headers=dashboard_headers,
            files={"file": ("pink.json", LOTTIE, "application/json")},
        )
        assert owned.status_code == 200, owned.text
        owned_body = owned.json()
        assert owned_body["bubble_mode"] == "own"
        assert f"/themes/{theme_id}/bubbles/" in _slot(owned_body, "pink")["src"]
        assert f"/lotties/{group_id}/bubbles/" in _slot(owned_body, "blue")["src"]
    finally:
        client.delete(f"/api/themes/{theme_id}", headers=dashboard_headers)
        client.delete(f"/api/symbol-groups/{group_id}", headers=dashboard_headers)


def test_theme_list_looks_up_the_live_pack_once(client, monkeypatch, tmp_path):
    _patch_dirs(monkeypatch, tmp_path)
    calls = {"n": 0}

    def wrapped(db, now=None):
        calls["n"] += 1
        return running_symbol_group_id(db, now)

    monkeypatch.setattr("backend.themes_store.running_symbol_group_id", wrapped)
    listed = client.get("/api/themes")
    assert listed.status_code == 200, listed.text
    themes = listed.json()["themes"]
    assert themes
    needs_live = any(not theme.get("bubble_group_id") for theme in themes)
    assert calls["n"] == (1 if needs_live else 0)
    assert all(theme["bubbles"] for theme in themes)
