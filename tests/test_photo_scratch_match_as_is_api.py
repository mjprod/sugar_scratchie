from collections.abc import Generator

import pytest
from fastapi.testclient import TestClient
from sqlalchemy.orm import Session

from backend.photo_scratch_store import ensure_photo_set


@pytest.fixture
def client(db_session: Session, tmp_path, monkeypatch) -> Generator[TestClient, None, None]:
    from backend.app import app
    from backend.db.engine import get_session
    import backend.app as app_module

    def _session() -> Generator[Session, None, None]:
        yield db_session

    app.dependency_overrides[get_session] = _session
    try:
        with TestClient(app) as test_client:
            # Point at a temp workspace only after startup, which bootstraps real media.
            root = tmp_path.resolve()
            monkeypatch.setattr(app_module, "ROOT", root)
            monkeypatch.setattr(
                app_module, "PHOTO_SETS_DIR", root / "public" / "photo-scratch"
            )
            ensure_photo_set(
                db_session, root, "demo_set", label="Demo", model_id=None, theme_id=None
            )
            yield test_client
    finally:
        app.dependency_overrides.pop(get_session, None)


def test_match_as_is_rejects_combined_relock(client, dashboard_headers):
    resp = client.post(
        "/api/photo-sets/demo_set/slot_01/match",
        params={"as_is": True, "relock": True},
        headers=dashboard_headers,
    )
    assert resp.status_code == 400
    assert "as_is cannot be combined" in resp.json()["detail"]


def test_match_as_is_rejects_combined_nudge(client, dashboard_headers):
    resp = client.post(
        "/api/photo-sets/demo_set/slot_01/match",
        params={"as_is": True, "scale": 1.1},
        headers=dashboard_headers,
    )
    assert resp.status_code == 400
    assert "as_is cannot be combined" in resp.json()["detail"]