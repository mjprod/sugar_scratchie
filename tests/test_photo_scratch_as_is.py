import json
from io import BytesIO

from PIL import Image, ImageChops
from starlette.datastructures import UploadFile

from backend.cards import (
    delete_photo_scratch_layer,
    photo_scratch_slot_cutout_path,
    photo_scratch_slot_cutout_src_path,
    photo_scratch_slot_match_meta_path,
    photo_scratch_slot_matched_clothes_path,
    upload_photo_scratch_layer,
    use_photo_scratch_slot_layers_as_is,
)
from backend.services.photo_canvas import MATCH_HEIGHT, MATCH_WIDTH

SET_ID = "as_is_set"
SLOT_ID = "slot_01"


def _write_layers(
    tmp_path, *, transparent: bool, bikini_transparent: bool | None = None, name: str = "{layer}_src_layer"
):
    root = tmp_path
    sets_dir = root / "public" / "photo-scratch"
    slot_dir = sets_dir / SET_ID / SLOT_ID
    slot_dir.mkdir(parents=True)
    size = (MATCH_WIDTH // 6, MATCH_HEIGHT // 6)

    if bikini_transparent is None:
        bikini_transparent = transparent
    bikini_mode = "RGBA" if bikini_transparent else "RGB"
    clothes_mode = "RGBA" if transparent else "RGB"
    bikini_clear = (0, 0, 0, 0) if bikini_transparent else (0, 0, 0)
    clothes_clear = (0, 0, 0, 0) if transparent else (0, 0, 0)
    bikini = Image.new(bikini_mode, size, bikini_clear)
    clothes = Image.new(clothes_mode, size, clothes_clear)
    w, h = size
    # Girl silhouette on the bikini; garment-only patch on the top.
    bikini.paste((230, 180, 160, 255)[: len(bikini_mode)], (w // 4, h // 8, 3 * w // 4, h))
    clothes.paste((20, 30, 90, 255)[: len(clothes_mode)], (w // 4, h // 3, 3 * w // 4, 2 * h // 3))

    entry = {"id": SLOT_ID, "background": None}
    for layer, image in (("bikini", bikini), ("clothes", clothes)):
        filename = f"{name.format(layer=layer)}.png"
        image.save(slot_dir / filename)
        entry[layer] = f"/photo-scratch/{SET_ID}/{SLOT_ID}/{filename}"
    (sets_dir / SET_ID / "index.json").write_text(json.dumps([entry]))
    return root, sets_dir


def _alpha_never_below(top: Image.Image, base: Image.Image) -> bool:
    # Pixels where base alpha exceeds top alpha survive the subtraction.
    deficit = ImageChops.subtract(base.getchannel("A"), top.getchannel("A"))
    return deficit.getextrema()[1] == 0


def test_as_is_transparent_layers_skip_cutout(tmp_path):
    root, sets_dir = _write_layers(tmp_path, transparent=True)

    slot = use_photo_scratch_slot_layers_as_is(root, sets_dir, SET_ID, SLOT_ID)

    assert slot.has_match
    assert slot.has_cutout
    assert slot.has_adjust
    assert slot.match_method == "as-is"
    assert slot.match_overlay is None
    assert slot.match_blend is None
    for layer in ("bikini", "clothes"):
        assert photo_scratch_slot_cutout_src_path(sets_dir, SET_ID, SLOT_ID, layer).is_file()

    bikini = Image.open(photo_scratch_slot_cutout_path(sets_dir, SET_ID, SLOT_ID, "bikini"))
    clothes = Image.open(photo_scratch_slot_cutout_path(sets_dir, SET_ID, SLOT_ID, "clothes"))
    assert bikini.mode == clothes.mode == "RGBA"
    assert bikini.size == clothes.size == (MATCH_WIDTH, MATCH_HEIGHT)
    # Top covers at least the full bikini silhouette.
    assert _alpha_never_below(clothes, bikini)

    cx, cy = MATCH_WIDTH // 2, MATCH_HEIGHT // 2
    # Garment pixels come from the top, untouched.
    assert clothes.getpixel((cx, cy))[:3] == (20, 30, 90)
    # Skin outside the garment is byte-identical to the bikini.
    leg = (cx, MATCH_HEIGHT - 10)
    assert clothes.getpixel(leg) == bikini.getpixel(leg)
    assert bikini.getpixel((cx, cy))[:3] == (230, 180, 160)


def test_as_is_keeps_uploads_stored_at_cutout_paths(tmp_path):
    # Uploads are saved as slot_XX/{layer}.png — the same file Cutout writes.
    root, sets_dir = _write_layers(tmp_path, transparent=True, name="{layer}")
    slot_dir = sets_dir / SET_ID / SLOT_ID
    garment_only = Image.open(slot_dir / "clothes.png").tobytes()

    first = use_photo_scratch_slot_layers_as_is(root, sets_dir, SET_ID, SLOT_ID)
    second = use_photo_scratch_slot_layers_as_is(root, sets_dir, SET_ID, SLOT_ID)

    for slot in (first, second):
        assert slot.has_cutout
        assert "/clothes_layer.png" in (slot.clothes or "")
        assert "/bikini_layer.png" in (slot.bikini or "")
    assert Image.open(slot_dir / "clothes_layer.png").tobytes() == garment_only


async def _upload_layer(root, sets_dir, layer, image: Image.Image, name: str):
    buf = BytesIO()
    image.save(buf, format="PNG")
    buf.seek(0)
    upload = UploadFile(filename=name, file=buf)
    return await upload_photo_scratch_layer(
        root, sets_dir, SET_ID, SLOT_ID, layer, upload
    )


def test_layer_change_clears_as_is_match_meta(tmp_path):
    root, sets_dir = _write_layers(tmp_path, transparent=True)
    use_photo_scratch_slot_layers_as_is(root, sets_dir, SET_ID, SLOT_ID)
    assert photo_scratch_slot_match_meta_path(sets_dir, SET_ID, SLOT_ID).is_file()

    bikini = Image.new("RGBA", (32, 32), (0, 0, 0, 0))
    bikini.paste((200, 100, 50, 255), (4, 4, 28, 28))

    import asyncio

    asyncio.run(_upload_layer(root, sets_dir, "bikini", bikini, "bikini_new.png"))

    assert not photo_scratch_slot_match_meta_path(sets_dir, SET_ID, SLOT_ID).is_file()


def test_delete_layer_removes_layer_layer_copy(tmp_path):
    root, sets_dir = _write_layers(tmp_path, transparent=True, name="{layer}")
    use_photo_scratch_slot_layers_as_is(root, sets_dir, SET_ID, SLOT_ID)
    slot_dir = sets_dir / SET_ID / SLOT_ID
    assert (slot_dir / "clothes_layer.png").is_file()

    delete_photo_scratch_layer(root, sets_dir, SET_ID, SLOT_ID, "clothes")

    assert not (slot_dir / "clothes_layer.png").exists()
    assert not (slot_dir / "clothes.png").exists()


def test_as_is_bikini_alpha_only_writes_bikini_cutout(tmp_path):
    root, sets_dir = _write_layers(
        tmp_path, transparent=False, bikini_transparent=True
    )

    slot = use_photo_scratch_slot_layers_as_is(root, sets_dir, SET_ID, SLOT_ID)

    assert slot.has_match
    assert not slot.has_cutout
    assert photo_scratch_slot_cutout_path(sets_dir, SET_ID, SLOT_ID, "bikini").is_file()
    assert not photo_scratch_slot_cutout_path(
        sets_dir, SET_ID, SLOT_ID, "clothes"
    ).is_file()
    meta = json.loads(
        (sets_dir / SET_ID / SLOT_ID / "match_meta.json").read_text()
    )
    assert meta["source_alpha_layers"] == ["bikini"]


def test_as_is_clothes_alpha_keeps_transparent_cutout_and_composite_jpeg(tmp_path):
    root, sets_dir = _write_layers(
        tmp_path, transparent=True, bikini_transparent=False
    )

    use_photo_scratch_slot_layers_as_is(root, sets_dir, SET_ID, SLOT_ID)

    clothes = Image.open(
        photo_scratch_slot_cutout_path(sets_dir, SET_ID, SLOT_ID, "clothes")
    )
    leg = (MATCH_WIDTH // 2, MATCH_HEIGHT - 10)
    garment = (MATCH_WIDTH // 2, MATCH_HEIGHT // 2)
    assert clothes.getpixel(leg)[3] == 0
    assert clothes.getpixel(garment)[:3] == (20, 30, 90)

    matched = Image.open(
        photo_scratch_slot_matched_clothes_path(sets_dir, SET_ID, SLOT_ID)
    )
    def _jpeg_rgb_close(actual: tuple[int, ...], expected: tuple[int, int, int]) -> None:
        assert all(abs(actual[i] - channel) <= 2 for i, channel in enumerate(expected))

    _jpeg_rgb_close(matched.getpixel(leg)[:3], (230, 180, 160))
    _jpeg_rgb_close(matched.getpixel(garment)[:3], (20, 30, 90))


def test_as_is_opaque_layers_still_need_cutout(tmp_path):
    root, sets_dir = _write_layers(tmp_path, transparent=False)

    slot = use_photo_scratch_slot_layers_as_is(root, sets_dir, SET_ID, SLOT_ID)

    assert slot.has_match
    assert not slot.has_cutout
    assert slot.match_method == "as-is"
