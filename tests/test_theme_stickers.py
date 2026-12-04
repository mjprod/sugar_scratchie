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
    THEME_STICKER_MAX_PX,
    delete_theme_movie_sticker,
    delete_theme_photo_sticker,
    list_themes,
    upload_theme_movie_sticker,
    upload_theme_movie_sticker_poster,
    upload_theme_photo_sticker,
)


def _path(url: str | None) -> str:
    return (url or "").split("?", 1)[0]


def _png(width: int, height: int) -> bytes:
    img = Image.new("RGBA", (width, height), (20, 40, 80, 200))
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def _webp(width: int, height: int) -> bytes:
    img = Image.new("RGBA", (width, height), (180, 40, 90, 220))
    buf = io.BytesIO()
    img.save(buf, format="WEBP")
    return buf.getvalue()


def _upload(data: bytes, filename: str) -> UploadFile:
    return UploadFile(file=io.BytesIO(data), filename=filename)


def _theme(db_session, tmp_path: Path) -> tuple[str, Path]:
    theme_id = f"sticker_{uuid.uuid4().hex[:8]}"
    db_session.add(Theme(id=theme_id, label=f"Sticker {theme_id}"))
    db_session.flush()
    themes_dir = tmp_path / "themes"
    poster = themes_dir / theme_id / "poster.webp"
    poster.parent.mkdir(parents=True)
    poster.write_bytes(b"background")
    return theme_id, themes_dir


def test_theme_stickers_store_movie_clip_poster_and_photo_webp(db_session, tmp_path: Path):
    theme_id, themes_dir = _theme(db_session, tmp_path)

    info = asyncio.run(
        upload_theme_movie_sticker(
            db_session,
            themes_dir,
            theme_id,
            _upload(b"clip-bytes", "movie.mp4"),
        )
    )
    assert _path(info.movie_sticker) == f"/themes/{theme_id}/movie-sticker.mp4"
    assert info.movie_sticker_poster is None
    assert (themes_dir / theme_id / "poster.webp").read_bytes() == b"background"

    info = asyncio.run(
        upload_theme_movie_sticker_poster(
            db_session,
            themes_dir,
            theme_id,
            _upload(_png(2000, 3000), "frame.png"),
        )
    )
    assert _path(info.movie_sticker_poster) == f"/themes/{theme_id}/movie-sticker-poster.webp"
    with Image.open(themes_dir / theme_id / "movie-sticker-poster.webp") as image:
        assert max(image.size) == THEME_STICKER_MAX_PX
        assert image.format == "WEBP"
        assert image.mode == "RGBA"

    info = asyncio.run(
        upload_theme_photo_sticker(
            db_session,
            themes_dir,
            theme_id,
            _upload(_webp(400, 600), "scratch.webp"),
        )
    )
    assert _path(info.photo_sticker) == f"/themes/{theme_id}/photo-sticker.webp"
    assert (themes_dir / theme_id / "movie-sticker.mp4").read_bytes() == b"clip-bytes"
    assert (themes_dir / theme_id / "poster.webp").read_bytes() == b"background"

    listed = list_themes(db_session, themes_dir, ensure_defaults=False)
    match = next(theme for theme in listed if theme.id == theme_id)
    assert _path(match.movie_sticker) == f"/themes/{theme_id}/movie-sticker.mp4"
    assert _path(match.movie_sticker_poster) == f"/themes/{theme_id}/movie-sticker-poster.webp"
    assert _path(match.photo_sticker) == f"/themes/{theme_id}/photo-sticker.webp"


def test_replacing_movie_sticker_drops_the_old_poster(db_session, tmp_path: Path):
    theme_id, themes_dir = _theme(db_session, tmp_path)
    asyncio.run(
        upload_theme_movie_sticker(
            db_session,
            themes_dir,
            theme_id,
            _upload(b"first", "movie.mp4"),
        )
    )
    asyncio.run(
        upload_theme_movie_sticker_poster(
            db_session,
            themes_dir,
            theme_id,
            _upload(_png(40, 80), "frame.png"),
        )
    )

    info = asyncio.run(
        upload_theme_movie_sticker(
            db_session,
            themes_dir,
            theme_id,
            _upload(b"second", "movie.mp4"),
        )
    )
    assert (themes_dir / theme_id / "movie-sticker.mp4").read_bytes() == b"second"
    assert info.movie_sticker_poster is None
    assert not (themes_dir / theme_id / "movie-sticker-poster.webp").exists()


def test_movie_sticker_rejects_a_still(db_session, tmp_path: Path):
    theme_id, themes_dir = _theme(db_session, tmp_path)
    with pytest.raises(HTTPException) as exc:
        asyncio.run(
            upload_theme_movie_sticker(
                db_session,
                themes_dir,
                theme_id,
                _upload(_webp(20, 20), "sticker.webp"),
            )
        )
    assert exc.value.status_code == 400
    assert not (themes_dir / theme_id / "movie-sticker.mp4").exists()


def test_photo_sticker_rejects_video(db_session, tmp_path: Path):
    theme_id, themes_dir = _theme(db_session, tmp_path)
    with pytest.raises(HTTPException) as exc:
        asyncio.run(
            upload_theme_photo_sticker(
                db_session,
                themes_dir,
                theme_id,
                _upload(b"clip", "sticker.mp4"),
            )
        )
    assert exc.value.status_code == 400
    assert not (themes_dir / theme_id / "photo-sticker.webp").exists()


def test_delete_stickers_leaves_the_background(db_session, tmp_path: Path):
    theme_id, themes_dir = _theme(db_session, tmp_path)
    asyncio.run(
        upload_theme_movie_sticker(
            db_session,
            themes_dir,
            theme_id,
            _upload(b"clip", "movie.mp4"),
        )
    )
    asyncio.run(
        upload_theme_movie_sticker_poster(
            db_session,
            themes_dir,
            theme_id,
            _upload(_png(32, 48), "frame.png"),
        )
    )
    asyncio.run(
        upload_theme_photo_sticker(
            db_session,
            themes_dir,
            theme_id,
            _upload(_webp(32, 48), "scratch.webp"),
        )
    )

    info = delete_theme_movie_sticker(db_session, themes_dir, theme_id)
    assert info.movie_sticker is None
    assert info.movie_sticker_poster is None
    assert _path(info.photo_sticker) == f"/themes/{theme_id}/photo-sticker.webp"
    assert (themes_dir / theme_id / "poster.webp").read_bytes() == b"background"

    info = delete_theme_photo_sticker(db_session, themes_dir, theme_id)
    assert info.photo_sticker is None
    assert (themes_dir / theme_id / "poster.webp").read_bytes() == b"background"

    with pytest.raises(HTTPException) as exc:
        delete_theme_photo_sticker(db_session, themes_dir, theme_id)
    assert exc.value.status_code == 404


def test_delete_movie_sticker_when_only_poster_exists(db_session, tmp_path: Path):
    theme_id, themes_dir = _theme(db_session, tmp_path)
    asyncio.run(
        upload_theme_movie_sticker_poster(
            db_session,
            themes_dir,
            theme_id,
            _upload(_png(32, 48), "frame.png"),
        )
    )
    assert (themes_dir / theme_id / "movie-sticker-poster.webp").exists()

    info = delete_theme_movie_sticker(db_session, themes_dir, theme_id)
    assert info.movie_sticker is None
    assert info.movie_sticker_poster is None
    assert not (themes_dir / theme_id / "movie-sticker-poster.webp").exists()
