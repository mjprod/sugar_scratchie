import asyncio
import json
from io import BytesIO

from PIL import Image
from starlette.datastructures import UploadFile

from backend.cards import (
    approve_photo_scratch_layer,
    upload_photo_scratch_layer,
    use_photo_scratch_slot_layers_as_is,
)

SET_ID = "inv_set"
SLOT_ID = "slot_01"


def _slot_with_png_layers(tmp_path, *, bikini_name: str = "bikini.png", clothes_name: str = "clothes.png"):
    root = tmp_path
    sets_dir = root / "public" / "photo-scratch"
    slot_dir = sets_dir / SET_ID / SLOT_ID
    slot_dir.mkdir(parents=True)
    bikini = Image.new("RGBA", (48, 48), (200, 100, 50, 255))
    clothes = Image.new("RGBA", (48, 48), (20, 30, 90, 255))
    bikini.save(slot_dir / bikini_name)
    clothes.save(slot_dir / clothes_name)
    entry = {
        "id": SLOT_ID,
        "background": None,
        "bikini": f"/photo-scratch/{SET_ID}/{SLOT_ID}/{bikini_name}",
        "clothes": f"/photo-scratch/{SET_ID}/{SLOT_ID}/{clothes_name}",
    }
    (sets_dir / SET_ID / "index.json").write_text(json.dumps([entry]))
    return root, sets_dir, bikini, clothes


async def _upload(root, sets_dir, layer: str, image: Image.Image):
    buf = BytesIO()
    image.save(buf, format="PNG")
    buf.seek(0)
    upload = UploadFile(filename=f"{layer}.png", file=buf)
    return await upload_photo_scratch_layer(
        root, sets_dir, SET_ID, SLOT_ID, layer, upload
    )


def test_upload_invalidates_match_but_keeps_other_layer_png(tmp_path):
    root, sets_dir, bikini_img, _ = _slot_with_png_layers(tmp_path)
    slot_dir = sets_dir / SET_ID / SLOT_ID
    use_photo_scratch_slot_layers_as_is(root, sets_dir, SET_ID, SLOT_ID)
    bikini_before = (slot_dir / "bikini.png").read_bytes()

    new_top = Image.new("RGBA", (48, 48), (0, 0, 0, 0))
    new_top.paste((10, 20, 30, 255), (8, 8, 40, 40))
    asyncio.run(_upload(root, sets_dir, "clothes", new_top))

    assert (slot_dir / "bikini.png").read_bytes() == bikini_before
    assert Image.open(slot_dir / "clothes.png").getpixel((24, 24))[:3] == (10, 20, 30)


def test_upload_keeps_newly_written_png(tmp_path):
    root, sets_dir, _, _ = _slot_with_png_layers(tmp_path)
    slot_dir = sets_dir / SET_ID / SLOT_ID

    replacement = Image.new("RGBA", (48, 48), (0, 0, 0, 0))
    replacement.paste((90, 80, 70, 255), (4, 4, 44, 44))
    asyncio.run(_upload(root, sets_dir, "bikini", replacement))

    assert Image.open(slot_dir / "bikini.png").getpixel((24, 24))[:3] == (90, 80, 70)


def test_approve_other_layer_does_not_delete_png_upload(tmp_path):
    root, sets_dir, bikini_img, _ = _slot_with_png_layers(tmp_path)
    slot_dir = sets_dir / SET_ID / SLOT_ID
    bikini_before = (slot_dir / "bikini.png").read_bytes()

    pending_dir = slot_dir / "pending"
    pending_dir.mkdir()
    pending = pending_dir / "clothes_pick.png"
    Image.new("RGBA", (48, 48), (5, 6, 7, 255)).save(pending)
    entry = json.loads((sets_dir / SET_ID / "index.json").read_text())
    entry[0]["pending_clothes"] = f"/photo-scratch/{SET_ID}/{SLOT_ID}/pending/clothes_pick.png"
    (sets_dir / SET_ID / "index.json").write_text(json.dumps(entry))

    approve_photo_scratch_layer(
        sets_dir, SET_ID, SLOT_ID, "clothes", root=root
    )

    assert (slot_dir / "bikini.png").read_bytes() == bikini_before