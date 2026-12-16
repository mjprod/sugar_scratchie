from __future__ import annotations

import json
import uuid
from collections.abc import Generator
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy.orm import Session

from backend.db.models import Creator, MotionCard, PhotoScratchCard, PhotoSet, Theme
from backend.photo_scratch_store import migrate_motion_card_workshops


@pytest.fixture
def sets_client(db_session: Session) -> Generator[TestClient, None, None]:
    """Client whose request sessions share the rolled-back `db_session` transaction."""
    from backend.app import app
    from backend.db.engine import get_session

    def _session() -> Generator[Session, None, None]:
        yield db_session

    app.dependency_overrides[get_session] = _session
    try:
        with TestClient(app) as test_client:
            yield test_client
    finally:
        app.dependency_overrides.pop(get_session, None)


@pytest.fixture
def root(sets_client: TestClient, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """Points the running app at a temp workspace (after startup, which reads real media)."""
    import backend.app as app_module

    root = tmp_path.resolve()
    monkeypatch.setattr(app_module, "ROOT", root)
    monkeypatch.setattr(app_module, "PHOTO_SETS_DIR", root / "public" / "photo-scratch")
    return root


def _model_and_theme(db: Session) -> tuple[str, str]:
    suffix = uuid.uuid4().hex[:8]
    model_id = f"ps_{suffix}"
    theme_id = f"pstheme_{suffix}"
    db.add(Creator(id=model_id, label=f"Photo sets {suffix}"))
    db.add(Theme(id=theme_id, label=f"Nurse {suffix}"))
    db.flush()
    return model_id, theme_id


def test_photo_set_crud(sets_client, db_session, root, dashboard_headers):
    model_id, theme_id = _model_and_theme(db_session)
    body = {"model_id": model_id, "theme_id": theme_id}

    assert sets_client.post("/api/photo-sets", json=body).status_code == 401

    first = sets_client.post("/api/photo-sets", json=body, headers=dashboard_headers)
    assert first.status_code == 200, first.text
    created = first.json()
    assert created["id"] == f"{model_id}_{theme_id}"
    assert created["model_id"] == model_id
    assert created["theme_id"] == theme_id
    assert created["label"].endswith("photos")
    assert (root / "public" / "photo-scratch" / created["id"]).is_dir()

    second = sets_client.post("/api/photo-sets", json=body, headers=dashboard_headers)
    assert second.status_code == 200, second.text
    assert second.json()["id"] == f"{model_id}_{theme_id}_2"

    listed = sets_client.get(f"/api/photo-sets?model={model_id}").json()["sets"]
    assert [entry["id"] for entry in listed] == [created["id"], second.json()["id"]]

    renamed = sets_client.patch(
        f"/api/photo-sets/{created['id']}", json={"label": "Ward shoot"}, headers=dashboard_headers
    )
    assert renamed.status_code == 200, renamed.text
    assert renamed.json()["label"] == "Ward shoot"

    detail = sets_client.get(f"/api/photo-sets/{created['id']}").json()
    assert detail["set"]["label"] == "Ward shoot"
    assert len(detail["slots"]) == 10

    removed = sets_client.delete(f"/api/photo-sets/{created['id']}", headers=dashboard_headers)
    assert removed.status_code == 200, removed.text
    assert db_session.get(PhotoSet, created["id"]) is None
    assert not (root / "public" / "photo-scratch" / created["id"]).exists()
    assert sets_client.get(f"/api/photo-sets/{created['id']}").status_code == 404


def test_photo_set_needs_a_known_model(sets_client, dashboard_headers):
    response = sets_client.post(
        "/api/photo-sets", json={"model_id": "no_such_model"}, headers=dashboard_headers
    )
    assert response.status_code in (400, 404), response.text


def test_photos_outlive_a_motion_card_with_the_same_id(db_session):
    model_id, theme_id = _model_and_theme(db_session)
    shared_id = f"{model_id}_card"
    db_session.add(MotionCard(id=shared_id, label="Motion", model_id=model_id, theme_id=theme_id))
    db_session.add(PhotoSet(id=shared_id, label="Photos", model_id=model_id, theme_id=theme_id))
    db_session.flush()
    db_session.add(
        PhotoScratchCard(
            id=f"{shared_id}_slot_01",
            set_id=shared_id,
            slot_id="slot_01",
            label="Photo",
            model_id=model_id,
            theme_id=theme_id,
            background="/bg.png",
            bikini="/bikini.png",
            clothes="/clothes.png",
            mesh="/mesh.json",
        )
    )
    db_session.flush()

    db_session.delete(db_session.get(MotionCard, shared_id))
    db_session.flush()
    db_session.expire_all()

    assert db_session.get(PhotoSet, shared_id) is not None
    assert db_session.get(PhotoScratchCard, f"{shared_id}_slot_01") is not None


def test_startup_moves_motion_card_workshops_into_photo_sets(db_session, tmp_path):
    model_id, theme_id = _model_and_theme(db_session)
    root = tmp_path.resolve()
    card_id = f"{model_id}_gym"
    orphan_id = f"{model_id}_orphan"
    draft_id = f"{model_id}_draft"
    db_session.add(MotionCard(id=card_id, label="Gym", model_id=model_id, theme_id=theme_id))
    db_session.flush()

    legacy = root / "public" / "cards" / card_id / "photo-scratch"
    (legacy / "slot_01").mkdir(parents=True)
    (legacy / "index.json").write_text(
        json.dumps([{"id": "slot_01", "background": f"/cards/{card_id}/photo-scratch/slot_01/bg.jpg"}])
    )
    draft_legacy = root / "public" / "cards" / draft_id / "photo-scratch"
    draft_legacy.mkdir(parents=True)
    work = root / ".tmp" / "video-flow" / draft_id
    work.mkdir(parents=True)
    (work / "draft.json").write_text(
        json.dumps({"model_id": model_id, "card_label": "Draft shoot", "theme": f"Nurse {theme_id[8:]}"})
    )
    # Moved by an earlier run whose DB transaction failed.
    (root / "public" / "photo-scratch" / orphan_id).mkdir(parents=True)

    assert migrate_motion_card_workshops(db_session, root) == 2

    moved = root / "public" / "photo-scratch" / card_id
    assert not legacy.exists()
    assert (moved / "slot_01").is_dir()
    index = json.loads((moved / "index.json").read_text())
    assert index[0]["background"] == f"/photo-scratch/{card_id}/slot_01/bg.jpg"

    gym = db_session.get(PhotoSet, card_id)
    assert (gym.label, gym.model_id, gym.theme_id) == ("Gym", model_id, theme_id)
    draft = db_session.get(PhotoSet, draft_id)
    assert (draft.label, draft.model_id, draft.theme_id) == ("Draft shoot", model_id, theme_id)
    assert db_session.get(PhotoSet, orphan_id) is not None

    assert migrate_motion_card_workshops(db_session, root) == 0
