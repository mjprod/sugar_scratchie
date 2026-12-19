from __future__ import annotations

import json
import uuid
import pytest

from backend.services import video_flow
from backend.services.video_flow import (
    STEP_DEPS,
    STEP_ORDER,
    WORK_DIR,
    work_dir,
    write_state,
)


@pytest.fixture
def card_id() -> str:
    return f"delivery_mesh_{uuid.uuid4().hex[:8]}"


def test_pipeline_tracks_delivery_clip_once():
    assert STEP_ORDER.index("compress") < STEP_ORDER.index("mesh")
    assert STEP_ORDER.index("mesh") < STEP_ORDER.index("symbols")
    assert STEP_DEPS["compress"] == ["card"]
    assert STEP_DEPS["mesh"] == ["compress"]
    assert STEP_DEPS["symbols"] == ["mesh"]
    assert STEP_ORDER[-1] == "symbols"


def test_force_compress_clears_downstream_mesh(card_id, monkeypatch):
    work = work_dir(card_id)
    write_state(
        work,
        {
            "approved": [
                "picture",
                "background",
                "dress",
                "boomerang",
                "card",
                "compress",
                "mesh",
                "symbols",
            ]
        },
    )
    video_flow.reject_flow_step(card_id, "compress")
    approved = video_flow.read_state(work)["approved"]
    assert "compress" not in approved
    assert "mesh" not in approved
    assert "symbols" not in approved
    assert "card" in approved


def _import_fixture(card_id, monkeypatch, *, tracked_seconds):
    work = work_dir(card_id)
    mesh_dir = work / "fixture-mesh"
    mesh_dir.mkdir(parents=True)
    mesh = mesh_dir / f"{card_id}.json"
    mesh.write_text(
        json.dumps(
            {
                "durationSeconds": tracked_seconds,
                "symbolPoints": [{"u": i / 11, "v": 0.4} for i in range(12)],
            }
        )
    )
    clip = work / "clip.mp4"
    clip.write_bytes(b"clip")
    monkeypatch.setattr(video_flow, "MESH_DIR", mesh_dir)
    monkeypatch.setattr(video_flow, "ROOT", work)
    monkeypatch.setattr(video_flow, "CARDS_DIR", work / "fixture-cards")
    monkeypatch.setattr(video_flow, "output_video_ready", lambda path: True)
    monkeypatch.setattr(video_flow, "probe_video", lambda path: {"duration": 5.0})
    monkeypatch.setattr(video_flow, "_publish_card", lambda **kwargs: None)
    video_flow.import_manual_clips(
        card_id=card_id, card_label="T", background=clip, foreground=clip
    )
    return work, mesh


def test_manual_import_keeps_mesh_tracked_on_same_clip(card_id, monkeypatch):
    work, mesh = _import_fixture(card_id, monkeypatch, tracked_seconds=5.0)
    approved = video_flow.read_state(work)["approved"]
    assert {"compress", "mesh", "symbols"} <= set(approved)
    assert mesh.exists()


def test_manual_import_drops_mesh_from_other_clip(card_id, monkeypatch):
    work, mesh = _import_fixture(card_id, monkeypatch, tracked_seconds=9.0)
    approved = video_flow.read_state(work)["approved"]
    assert "mesh" not in approved and "symbols" not in approved
    assert not mesh.exists()
