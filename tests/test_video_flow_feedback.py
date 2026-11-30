from __future__ import annotations

import json
from pathlib import Path

import pytest

CARD_ID = "test_feedback"
URL = f"/api/video-flow/{CARD_ID}/feedback"


@pytest.fixture
def work(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    import backend.services.video_flow as video_flow

    root = tmp_path.resolve() / ".tmp" / "video-flow"
    monkeypatch.setattr(video_flow, "WORK_DIR", root)
    return root / CARD_ID


def test_feedback_is_appended_to_the_flow_work_folder(client, work, dashboard_headers):
    for message in ("  too blurry ", "mesh slips on the arm"):
        response = client.post(URL, json={"message": message}, headers=dashboard_headers)
        assert response.status_code == 200

    lines = (work / "feedback.jsonl").read_text(encoding="utf-8").splitlines()
    assert [json.loads(line)["message"] for line in lines] == ["too blurry", "mesh slips on the arm"]


def test_blank_feedback_is_rejected(client, work, dashboard_headers):
    response = client.post(URL, json={"message": "   "}, headers=dashboard_headers)
    assert response.status_code == 400
    assert not (work / "feedback.jsonl").exists()
