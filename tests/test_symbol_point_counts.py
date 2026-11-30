from __future__ import annotations

import json
from pathlib import Path

import pytest

from backend.cards import PHOTO_SYMBOL_POINT_COUNT as CARDS_PHOTO_COUNT
from backend.cards import _mesh_has_complete_symbols
from backend.services.mesh_symbols import (
    MOTION_SYMBOL_POINT_COUNT,
    PHOTO_SYMBOL_POINT_COUNT,
    symbol_points_complete,
    write_symbol_points,
)


def _points(count: int) -> list[dict[str, float]]:
    return [{"u": (i + 1) / (count + 1), "v": 0.5} for i in range(count)]


@pytest.fixture
def mesh(tmp_path: Path) -> Path:
    path = tmp_path / "mesh.json"
    path.write_text(json.dumps({"cols": 1, "rows": 1}), encoding="utf-8")
    return path


def test_counts():
    assert MOTION_SYMBOL_POINT_COUNT == 12
    assert PHOTO_SYMBOL_POINT_COUNT == 16
    assert CARDS_PHOTO_COUNT == PHOTO_SYMBOL_POINT_COUNT


def test_motion_default_accepts_12_and_rejects_16(mesh: Path):
    with pytest.raises(ValueError):
        write_symbol_points(mesh, _points(16))
    write_symbol_points(mesh, _points(12))
    assert symbol_points_complete(mesh)
    assert not _mesh_has_complete_symbols(mesh)


def test_photo_accepts_16_and_rejects_12(mesh: Path):
    with pytest.raises(ValueError):
        write_symbol_points(mesh, _points(12), PHOTO_SYMBOL_POINT_COUNT)
    write_symbol_points(mesh, _points(16), PHOTO_SYMBOL_POINT_COUNT)
    assert symbol_points_complete(mesh, PHOTO_SYMBOL_POINT_COUNT)
    assert _mesh_has_complete_symbols(mesh)
    assert not symbol_points_complete(mesh)


def test_symbols_catalog_has_sixteen_slots(client):
    response = client.get("/api/symbols")
    assert response.status_code == 200, response.text
    ids = [symbol["id"] for symbol in response.json()["symbols"]]
    assert ids == [f"{n:02d}" for n in range(1, 17)]
