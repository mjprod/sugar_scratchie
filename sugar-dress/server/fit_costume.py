"""Scale one empty costume to each source frame's person. The person is not copied.

ponytail: one box scale, so the sleeves do not bend with the arms. Upgrade path is a pose warp.
"""

from __future__ import annotations

import sys
from pathlib import Path

import cv2
import numpy as np
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent))
from keep_clothes import skin_mask


def _enclosed(mask: np.ndarray) -> np.ndarray:
    """True on mask pixels that do not touch the image border."""
    flood = mask.astype(np.uint8)
    h, w = flood.shape
    pad = np.zeros((h + 2, w + 2), np.uint8)
    border = [(x, 0) for x in range(w)] + [(x, h - 1) for x in range(w)]
    border += [(0, y) for y in range(h)] + [(w - 1, y) for y in range(h)]
    for x, y in border:
        if flood[y, x] == 1:
            cv2.floodFill(flood, pad, (int(x), int(y)), 2)
    return flood == 1


def costume_rgba(im: np.ndarray) -> np.ndarray:
    rgb = im[:, :, :3].copy()
    # Pale cloth stays. Only a clearly green pixel is the backdrop.
    green = (rgb[:, :, 1] > 90) & (rgb[:, :, 1] > rgb[:, :, 0] + 50) & (rgb[:, :, 1] > rgb[:, :, 2] + 50)
    green &= rgb.min(axis=2) < 170
    keep = (~green) & (~skin_mask(rgb))
    holes = _enclosed(green)
    if holes.any() and int(keep.sum()) > 10:
        painted = cv2.inpaint(rgb, (holes.astype(np.uint8) * 255), 3, cv2.INPAINT_TELEA)
        rgb[holes] = painted[holes]
        keep |= holes
    ys, xs = np.where(keep)
    if len(xs) < 10:
        raise SystemExit("The costume image has no clothes")
    crop = rgb[ys.min() : ys.max() + 1, xs.min() : xs.max() + 1]
    alpha = keep[ys.min() : ys.max() + 1, xs.min() : xs.max() + 1]
    out = np.dstack([crop, alpha.astype(np.uint8) * 255])
    return out


def person_box(frame: np.ndarray) -> tuple[int, int, int, int] | None:
    corners = np.concatenate(
        [
            frame[:8, :8].reshape(-1, 3),
            frame[:8, -8:].reshape(-1, 3),
            frame[-8:, :8].reshape(-1, 3),
            frame[-8:, -8:].reshape(-1, 3),
        ]
    )
    bg = np.median(corners, axis=0)
    person = np.abs(frame.astype(np.int16) - bg).max(axis=2) > 28
    ys, xs = np.where(person)
    if len(xs) < 30:
        return None
    return int(xs.min()), int(ys.min()), int(xs.max()) + 1, int(ys.max()) + 1


def place(frame: np.ndarray, costume: np.ndarray, box: tuple[int, int, int, int]) -> np.ndarray:
    x0, y0, x1, y1 = box
    pw, ph = max(1, x1 - x0), max(1, y1 - y0)
    ch, cw = costume.shape[:2]
    scale = min(pw / cw, ph / ch)
    nw, nh = max(1, int(cw * scale)), max(1, int(ch * scale))
    resized = np.asarray(Image.fromarray(costume).resize((nw, nh), Image.Resampling.LANCZOS))
    canvas = np.full_like(frame, 208)
    left = x0 + (pw - nw) // 2
    top = y0 + (ph - nh) // 2
    src_x0, src_y0 = max(0, -left), max(0, -top)
    dst_x0, dst_y0 = max(0, left), max(0, top)
    dst_x1, dst_y1 = min(frame.shape[1], left + nw), min(frame.shape[0], top + nh)
    if dst_x1 <= dst_x0 or dst_y1 <= dst_y0:
        return canvas
    patch = resized[src_y0 : src_y0 + (dst_y1 - dst_y0), src_x0 : src_x0 + (dst_x1 - dst_x0)]
    alpha = patch[:, :, 3:4].astype(np.float32) / 255
    rgb = canvas[dst_y0:dst_y1, dst_x0:dst_x1].astype(np.float32)
    canvas[dst_y0:dst_y1, dst_x0:dst_x1] = np.clip(
        np.rint(rgb * (1 - alpha) + patch[:, :, :3].astype(np.float32) * alpha),
        0,
        255,
    ).astype(np.uint8)
    return canvas


def fit_dirs(costume_path: Path, src_dir: Path, out_dir: Path) -> int:
    costume = costume_rgba(np.asarray(Image.open(costume_path).convert("RGB")))
    frames = sorted(src_dir.glob("*.png"))
    if not frames:
        raise SystemExit("No frames")
    out_dir.mkdir(parents=True, exist_ok=True)
    prev: tuple[int, int, int, int] | None = None
    written = 0
    for path in frames:
        frame = np.asarray(Image.open(path).convert("RGB"))
        box = person_box(frame) or prev
        if box is None:
            Image.fromarray(np.full_like(frame, 208)).save(out_dir / path.name)
            written += 1
            continue
        if prev is not None:
            box = tuple(int(prev[i] * 0.35 + box[i] * 0.65) for i in range(4))  # type: ignore[assignment]
        prev = box
        Image.fromarray(place(frame, costume, box)).save(out_dir / path.name)
        written += 1
    return written


def self_check() -> None:
    costume = np.full((80, 40, 3), (0, 255, 0), np.uint8)
    costume[20:60, 8:32] = (20, 30, 120)
    costume[30:40, 14:22] = (210, 170, 150)
    frame = np.full((120, 80, 3), 208, np.uint8)
    frame[16:104, 20:60] = (200, 150, 130)
    cut = costume_rgba(costume)
    if cut.shape[2] != 4 or int(cut[12, 8, 3]) != 0:
        raise SystemExit(f"skin stayed in the costume {cut.shape}")
    white = np.full((90, 50, 3), (0, 255, 0), np.uint8)
    white[15:75, 8:42] = (245, 245, 245)
    white[30:50, 18:32] = (0, 255, 0)
    filled = costume_rgba(white)
    hole = filled[30 - 15, 25 - 8]
    if int(hole[3]) == 0 or int(hole[1]) > int(hole[0]) + 40:
        raise SystemExit(f"white cloth keyed out {hole.tolist()}")
    laid = place(frame, cut, (20, 16, 60, 104))
    if abs(int(laid[0, 0, 0]) - 208) > 2:
        raise SystemExit(f"person leaked {laid[0, 0].tolist()}")
    if np.any(np.all(np.abs(laid.astype(np.int16) - (200, 150, 130)) < 12, axis=2)):
        raise SystemExit("person copied")
    navy = (laid[:, :, 2] > 80) & (laid[:, :, 2] > laid[:, :, 0] + 40)
    if not bool(navy.any()):
        raise SystemExit("costume missed the body")
    print("fit_costume ok")


def main() -> None:
    if len(sys.argv) == 2 and sys.argv[1] == "--self-check":
        self_check()
        return
    if len(sys.argv) != 4:
        raise SystemExit("usage: fit_costume.py costume.png src_dir out_dir")
    count = fit_dirs(Path(sys.argv[1]), Path(sys.argv[2]), Path(sys.argv[3]))
    print(f"fit_costume {count}", flush=True)


if __name__ == "__main__":
    main()
