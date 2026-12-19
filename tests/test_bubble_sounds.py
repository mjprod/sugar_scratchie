"""Bubble tap sounds: the shipped scale, wrong-tap ouches, pop moans, and replacing a slot."""

from __future__ import annotations

import backend.app as app_module
from backend.bubble_sounds import MAX_BUBBLE_SOUND_BYTES

MP3 = b"ID3\x03\x00\x00\x00\x00\x00\x00" + b"\x00" * 64


def _by_slot(payload: dict) -> dict[str, dict]:
    return {entry["slot"]: entry for entry in payload["sounds"]}


def test_shipped_sounds_cover_the_scale_ouches_and_moans(client):
    response = client.get("/api/bubble-sounds")
    assert response.status_code == 200, response.text
    sounds = _by_slot(response.json())

    scale = [sounds[f"tone_{step:02d}"] for step in range(1, 13)]
    assert all(entry["ready"] and entry["group"] == "scale" for entry in scale)
    assert [entry["step"] for entry in scale] == list(range(1, 13))

    assert sounds["fail_1"]["ready"] and sounds["fail_2"]["ready"]
    assert sounds["fail_1"]["group"] == "wrong"

    moans = [entry for entry in sounds.values() if entry["group"] == "moan"]
    assert {entry["step"] for entry in moans} == {4, 6, 8}
    assert len([entry for entry in moans if entry["step"] == 4]) == 3
    assert len([entry for entry in moans if entry["step"] == 6]) == 5
    assert len([entry for entry in moans if entry["step"] == 8]) == 5
    assert all(entry["ready"] and entry["src"].startswith("/sounds/bubble-taps/") for entry in moans)

    combos = sorted(
        (entry for entry in sounds.values() if entry["group"] == "combo"),
        key=lambda entry: entry["step"],
    )
    assert [entry["slot"] for entry in combos] == ["combo", "combo_nice", "combo_ultra"]
    assert [entry["step"] for entry in combos] == [2, 3, 4]
    assert all(entry["ready"] and entry["src"].startswith("/sounds/bubble-taps/combos/") for entry in combos)


def test_replace_sound_validates_and_writes(client, dashboard_headers, monkeypatch, tmp_path):
    monkeypatch.setattr(app_module, "PUBLIC", tmp_path)

    unknown = client.post(
        "/api/bubble-sounds/nope",
        headers=dashboard_headers,
        files={"file": ("x.mp3", MP3, "audio/mpeg")},
    )
    assert unknown.status_code == 400

    wrong_type = client.post(
        "/api/bubble-sounds/tone_01",
        headers=dashboard_headers,
        files={"file": ("x.wav", MP3, "audio/wav")},
    )
    assert wrong_type.status_code == 400

    not_audio = client.post(
        "/api/bubble-sounds/tone_01",
        headers=dashboard_headers,
        files={"file": ("x.mp3", b"hello world", "audio/mpeg")},
    )
    assert not_audio.status_code == 400

    huge = client.post(
        "/api/bubble-sounds/tone_01",
        headers=dashboard_headers,
        files={"file": ("x.mp3", MP3 + b"\x00" * MAX_BUBBLE_SOUND_BYTES, "audio/mpeg")},
    )
    assert huge.status_code == 400

    missing_before = _by_slot(client.get("/api/bubble-sounds").json())["tone_01"]
    assert missing_before["ready"] is False

    replaced = client.post(
        "/api/bubble-sounds/tone_01",
        headers=dashboard_headers,
        files={"file": ("custom.mp3", MP3, "audio/mpeg")},
    )
    assert replaced.status_code == 200, replaced.text
    assert _by_slot(replaced.json())["tone_01"]["ready"] is True
    assert (tmp_path / "sounds" / "bubble-taps" / "tones" / "01_c.mp3").read_bytes() == MP3


def test_replace_sound_requires_operator(client):
    response = client.post(
        "/api/bubble-sounds/tone_01",
        files={"file": ("x.mp3", MP3, "audio/mpeg")},
    )
    assert response.status_code == 401
