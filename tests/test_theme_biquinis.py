from __future__ import annotations

import uuid
from io import BytesIO
from pathlib import Path

import pytest
from fastapi import HTTPException
from PIL import Image

from backend.db.models import Theme
from backend.generation_models_store import list_generation_models
from backend.services.grok import photo_scratch_variation_catalog
from backend.services.theme_backgrounds import (
    delete_theme_biquini,
    gallery_biquini_prompt,
    list_theme_biquinis,
    plan_theme_biquinis,
    save_uploaded_theme_biquini,
)


def _image_model(db_session) -> str:
    models = [
        model
        for model in list_generation_models(db_session, role="source_image")
        if model.enabled
    ]
    assert models, "expected a source image model in the catalog"
    return models[0].id


def _theme(db_session) -> tuple[str, str]:
    theme_id = f"bq_{uuid.uuid4().hex[:8]}"
    label = f"Swim {theme_id}"
    db_session.add(Theme(id=theme_id, label=label))
    db_session.flush()
    return theme_id, label


def _scene_catalog() -> list[str]:
    return [str(row["text"]) for row in photo_scratch_variation_catalog()["scenes"]]


def test_blank_prompt_is_a_swimsuit_reference(db_session, tmp_path: Path):
    theme_id, label = _theme(db_session)
    plan = plan_theme_biquinis(
        db_session,
        tmp_path / "themes",
        theme_id=theme_id,
        image_model=_image_model(db_session),
        prompt="  ",
    )[0]
    assert plan.prompt == ""
    assert plan.theme_label == label
    base = gallery_biquini_prompt(label)
    assert plan.final_prompt.startswith(f"{base} ")
    scene = plan.final_prompt[len(base) + 1 :].removesuffix(".")
    assert scene in _scene_catalog()
    lowered = plan.final_prompt.lower()
    assert "no person" in lowered
    assert "no face" in lowered
    assert "swimsuit" in lowered


def test_a_batch_ignores_one_shared_prompt(db_session, tmp_path: Path):
    theme_id, label = _theme(db_session)
    plans = plan_theme_biquinis(
        db_session,
        tmp_path / "themes",
        theme_id=theme_id,
        image_model=_image_model(db_session),
        prompt="red string bikini",
        count=3,
    )
    base = gallery_biquini_prompt(label)
    assert len(plans) == 3
    assert all(plan.prompt == "" for plan in plans)
    assert all(plan.final_prompt.startswith(f"{base} ") for plan in plans)
    with pytest.raises(HTTPException) as exc:
        plan_theme_biquinis(
            db_session,
            tmp_path / "themes",
            theme_id=theme_id,
            image_model=_image_model(db_session),
            count=11,
        )
    assert exc.value.status_code == 400


def test_upload_saves_a_theme_reference(db_session, tmp_path: Path):
    theme_id, _label = _theme(db_session)
    themes_dir = tmp_path / "themes"
    png = BytesIO()
    Image.new("RGB", (8, 12), (20, 40, 60)).save(png, format="PNG")
    saved = save_uploaded_theme_biquini(db_session, themes_dir, theme_id, png.getvalue())
    path = themes_dir / theme_id / "biquinis" / f"{saved['id']}.jpg"
    assert saved["model"] == ""
    assert "biquinis" in saved["url"]
    assert path.is_file()
    assert [row["id"] for row in list_theme_biquinis(themes_dir)] == [saved["id"]]
    assert list_theme_biquinis(themes_dir)[0]["theme_id"] == theme_id
    delete_theme_biquini(themes_dir, theme_id, saved["id"])
    assert list_theme_biquinis(themes_dir) == []
    assert not path.is_file()
