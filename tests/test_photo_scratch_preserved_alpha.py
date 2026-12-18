import numpy as np
from PIL import Image

from backend.services.photo_cutout import (
    OUTPUT_HEIGHT,
    OUTPUT_WIDTH,
    _write_preserved_cutout_png,
    cutout_matched_pair_with_preserved_alpha,
)


def test_write_preserved_cutout_png_keeps_soft_alpha(tmp_path):
    h, w = OUTPUT_HEIGHT, OUTPUT_WIDTH
    rgb = np.zeros((h, w, 3), dtype=np.uint8)
    alpha = np.zeros((h, w), dtype=np.float32)
    rgb[10, 10] = (255, 0, 0)
    alpha[10, 10] = 30 / 255.0
    rgb[20, 20] = (0, 255, 0)
    alpha[20, 20] = 252 / 255.0
    out = tmp_path / "soft.png"

    _write_preserved_cutout_png(rgb, alpha, out)

    saved = Image.open(out)
    assert saved.getpixel((10, 10))[3] == 30
    assert saved.getpixel((20, 20))[3] == 252


def test_mixed_alpha_preserved_cutout_keeps_soft_edges(tmp_path):
    bikini_plate = tmp_path / "bikini.png"
    clothes_plate = tmp_path / "clothes.png"
    bikini_out = tmp_path / "bikini_out.png"
    clothes_out = tmp_path / "clothes_out.png"

    bikini = Image.new("RGBA", (OUTPUT_WIDTH, OUTPUT_HEIGHT), (0, 0, 0, 0))
    bikini.paste((230, 180, 160, 255), (0, 0, OUTPUT_WIDTH, OUTPUT_HEIGHT))
    bikini.save(bikini_plate)
    bikini.save(bikini_out)

    clothes = Image.new("RGBA", (OUTPUT_WIDTH, OUTPUT_HEIGHT), (0, 0, 0, 0))
    cx = OUTPUT_WIDTH // 2
    clothes.putpixel((cx, 120), (20, 30, 90, 30))
    clothes.putpixel((cx, 121), (20, 30, 90, 252))
    clothes.save(clothes_plate)
    clothes.save(clothes_out)

    cutout_matched_pair_with_preserved_alpha(
        bikini_plate,
        clothes_plate,
        bikini_out,
        clothes_out,
        preserve_bikini=True,
        preserve_clothes=True,
    )

    out = Image.open(clothes_out)
    assert out.getpixel((cx, 120))[3] == 30
    assert out.getpixel((cx, 121))[3] == 252