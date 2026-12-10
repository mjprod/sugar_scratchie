"""Move one picture's colour toward another. The shapes stay put.

Uses color-matcher (MKL). Pillow reads the files so WebP and AVIF work.
"""

from __future__ import annotations

import sys
from pathlib import Path

import numpy as np
from PIL import Image
from color_matcher import ColorMatcher


def load_rgb(path: Path) -> np.ndarray:
    with Image.open(path) as im:
        if getattr(im, 'n_frames', 1) > 1:
            im.seek(0)
        return np.asarray(im.convert('RGB'))


def match(src: np.ndarray, ref: np.ndarray) -> np.ndarray:
    out = np.real(np.asarray(ColorMatcher().transfer(src=src, ref=ref, method='mkl')))
    if out.size and float(np.max(out)) <= 1.5:
        out = out * 255.0
    graded = np.clip(np.rint(out), 0, 255).astype(np.uint8)
    if graded.shape != src.shape:
        raise RuntimeError('colour match changed the picture size')
    return graded


def self_check() -> None:
    src = np.zeros((32, 32, 3), np.uint8)
    src[..., 0] = np.linspace(40, 220, 32, dtype=np.uint8)[None, :]
    ref = np.zeros((20, 20, 3), np.uint8)
    ref[..., 2] = np.linspace(30, 210, 20, dtype=np.uint8)[:, None]
    out = match(src, ref)
    if out.shape != src.shape or int(out[..., 2].mean()) <= int(src[..., 2].mean()):
        raise SystemExit('colour match missed')
    print('color-match self-check ok')


def main() -> None:
    if len(sys.argv) == 2 and sys.argv[1] == '--self-check':
        self_check()
        return
    if len(sys.argv) != 4:
        raise SystemExit('usage: color_match.py SRC REF OUT')
    src_path, ref_path, out_path = (Path(arg) for arg in sys.argv[1:4])
    Image.fromarray(match(load_rgb(src_path), load_rgb(ref_path)), mode='RGB').save(out_path, format='PNG')


if __name__ == '__main__':
    main()
