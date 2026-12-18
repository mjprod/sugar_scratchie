import numpy as np
from PIL import Image

from backend.services.photo_cutout import (
    OUTPUT_HEIGHT,
    OUTPUT_WIDTH,
    cutout_matched_pair_with_preserved_alpha,
)


def test_mixed_alpha_cutout_composites_garment_over_matted_bikini(monkeypatch, tmp_path):
    bikini_jpg = tmp_path / "bikini.jpg"
    clothes_png = tmp_path / "clothes.png"
    bikini_out = tmp_path / "bikini.png"
    clothes_out = tmp_path / "clothes.png"

    Image.new("RGB", (OUTPUT_WIDTH, OUTPUT_HEIGHT), (230, 180, 160)).save(
        bikini_jpg, format="JPEG", quality=95
    )
    top = Image.new("RGBA", (OUTPUT_WIDTH, OUTPUT_HEIGHT), (0, 0, 0, 0))
    cx, cy = OUTPUT_WIDTH // 2, OUTPUT_HEIGHT // 2
    top.paste((20, 30, 90, 255), (cx - 40, cy - 30, cx + 40, cy + 30))
    top.save(clothes_png)
    top.save(clothes_out)

    skin = (230, 180, 160)

    def _fake_matte(path):
        rgb = np.zeros((OUTPUT_HEIGHT, OUTPUT_WIDTH, 3), dtype=np.uint8)
        rgb[:, :] = skin
        alpha = np.ones((OUTPUT_HEIGHT, OUTPUT_WIDTH), dtype=np.float32)
        return rgb, alpha, (OUTPUT_WIDTH, OUTPUT_HEIGHT)

    monkeypatch.setattr(
        "backend.services.photo_cutout._matte_person",
        _fake_matte,
    )

    cutout_matched_pair_with_preserved_alpha(
        bikini_jpg,
        clothes_png,
        bikini_out,
        clothes_out,
        preserve_bikini=False,
        preserve_clothes=True,
    )

    clothes = Image.open(clothes_out).convert("RGBA")
    leg = (cx, OUTPUT_HEIGHT - 40)
    assert clothes.getpixel(leg)[3] > 200
    assert clothes.getpixel(leg)[:3] == skin
    assert clothes.getpixel((cx, cy))[:3] == (20, 30, 90)