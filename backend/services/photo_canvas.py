"""Shared 390×672 cover-crop for Photo Scratch stills.

Matches the offline mesh generator / WebGL cover path
(`force_original_aspect_ratio=increase` + center crop), so cutout, mesh, Fix
mesh, Symbols, and the game all see the same pixels.
"""

from __future__ import annotations

from pathlib import Path

from PIL import Image

CANVAS_WIDTH = 390
CANVAS_HEIGHT = 672

# Match / cutout plates are rendered at this multiple of the game canvas.
MATCH_SCALE = 3
MATCH_WIDTH = CANVAS_WIDTH * MATCH_SCALE
MATCH_HEIGHT = CANVAS_HEIGHT * MATCH_SCALE


def cover_to_canvas(
    image: Image.Image,
    *,
    width: int = CANVAS_WIDTH,
    height: int = CANVAS_HEIGHT,
    keep_alpha: bool = False,
) -> Image.Image:
    """Resize with aspect preserved, center-crop to canvas (no stretch)."""
    rgb = image.convert("RGBA" if keep_alpha else "RGB")
    src_w, src_h = rgb.size
    if src_w <= 0 or src_h <= 0:
        raise ValueError("Image has empty dimensions")
    scale = max(width / src_w, height / src_h)
    new_w = max(width, int(round(src_w * scale)))
    new_h = max(height, int(round(src_h * scale)))
    if keep_alpha:
        # Premultiply before LANCZOS so black transparent pixels don't darken edges.
        resized = (
            rgb.convert("RGBa")
            .resize((new_w, new_h), Image.Resampling.LANCZOS)
            .convert("RGBA")
        )
    else:
        resized = rgb.resize((new_w, new_h), Image.Resampling.LANCZOS)
    left = max(0, (new_w - width) // 2)
    top = max(0, (new_h - height) // 2)
    return resized.crop((left, top, left + width, top + height))


def write_preserved_rgba_png(
    image: Image.Image,
    output_path: Path,
    *,
    width: int = MATCH_WIDTH,
    height: int = MATCH_HEIGHT,
) -> None:
    """Save RGBA without BiRefNet-style alpha hardening."""
    rgba = image.convert("RGBA")
    if rgba.size != (width, height):
        rgba = cover_to_canvas(rgba, width=width, height=height, keep_alpha=True)
    output_path.parent.mkdir(parents=True, exist_ok=True)
    rgba.save(output_path, format="PNG", optimize=True)
