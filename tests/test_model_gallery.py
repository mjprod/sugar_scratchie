from __future__ import annotations

import base64
import io
import json
import uuid

from PIL import Image

import pytest
from fastapi import HTTPException

from backend.services.model_gallery import (
    AddModelGalleryRequest,
    add_gallery_couple,
    add_gallery_image,
    delete_gallery_couple,
    delete_gallery_image,
    list_couples,
    list_gallery,
)


def _png_data_uri(color: tuple[int, int, int] = (180, 40, 60)) -> str:
    buf = io.BytesIO()
    Image.new("RGB", (32, 48), color).save(buf, format="PNG")
    encoded = base64.b64encode(buf.getvalue()).decode("ascii")
    return f"data:image/png;base64,{encoded}"


def test_gallery_saves_png_dedupes_and_deletes(tmp_path):
    root = tmp_path
    models = root / "public" / "models"
    src = _png_data_uri()

    saved = add_gallery_image(models_dir=models, model_id="anna", src=src, prompt="  red   dress  ")
    assert saved["created"] is True
    assert saved["prompt"] == "red dress"
    assert saved["kind"] == ""
    assert saved["theme"] == ""
    assert saved["path"] == f"public/models/anna/gallery/{saved['id']}.png"
    assert saved["url"] == f"/api/models/anna/gallery/{saved['id']}.png"
    file = root / saved["path"]
    assert file.is_file()
    with Image.open(file) as image:
        assert image.format == "PNG"
        assert image.size == (32, 48)

    again = add_gallery_image(models_dir=models, model_id="anna", src=src, prompt="red dress")
    assert again["created"] is False
    assert again["id"] == saved["id"]
    assert len(list_gallery(models, "anna")) == 1

    delete_gallery_image(models_dir=models, model_id="anna", image_id=saved["id"])
    assert list_gallery(models, "anna") == []
    assert not file.exists()


def test_gallery_splits_bikini_and_cosplay_and_reads_old_prompts(tmp_path):
    models = tmp_path / "public" / "models"
    bikini = add_gallery_image(
        models_dir=models,
        model_id="anna",
        src=_png_data_uri((20, 80, 180)),
        prompt="Bikini · red",
        kind="Bikini",
    )
    assert bikini["kind"] == "bikini"
    assert bikini["theme"] == ""

    cosplay = add_gallery_image(
        models_dir=models,
        model_id="anna",
        src=_png_data_uri((20, 140, 40)),
        prompt="Cosplay · Police",
        kind="cosplay",
        theme="Police",
    )
    assert cosplay["kind"] == "cosplay"
    assert cosplay["theme"] == "police"

    with pytest.raises(HTTPException):
        add_gallery_image(
            models_dir=models,
            model_id="anna",
            src=_png_data_uri((1, 2, 3)),
            kind="dress",
        )

    folder = models / "anna" / "gallery"
    legacy_id = "abc123abc123"
    Image.new("RGB", (8, 8), (9, 9, 9)).save(folder / f"{legacy_id}.png", format="PNG")
    index = folder / "index.json"
    rows = json.loads(index.read_text(encoding="utf-8"))
    rows["images"].append({"id": legacy_id, "prompt": "Cosplay · old", "created_at": 1, "sha256": "x"})
    index.write_text(json.dumps(rows), encoding="utf-8")

    listed = {row["id"]: row for row in list_gallery(models, "anna")}
    assert listed[bikini["id"]]["kind"] == "bikini"
    assert listed[cosplay["id"]]["theme"] == "police"
    assert listed[legacy_id]["kind"] == "cosplay"
    assert listed[legacy_id]["theme"] == ""


def test_gallery_couple_pairs_two_stills_dedupes_and_unpairs(tmp_path):
    models = tmp_path / "public" / "models"
    bikini_src = _png_data_uri((200, 10, 10))
    police_src = _png_data_uri((10, 10, 200))
    first = AddModelGalleryRequest(src=bikini_src, prompt="Bikini", kind="bikini")
    second = AddModelGalleryRequest(src=police_src, prompt="Cosplay · Police", kind="cosplay", theme="police")

    couple = add_gallery_couple(models_dir=models, model_id="anna", first=first, second=second)
    assert couple["created"] is True
    assert couple["first"]["kind"] == "bikini"
    assert couple["second"]["theme"] == "police"
    assert len(list_gallery(models, "anna")) == 2

    again = add_gallery_couple(models_dir=models, model_id="anna", first=first, second=second)
    assert again["created"] is False
    assert again["id"] == couple["id"]
    listed = list_couples(models, "anna")
    assert [row["id"] for row in listed] == [couple["id"]]
    assert listed[0]["first"]["id"] == couple["first"]["id"]

    single = add_gallery_image(models_dir=models, model_id="anna", src=_png_data_uri((1, 200, 1)))
    assert single["created"] is True
    assert len(list_couples(models, "anna")) == 1

    with pytest.raises(HTTPException):
        add_gallery_couple(models_dir=models, model_id="anna", first=first, second=first)

    delete_gallery_couple(models_dir=models, model_id="anna", couple_id=couple["id"])
    assert list_couples(models, "anna") == []
    assert len(list_gallery(models, "anna")) == 3

    paired = add_gallery_couple(models_dir=models, model_id="anna", first=first, second=second)
    delete_gallery_image(models_dir=models, model_id="anna", image_id=paired["second"]["id"])
    assert list_couples(models, "anna") == []
    with pytest.raises(HTTPException):
        delete_gallery_couple(models_dir=models, model_id="anna", couple_id=paired["id"])


def test_gallery_couple_third_image_updates_existing_couple(tmp_path):
    models = tmp_path / "public" / "models"
    first = AddModelGalleryRequest(src=_png_data_uri((200, 10, 10)), kind="bikini")
    second = AddModelGalleryRequest(src=_png_data_uri((10, 10, 200)), kind="cosplay", theme="police")
    clothes = AddModelGalleryRequest(src=_png_data_uri((10, 200, 10)), prompt="Clothes")

    couple = add_gallery_couple(models_dir=models, model_id="anna", first=first, second=second)
    assert couple["third"] is None

    updated = add_gallery_couple(models_dir=models, model_id="anna", first=first, second=second, third=clothes)
    assert updated["id"] == couple["id"]
    assert updated["created"] is False
    assert updated["third"]["prompt"] == "Clothes"
    listed = list_couples(models, "anna")
    assert len(listed) == 1
    assert listed[0]["third"]["id"] == updated["third"]["id"]

    with pytest.raises(HTTPException):
        add_gallery_couple(models_dir=models, model_id="anna", first=first, second=second, third=first)

    delete_gallery_image(models_dir=models, model_id="anna", image_id=updated["third"]["id"])
    listed = list_couples(models, "anna")
    assert len(listed) == 1
    assert listed[0]["third"] is None


def test_gallery_couple_api(client, dashboard_headers, monkeypatch, tmp_path):
    import backend.app as app_module

    models = tmp_path / "public" / "models"
    monkeypatch.setattr(app_module, "MODELS_DIR", models)
    model_id = f"g{uuid.uuid4().hex[:8]}"
    assert client.post(
        "/api/models", json={"id": model_id, "label": model_id}, headers=dashboard_headers
    ).status_code == 200
    try:
        body = {
            "first": {"src": _png_data_uri((5, 5, 5)), "kind": "bikini"},
            "second": {"src": _png_data_uri((250, 250, 250)), "kind": "cosplay", "theme": "nurse"},
        }
        assert client.post(f"/api/models/{model_id}/gallery/couples", json=body).status_code == 401
        added = client.post(f"/api/models/{model_id}/gallery/couples", json=body, headers=dashboard_headers)
        assert added.status_code == 200
        couple = added.json()
        listed = client.get(f"/api/models/{model_id}/gallery").json()
        assert len(listed["images"]) == 2
        assert [row["id"] for row in listed["couples"]] == [couple["id"]]
        assert listed["couples"][0]["second"]["theme"] == "nurse"

        body["third"] = {"src": _png_data_uri((90, 200, 90))}
        trio = client.post(f"/api/models/{model_id}/gallery/couples", json=body, headers=dashboard_headers)
        assert trio.status_code == 200
        assert trio.json()["id"] == couple["id"]
        assert client.get(f"/api/models/{model_id}/gallery").json()["couples"][0]["third"] is not None

        removed = client.delete(
            f"/api/models/{model_id}/gallery/couples/{couple['id']}", headers=dashboard_headers
        )
        assert removed.status_code == 200
        after = client.get(f"/api/models/{model_id}/gallery").json()
        assert after["couples"] == []
        assert len(after["images"]) == 3
    finally:
        client.delete(f"/api/models/{model_id}", headers=dashboard_headers)


def test_gallery_api_requires_operator_and_a_real_model(client, dashboard_headers, monkeypatch, tmp_path):
    import backend.app as app_module

    models = tmp_path / "public" / "models"
    monkeypatch.setattr(app_module, "MODELS_DIR", models)

    model_id = f"g{uuid.uuid4().hex[:8]}"
    created = client.post(
        "/api/models",
        json={"id": model_id, "label": model_id},
        headers=dashboard_headers,
    )
    assert created.status_code == 200
    try:
        denied = client.post(
            f"/api/models/{model_id}/gallery",
            json={"src": _png_data_uri(), "prompt": "beach"},
        )
        assert denied.status_code == 401

        added = client.post(
            f"/api/models/{model_id}/gallery",
            json={"src": _png_data_uri(), "prompt": "beach"},
            headers=dashboard_headers,
        )
        assert added.status_code == 200
        body = added.json()
        assert body["created"] is True
        assert body["kind"] == ""
        assert body["theme"] == ""
        assert (models / model_id / "gallery" / f"{body['id']}.png").is_file()

        listed = client.get(f"/api/models/{model_id}/gallery")
        assert listed.status_code == 200
        assert [item["id"] for item in listed.json()["images"]] == [body["id"]]
        assert listed.json()["images"][0]["url"] == f"/api/models/{model_id}/gallery/{body['id']}.png"

        image = client.get(listed.json()["images"][0]["url"])
        assert image.status_code == 200
        assert image.headers["content-type"].startswith("image/png")
        assert image.content[:8] == b"\x89PNG\r\n\x1a\n"
        missing = client.get(f"/api/models/{model_id}/gallery/abc123abc123.png")
        assert missing.status_code == 404

        removed = client.delete(
            f"/api/models/{model_id}/gallery/{body['id']}",
            headers=dashboard_headers,
        )
        assert removed.status_code == 200
        assert client.get(f"/api/models/{model_id}/gallery").json()["images"] == []
    finally:
        client.delete(f"/api/models/{model_id}", headers=dashboard_headers)
