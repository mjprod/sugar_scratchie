from pathlib import Path

from PIL import Image

from backend.services.photo_canvas import MATCH_HEIGHT, MATCH_WIDTH, write_preserved_rgba_png


def test_write_preserved_rgba_png_keeps_soft_alpha(tmp_path: Path):
    rgba = Image.new("RGBA", (MATCH_WIDTH, MATCH_HEIGHT), (0, 0, 0, 0))
    rgba.putpixel((10, 10), (255, 0, 0, 30))
    rgba.putpixel((20, 20), (0, 255, 0, 252))
    out = tmp_path / "soft.png"

    write_preserved_rgba_png(rgba, out)

    saved = Image.open(out)
    assert saved.getpixel((10, 10))[3] == 30
    assert saved.getpixel((20, 20))[3] == 252