from __future__ import annotations

import json
import uuid
from collections.abc import Generator
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy.orm import Session

from backend.cards import CARD_PRICE_MAX, optional_card_price
from backend.db.models import PhotoScratchCard, PhotoSet, Theme
from backend.photo_scratch_store import list_photo_scratch_cards, upsert_published


@pytest.fixture
def sets_dir(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    import backend.app as app_module

    path = tmp_path / "photo-scratch"
    monkeypatch.setattr(app_module, "PHOTO_SETS_DIR", path)
    return path


@pytest.fixture
def price_client(sets_dir: Path, db_session: Session) -> Generator[TestClient, None, None]:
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


def _new_set(db: Session) -> str:
    set_id = f"test_price_{uuid.uuid4().hex[:8]}"
    db.add(PhotoSet(id=set_id, label="Price test"))
    db.flush()
    return set_id


def _publish_slot(db: Session, card_id: str, slot_id: str, card_price: object) -> str:
    entry_id = f"{card_id}_{slot_id}"
    upsert_published(
        db,
        card_id,
        [
            {
                "id": entry_id,
                "label": "Price test slot",
                "background": "/bg.png",
                "bikini": "/bikini.png",
                "clothes": "/clothes.png",
                "mesh": "/mesh.json",
                "card_price": card_price,
            }
        ],
        slot_id=slot_id,
    )
    return entry_id


def _slot_index_entry(sets_dir: Path, card_id: str, slot_id: str) -> dict:
    index = json.loads((sets_dir / card_id / "index.json").read_text())
    return next(entry for entry in index if entry["id"] == slot_id)


def _price_url(card_id: str, slot_id: str) -> str:
    return f"/api/photo-sets/{card_id}/{slot_id}/price"


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        (0, 0),
        (25, 25),
        (CARD_PRICE_MAX, CARD_PRICE_MAX),
        (CARD_PRICE_MAX + 1, None),
        (-1, None),
        (True, None),
        ("12", None),
        (12.5, None),
        (None, None),
    ],
)
def test_optional_card_price(raw, expected):
    assert optional_card_price(raw) == expected


def test_publish_carries_price_to_catalog(db_session, tmp_path):
    card_id = _new_set(db_session)
    entry_id = _publish_slot(db_session, card_id, "slot_01", 25)

    cards = {card.id: card for card in list_photo_scratch_cards(db_session, tmp_path)}
    assert cards[entry_id].card_price == 25


def test_publish_inherits_the_set_theme_when_the_slot_has_none(db_session, tmp_path):
    suffix = uuid.uuid4().hex[:8]
    theme_id = f"inherit_{suffix}"
    card_id = f"test_theme_{suffix}"
    db_session.add(Theme(id=theme_id, label=f"Inherit {suffix}"))
    db_session.flush()
    db_session.add(PhotoSet(id=card_id, label="Theme set", theme_id=theme_id))
    db_session.flush()
    entry_id = _publish_slot(db_session, card_id, "slot_01", None)

    cards = {card.id: card for card in list_photo_scratch_cards(db_session, tmp_path)}
    assert cards[entry_id].theme_id == theme_id


def test_listed_slot_keeps_empty_theme_even_when_parent_has_one(db_session, tmp_path):
    """Catalog reads the photo's own theme_id; it does not join its photo set."""
    suffix = uuid.uuid4().hex[:8]
    theme_id = f"borrow_{suffix}"
    card_id = f"test_borrow_{suffix}"
    entry_id = f"{card_id}_slot_01"
    db_session.add(Theme(id=theme_id, label=f"Borrow {suffix}"))
    db_session.flush()
    db_session.add(PhotoSet(id=card_id, label="Borrow set", theme_id=theme_id))
    db_session.flush()
    db_session.add(
        PhotoScratchCard(
            id=entry_id,
            set_id=card_id,
            slot_id="slot_01",
            label="Borrowed slot",
            background="/bg.png",
            bikini="/bikini.png",
            clothes="/clothes.png",
            mesh="/mesh.json",
        )
    )
    db_session.flush()

    cards = {card.id: card for card in list_photo_scratch_cards(db_session, tmp_path)}
    assert cards[entry_id].theme_id is None


def test_publish_drops_invalid_price(db_session, tmp_path):
    card_id = _new_set(db_session)
    entry_id = _publish_slot(db_session, card_id, "slot_01", CARD_PRICE_MAX + 1)

    cards = {card.id: card for card in list_photo_scratch_cards(db_session, tmp_path)}
    assert cards[entry_id].card_price is None


def test_patch_price_updates_slot_and_published_row(
    price_client, db_session, sets_dir, dashboard_headers
):
    card_id = _new_set(db_session)
    entry_id = _publish_slot(db_session, card_id, "slot_01", 10)

    response = price_client.patch(
        _price_url(card_id, "slot_01"), json={"card_price": 40}, headers=dashboard_headers
    )
    assert response.status_code == 200, response.text
    assert response.json()["card_price"] == 40
    assert _slot_index_entry(sets_dir, card_id, "slot_01")["card_price"] == 40
    assert db_session.get(PhotoScratchCard, entry_id).card_price == 40


def test_patch_price_null_clears_slot_and_published_row(
    price_client, db_session, sets_dir, dashboard_headers
):
    card_id = _new_set(db_session)
    entry_id = _publish_slot(db_session, card_id, "slot_01", 10)
    url = _price_url(card_id, "slot_01")

    assert price_client.patch(url, json={"card_price": 40}, headers=dashboard_headers).status_code == 200
    response = price_client.patch(url, json={"card_price": None}, headers=dashboard_headers)
    assert response.status_code == 200, response.text
    assert response.json()["card_price"] is None
    assert "card_price" not in _slot_index_entry(sets_dir, card_id, "slot_01")
    assert db_session.get(PhotoScratchCard, entry_id).card_price is None


def test_patch_price_on_unpublished_slot_only_updates_index(
    price_client, db_session, sets_dir, dashboard_headers
):
    card_id = _new_set(db_session)

    response = price_client.patch(
        _price_url(card_id, "slot_02"), json={"card_price": 7}, headers=dashboard_headers
    )
    assert response.status_code == 200, response.text
    assert _slot_index_entry(sets_dir, card_id, "slot_02")["card_price"] == 7
    assert db_session.get(PhotoScratchCard, f"{card_id}_slot_02") is None


@pytest.mark.parametrize("bad_price", [-1, CARD_PRICE_MAX + 1, 12.5, "abc"])
def test_patch_price_rejects_invalid_values(
    price_client, db_session, sets_dir, dashboard_headers, bad_price
):
    card_id = _new_set(db_session)
    entry_id = _publish_slot(db_session, card_id, "slot_01", 10)

    response = price_client.patch(
        _price_url(card_id, "slot_01"), json={"card_price": bad_price}, headers=dashboard_headers
    )
    assert response.status_code == 422, response.text
    assert not (sets_dir / card_id / "index.json").exists()
    assert db_session.get(PhotoScratchCard, entry_id).card_price == 10


@pytest.mark.parametrize(
    ("card_id", "slot_id", "status"),
    [
        ("Bad-Id", "slot_01", 400),
        ("valid_card", "slot_1", 400),
        ("valid_card", "slot_99", 404),
        ("no_such_set", "slot_01", 404),
    ],
)
def test_patch_price_rejects_bad_ids(
    price_client, db_session, dashboard_headers, card_id, slot_id, status
):
    if card_id == "valid_card":
        db_session.merge(PhotoSet(id=card_id, label="Valid set"))
        db_session.flush()
    response = price_client.patch(
        _price_url(card_id, slot_id), json={"card_price": 5}, headers=dashboard_headers
    )
    assert response.status_code == status, response.text


def test_patch_price_requires_operator(price_client, db_session):
    card_id = _new_set(db_session)

    response = price_client.patch(_price_url(card_id, "slot_01"), json={"card_price": 5})
    assert response.status_code == 401
