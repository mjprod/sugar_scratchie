from __future__ import annotations

import asyncio
import io
import uuid
from pathlib import Path

import pytest
from fastapi import HTTPException, UploadFile
from PIL import Image

from backend.db.models import Theme
from backend.themes_store import (
    THEME_POSTER_MAX_PX,
    delete_theme_poster,
    list_themes,
    upload_theme_poster,
)


def _path(url: str | None) -> str:
    return (url or "").split("?", 1)[0]


def _png(width: int, height: int) -> bytes:
    img = Image.new("RGB", (width, height), (20, 40, 80))
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def _upload(data: bytes, filename: str) -> UploadFile:
    return UploadFile(file=io.BytesIO(data), filename=filename)


def test_theme_poster_is_resized_webp_and_leaves_intro(db_session, tmp_path: Path):
    theme_id = f"poster_{uuid.uuid4().hex[:8]}"
    db_session.add(Theme(id=theme_id, label=f"Poster {theme_id}"))
    db_session.flush()
    themes_dir = tmp_path / "themes"
    intro = themes_dir / theme_id / "intro.mp4"
    intro.parent.mkdir(parents=True)
    intro.write_bytes(b"intro-clip")

    info = asyncio.run(
        upload_theme_poster(
            db_session,
            themes_dir,
            theme_id,
            _upload(_png(2000, 3000), "nurse.png"),
        )
    )
    assert _path(info.poster) == f"/themes/{theme_id}/poster.webp"
    assert intro.read_bytes() == b"intro-clip"
    with Image.open(themes_dir / theme_id / "poster.webp") as image:
        assert max(image.size) == THEME_POSTER_MAX_PX
        assert image.format == "WEBP"

    listed = list_themes(db_session, themes_dir, ensure_defaults=False)
    match = next(theme for theme in listed if theme.id == theme_id)
    assert _path(match.poster) == f"/themes/{theme_id}/poster.webp"


def test_theme_poster_rejects_video(db_session, tmp_path: Path):
    theme_id = f"poster_{uuid.uuid4().hex[:8]}"
    db_session.add(Theme(id=theme_id, label=f"Poster {theme_id}"))
    db_session.flush()
    themes_dir = tmp_path / "themes"
    with pytest.raises(HTTPException) as exc:
        asyncio.run(
            upload_theme_poster(
                db_session,
                themes_dir,
                theme_id,
                _upload(b"not-a-photo", "intro.mp4"),
            )
        )
    assert exc.value.status_code == 400
    assert not (themes_dir / theme_id / "poster.webp").exists()


def test_delete_theme_poster_leaves_intro(db_session, tmp_path: Path):
    theme_id = f"poster_{uuid.uuid4().hex[:8]}"
    db_session.add(Theme(id=theme_id, label=f"Poster {theme_id}"))
    db_session.flush()
    themes_dir = tmp_path / "themes"
    intro = themes_dir / theme_id / "intro.mp4"
    intro.parent.mkdir(parents=True)
    intro.write_bytes(b"intro-clip")
    asyncio.run(
        upload_theme_poster(
            db_session,
            themes_dir,
            theme_id,
            _upload(_png(80, 120), "bg.png"),
        )
    )

    info = delete_theme_poster(db_session, themes_dir, theme_id)
    assert info.poster is None
    assert intro.read_bytes() == b"intro-clip"
    assert not (themes_dir / theme_id / "poster.webp").exists()

    with pytest.raises(HTTPException) as exc:
        delete_theme_poster(db_session, themes_dir, theme_id)
    assert exc.value.status_code == 404
