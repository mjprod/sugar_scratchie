from PIL import Image

from backend.services.photo_canvas import cover_to_canvas


def test_cover_to_canvas_rgba_resize_avoids_black_fringe():
    # Narrow white bar on black transparent background; naive RGBA resize darkens edges.
    src = Image.new("RGBA", (40, 200), (0, 0, 0, 0))
    for y in range(20, 180):
        for x in range(16, 24):
            alpha = 180 if x in (16, 23) else 255
            src.putpixel((x, y), (255, 255, 255, alpha))

    out = cover_to_canvas(src, width=120, height=240, keep_alpha=True)
    cx = out.width // 2
    edge_y = out.height // 2
    # Center of the bar should stay bright white after premultiplied resize.
    assert out.getpixel((cx, edge_y))[:3] == (255, 255, 255)
    assert out.getpixel((cx, edge_y))[3] >= 200