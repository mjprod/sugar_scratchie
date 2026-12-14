from __future__ import annotations

import asyncio
import io
import uuid
from pathlib import Path

import pytest
from fastapi import HTTPException, UploadFile
from PIL import Image

from backend.db.models import Creator

ROOT = Path(__file__).resolve().parents[1]
THEMES_DIR = ROOT / "public" / "themes"

from backend.models_store import (
    AVATAR_MAX_PX,
    COVER_MAX_PX,
    MAIN_PICTURE_MAX_PX,
    PROFILE_DRESS_2X_MAX_PX,
    PROFILE_DRESS_MAX_PX,
    MOVIE_STICKER_POSTER_MAX_PX,
    ModelInfo,
    delete_model_theme_movie_sticker,
    resolve_model_theme_movie_sticker,
    upload_model_avatar,
    upload_model_poster,
    upload_model_profile_dress,
    upload_model_theme_avatar,
    upload_model_theme_movie_sticker,
    upload_model_theme_movie_sticker_poster,
)


def _png(width: int, height: int) -> bytes:
    img = Image.radial_gradient("L").resize((width, height)).convert("RGB")
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def _rgba_png(width: int, height: int) -> bytes:
    img = Image.new("RGBA", (width, height), (40, 40, 50, 0))
    # Opaque vertical stripe so the encoder keeps a real alpha channel.
    img.paste((180, 180, 190, 255), (width // 4, 0, (3 * width) // 4, height))
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def _path(url: str | None) -> str:
    return (url or "").split("?", 1)[0]


def _upload(data: bytes, filename: str) -> UploadFile:
    return UploadFile(file=io.BytesIO(data), filename=filename)


def _minimal_mp4(payload: bytes = b"") -> bytes:
    return b"\x00\x00\x00\x1cftypisom\x00\x00\x02\x00isomiso2" + payload


@pytest.fixture
def model(db_session, tmp_path: Path) -> tuple[str, Path]:
    model_id = f"test_media_{uuid.uuid4().hex[:8]}"
    db_session.add(Creator(id=model_id, label="Media test"))
    db_session.flush()
    return model_id, tmp_path / "public" / "models"


def test_avatar_upload_is_resized_webp_and_replaces_old(db_session, model):
    model_id, models_dir = model
    model_dir = models_dir / model_id
    model_dir.mkdir(parents=True)
    (model_dir / "avatar.png").write_bytes(b"stale")
    data = _png(3000, 4000)

    info = asyncio.run(
        upload_model_avatar(db_session, models_dir, model_id, _upload(data, "big.png"))
    )

    assert _path(info.avatar) == f"/models/{model_id}/avatar.webp"
    assert not (model_dir / "avatar.png").exists()
    out = model_dir / "avatar.webp"
    assert out.stat().st_size < len(data)
    with Image.open(out) as img:
        assert img.format == "WEBP"
        assert max(img.size) == AVATAR_MAX_PX
        assert img.size == (384, 512)
    backup = models_dir.parent.parent / ".image-backups" / "models" / model_id / "avatar.png"
    assert backup.read_bytes() == data


def test_cover_upload_is_resized_webp(db_session, model):
    model_id, models_dir = model
    data = _png(3280, 1248)

    info = asyncio.run(
        upload_model_poster(db_session, models_dir, model_id, "cover", _upload(data, "cover.png"))
    )

    assert _path(info.coverUrl) == f"/models/{model_id}/cover.webp"
    with Image.open(models_dir / model_id / "cover.webp") as img:
        assert img.format == "WEBP"
        assert img.size == (COVER_MAX_PX, 624)


def test_main_picture_upload_is_resized_webp(db_session, model):
    model_id, models_dir = model
    data = _png(3000, 4000)

    info = asyncio.run(
        upload_model_poster(
            db_session, models_dir, model_id, "main-picture", _upload(data, "girl.png")
        )
    )

    assert _path(info.mainPictureUrl) == f"/models/{model_id}/main-picture.webp"
    with Image.open(models_dir / model_id / "main-picture.webp") as img:
        assert img.format == "WEBP"
        assert max(img.size) == MAIN_PICTURE_MAX_PX
        assert img.size == (1536, 2048)


def test_profile_dress_upload_writes_1x_and_2x_webp(db_session, model):
    model_id, models_dir = model
    data = _rgba_png(1132, 2048)

    info = asyncio.run(
        upload_model_profile_dress(
            db_session, models_dir, model_id, _upload(data, "dress.png")
        )
    )

    assert _path(info.profileDressUrl) == f"/models/{model_id}/profile-dress.webp"
    assert _path(info.profileDress2xUrl) == f"/models/{model_id}/profile-dress-2x.webp"
    with Image.open(models_dir / model_id / "profile-dress.webp") as img:
        assert img.format == "WEBP"
        assert img.mode == "RGBA"
        assert max(img.size) == PROFILE_DRESS_MAX_PX
        assert img.size[1] == PROFILE_DRESS_MAX_PX
        assert abs(img.size[0] / img.size[1] - 1132 / 2048) < 0.01
    with Image.open(models_dir / model_id / "profile-dress-2x.webp") as img:
        assert img.format == "WEBP"
        assert img.mode == "RGBA"
        assert max(img.size) == PROFILE_DRESS_2X_MAX_PX
        assert img.size == (566, PROFILE_DRESS_2X_MAX_PX)


def test_theme_avatar_upload_is_resized_webp(db_session, model):
    model_id, models_dir = model

    info = asyncio.run(
        upload_model_theme_avatar(
            db_session, models_dir, model_id, "police", _upload(_png(1200, 1200), "a.png")
        )
    )

    assert _path(info.theme_avatars["police"]) == f"/models/{model_id}/themes/police/avatar.webp"
    with Image.open(models_dir / model_id / "themes" / "police" / "avatar.webp") as img:
        assert img.size == (AVATAR_MAX_PX, AVATAR_MAX_PX)


def test_resolve_model_theme_movie_sticker_prefers_girl_then_theme():
    girl_clip = "/models/a/themes/police/movie-sticker.mp4"
    girl_poster = "/models/a/themes/police/movie-sticker-poster.webp"
    theme_clip = "/themes/police/movie-sticker.mp4"
    theme_poster = "/themes/police/movie-sticker-poster.webp"
    with_girl = ModelInfo(
        id="a",
        label="A",
        theme_movie_stickers={"police": girl_clip},
        theme_movie_sticker_posters={"police": girl_poster},
    )
    clip, poster = resolve_model_theme_movie_sticker(
        with_girl,
        "police",
        theme_movie_sticker=theme_clip,
        theme_movie_sticker_poster=theme_poster,
    )
    assert clip == girl_clip
    assert poster == girl_poster

    clip_only = ModelInfo(
        id="a",
        label="A",
        theme_movie_stickers={"police": girl_clip},
    )
    clip, poster = resolve_model_theme_movie_sticker(
        clip_only,
        "police",
        theme_movie_sticker=theme_clip,
        theme_movie_sticker_poster=theme_poster,
    )
    assert clip == girl_clip
    assert poster is None

    fallback = ModelInfo(id="a", label="A")
    clip, poster = resolve_model_theme_movie_sticker(
        fallback,
        "police",
        theme_movie_sticker=theme_clip,
        theme_movie_sticker_poster=theme_poster,
    )
    assert clip == theme_clip
    assert poster == theme_poster


def test_theme_movie_sticker_is_per_girl(db_session, model):
    model_id, models_dir = model
    theme_dir = models_dir / model_id / "themes" / "police"
    theme_dir.mkdir(parents=True)
    (theme_dir / "avatar.webp").write_bytes(b"avatar")

    info = asyncio.run(
        upload_model_theme_movie_sticker(
            db_session,
            models_dir,
            THEMES_DIR,
            model_id,
            "police",
            _upload(_minimal_mp4(b"her-clip"), "movie.mp4"),
        )
    )

    assert _path(info.theme_movie_stickers["police"]) == (
        f"/models/{model_id}/themes/police/movie-sticker.mp4"
    )
    assert info.theme_movie_sticker_posters == {}
    assert (theme_dir / "avatar.webp").read_bytes() == b"avatar"
    assert (theme_dir / "movie-sticker.mp4").read_bytes() == _minimal_mp4(b"her-clip")

    info = asyncio.run(
        upload_model_theme_movie_sticker_poster(
            db_session,
            models_dir,
            THEMES_DIR,
            model_id,
            "police",
            _upload(_png(2000, 3000), "frame.png"),
        )
    )
    assert _path(info.theme_movie_sticker_posters["police"]) == (
        f"/models/{model_id}/themes/police/movie-sticker-poster.webp"
    )
    with Image.open(theme_dir / "movie-sticker-poster.webp") as image:
        assert image.format == "WEBP"
        assert max(image.size) == MOVIE_STICKER_POSTER_MAX_PX

    info = asyncio.run(
        upload_model_theme_movie_sticker(
            db_session,
            models_dir,
            THEMES_DIR,
            model_id,
            "police",
            _upload(_minimal_mp4(b"replacement"), "movie.mp4"),
        )
    )
    assert (theme_dir / "movie-sticker.mp4").read_bytes() == _minimal_mp4(b"replacement")
    assert info.theme_movie_sticker_posters == {}
    assert not (theme_dir / "movie-sticker-poster.webp").exists()
    assert (theme_dir / "avatar.webp").read_bytes() == b"avatar"

    with pytest.raises(HTTPException) as exc:
        asyncio.run(
            upload_model_theme_movie_sticker(
                db_session,
                models_dir,
                THEMES_DIR,
                model_id,
                "police",
                _upload(_png(32, 32), "still.png"),
            )
        )
    assert exc.value.status_code == 400
    assert (theme_dir / "movie-sticker.mp4").read_bytes() == _minimal_mp4(b"replacement")

    info = delete_model_theme_movie_sticker(
        db_session, models_dir, THEMES_DIR, model_id, "police"
    )
    assert info.theme_movie_stickers == {}
    assert (theme_dir / "avatar.webp").read_bytes() == b"avatar"
    assert not (theme_dir / "movie-sticker.mp4").exists()


def test_video_paired_poster_keeps_original_bytes(db_session, model):
    model_id, models_dir = model
    data = _png(800, 600)

    asyncio.run(
        upload_model_poster(
            db_session, models_dir, model_id, "swipe-poster", _upload(data, "p.png")
        )
    )

    assert (models_dir / model_id / "swipe-poster.png").read_bytes() == data


def test_unreadable_avatar_is_rejected(db_session, model):
    model_id, models_dir = model

    with pytest.raises(HTTPException) as exc:
        asyncio.run(
            upload_model_avatar(
                db_session, models_dir, model_id, _upload(b"not an image", "x.png")
            )
        )

    assert exc.value.status_code == 400
    assert not (models_dir / model_id / "avatar.webp").exists()
    assert not (models_dir.parent.parent / ".image-backups").exists()


def test_avatar_upload_requires_operator(client):
    response = client.post(
        "/api/models/julianaval/avatar",
        files={"file": ("a.png", _png(10, 10), "image/png")},
    )
    assert response.status_code == 401
