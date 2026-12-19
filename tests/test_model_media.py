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
    MOVIE_STICKER_MAX_BYTES,
    MOVIE_STICKER_POSTER_MAX_PX,
    ModelInfo,
    delete_model_theme_movie_sticker,
    get_model,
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


def test_theme_movie_sticker_isolated_between_girls(db_session, tmp_path: Path):
    model_a = f"test_sticker_a_{uuid.uuid4().hex[:6]}"
    model_b = f"test_sticker_b_{uuid.uuid4().hex[:6]}"
    models_dir = tmp_path / "public" / "models"
    db_session.add(Creator(id=model_a, label="A"))
    db_session.add(Creator(id=model_b, label="B"))
    db_session.flush()

    asyncio.run(
        upload_model_theme_movie_sticker(
            db_session,
            models_dir,
            THEMES_DIR,
            model_a,
            "police",
            _upload(_minimal_mp4(b"girl-a"), "movie.mp4"),
        )
    )
    asyncio.run(
        upload_model_theme_movie_sticker(
            db_session,
            models_dir,
            THEMES_DIR,
            model_b,
            "police",
            _upload(_minimal_mp4(b"girl-b"), "movie.mp4"),
        )
    )

    info_a = get_model(db_session, models_dir, model_a)
    info_b = get_model(db_session, models_dir, model_b)
    assert _path(info_a.theme_movie_stickers["police"]).startswith(f"/models/{model_a}/")
    assert _path(info_b.theme_movie_stickers["police"]).startswith(f"/models/{model_b}/")
    assert (
        models_dir / model_a / "themes" / "police" / "movie-sticker.mp4"
    ).read_bytes() != (
        models_dir / model_b / "themes" / "police" / "movie-sticker.mp4"
    ).read_bytes()


def test_theme_movie_sticker_poster_without_clip_is_rejected(db_session, model):
    model_id, models_dir = model

    with pytest.raises(HTTPException) as exc:
        asyncio.run(
            upload_model_theme_movie_sticker_poster(
                db_session,
                models_dir,
                THEMES_DIR,
                model_id,
                "police",
                _upload(_png(64, 64), "frame.png"),
            )
        )

    assert exc.value.status_code == 409


def test_theme_movie_sticker_rejects_invalid_mp4(db_session, model):
    model_id, models_dir = model

    with pytest.raises(HTTPException) as exc:
        asyncio.run(
            upload_model_theme_movie_sticker(
                db_session,
                models_dir,
                THEMES_DIR,
                model_id,
                "police",
                _upload(b"not-an-mp4", "movie.mp4"),
            )
        )

    assert exc.value.status_code == 400
    assert not (models_dir / model_id / "themes" / "police" / "movie-sticker.mp4").exists()


def test_theme_movie_sticker_rejects_oversized_clip(db_session, model):
    model_id, models_dir = model
    payload = _minimal_mp4(b"x" * (MOVIE_STICKER_MAX_BYTES + 1))

    with pytest.raises(HTTPException) as exc:
        asyncio.run(
            upload_model_theme_movie_sticker(
                db_session,
                models_dir,
                THEMES_DIR,
                model_id,
                "police",
                _upload(payload, "movie.mp4"),
            )
        )

    assert exc.value.status_code == 400


def test_theme_movie_sticker_unknown_theme_is_rejected(db_session, model):
    model_id, models_dir = model

    with pytest.raises(HTTPException) as exc:
        asyncio.run(
            upload_model_theme_movie_sticker(
                db_session,
                models_dir,
                THEMES_DIR,
                model_id,
                "totally_not_a_theme",
                _upload(_minimal_mp4(b"x"), "movie.mp4"),
            )
        )

    assert exc.value.status_code == 404


def test_delete_theme_movie_sticker_404_when_missing(db_session, model):
    model_id, models_dir = model

    with pytest.raises(HTTPException) as exc:
        delete_model_theme_movie_sticker(db_session, models_dir, THEMES_DIR, model_id, "police")

    assert exc.value.status_code == 404


def test_model_theme_movie_sticker_routes_require_operator(client):
    model_id = "julianaval"
    clip = _minimal_mp4(b"clip")

    sticker = client.post(
        f"/api/models/{model_id}/themes/police/movie-sticker",
        files={"file": ("clip.mp4", clip, "video/mp4")},
    )
    assert sticker.status_code == 401

    poster = client.post(
        f"/api/models/{model_id}/themes/police/movie-sticker-poster",
        files={"file": ("frame.png", _png(32, 32), "image/png")},
    )
    assert poster.status_code == 401

    deleted = client.delete(f"/api/models/{model_id}/themes/police/movie-sticker")
    assert deleted.status_code == 401


def test_model_theme_movie_sticker_model_info_keys(
    client, dashboard_headers, monkeypatch, tmp_path
):
    import backend.app as app_module

    models_dir = tmp_path / "public" / "models"
    themes_dir = tmp_path / "public" / "themes"
    monkeypatch.setattr(app_module, "MODELS_DIR", models_dir)
    monkeypatch.setattr(app_module, "THEMES_DIR", themes_dir)

    theme_id = f"st_{uuid.uuid4().hex[:8]}"
    model_id = f"m_{uuid.uuid4().hex[:8]}"
    assert (
        client.post(
            "/api/themes",
            json={"id": theme_id, "label": "Sticker test"},
            headers=dashboard_headers,
        ).status_code
        == 200
    )
    assert (
        client.post(
            "/api/models",
            json={"id": model_id, "label": model_id},
            headers=dashboard_headers,
        ).status_code
        == 200
    )

    clip = _minimal_mp4(b"clip")
    response = client.post(
        f"/api/models/{model_id}/themes/{theme_id}/movie-sticker",
        headers=dashboard_headers,
        files={"file": ("clip.mp4", clip, "video/mp4")},
    )
    assert response.status_code == 200
    body = response.json()
    assert "theme_movie_stickers" in body
    assert "theme_movie_sticker_posters" in body
    assert body["theme_movie_stickers"].get(theme_id)

    client.delete(
        f"/api/models/{model_id}/themes/{theme_id}/movie-sticker",
        headers=dashboard_headers,
    )


def test_api_themes_model_query_resolves_girl_movie_sticker(
    client, dashboard_headers, monkeypatch, tmp_path
):
    import backend.app as app_module

    models_dir = tmp_path / "public" / "models"
    themes_dir = tmp_path / "public" / "themes"
    monkeypatch.setattr(app_module, "MODELS_DIR", models_dir)
    monkeypatch.setattr(app_module, "THEMES_DIR", themes_dir)

    theme_id = f"st_{uuid.uuid4().hex[:8]}"
    model_id = f"m_{uuid.uuid4().hex[:8]}"
    assert (
        client.post(
            "/api/themes",
            json={"id": theme_id, "label": "Resolver test"},
            headers=dashboard_headers,
        ).status_code
        == 200
    )
    assert (
        client.post(
            "/api/models",
            json={"id": model_id, "label": model_id},
            headers=dashboard_headers,
        ).status_code
        == 200
    )

    theme_dir = themes_dir / theme_id
    theme_dir.mkdir(parents=True)
    (theme_dir / "movie-sticker.mp4").write_bytes(_minimal_mp4(b"theme-default"))

    girl_clip = _minimal_mp4(b"girl-clip")
    upload = client.post(
        f"/api/models/{model_id}/themes/{theme_id}/movie-sticker",
        headers=dashboard_headers,
        files={"file": ("clip.mp4", girl_clip, "video/mp4")},
    )
    assert upload.status_code == 200

    catalog = client.get(f"/api/themes?model={model_id}")
    assert catalog.status_code == 200
    themed = next(theme for theme in catalog.json()["themes"] if theme["id"] == theme_id)
    assert themed["movie_sticker"].startswith(f"/models/{model_id}/")

    other = client.get("/api/themes")
    theme_default = next(theme for theme in other.json()["themes"] if theme["id"] == theme_id)
    assert theme_default["movie_sticker"].startswith(f"/themes/{theme_id}/")

    client.delete(
        f"/api/models/{model_id}/themes/{theme_id}/movie-sticker",
        headers=dashboard_headers,
    )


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
