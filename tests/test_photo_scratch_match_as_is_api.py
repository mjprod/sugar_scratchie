import pytest
from fastapi.testclient import TestClient

from backend import app as app_module


@pytest.fixture
def client(tmp_path, monkeypatch):
    root = tmp_path
    sets_dir = root / "public" / "photo-scratch"
    sets_dir.mkdir(parents=True)
    (sets_dir / "demo_set").mkdir()
    (sets_dir / "demo_set" / "index.json").write_text("[]")
    monkeypatch.setattr(app_module, "ROOT", root)
    monkeypatch.setattr(app_module, "PHOTO_SETS_DIR", sets_dir)
    return TestClient(app_module.app)


def test_match_as_is_rejects_combined_relock(client):
    resp = client.post(
        "/api/photo-sets/demo_set/slot_01/match",
        params={"as_is": True, "relock": True},
    )
    assert resp.status_code == 400
    assert "as_is cannot be combined" in resp.json()["detail"]


def test_match_as_is_rejects_combined_nudge(client):
    resp = client.post(
        "/api/photo-sets/demo_set/slot_01/match",
        params={"as_is": True, "scale": 1.1},
    )
    assert resp.status_code == 400
    assert "as_is cannot be combined" in resp.json()["detail"]