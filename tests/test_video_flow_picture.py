from __future__ import annotations

import os
import shutil
import uuid
from collections.abc import Generator
from pathlib import Path

import pytest

from backend.services.grok import INFLUENCER_POSITION, resolve_scenery_prompt, scenery_edit_prompt
from backend.services.video_flow import (
    picture_take_prompts,
    with_uploaded_image_tokens,
    WORK_DIR,
    approve_flow_step,
    first_ready_picture_choice,
    matching_picture_choice,
    flow_state,
    read_state,
    validate_step_enqueue,
    work_dir,
    write_state,
)


@pytest.fixture
def card_id() -> Generator[str, None, None]:
    value = f"test_picture_{uuid.uuid4().hex[:10]}"
    yield value
    shutil.rmtree(WORK_DIR / value, ignore_errors=True)


def test_uploaded_photos_are_named_in_the_prompt():
    stock = (
        "Replace the entire background behind the person with a beach. "
        "Keep bikini/outfit. Her scale stays identical. @image1 @image2"
    )
    both = with_uploaded_image_tokens(stock, has_main=True, has_bikini=True)
    assert "behind the person in @image1" in both
    assert "bikini in @image2" in both
    assert not both.endswith("@image2")
    assert "identical. @image1" not in both

    main = with_uploaded_image_tokens(
        "Replace the entire background behind the person with a beach.",
        has_main=True,
        has_bikini=False,
    )
    assert "behind the person in @image1" in main
    assert "@image2" not in main

    custom = with_uploaded_image_tokens("Keep her pose.", has_main=True, has_bikini=True)
    assert custom.startswith("@image1 @image2\n\nKeep her pose.")
    assert with_uploaded_image_tokens("Use @image1 only.", has_main=True, has_bikini=False) == (
        "Use @image1 only."
    )
    assert with_uploaded_image_tokens("No photos.", has_main=False, has_bikini=False) == "No photos."

    dress = with_uploaded_image_tokens(
        "Same woman, clothes only. Replace her entire bikini with a costume worn on this same woman.",
        has_main=True,
        has_bikini=True,
        has_picked=True,
    )
    assert "Same woman in @image1" in dress
    assert "entire bikini in @image2" in dress
    assert "this same woman in @image3" in dress
    assert "in @image1 in @image3" not in dress
    assert not dress.endswith("@image3")
    assert with_uploaded_image_tokens(dress, has_main=True, has_bikini=True, has_picked=True) == dress

    ghost = (
        "Same woman in @image1, clothes only. Replace her entire bikini in @image2 with a costume "
        "worn on this same woman in @image3 in @image1 in @image3 in @image1 in @image3."
    )
    cleaned = with_uploaded_image_tokens(
        ghost, has_main=True, has_bikini=True, has_picked=True
    )
    assert cleaned.count("@image1") == 1
    assert cleaned.count("@image3") == 1
    assert "this same woman in @image3" in cleaned
    assert " in @image1 in @image3" not in cleaned

    uniform = with_uploaded_image_tokens(
        "Replace her entire bikini with a Police costume worn on this same woman.",
        has_main=False,
        has_bikini=False,
        has_uniform=True,
    )
    assert "costume in @image4" in uniform
    assert not uniform.endswith("@image4")


def test_each_picture_take_keeps_its_own_prompt():
    prompts = picture_take_prompts(
        ["rooftop at night", "rainy alley", "sunlit pier"],
        "",
        "Firegirl",
    )
    assert [prompt.split("\n", 1)[0] for prompt in prompts] == [
        "rooftop at night",
        "rainy alley",
        "sunlit pier",
    ]
    assert all("BODY LIGHT" in prompt for prompt in prompts)


def test_variation_count_limits_how_many_prompts_are_sent():
    one = picture_take_prompts(["only this"], "", "Firegirl", count=1)
    two = picture_take_prompts(["day", "night"], "", "Firegirl", count=2)
    assert one[0].startswith("only this")
    assert [prompt.split("\n", 1)[0] for prompt in two] == ["day", "night"]
    assert "BODY LIGHT" in one[0]


def test_empty_picture_takes_use_theme_lighting():
    prompts = picture_take_prompts([], "", "Firegirl")
    assert "bright daylight in the background only" in prompts[0]
    assert "warm sunset color in the background only" in prompts[1]
    assert "soft overcast light in the background only" in prompts[2]
    assert "BODY LIGHT" in prompts[0]
    assert "Firegirl" in prompts[0]
    assert "golden-hour" not in prompts[1]


def test_overlap_prompt_replaces_the_picture_prompt():
    overlap = "Stack the two photos. Leave the framing alone."
    prompts = picture_take_prompts(
        ["Replace the background.\n\nINFLUENCER POSITION — required framing."],
        "shared scenery prompt",
        "Firegirl",
        count=2,
        overlap_prompt=overlap,
    )
    assert prompts == [overlap, overlap]
    assert "BODY LIGHT" not in prompts[0]
    assert "INFLUENCER POSITION" not in prompts[0]


def test_operator_picture_prompt_keeps_their_text_and_adds_lighting():
    from backend.services.grok import PICTURE_BODY_LIGHT

    custom = "Put her in a neon rooftop at night. Keep her pose."
    assert resolve_scenery_prompt("warm beach", "bright open daylight", custom) == (
        "Put her in a neon rooftop at night. Keep her pose. Lighting for this take: bright open daylight."
        f"\n\n{PICTURE_BODY_LIGHT}\n\n{INFLUENCER_POSITION}"
    )
    assert resolve_scenery_prompt("Firegirl") == scenery_edit_prompt("Firegirl")
    assert "INFLUENCER POSITION" in scenery_edit_prompt("Firegirl")
    assert "BODY LIGHT" in scenery_edit_prompt("Firegirl")


def test_saved_side_light_prompt_keeps_even_light_on_her_body():
    old = (
        "Replace the entire background behind the person with a vividly recognizable Egypt "
        "environment and matching lighting — a clear Egypt location/scene. "
        "Lighting for this take: golden-hour side light and warmer tones."
    )
    prompts = picture_take_prompts([old], "", "Egypt", count=1)
    assert "golden-hour" not in prompts[0]
    assert "matching lighting" not in prompts[0]
    assert "BODY LIGHT" in prompts[0]
    assert "warm sunset color in the background only" in prompts[0]


def test_picture_backfill_keeps_later_steps(card_id: str):
    work = work_dir(card_id)
    write_state(work, {"approved": ["background", "trim", "dress"]})
    assert read_state(work)["approved"] == ["picture", "background", "dress"]


def test_background_stays_locked_until_picture_is_approved(card_id: str):
    with pytest.raises(RuntimeError, match="Create picture"):
        validate_step_enqueue(card_id, "background", image="source.png")


def test_picture_choices_must_be_picked_before_video(card_id: str):
    work = work_dir(card_id)
    (work / "picture-1.png").write_bytes(b"one")
    (work / "picture-2.png").write_bytes(b"two")
    (work / "picture-3.png").write_bytes(b"three")

    state = flow_state(card_id)
    assert state["steps"]["picture"]["status"] == "review"
    assert state["steps"]["background"]["status"] == "locked"
    assert state["steps"]["picture"]["artifacts"] == [
        f".tmp/video-flow/{card_id}/picture-1.png",
        f".tmp/video-flow/{card_id}/picture-2.png",
        f".tmp/video-flow/{card_id}/picture-3.png",
    ]

    with pytest.raises(RuntimeError, match="Pick one of the pictures"):
        approve_flow_step(card_id, "picture")

    approved = approve_flow_step(card_id, "picture", picture_choice=2)
    assert (work / "picture.png").read_bytes() == b"two"
    assert approved["steps"]["picture"]["status"] == "approved"
    assert approved["picture_choice"] == 2
    assert approved["steps"]["picture"]["artifacts"] == [
        f".tmp/video-flow/{card_id}/picture-1.png",
        f".tmp/video-flow/{card_id}/picture-2.png",
        f".tmp/video-flow/{card_id}/picture-3.png",
    ]
    assert approved["steps"]["background"]["status"] == "ready"


def test_auto_approve_uses_the_first_picture_that_saved(card_id: str):
    work = work_dir(card_id)
    (work / "picture-2.png").write_bytes(b"two")
    (work / "picture-3.png").write_bytes(b"three")
    assert first_ready_picture_choice(work) == 2
    approve_flow_step(card_id, "picture", picture_choice=first_ready_picture_choice(work))
    assert (work / "picture.png").read_bytes() == b"two"


def test_switching_picture_keeps_every_take_and_unlocks_video(card_id: str):
    work = work_dir(card_id)
    (work / "picture-1.png").write_bytes(b"one")
    (work / "picture-2.png").write_bytes(b"two")
    (work / "picture-3.png").write_bytes(b"three")
    approve_flow_step(card_id, "picture", picture_choice=1)
    write_state(work, {"approved": ["picture", "background"]})
    (work / "background-raw.mp4").write_bytes(b"clip")

    switched = approve_flow_step(card_id, "picture", picture_choice=3)

    assert (work / "picture.png").read_bytes() == b"three"
    assert switched["picture_choice"] == 3
    assert "background" not in switched["approved"]
    assert switched["steps"]["picture"]["artifacts"] == [
        f".tmp/video-flow/{card_id}/picture-1.png",
        f".tmp/video-flow/{card_id}/picture-2.png",
        f".tmp/video-flow/{card_id}/picture-3.png",
    ]
    assert not (work / "background-raw.mp4").exists()


def test_switching_unmatched_picture_still_clears_video(card_id: str):
    work = work_dir(card_id)
    (work / "picture-1.png").write_bytes(b"one")
    (work / "picture-2.png").write_bytes(b"two")
    (work / "picture-3.png").write_bytes(b"three")
    winner = work / "picture.png"
    winner.write_bytes(b"legacy-winner")
    assert matching_picture_choice(work) is None
    write_state(work, {"approved": ["picture", "background"]})
    (work / "background-raw.mp4").write_bytes(b"clip")

    switched = approve_flow_step(card_id, "picture", picture_choice=2)

    assert winner.read_bytes() == b"two"
    assert switched["picture_choice"] == 2
    assert "background" not in switched["approved"]
    assert not (work / "background-raw.mp4").exists()


def test_reapproving_same_bytes_when_mtime_differs_keeps_video(card_id: str):
    work = work_dir(card_id)
    (work / "picture-1.png").write_bytes(b"one")
    (work / "picture-2.png").write_bytes(b"two")
    winner = work / "picture.png"
    winner.write_bytes(b"two")
    later = winner.stat().st_mtime + 30
    os.utime(winner, (later, later))
    assert matching_picture_choice(work) is None
    write_state(work, {"approved": ["picture", "background"]})
    (work / "background-raw.mp4").write_bytes(b"clip")

    again = approve_flow_step(card_id, "picture", picture_choice=2)

    assert "background" in again["approved"]
    assert (work / "background-raw.mp4").read_bytes() == b"clip"


def test_video_ready_check_is_false_when_ffprobe_is_missing(tmp_path, monkeypatch):
    from backend.services import grok

    clip = tmp_path / "background-raw.mp4"
    clip.write_bytes(b"clip")

    def missing_ffprobe(*_args, **_kwargs):
        raise FileNotFoundError(2, "No such file or directory", "ffprobe")

    monkeypatch.setattr(grok.subprocess, "run", missing_ffprobe)
    assert grok.output_video_ready(clip) is False


def test_picture_file_is_reviewed_before_video(card_id: str):
    work = work_dir(card_id)
    (work / "picture.png").write_bytes(b"png")

    state = flow_state(card_id)
    assert state["steps"]["picture"]["status"] == "review"
    assert state["steps"]["background"]["status"] == "locked"
    assert state["steps"]["picture"]["artifacts"] == [f".tmp/video-flow/{card_id}/picture.png"]

    approved = approve_flow_step(card_id, "picture")
    assert approved["steps"]["picture"]["status"] == "approved"
    assert approved["steps"]["background"]["status"] == "ready"


def test_scenery_edit_sends_the_new_face(monkeypatch, tmp_path):
    from backend.services import grok

    captured: dict = {}

    def fake_edit(**kwargs):
        captured.update(kwargs)
        return {}

    monkeypatch.setattr(grok, "api_key", lambda: "test")
    monkeypatch.setattr(grok, "_edit_image", fake_edit)
    monkeypatch.setattr(grok, "_save_image_response", lambda result, out: None)

    face = tmp_path / "face.jpg"
    face.write_bytes(b"face")
    grok.edit_image_scenery(
        image=tmp_path / "body.png",
        theme="Police",
        out=tmp_path / "out.png",
        prompt="Keep the same woman, face, identity, hair, skin tone, body, pose.",
        face_image=face,
    )

    assert captured["images"] == [tmp_path / "body.png", face]
    assert "face, identity, hair, skin tone" not in captured["prompt"]
    assert "<IMAGE_1> is her real face" in captured["prompt"]
    assert "not a lookalike" in captured["prompt"]
    assert "do not copy bangs" in captured["prompt"]
    assert "not the woman in <IMAGE_0>" in captured["prompt"]


def test_create_picture_face_locks_each_take_after_scenery(monkeypatch, tmp_path):
    """Setup face reference must hard-swap onto every take after the still is baked.

    A source photo is named @image1, so each take is a named-ref edit, not a
    scenery-only edit.
    """
    from PIL import Image

    import backend.services.video_flow as video_flow

    monkeypatch.setenv("XAI_API_KEY", "test-key")
    monkeypatch.delenv("WAVESPEED_API_KEY", raising=False)

    source = tmp_path / "source.png"
    face = tmp_path / "face.jpg"
    Image.new("RGB", (8, 8), (10, 20, 30)).save(source)
    Image.new("RGB", (8, 8), (200, 100, 50)).save(face)

    work = tmp_path / "work"
    work.mkdir()
    paths = {
        "picture": work / "picture.png",
        "styled_bikini": work / "styled-bikini.png",
        "styled_face": work / "styled-face.png",
        "styled_source": work / "styled-source.png",
    }
    scenery_calls: list[Path] = []
    post_scenery_swaps: list[Path] = []

    def fake_scenery(**kwargs):
        out = Path(kwargs["out"])
        Image.new("RGB", (8, 8), (40, 40, 40)).save(out)
        scenery_calls.append(out)
        return out

    def fake_lock(**kwargs):
        out = Path(kwargs["out"])
        Image.new("RGB", (8, 8), (255, 0, 0)).save(out)
        base = Path(kwargs["base_image"])
        if Path(base).name.startswith("picture-"):
            post_scenery_swaps.append(Path(base))
        return out

    monkeypatch.setattr(video_flow, "edit_photo_scratch_layer", fake_scenery)
    monkeypatch.setattr(
        video_flow,
        "edit_image_scenery",
        lambda **kwargs: (_ for _ in ()).throw(AssertionError("scenery edit should not run")),
    )
    monkeypatch.setattr(video_flow, "lock_setup_face", fake_lock)

    video_flow.build_picture_still(
        image=source,
        theme_text="Police",
        source_model="grok-imagine",
        ai_provider="xai",
        draft={"face_image": str(face)},
        paths=paths,
        picture_variation_count=2,
    )

    assert scenery_calls == [work / "picture-1.png"]
    assert post_scenery_swaps == [work / "picture-1.png"]
    assert Image.open(work / "picture-1.png").getpixel((0, 0)) == (255, 0, 0)


def test_create_picture_models_mode_uses_one_prompt_across_models(monkeypatch, tmp_path):
    from PIL import Image

    import backend.services.video_flow as video_flow

    monkeypatch.setenv("XAI_API_KEY", "test-key")
    monkeypatch.delenv("WAVESPEED_API_KEY", raising=False)

    source = tmp_path / "source.png"
    Image.new("RGB", (8, 8), (10, 20, 30)).save(source)
    work = tmp_path / "work"
    work.mkdir()
    paths = {
        "picture": work / "picture.png",
        "styled_bikini": work / "styled-bikini.png",
        "styled_face": work / "styled-face.png",
        "styled_source": work / "styled-source.png",
    }
    calls: list[tuple[str, str, str]] = []

    def fake_scenery(**kwargs):
        out = Path(kwargs["out"])
        Image.new("RGB", (8, 8), (40, 40, 40)).save(out)
        calls.append((str(kwargs["image_model"]), str(kwargs["provider"]), str(kwargs["prompt"])))
        return out

    monkeypatch.setattr(video_flow, "edit_photo_scratch_layer", fake_scenery)
    monkeypatch.setattr(
        video_flow,
        "edit_image_scenery",
        lambda **kwargs: (_ for _ in ()).throw(AssertionError("scenery edit should not run")),
    )
    monkeypatch.setattr(video_flow, "lock_setup_face", lambda **kwargs: Path(kwargs["out"]))

    shared = "Keep her planted in a Police station. BODY LIGHT — even front light."
    video_flow.build_picture_still(
        image=source,
        theme_text="Police",
        source_model="grok-imagine",
        ai_provider="xai",
        draft={
            "picture_compare_mode": "models",
            "picture_models": ["grok-imagine", "seedream-v5-lite"],
            "picture_prompts": [shared, "other unused", "other unused"],
        },
        paths=paths,
        picture_prompts=[shared, "other unused", "other unused"],
        picture_variation_count=2,
    )

    assert len(calls) == 1
    assert calls[0][0] == "grok-imagine"
    assert "other unused" not in calls[0][2]


def test_create_picture_uses_only_the_selected_source_model(monkeypatch, tmp_path):
    from PIL import Image

    import backend.services.video_flow as video_flow

    monkeypatch.setenv("XAI_API_KEY", "test-key")
    monkeypatch.delenv("WAVESPEED_API_KEY", raising=False)

    source = tmp_path / "source.png"
    Image.new("RGB", (8, 8), (10, 20, 30)).save(source)
    work = tmp_path / "work"
    work.mkdir()
    paths = {
        "picture": work / "picture.png",
        "styled_bikini": work / "styled-bikini.png",
        "styled_face": work / "styled-face.png",
        "styled_source": work / "styled-source.png",
    }
    calls: list[str] = []

    def fake_scenery(**kwargs):
        out = Path(kwargs["out"])
        Image.new("RGB", (8, 8), (40, 40, 40)).save(out)
        calls.append(str(kwargs["image_model"]))
        return out

    monkeypatch.setattr(video_flow, "edit_photo_scratch_layer", fake_scenery)
    monkeypatch.setattr(
        video_flow,
        "edit_image_scenery",
        lambda **kwargs: (_ for _ in ()).throw(AssertionError("scenery edit should not run")),
    )

    video_flow.build_picture_still(
        image=source,
        theme_text="Police",
        source_model="flux-3-image-klein",
        ai_provider="xai",
        draft={},
        paths=paths,
        picture_prompts=["Keep her in the station."],
        picture_variation_count=3,
    )

    assert calls == ["flux-3-image-klein"]
    assert not (work / "picture-2.png").exists()


def test_create_picture_at_image_sends_named_photos(monkeypatch, tmp_path):
    from PIL import Image

    import backend.services.video_flow as video_flow

    monkeypatch.setenv("XAI_API_KEY", "test-key")
    monkeypatch.delenv("WAVESPEED_API_KEY", raising=False)

    source = tmp_path / "source.png"
    bikini = tmp_path / "bikini.png"
    uniform = tmp_path / "uniform.png"
    for path, color in ((source, (1, 1, 1)), (bikini, (2, 2, 2)), (uniform, (3, 3, 3))):
        Image.new("RGB", (8, 8), color).save(path)
    work = tmp_path / "work"
    work.mkdir()
    paths = {
        "picture": work / "picture.png",
        "styled_bikini": work / "styled-bikini.png",
        "styled_face": work / "styled-face.png",
        "styled_source": work / "styled-source.png",
    }
    seen: list[tuple[str, list[Path]]] = []

    def fake_edit(**kwargs):
        out = Path(kwargs["out"])
        Image.new("RGB", (8, 8), (9, 9, 9)).save(out)
        if kwargs.get("images"):
            seen.append((str(kwargs["image_model"]), list(kwargs["images"])))
        return out

    monkeypatch.setattr(video_flow, "_caption_clothes_ref", lambda ref, cache: "red bikini")
    monkeypatch.setattr(video_flow, "edit_photo_scratch_layer", fake_edit)
    monkeypatch.setattr(
        video_flow,
        "edit_image_scenery",
        lambda **kwargs: (_ for _ in ()).throw(AssertionError("scenery edit should not run")),
    )

    picked = work / "picture.png"
    Image.new("RGB", (8, 8), (4, 4, 4)).save(picked)
    video_flow.build_picture_still(
        image=source,
        theme_text="Police",
        source_model="grok-imagine",
        ai_provider="xai",
        draft={"bikini_image": str(bikini), "dress_reference_image": str(uniform)},
        paths=paths,
        picture_prompts=["Dress @image1 in @image2. Keep the picked still @image3."],
        picture_variation_count=1,
    )

    prepared = paths["styled_source"]
    assert len(seen) == 1
    assert seen[0][0] == "grok-imagine"
    assert seen[0][1][0] == prepared
    assert seen[0][1][1] == bikini
    assert seen[0][1][2].name == "picked-picture.png"
    assert uniform not in seen[0][1]


def test_create_picture_skips_image3_until_a_picture_is_picked(monkeypatch, tmp_path):
    from PIL import Image

    import backend.services.video_flow as video_flow

    monkeypatch.setenv("XAI_API_KEY", "test-key")
    monkeypatch.delenv("WAVESPEED_API_KEY", raising=False)

    source = tmp_path / "source.png"
    bikini = tmp_path / "bikini.png"
    for path, color in ((source, (1, 1, 1)), (bikini, (2, 2, 2))):
        Image.new("RGB", (8, 8), color).save(path)
    work = tmp_path / "work"
    work.mkdir()
    paths = {
        "picture": work / "picture.png",
        "styled_bikini": work / "styled-bikini.png",
        "styled_face": work / "styled-face.png",
        "styled_source": work / "styled-source.png",
    }
    seen: list[tuple[str, str, list[Path]]] = []

    def fake_edit(**kwargs):
        out = Path(kwargs["out"])
        Image.new("RGB", (8, 8), (9, 9, 9)).save(out)
        if kwargs.get("images"):
            seen.append((str(kwargs["image_model"]), str(kwargs["prompt"]), list(kwargs["images"])))
        return out

    monkeypatch.setattr(video_flow, "_caption_clothes_ref", lambda ref, cache: "red bikini")
    monkeypatch.setattr(video_flow, "edit_photo_scratch_layer", fake_edit)
    monkeypatch.setattr(
        video_flow,
        "edit_image_scenery",
        lambda **kwargs: (_ for _ in ()).throw(AssertionError("scenery edit should not run")),
    )

    video_flow.build_picture_still(
        image=source,
        theme_text="Egypt",
        source_model="grok-imagine",
        ai_provider="xai",
        draft={"bikini_image": str(bikini), "dress_reference_image": ""},
        paths=paths,
        picture_prompts=["Keep her in Egypt. @image1 @image2 @image3"],
        picture_variation_count=1,
    )

    prepared = paths["styled_source"]
    assert len(seen) == 1
    assert "@image3" not in seen[0][1]
    assert "@image1" in seen[0][1] and "@image2" in seen[0][1]
    assert seen[0][2] == [prepared, bikini]


def test_overlap_prompt_is_sent_unchanged(monkeypatch, tmp_path):
    from PIL import Image

    import backend.services.video_flow as video_flow

    monkeypatch.setenv("XAI_API_KEY", "test-key")
    monkeypatch.delenv("WAVESPEED_API_KEY", raising=False)

    source = tmp_path / "source.png"
    bikini = tmp_path / "bikini.png"
    for path, color in ((source, (1, 1, 1)), (bikini, (2, 2, 2))):
        Image.new("RGB", (8, 8), color).save(path)
    work = tmp_path / "work"
    work.mkdir()
    paths = {
        "picture": work / "picture.png",
        "styled_bikini": work / "styled-bikini.png",
        "styled_face": work / "styled-face.png",
        "styled_source": work / "styled-source.png",
    }
    overlap = "Overlap only. Do not add framing or body light."
    seen: list[str] = []

    def fake_edit(**kwargs):
        out = Path(kwargs["out"])
        Image.new("RGB", (8, 8), (9, 9, 9)).save(out)
        prompt = str(kwargs.get("prompt") or "")
        if prompt == overlap:
            seen.append(prompt)
        return out

    monkeypatch.setattr(video_flow, "_caption_clothes_ref", lambda ref, cache: "red bikini")
    monkeypatch.setattr(video_flow, "edit_photo_scratch_layer", fake_edit)
    monkeypatch.setattr(
        video_flow,
        "edit_image_scenery",
        lambda **kwargs: (_ for _ in ()).throw(AssertionError("scenery edit should not run")),
    )

    video_flow.build_picture_still(
        image=source,
        theme_text="Police",
        source_model="grok-imagine",
        ai_provider="xai",
        draft={"bikini_image": str(bikini)},
        paths=paths,
        picture_prompts=["Replace the entire background.\n\nINFLUENCER POSITION — required framing."],
        overlap_prompt=overlap,
    )

    assert seen == [overlap]


def test_import_picture_requires_operator(client, card_id):
    response = client.post(
        f"/api/video-flow/{card_id}/import-picture",
        json={"image": "package.json"},
    )
    assert response.status_code == 401


def test_import_picture_rejects_paths_outside_project(client, dashboard_headers, card_id):
    response = client.post(
        f"/api/video-flow/{card_id}/import-picture",
        json={"image": "/etc/hosts"},
        headers=dashboard_headers,
    )
    assert response.status_code == 400


def test_import_picture_rejects_unreadable_file(client, dashboard_headers, card_id):
    work = work_dir(card_id)
    bad = work / "notes.png"
    bad.write_text("not an image", encoding="utf-8")
    response = client.post(
        f"/api/video-flow/{card_id}/import-picture",
        json={"image": str(bad)},
        headers=dashboard_headers,
    )
    assert response.status_code == 400, response.text
    assert "unreadable" in response.json()["detail"]


def test_import_picture_lands_in_review(client, dashboard_headers, card_id):
    from PIL import Image

    work = work_dir(card_id)
    src = work / "added.jpg"
    Image.new("RGB", (4, 6), (1, 2, 3)).save(src, format="JPEG")

    response = client.post(
        f"/api/video-flow/{card_id}/import-picture",
        json={"image": str(src)},
        headers=dashboard_headers,
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["steps"]["picture"]["status"] == "review"
    assert body["picture_uploaded"] is True
    assert body["approved"] == []
    assert body["picture_choice"] is None
    assert body["steps"]["picture"]["artifacts"] == [
        f".tmp/video-flow/{card_id}/picture-1.png"
    ]
    added = Image.open(work / "picture-1.png")
    assert added.format == "PNG"
    assert added.size == (4, 6)

    approve = client.post(
        f"/api/video-flow/{card_id}/approve",
        json={"step": "picture", "picture_choice": 1},
        headers=dashboard_headers,
    )
    assert approve.status_code == 200, approve.text
    approved = approve.json()
    assert approved["steps"]["picture"]["status"] == "approved"
    assert approved["picture_choice"] == 1
    assert approved["steps"]["background"]["status"] == "ready"
    assert (work / "picture.png").read_bytes() == (work / "picture-1.png").read_bytes()


def test_import_picture_applies_exif_orientation(client, dashboard_headers, card_id):
    from PIL import Image

    work = work_dir(card_id)
    src = work / "phone.jpg"
    photo = Image.new("RGB", (4, 6), (1, 2, 3))
    exif = photo.getexif()
    exif[274] = 6  # right side is the top — rotate 90° clockwise for display
    photo.save(src, format="JPEG", exif=exif)

    response = client.post(
        f"/api/video-flow/{card_id}/import-picture",
        json={"image": str(src)},
        headers=dashboard_headers,
    )
    assert response.status_code == 200, response.text
    added = Image.open(work / "picture-1.png")
    assert added.size == (6, 4)


def test_import_picture_replaces_set_and_resets_downstream(
    client, dashboard_headers, card_id
):
    from PIL import Image

    work = work_dir(card_id)
    (work / "picture-1.png").write_bytes(b"old-one")
    (work / "picture-2.png").write_bytes(b"old-two")
    (work / "picture.png").write_bytes(b"old-winner")
    (work / "background-raw.mp4").write_bytes(b"video")
    write_state(work, {"approved": ["picture", "background", "dress"]})
    src = work / "replacement.png"
    Image.new("RGB", (2, 2), (9, 8, 7)).save(src)

    response = client.post(
        f"/api/video-flow/{card_id}/import-picture",
        json={"image": str(src)},
        headers=dashboard_headers,
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["approved"] == []
    assert body["picture_uploaded"] is True
    assert body["steps"]["picture"]["status"] == "review"
    assert body["steps"]["background"]["status"] == "locked"
    assert body["steps"]["dress"]["status"] == "locked"
    assert not (work / "picture-2.png").exists()
    assert not (work / "picture.png").exists()
    assert not (work / "background-raw.mp4").exists()
    assert Image.open(work / "picture-1.png").getpixel((0, 0)) == (9, 8, 7)


def test_import_picture_does_not_reapprove_published_card(
    client, dashboard_headers, card_id, monkeypatch
):
    from PIL import Image

    import backend.services.video_flow as video_flow

    published = video_flow.CARDS_DIR / card_id
    published.mkdir(parents=True)
    (published / "background.mp4").write_bytes(b"bg")
    (published / "foreground.mp4").write_bytes(b"fg")
    monkeypatch.setattr(
        video_flow,
        "output_video_ready",
        lambda path: path.is_file() and path.stat().st_size > 0,
    )

    work = work_dir(card_id)
    (work / "picture.png").write_bytes(b"old-winner")
    (work / "picture-1.png").write_bytes(b"old-one")
    write_state(
        work,
        {"approved": ["picture", "background", "dress", "boomerang", "card"]},
    )
    src = work / "replacement.png"
    Image.new("RGB", (2, 2), (4, 5, 6)).save(src)

    try:
        response = client.post(
            f"/api/video-flow/{card_id}/import-picture",
            json={"image": str(src)},
            headers=dashboard_headers,
        )
        assert response.status_code == 200, response.text
        body = response.json()
        assert body["recovered_approvals"] is False
        assert body["approved"] == []
        assert body["picture_choice"] is None
        assert body["steps"]["picture"]["status"] == "review"
        assert body["steps"]["background"]["status"] == "locked"
        assert body["steps"]["card"]["status"] == "locked"
        assert not (work / "picture.png").exists()
        assert (work / "picture-1.png").is_file()

        again = client.get(
            f"/api/video-flow/{card_id}/state",
            headers=dashboard_headers,
        )
        assert again.status_code == 200, again.text
        refreshed = again.json()
        assert refreshed["approved"] == []
        assert refreshed["steps"]["picture"]["status"] == "review"
        assert refreshed["steps"]["background"]["status"] == "locked"
    finally:
        shutil.rmtree(published, ignore_errors=True)


def test_missing_state_still_recovers_published_card(card_id, monkeypatch):
    import backend.services.video_flow as video_flow

    published = video_flow.CARDS_DIR / card_id
    published.mkdir(parents=True)
    (published / "background.mp4").write_bytes(b"bg")
    (published / "foreground.mp4").write_bytes(b"fg")
    monkeypatch.setattr(
        video_flow,
        "output_video_ready",
        lambda path: path.is_file() and path.stat().st_size > 0,
    )

    work = work_dir(card_id)
    state_file = work / "state.json"
    if state_file.exists():
        state_file.unlink()

    try:
        state = video_flow.flow_state(card_id)
    finally:
        shutil.rmtree(published, ignore_errors=True)
    assert state["recovered_approvals"] is True
    assert state["approved"] == ["picture", "background", "dress", "boomerang", "card"]


@pytest.mark.parametrize("raw_image", ["", "/"])
def test_background_enqueue_checks_main_picture_when_image_is_blank(
    client, dashboard_headers, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, raw_image: str
):
    """A blank or "/" source must be the girl's main picture before staleness checks."""
    import time

    import backend.app as app_module
    import backend.services.video_flow as video_flow

    workspace = tmp_path.resolve()
    monkeypatch.setattr(app_module, "ROOT", workspace)
    monkeypatch.setattr(video_flow, "ROOT", workspace)
    monkeypatch.setattr(video_flow, "WORK_DIR", workspace / ".tmp" / "video-flow")

    model_id = "glauco_test"
    photo = workspace / "public" / "models" / model_id / "main-picture.webp"
    photo.parent.mkdir(parents=True)
    photo.write_bytes(b"newer-photo")
    card_id = "test_main_picture_stale"
    work = work_dir(card_id)
    picture = work / "picture.png"
    picture.write_bytes(b"older-still")
    earlier = time.time() - 120
    os.utime(picture, (earlier, earlier))
    write_state(work, {"approved": ["picture"]})

    def fail_enqueue(*_args, **_kwargs):
        raise AssertionError("background step queued without checking the main picture")

    monkeypatch.setattr(app_module, "enqueue", fail_enqueue)

    response = client.post(
        "/api/jobs/video-flow/step",
        headers=dashboard_headers,
        json={
            "image": raw_image,
            "background_motion_prompt": "motion",
            "dress_prompt": "dress",
            "card_id": card_id,
            "card_label": "Stale picture",
            "model_id": model_id,
            "step": "background",
        },
    )
    assert response.status_code == 400, response.text
    assert "Remake Create picture" in response.json()["detail"]


def test_preview_video_flow_stills_send_no_store(client, card_id: str) -> None:
    work = work_dir(card_id)
    (work / "picture-1.png").write_bytes(b"png")

    rel = f".tmp/video-flow/{card_id}/picture-1.png"
    response = client.get(f"/api/files/preview?path={rel}")
    assert response.status_code == 200, response.text
    assert response.headers.get("cache-control") == "no-store, max-age=0"


def test_preview_outside_video_flow_work_dir_is_not_forced_no_store(
    client, card_id: str
) -> None:
    from backend.app import ROOT

    sidecar = ROOT / ".tmp" / f"preview-cache-{card_id}.png"
    sidecar.parent.mkdir(parents=True, exist_ok=True)
    sidecar.write_bytes(b"png")
    try:
        rel = sidecar.relative_to(ROOT).as_posix()
        response = client.get(f"/api/files/preview?path={rel}")
        assert response.status_code == 200, response.text
        cache = (response.headers.get("cache-control") or "").lower()
        assert "no-store" not in cache
    finally:
        sidecar.unlink(missing_ok=True)
