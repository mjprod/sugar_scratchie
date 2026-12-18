import json

import numpy as np
from PIL import Image

from backend.cards import (
    photo_scratch_slot_cutout_path,
    photo_scratch_slot_cutout_src_path,
    use_photo_scratch_slot_layers_as_is,
)
from backend.services.photo_match import MATCH_HEIGHT, MATCH_WIDTH

SET_ID = "as_is_set"
SLOT_ID = "slot_01"


def _write_layers(tmp_path, *, transparent: bool):
    root = tmp_path
    sets_dir = root / "public" / "photo-scratch"
    slot_dir = sets_dir / SET_ID / SLOT_ID
    slot_dir.mkdir(parents=True)
    size = (MATCH_WIDTH // 6, MATCH_HEIGHT // 6)

    mode = "RGBA" if transparent else "RGB"
    clear = (0, 0, 0, 0) if transparent else (0, 0, 0)
    bikini = Image.new(mode, size, clear)
    clothes = Image.new(mode, size, clear)
    w, h = size
    # Girl silhouette on the bikini; garment-only patch on the top.
    bikini.paste((230, 180, 160, 255)[: len(mode)], (w // 4, h // 8, 3 * w // 4, h))
    clothes.paste((20, 30, 90, 255)[: len(mode)], (w // 4, h // 3, 3 * w // 4, 2 * h // 3))
    bikini.save(slot_dir / "bikini_src_layer.png")
    clothes.save(slot_dir / "clothes_src_layer.png")

    index = [
        {
            "id": SLOT_ID,
            "background": None,
            "bikini": f"/photo-scratch/{SET_ID}/{SLOT_ID}/bikini_src_layer.png",
            "clothes": f"/photo-scratch/{SET_ID}/{SLOT_ID}/clothes_src_layer.png",
        }
    ]
    (sets_dir / SET_ID / "index.json").write_text(json.dumps(index))
    return root, sets_dir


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

    bikini = np.asarray(
        Image.open(photo_scratch_slot_cutout_path(sets_dir, SET_ID, SLOT_ID, "bikini"))
    )
    clothes = np.asarray(
        Image.open(photo_scratch_slot_cutout_path(sets_dir, SET_ID, SLOT_ID, "clothes"))
    )
    assert bikini.shape == (MATCH_HEIGHT, MATCH_WIDTH, 4)
    assert clothes.shape == bikini.shape
    # Top covers at least the full bikini silhouette.
    assert (clothes[..., 3] >= bikini[..., 3]).all()

    cy, cx = MATCH_HEIGHT // 2, MATCH_WIDTH // 2
    # Garment pixels come from the top, untouched.
    assert tuple(clothes[cy, cx, :3]) == (20, 30, 90)
    # Skin outside the garment is byte-identical to the bikini.
    leg_y = MATCH_HEIGHT - 10
    assert tuple(clothes[leg_y, cx]) == tuple(bikini[leg_y, cx])
    assert tuple(bikini[cy, cx, :3]) == (230, 180, 160)


def test_as_is_keeps_uploads_stored_at_cutout_paths(tmp_path):
    root, sets_dir = _write_layers(tmp_path, transparent=True)
    slot_dir = sets_dir / SET_ID / SLOT_ID
    # Uploads are saved as slot_XX/{layer}.png — the same file Cutout writes.
    for layer in ("bikini", "clothes"):
        (slot_dir / f"{layer}_src_layer.png").rename(slot_dir / f"{layer}.png")
    index = json.loads((sets_dir / SET_ID / "index.json").read_text())
    index[0]["bikini"] = f"/photo-scratch/{SET_ID}/{SLOT_ID}/bikini.png"
    index[0]["clothes"] = f"/photo-scratch/{SET_ID}/{SLOT_ID}/clothes.png"
    (sets_dir / SET_ID / "index.json").write_text(json.dumps(index))
    garment_only = np.asarray(Image.open(slot_dir / "clothes.png"))

    first = use_photo_scratch_slot_layers_as_is(root, sets_dir, SET_ID, SLOT_ID)
    second = use_photo_scratch_slot_layers_as_is(root, sets_dir, SET_ID, SLOT_ID)

    for slot in (first, second):
        assert slot.has_cutout
        assert "/clothes_layer.png" in (slot.clothes or "")
        assert "/bikini_layer.png" in (slot.bikini or "")
    assert np.array_equal(np.asarray(Image.open(slot_dir / "clothes_layer.png")), garment_only)


def test_as_is_opaque_layers_still_need_cutout(tmp_path):
    root, sets_dir = _write_layers(tmp_path, transparent=False)

    slot = use_photo_scratch_slot_layers_as_is(root, sets_dir, SET_ID, SLOT_ID)

    assert slot.has_match
    assert not slot.has_cutout
    assert slot.match_method == "as-is"
