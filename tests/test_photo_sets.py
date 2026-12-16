from __future__ import annotations

import json
import uuid
from collections.abc import Generator
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy.orm import Session

from backend.db.models import Creator, MotionCard, PhotoScratchCard, PhotoSet, Theme
from backend.cards import (
    _photo_scratch_dir,
    list_photo_scratch_slots,
    photo_scratch_slot_mesh_url,
)
from backend.photo_scratch_store import (
    delete_photo_set,
    ensure_photo_set,
    get_photo_set,
    list_photo_sets,
    migrate_motion_card_workshops,
    require_or_ensure_photo_set,
)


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


def test_delete_photo_set_keeps_files_on_rollback(db_session, tmp_path):
    model_id, theme_id = _model_and_theme(db_session)
    set_id = f"{model_id}_rollback"
    root = tmp_path.resolve()
    db_session.add(
        PhotoSet(id=set_id, label="Rollback", model_id=model_id, theme_id=theme_id)
    )
    # Releases the fixture savepoint only; the rollback below then undoes just the delete.
    db_session.commit()
    workshop = root / "public" / "photo-scratch" / set_id
    workshop.mkdir(parents=True)
    (workshop / "marker.txt").write_text("keep")

    delete_photo_set(db_session, root, set_id)
    assert not workshop.is_dir()
    parked = next(workshop.parent.glob(f".{set_id}.*"))
    assert (parked / "marker.txt").read_text() == "keep"

    db_session.rollback()
    assert workshop.is_dir()
    assert (workshop / "marker.txt").read_text() == "keep"
    assert db_session.get(PhotoSet, set_id) is not None


def test_migration_skips_url_rewrite_when_workshop_not_moved(db_session, tmp_path):
    model_id, theme_id = _model_and_theme(db_session)
    root = tmp_path.resolve()
    set_id = f"{model_id}_conflict"
    db_session.add(MotionCard(id=set_id, label="Conflict", model_id=model_id, theme_id=theme_id))
    db_session.add(PhotoSet(id=set_id, label="Conflict", model_id=model_id, theme_id=theme_id))
    db_session.flush()
    legacy = root / "public" / "cards" / set_id / "photo-scratch"
    legacy.mkdir(parents=True)
    other = root / "public" / "photo-scratch" / set_id
    other.mkdir(parents=True)
    legacy_url = f"/cards/{set_id}/photo-scratch/slot_01/bg.jpg"
    db_session.add(
        PhotoScratchCard(
            id=f"{set_id}_slot_01",
            set_id=set_id,
            slot_id="slot_01",
            label="Photo",
            model_id=model_id,
            theme_id=theme_id,
            background=legacy_url,
            bikini="/b.jpg",
            clothes="/c.jpg",
            mesh="/m.json",
        )
    )
    db_session.flush()

    assert migrate_motion_card_workshops(db_session, root) == 0
    row = db_session.get(PhotoScratchCard, f"{set_id}_slot_01")
    assert row.background == legacy_url
    assert legacy.is_dir()


def test_ensure_photo_set_does_not_hide_legacy_workshop(db_session, tmp_path):
    model_id, theme_id = _model_and_theme(db_session)
    root = tmp_path.resolve()
    set_id = f"{model_id}_legacy"
    legacy = root / "public" / "cards" / set_id / "photo-scratch"
    (legacy / "slot_01").mkdir(parents=True)
    (legacy / "index.json").write_text(json.dumps([{"id": "slot_01", "background": "/bg.jpg"}]))

    ensure_photo_set(db_session, root, set_id, label="Legacy", model_id=model_id, theme_id=theme_id)
    sets_dir = root / "public" / "photo-scratch"
    assert _photo_scratch_dir(sets_dir, set_id) == legacy
    slots = list_photo_scratch_slots(sets_dir, set_id)
    assert slots[0].background


def test_deleted_photo_set_can_be_recreated_explicitly(
    sets_client, db_session, root, dashboard_headers
):
    model_id, theme_id = _model_and_theme(db_session)
    set_id = f"{model_id}_reborn"
    db_session.add(
        PhotoSet(id=set_id, label="Old", model_id=model_id, theme_id=theme_id)
    )
    db_session.flush()
    delete_photo_set(db_session, root, set_id)
    db_session.commit()

    created = sets_client.post(
        "/api/photo-sets",
        json={"model_id": model_id, "theme_id": theme_id, "id": set_id},
        headers=dashboard_headers,
    )
    assert created.status_code == 200, created.text
    detail = sets_client.get(f"/api/photo-sets/{set_id}")
    assert detail.status_code == 200, detail.text


def test_deleted_photo_set_is_not_recreated(db_session, tmp_path):
    model_id, theme_id = _model_and_theme(db_session)
    root = tmp_path.resolve()
    set_id = f"{model_id}_gone"
    db_session.add(MotionCard(id=set_id, label="Card", model_id=model_id, theme_id=theme_id))
    db_session.add(
        PhotoSet(id=set_id, label="Photos", model_id=model_id, theme_id=theme_id)
    )
    db_session.flush()
    workshop = root / "public" / "photo-scratch" / set_id
    workshop.mkdir(parents=True)

    delete_photo_set(db_session, root, set_id)
    db_session.commit()

    from fastapi import HTTPException

    with pytest.raises(HTTPException) as exc:
        require_or_ensure_photo_set(db_session, root, set_id)
    assert exc.value.status_code == 404


def test_legacy_workshop_urls_use_card_path(db_session, tmp_path):
    model_id, theme_id = _model_and_theme(db_session)
    root = tmp_path.resolve()
    set_id = f"{model_id}_urls"
    sets_dir = root / "public" / "photo-scratch"
    legacy = root / "public" / "cards" / set_id / "photo-scratch"
    slot_dir = legacy / "slot_01"
    slot_dir.mkdir(parents=True)
    (slot_dir / "mesh.json").write_text("{}")
    (legacy / "index.json").write_text("[]")

    url = photo_scratch_slot_mesh_url(sets_dir, set_id, "slot_01")
    assert f"/cards/{set_id}/photo-scratch/" in url


def test_migration_index_rewrite_is_per_set(db_session, tmp_path):
    model_id, theme_id = _model_and_theme(db_session)
    root = tmp_path.resolve()
    moved_id = f"{model_id}_moved"
    stuck_id = f"{model_id}_stuck"
    db_session.add(MotionCard(id=moved_id, label="Moved", model_id=model_id, theme_id=theme_id))
    db_session.add(MotionCard(id=stuck_id, label="Stuck", model_id=model_id, theme_id=theme_id))
    db_session.flush()
    moved_legacy = root / "public" / "cards" / moved_id / "photo-scratch"
    stuck_legacy = root / "public" / "cards" / stuck_id / "photo-scratch"
    moved_legacy.mkdir(parents=True)
    stuck_legacy.mkdir(parents=True)
    (root / "public" / "photo-scratch" / stuck_id).mkdir(parents=True)
    catalog = root / "public" / "photo-scratch" / "index.json"
    moved_url = f"/cards/{moved_id}/photo-scratch/slot_01/bg.jpg"
    stuck_url = f"/cards/{stuck_id}/photo-scratch/slot_01/bg.jpg"
    catalog.write_text(
        json.dumps(
            {
                "cards": [
                    {"id": f"{moved_id}_slot_01", "background": moved_url},
                    {"id": f"{stuck_id}_slot_01", "background": stuck_url},
                ]
            }
        )
    )

    migrate_motion_card_workshops(db_session, root)

    catalog_data = json.loads(catalog.read_text())
    entries = (
        catalog_data["cards"] if isinstance(catalog_data, dict) else catalog_data
    )
    by_id = {entry["id"]: entry["background"] for entry in entries}
    assert by_id[f"{moved_id}_slot_01"] == f"/photo-scratch/{moved_id}/slot_01/bg.jpg"
    assert by_id[f"{stuck_id}_slot_01"] == stuck_url


def test_photo_set_published_count_is_published_only(db_session, tmp_path):
    model_id, theme_id = _model_and_theme(db_session)
    set_id = f"{model_id}_counts"
    root = tmp_path.resolve()
    db_session.add(PhotoSet(id=set_id, label="Counts", model_id=model_id, theme_id=theme_id))
    db_session.flush()
    for slot, status in (("slot_01", "published"), ("slot_02", "unpublished")):
        db_session.add(
            PhotoScratchCard(
                id=f"{set_id}_{slot}",
                set_id=set_id,
                slot_id=slot,
                label="Photo",
                model_id=model_id,
                theme_id=theme_id,
                background="/bg.png",
                bikini="/bikini.png",
                clothes="/clothes.png",
                mesh="/mesh.json",
                status=status,
            )
        )
    db_session.flush()

    info = get_photo_set(db_session, root, set_id)
    assert info.published == 1
    listed = next(entry for entry in list_photo_sets(db_session, root, model_id) if entry.id == set_id)
    assert listed.published == 1
