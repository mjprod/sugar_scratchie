from __future__ import annotations

import uuid
from pathlib import Path

import pytest
from fastapi import HTTPException

from backend.db.models import PhotoScratchCard, PhotoSet, Theme
from backend.photo_scratch_store import clear_photo_scratch_backgrounds
from backend.generation_models_store import list_generation_models
from backend.services.grok import photo_scratch_variation_catalog
from backend.services.theme_backgrounds import (
    create_theme_background,
    create_theme_backgrounds,
    delete_theme_background,
    gallery_room_prompt,
    list_theme_backgrounds,
    plan_theme_background,
    plan_theme_backgrounds,
    save_uploaded_theme_background,
)


def _image_model(db_session) -> str:
    models = [
        model
        for model in list_generation_models(db_session, role="source_image")
        if model.enabled
    ]
    assert models, "expected a source image model in the catalog"
    return models[0].id


def _theme(db_session, label: str = "") -> str:
    theme_id = f"bg_{uuid.uuid4().hex[:8]}"
    db_session.add(Theme(id=theme_id, label=label or f"Scene {theme_id}"))
    db_session.flush()
    return theme_id


def _scene_catalog() -> list[str]:
    return [str(row["text"]) for row in photo_scratch_variation_catalog()["scenes"]]


def _scene_after(base: str, final_prompt: str) -> str:
    prefix = f"{base} "
    assert final_prompt.startswith(prefix)
    scene = final_prompt[len(prefix) :]
    assert scene.endswith(".")
    return scene[:-1]


def test_blank_prompt_uses_the_furnished_room(db_session, tmp_path: Path):
    theme_id = _theme(db_session)
    plan = plan_theme_background(
        db_session,
        tmp_path / "themes",
        theme_id=theme_id,
        image_model=_image_model(db_session),
        prompt="  ",
    )
    label = f"Scene {theme_id}"
    assert plan.theme_label == label
    assert plan.prompt == ""
    scene = _scene_after(gallery_room_prompt(label), plan.final_prompt)
    assert scene in _scene_catalog()
    assert plan.final_prompt == gallery_room_prompt(label, scene)
    lowered = plan.final_prompt.lower()
    assert "no furniture" not in lowered
    assert "bare themed walls" not in lowered


def test_custom_prompt_keeps_the_typed_scene(db_session, tmp_path: Path):
    theme_id = _theme(db_session)
    custom = "A rainy night alley with neon signs"
    plan = plan_theme_background(
        db_session,
        tmp_path / "themes",
        theme_id=theme_id,
        image_model=_image_model(db_session),
        prompt=custom,
    )
    assert plan.prompt == custom
    assert plan.final_prompt.startswith(f"{custom}, ")
    scene = plan.final_prompt[len(custom) + 2 :]
    assert scene in _scene_catalog()
    assert "no furniture" not in plan.final_prompt.lower()


def test_a_batch_plans_up_to_ten_distinct_photo_card_scenes(db_session, tmp_path: Path):
    theme_id = _theme(db_session)
    model_id = _image_model(db_session)
    plans = plan_theme_backgrounds(
        db_session,
        tmp_path / "themes",
        theme_id=theme_id,
        image_model=model_id,
        prompt="",
        count=10,
    )
    base = gallery_room_prompt(f"Scene {theme_id}")
    scenes = [_scene_after(base, plan.final_prompt) for plan in plans]
    catalog = _scene_catalog()
    assert len(plans) == 10
    assert all(scene in catalog for scene in scenes)
    if len(catalog) >= 10:
        assert len(set(scenes)) == 10
    with pytest.raises(HTTPException) as exc:
        plan_theme_backgrounds(
            db_session,
            tmp_path / "themes",
            theme_id=theme_id,
            image_model=model_id,
            count=11,
        )
    assert exc.value.status_code == 400


def test_a_batch_ignores_one_shared_prompt(db_session, tmp_path: Path):
    theme_id = _theme(db_session)
    plans = plan_theme_backgrounds(
        db_session,
        tmp_path / "themes",
        theme_id=theme_id,
        image_model=_image_model(db_session),
        prompt="A rainy night alley with neon signs",
        count=3,
    )
    base = gallery_room_prompt(f"Scene {theme_id}")
    assert len(plans) == 3
    assert all(plan.prompt == "" for plan in plans)
    assert all(plan.final_prompt.startswith(f"{base} ") for plan in plans)
    assert all("no furniture" not in plan.final_prompt.lower() for plan in plans)


def test_unknown_model_is_rejected(db_session, tmp_path: Path):
    theme_id = _theme(db_session)
    with pytest.raises(HTTPException) as exc:
        plan_theme_background(
            db_session,
            tmp_path / "themes",
            theme_id=theme_id,
            image_model="not-a-catalog-model",
        )
    assert exc.value.status_code == 400


def test_create_saves_a_theme_still_without_a_model_link(db_session, tmp_path: Path, monkeypatch):
    theme_id = _theme(db_session)
    themes_dir = tmp_path / "themes"

    def fake_generate(**kwargs):
        kwargs["out"].parent.mkdir(parents=True, exist_ok=True)
        kwargs["out"].write_bytes(b"still")
        return kwargs["out"]

    monkeypatch.setattr(
        "backend.services.theme_backgrounds.generate_portrait_image",
        fake_generate,
    )
    model_id = _image_model(db_session)
    plan = plan_theme_background(
        db_session,
        themes_dir,
        theme_id=theme_id,
        image_model=model_id,
        prompt="",
    )
    saved = create_theme_background(themes_dir, plan)
    assert saved["theme_id"] == theme_id
    assert saved["model"] == model_id
    assert "model_id" not in saved
    assert Path(themes_dir / theme_id / "backgrounds" / f"{saved['id']}.jpg").is_file()
    listed = list_theme_backgrounds(themes_dir)
    assert [row["id"] for row in listed] == [saved["id"]]
    delete_theme_background(themes_dir, theme_id, saved["id"])
    assert list_theme_backgrounds(themes_dir) == []
    assert not Path(themes_dir / theme_id / "backgrounds" / f"{saved['id']}.jpg").is_file()


def test_upload_saves_a_jpeg_still(db_session, tmp_path: Path):
    from io import BytesIO

    from PIL import Image

    theme_id = _theme(db_session)
    themes_dir = tmp_path / "themes"
    png = BytesIO()
    Image.new("RGB", (8, 12), (12, 24, 36)).save(png, format="PNG")
    saved = save_uploaded_theme_background(db_session, themes_dir, theme_id, png.getvalue())
    path = themes_dir / theme_id / "backgrounds" / f"{saved['id']}.jpg"
    assert saved["model"] == ""
    assert saved["prompt"] == ""
    assert path.is_file()
    with Image.open(path) as image:
        assert image.format == "JPEG"
        assert image.size == (8, 12)
    assert [row["id"] for row in list_theme_backgrounds(themes_dir)] == [saved["id"]]

    with pytest.raises(HTTPException) as exc:
        save_uploaded_theme_background(db_session, themes_dir, theme_id, b"not-an-image")
    assert exc.value.status_code == 400


def test_a_broken_index_is_left_unchanged(db_session, tmp_path: Path):
    from io import BytesIO

    from PIL import Image

    theme_id = _theme(db_session)
    themes_dir = tmp_path / "themes"
    png = BytesIO()
    Image.new("RGB", (4, 6), (1, 2, 3)).save(png, format="PNG")
    saved = save_uploaded_theme_background(db_session, themes_dir, theme_id, png.getvalue())
    index = themes_dir / theme_id / "backgrounds" / "index.json"
    broken = "{"
    index.write_text(broken, encoding="utf-8")
    png.seek(0)
    Image.new("RGB", (4, 6), (4, 5, 6)).save(png, format="PNG")
    with pytest.raises(HTTPException) as exc:
        save_uploaded_theme_background(db_session, themes_dir, theme_id, png.getvalue())
    assert exc.value.status_code == 409
    assert index.read_text(encoding="utf-8") == broken
    assert (themes_dir / theme_id / "backgrounds" / f"{saved['id']}.jpg").is_file()


def test_a_broken_index_does_not_orphan_generated_stills(db_session, tmp_path: Path, monkeypatch):
    theme_id = _theme(db_session)
    themes_dir = tmp_path / "themes"
    calls = {"n": 0}

    def fake_generate(**kwargs):
        calls["n"] += 1
        kwargs["out"].parent.mkdir(parents=True, exist_ok=True)
        kwargs["out"].write_bytes(b"still")
        (kwargs["out"].parent / "index.json").write_text("{", encoding="utf-8")
        return kwargs["out"]

    monkeypatch.setattr(
        "backend.services.theme_backgrounds.generate_portrait_image",
        fake_generate,
    )
    plans = plan_theme_backgrounds(
        db_session,
        themes_dir,
        theme_id=theme_id,
        image_model=_image_model(db_session),
        count=3,
    )
    with pytest.raises(RuntimeError, match="Did not start 2 more"):
        create_theme_backgrounds(themes_dir, plans)
    folder = themes_dir / theme_id / "backgrounds"
    assert calls["n"] == 1
    assert list(folder.glob("*.jpg")) == []
    assert (folder / "index.json").read_text(encoding="utf-8") == "{"


def test_a_partial_batch_keeps_the_stills_it_saved(db_session, tmp_path: Path, monkeypatch):
    theme_id = _theme(db_session)
    themes_dir = tmp_path / "themes"
    calls = {"n": 0}

    def fake_generate(**kwargs):
        calls["n"] += 1
        if calls["n"] == 2:
            raise RuntimeError("model failed")
        kwargs["out"].parent.mkdir(parents=True, exist_ok=True)
        kwargs["out"].write_bytes(b"still")
        return kwargs["out"]

    monkeypatch.setattr(
        "backend.services.theme_backgrounds.generate_portrait_image",
        fake_generate,
    )
    plans = plan_theme_backgrounds(
        db_session,
        themes_dir,
        theme_id=theme_id,
        image_model=_image_model(db_session),
        count=2,
    )
    with pytest.raises(RuntimeError, match="Saved 1 of 2"):
        create_theme_backgrounds(themes_dir, plans)
    assert len(list_theme_backgrounds(themes_dir)) == 1


def test_gallery_backgrounds_requires_the_operator(client, dashboard_headers):
    denied = client.get("/api/gallery/backgrounds")
    assert denied.status_code == 401
    allowed = client.get("/api/gallery/backgrounds", headers=dashboard_headers)
    assert allowed.status_code == 200
    assert isinstance(allowed.json().get("images"), list)


def test_clearing_a_card_background_drops_it_from_the_theme(db_session):
    suffix = uuid.uuid4().hex[:8]
    card_id = f"bgclear_{suffix}"
    db_session.add(PhotoSet(id=card_id, label="Clear set"))
    db_session.flush()
    db_session.add(
        PhotoScratchCard(
            id=f"{card_id}_slot_01",
            set_id=card_id,
            slot_id="slot_01",
            label="Clear slot",
            background="/themes/police/room.jpg",
            bikini="/bikini.png",
            clothes="/clothes.png",
            mesh="/mesh.json",
        )
    )
    db_session.flush()

    cleared = clear_photo_scratch_backgrounds(
        db_session,
        [{"set_id": card_id, "slot_id": "slot_01"}],
    )
    row = db_session.get(PhotoScratchCard, f"{card_id}_slot_01")
    assert cleared == 1
    assert row is not None
    assert row.background == ""

    hidden_id = f"bgclear_hidden_{suffix}"
    db_session.add(PhotoSet(id=hidden_id, label="Hidden set"))
    db_session.flush()
    db_session.add(
        PhotoScratchCard(
            id=f"{hidden_id}_slot_02",
            set_id=hidden_id,
            slot_id="slot_02",
            label="Hidden slot",
            status="unpublished",
            background="/themes/police/hidden.jpg",
            bikini="/bikini.png",
            clothes="/clothes.png",
            mesh="/mesh.json",
        )
    )
    db_session.flush()
    hidden_cleared = clear_photo_scratch_backgrounds(
        db_session,
        [{"set_id": hidden_id, "slot_id": "slot_02"}],
    )
    hidden = db_session.get(PhotoScratchCard, f"{hidden_id}_slot_02")
    assert hidden_cleared == 1
    assert hidden is not None
    assert hidden.background == ""

    with pytest.raises(HTTPException) as exc:
        clear_photo_scratch_backgrounds(db_session, [{"set_id": card_id, "slot_id": "nope"}])
    assert exc.value.status_code == 400
