"""Remove the source outfit, then copy the generated costume onto that spot.

ponytail: skin is a YCbCr box, so a skin-colored costume is left on the source.
The face venv already has OpenCV for the mask. Upgrade path is a clothes segmenter.
"""

from __future__ import annotations

import sys
from pathlib import Path

import numpy as np
import cv2
from PIL import Image, ImageDraw, ImageFilter


def skin_mask(im: np.ndarray) -> np.ndarray:
    r = im[:, :, 0].astype(np.float32)
    g = im[:, :, 1].astype(np.float32)
    b = im[:, :, 2].astype(np.float32)
    y = 0.299 * r + 0.587 * g + 0.114 * b
    cb = 128 - 0.168736 * r - 0.331264 * g + 0.5 * b
    cr = 128 + 0.5 * r - 0.418688 * g - 0.081312 * b
    return (y > 50) & (cb > 77) & (cb < 135) & (cr > 133) & (cr < 173)


def _kernel(radius_at_720: int, shape: tuple[int, ...]) -> np.ndarray:
    height, width = shape[:2]
    radius = max(1, round(radius_at_720 * width / 720))
    radius = min(radius, max(1, min(height, width) // 2 - 1))
    return cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (radius * 2 + 1, radius * 2 + 1))


def _morph(mask: np.ndarray, radius_at_720: int, erode: bool) -> np.ndarray:
    kernel = _kernel(radius_at_720, mask.shape)
    op = cv2.erode if erode else cv2.dilate
    return op(mask.astype(np.uint8), kernel) > 0


def _brown_hair(im: np.ndarray) -> np.ndarray:
    """Brown hair. A black, gray, blue, or green garment is not hair.

    ponytail: chroma only, so black hair on the shoulders can stay. Upgrade path is a hair matte.
    """
    r = im[:, :, 0].astype(np.int16)
    g = im[:, :, 1].astype(np.int16)
    b = im[:, :, 2].astype(np.int16)
    luma = im.astype(np.float32).mean(axis=2)
    spread = np.maximum(np.maximum(r, g), b) - np.minimum(np.minimum(r, g), b)
    return (~skin_mask(im)) & (luma > 18) & (luma < 175) & (spread > 25) & (r > b + 15) & (r >= g)


def _added_hair(src: np.ndarray, edit: np.ndarray, points: list[list[float]]) -> np.ndarray:
    """Hair the edit grew onto skin beside the head. The center of the chest stays clothes.

    ponytail: a strand on the old top comes back as that top. Upgrade path is a hair matte.
    """
    height, width = src.shape[:2]
    empty = np.zeros((height, width), dtype=bool)
    if len(points) < 8:
        return empty
    xs = [p[0] for p in points]
    ys = [p[1] for p in points]
    fw = max(1.0, max(xs) - min(xs))
    fh = max(1.0, max(ys) - min(ys))
    cx = (min(xs) + max(xs)) / 2
    chin = int(max(ys))
    y0 = chin
    y1 = int(min(height, chin + fh * 1.15))
    if y1 <= y0:
        return empty
    halo = empty.copy()
    bands = (
        (int(max(0, cx - fw * 1.7)), int(min(width, cx - fw * 0.28))),
        (int(max(0, cx + fw * 0.28)), int(min(width, cx + fw * 1.7))),
    )
    for x0, x1 in bands:
        if x1 > x0:
            halo[y0:y1, x0:x1] = True
    return halo & skin_mask(src) & _brown_hair(edit)


def _head_keep(shape: tuple[int, ...], points: list[list[float]], src: np.ndarray) -> np.ndarray | None:
    """Face oval plus the hair around it. Those pixels stay the source frame."""
    if len(points) < 8:
        return None
    height, width = shape[:2]
    xs = [p[0] for p in points]
    ys = [p[1] for p in points]
    minx, maxx = min(xs), max(xs)
    miny, maxy = min(ys), max(ys)
    fw = max(1.0, maxx - minx)
    fh = max(1.0, maxy - miny)
    cx = (minx + maxx) / 2
    cy = (miny + maxy) / 2
    mask = Image.new("L", (width, height), 0)
    draw = ImageDraw.Draw(mask)
    draw.ellipse([cx - fw * 1.2, miny - fh * 1.1, cx + fw * 1.2, miny + fh * 0.98], fill=255)
    poly = [(cx + (p[0] - cx) * 1.12, cy + (p[1] - cy) * 1.12) for p in points]
    draw.polygon(poly, fill=255)
    cover = np.asarray(mask) > 127
    luma = src.astype(np.float32).mean(axis=2)
    hairish = ~skin_mask(src) & (luma > 12) & (luma < 210)
    y0 = int(max(0, miny + fh * 0.2))
    # Stop at the chin. A longer band treats the top underneath as hair and leaves it showing.
    y1 = int(min(height, maxy))
    bands = (
        (int(max(0, cx - fw * 1.35)), int(min(width, cx - fw * 0.35))),
        (int(max(0, cx + fw * 0.35)), int(min(width, cx + fw * 1.35))),
    )
    if y1 > y0:
        for x0, x1 in bands:
            if x1 > x0:
                cover[y0:y1, x0:x1] |= hairish[y0:y1, x0:x1]
    # Source hair that already hangs past the chin stays. A new strand does not.
    hang_y1 = int(min(height, maxy + fh * 0.9))
    hx0 = int(max(0, cx - fw * 1.6))
    hx1 = int(min(width, cx + fw * 1.6))
    if hang_y1 > int(maxy) and hx1 > hx0:
        hanging = np.zeros_like(cover)
        hanging[int(maxy) : hang_y1, hx0:hx1] = hairish[int(maxy) : hang_y1, hx0:hx1]
        cover |= _morph(hanging, 4, False)
        cover[int(maxy) :, int(cx - fw * 0.45) : int(cx + fw * 0.45)] = False
        cover |= np.asarray(mask) > 127
    soft = Image.fromarray(cover.astype(np.uint8) * 255).filter(
        ImageFilter.GaussianBlur(max(1, round(height * 0.004)))
    )
    return np.asarray(soft).astype(np.float32) / 255


def _torso(shape: tuple[int, ...], points: list[list[float]], src_skin: np.ndarray) -> np.ndarray:
    """Chest and stomach, where the old top has to come off even if it looks like skin."""
    height, width = shape[:2]
    mask = np.zeros((height, width), dtype=bool)
    if len(points) >= 8:
        xs = [p[0] for p in points]
        ys = [p[1] for p in points]
        fw = max(1.0, max(xs) - min(xs))
        fh = max(1.0, max(ys) - min(ys))
        cx = (min(xs) + max(xs)) / 2
        top = int(max(ys))
        bot = int(min(height, top + fh * 6.5))
        x0 = int(max(0, cx - fw * 1.55))
        x1 = int(min(width, cx + fw * 1.55))
        if bot > top and x1 > x0:
            mask[top:bot, x0:x1] = True
        return mask
    ys, xs = np.where(src_skin)
    if len(xs) < 10:
        return mask
    span = int(ys.max() - ys.min())
    top = int(ys.min() + span * 0.34)
    bot = int(ys.min() + span * 0.92)
    mask[top:bot, int(xs.min()) : int(xs.max()) + 1] = True
    return mask


def _clear_strokes(src: np.ndarray, edit: np.ndarray) -> np.ndarray:
    """Drop a thin black line drawn on the body. A solid dark garment stays."""
    luma_e = edit.astype(np.float32).mean(axis=2)
    luma_s = src.astype(np.float32).mean(axis=2)
    stroke = (luma_e < 45) & (luma_s > 80)
    if not bool(stroke.any()):
        return edit
    # ponytail: a line thinner than ~32px at 720p is a drawn mark. A real dark garment is wider.
    thick = _morph(stroke, 16, True)
    stroke = stroke & ~_morph(thick, 18, False)
    if not bool(stroke.any()):
        return edit
    return cv2.inpaint(np.ascontiguousarray(edit), stroke.astype(np.uint8) * 255, 7, cv2.INPAINT_TELEA)


def _fill_holes(mask: np.ndarray) -> np.ndarray:
    """Fill gaps inside the body. The room outside stays empty."""
    image = np.pad(np.where(mask, np.uint8(255), np.uint8(0)), 1)
    cv2.floodFill(image, None, (0, 0), 128)
    holes = image[1:-1, 1:-1] == 0
    return mask | holes


def _seal(mask: np.ndarray) -> np.ndarray:
    """Close tiny gaps, then fill enclosed holes. The piece stays whole."""
    closed = _morph(_morph(mask, 6, False), 6, True)
    return _fill_holes(closed)


def _cover_old(body: np.ndarray, points: list[list[float]], column: float = 1.35) -> np.ndarray:
    """Grow the new clothes across the old garment. A hole is no longer required.

    ponytail: 48px close at 720, clipped to the torso column. Cloth farther out,
    or a pool bay inside that column, can still be covered. Upgrade path is a clothes segmenter.
    """
    if len(points) < 8:
        return body
    xs = [p[0] for p in points]
    ys = [p[1] for p in points]
    chin = int(max(ys))
    fw = max(1.0, max(xs) - min(xs))
    cx = (min(xs) + max(xs)) / 2
    closed = _morph(_morph(body, 48, False), 48, True)
    added = closed & ~body
    height, width = body.shape
    x0 = int(max(0, cx - fw * column))
    x1 = int(min(width, cx + fw * column))
    if chin >= height or x1 <= x0:
        return body
    added[:chin, :] = False
    added[:, :x0] = False
    added[:, x1:] = False
    return body | added


def _garment(
    src: np.ndarray,
    edit: np.ndarray,
    points: list[list[float]] | None,
    span: float = 6.0,
    width: float = 1.35,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    edit = _clear_strokes(src, edit)
    diff = np.abs(src.astype(np.int16) - edit.astype(np.int16)).max(axis=2)
    src_skin = skin_mask(src)
    edit_skin = skin_mask(edit)
    head = _head_keep(src.shape, points or [], src)
    head_on = head > 0.45 if head is not None else np.zeros(src.shape[:2], dtype=bool)
    if head is not None:
        # The garment only. Grok's redrawn skin is not the body we keep.
        body = _cover_old(_fill_holes(src_skin), points or [], width)
        ys = [p[1] for p in (points or [])]
        top = int(max(ys))
        fh = max(1.0, max(ys) - min(ys))
        bot = int(min(src.shape[0], top + fh * span))
        band = np.zeros(body.shape, dtype=bool)
        if bot > top:
            band[top:bot] = True
        clothes = _seal((~edit_skin) & body & band & ~head_on)
        # The seal closes a skin-colored spot inside the shirt. Punching it back
        # out shows the old outfit through the costume.
        clothes &= ~head_on
        clothes &= ~_added_hair(src, edit, points or [])
        return edit, clothes, head
    filled = _morph(_morph(src_skin, 64, False), 64, True)
    torso = _torso(src.shape, points or [], src_skin)
    bare = src_skin & edit_skin & ~torso
    extra = _morph(src_skin, 28, False) & ~edit_skin & (diff > 18)
    clothes = _fill_holes((filled & ~bare) | extra)
    clothes &= filled | _morph(src_skin, 36, False)
    return edit, clothes, None


def composite_frame(
    src: np.ndarray,
    edit: np.ndarray,
    points: list[list[float]] | None = None,
    clothes: np.ndarray | None = None,
) -> tuple[np.ndarray, str]:
    """Lay the garment on the source body. The face, skin, and room stay the source."""
    if edit.shape[:2] != src.shape[:2]:
        edit = np.asarray(
            Image.fromarray(edit).resize((src.shape[1], src.shape[0]), Image.Resampling.LANCZOS)
        )
    if clothes is None:
        edit, clothes, head = _garment(src, edit, points)
    else:
        edit = _clear_strokes(src, edit)
        head = _head_keep(src.shape, points or [], src)
        head_on = head > 0.45 if head is not None else np.zeros(src.shape[:2], dtype=bool)
        clothes = clothes & ~head_on
    if float(clothes.mean()) < 0.004:
        return src, "kept"
    # ponytail: inpainting leftover source color inside the clothes left black
    # rectangles. A clothes segmenter can repaint those pixels without a hole.
    blur = max(2, round(src.shape[1] / 400))
    alpha = (
        np.asarray(
            Image.fromarray(clothes.astype(np.uint8) * 255).filter(ImageFilter.GaussianBlur(blur))
        ).astype(np.float32)
        / 255
    )
    # The cloth itself stays solid. Only the rim feathers, so it cannot turn clear.
    alpha[clothes] = 1
    if head is not None:
        alpha *= 1 - head
    out = np.clip(
        np.rint(src.astype(np.float32) * (1 - alpha[..., None]) + edit.astype(np.float32) * alpha[..., None]),
        0,
        255,
    ).astype(np.uint8)
    return out, "clothes"


def _frames(directory: Path) -> list[Path]:
    frames = sorted(directory.glob("*.png"))
    if not frames:
        raise SystemExit(f"No frames in {directory.name}")
    return frames


def _detector():
    from face_landmarker import MODEL, oval_order

    if not MODEL.is_file():
        return None
    import mediapipe as mp
    from mediapipe.tasks import python as mpt
    from mediapipe.tasks.python import vision

    options = vision.FaceLandmarkerOptions(
        base_options=mpt.BaseOptions(model_asset_path=str(MODEL)),
        running_mode=vision.RunningMode.IMAGE,
        num_faces=1,
    )
    return mp, vision.FaceLandmarker.create_from_options(options), oval_order()


def _load_pair(src_path: Path, edit_path: Path) -> tuple[np.ndarray, np.ndarray]:
    src = np.asarray(Image.open(src_path).convert("RGB"))
    edit = np.asarray(Image.open(edit_path).convert("RGB"))
    return src, edit


def _face_points(opened, detector, src: np.ndarray) -> list[list[float]]:
    if not opened or detector is None:
        return []
    mp, _, order = opened
    image = mp.Image(image_format=mp.ImageFormat.SRGB, data=np.ascontiguousarray(src))
    found = detector.detect(image)
    if not found.face_landmarks:
        return []
    lm = found.face_landmarks[0]
    height, width = src.shape[:2]
    return [[lm[k].x * width, lm[k].y * height] for k in order]


def composite_dirs(src_dir: Path, edit_dir: Path, out_dir: Path, span: float = 6.0, width: float = 1.35) -> int:
    """Dress one frame, then the next. Frames are not blended together."""
    src_frames = _frames(src_dir)
    edit_frames = _frames(edit_dir)
    if len(src_frames) != len(edit_frames):
        raise SystemExit(f"Frame count {len(src_frames)} != {len(edit_frames)}")
    out_dir.mkdir(parents=True, exist_ok=True)
    opened = _detector()
    detector = opened[1] if opened else None
    try:
        written = 0
        for src_path, edit_path in zip(src_frames, edit_frames):
            src, edit = _load_pair(src_path, edit_path)
            points = _face_points(opened, detector, src)
            edit, clothes, _head = _garment(src, edit, points, span, width)
            plate, _mode = composite_frame(src, edit, points, clothes)
            Image.fromarray(plate).save(out_dir / src_path.name)
            written += 1
        return written
    finally:
        if detector is not None:
            detector.close()


def self_check() -> None:
    src = np.full((120, 80, 3), 128, np.uint8)
    src[10:110, 25:55] = (200, 150, 130)
    edit = np.full((120, 80, 3), 118, np.uint8)
    edit[10:110, 25:55] = (200, 150, 130)
    edit[40:80, 25:55] = (180, 20, 40)
    edit[12:36, 30:50] = (180, 120, 100)
    plate, mode = composite_frame(src, edit)
    if mode != "clothes":
        raise SystemExit(f"mode {mode}")
    if abs(int(plate[0, 0, 0]) - 128) > 2:
        raise SystemExit(f"background {plate[0, 0].tolist()}")
    if abs(int(plate[20, 40, 0]) - 200) > 8:
        raise SystemExit(f"face {plate[20, 40].tolist()}")
    if int(plate[60, 40, 0]) < 150 or int(plate[60, 40, 1]) > 60:
        raise SystemExit(f"clothes {plate[60, 40].tolist()}")
    replaced = np.full((120, 80, 3), (20, 40, 180), np.uint8)
    replaced[10:110, 25:55] = (180, 20, 40)
    kept_bg, kept_mode = composite_frame(src, replaced)
    if kept_mode != "clothes" or abs(int(kept_bg[0, 0, 0]) - 128) > 2:
        raise SystemExit("scene replace overwrote the plate")
    hairy = src.copy()
    blond = edit.copy()
    hairy[4:10, 30:50] = (30, 18, 12)
    blond[4:10, 30:50] = (220, 190, 80)
    oval = [[32, 14], [40, 12], [48, 14], [50, 24], [48, 34], [40, 36], [32, 34], [30, 24]]
    locked, _locked_mode = composite_frame(hairy, blond, oval)
    if abs(int(locked[6, 40, 0]) - 30) > 8:
        raise SystemExit(f"hair {locked[6, 40].tolist()}")
    under = hairy.copy()
    under[48:58, 34:46] = (120, 40, 90)
    white = blond.copy()
    white[48:58, 34:46] = (235, 230, 220)
    covered = composite_frame(under, white, oval)[0]
    if int(covered[52, 40, 0]) < 180:
        raise SystemExit(f"underwear showing {covered[52, 40].tolist()}")
    if abs(int(covered[6, 40, 0]) - 30) > 8:
        raise SystemExit(f"hair moved {covered[6, 40].tolist()}")
    worn = src.copy()
    worn[48:58, 32:48] = (30, 40, 140)
    fresh = edit.copy()
    fresh[48:58, 32:48] = (180, 20, 40)
    stripped, stripped_mode = composite_frame(worn, fresh)
    if stripped_mode != "clothes" or int(stripped[52, 40, 2]) > 80:
        raise SystemExit(f"old clothes kept {stripped[52, 40].tolist()}")
    marked = edit.copy()
    marked[58:62, 39:42] = (0, 0, 0)
    cleaned, _cleaned_mode = composite_frame(src, marked)
    if int(cleaned[60, 40, 0]) < 100:
        raise SystemExit(f"black stroke kept {cleaned[60, 40].tolist()}")
    skirt = edit.copy()
    skirt[100:104, 25:55] = (20, 20, 160)
    skinned = composite_frame(src, skirt)[0]
    if int(skinned[102, 40, 2]) < 120:
        raise SystemExit(f"skirt {skinned[102, 40].tolist()}")
    limb = edit.copy()
    limb[106:110, 30:50] = (220, 160, 140)
    kept_limb = composite_frame(src, limb)[0]
    if abs(int(kept_limb[108, 40, 0]) - 200) > 12:
        raise SystemExit(f"limb {kept_limb[108, 40].tolist()}")
    handed = composite_frame(src, edit, oval)[0]
    if int(handed[70, 40, 0]) < 150 or int(handed[70, 40, 1]) > 60:
        raise SystemExit(f"hand through clothes {handed[70, 40].tolist()}")
    fat = edit.copy()
    fat[90:100, 10:70] = (200, 150, 130)
    fat[90:100, 30:50] = (180, 20, 40)
    shaped = composite_frame(src, fat, oval)[0]
    if abs(int(shaped[95, 12, 0]) - 128) > 8:
        raise SystemExit(f"leg thickened {shaped[95, 12].tolist()}")
    covered = np.ones(src.shape[:2], dtype=bool)
    kept_face = composite_frame(src, edit, oval, covered)[0]
    if abs(int(kept_face[20, 40, 0]) - 200) > 12:
        raise SystemExit(f"face replaced {kept_face[20, 40].tolist()}")
    if int(shaped[95, 40, 0]) < 150:
        raise SystemExit(f"leg cloth {shaped[95, 40].tolist()}")
    holed = src.copy()
    holed[64:78, 36:42] = (20, 140, 40)
    patched = edit.copy()
    patched[64:78, 36:42] = (180, 20, 40)
    sealed = composite_frame(holed, patched, oval)[0]
    if int(sealed[70, 39, 0]) < 150 or int(sealed[70, 39, 1]) > 60:
        raise SystemExit(f"old garment hole {sealed[70, 39].tolist()}")
    if abs(int(sealed[0, 0, 0]) - 128) > 2:
        raise SystemExit(f"hole fill reached the room {sealed[0, 0].tolist()}")
    leftover = src.copy()
    leftover[64:78, 36:42] = (20, 140, 40)
    still = edit.copy()
    still[64:78, 36:42] = (20, 140, 40)
    cleared = composite_frame(leftover, still, oval)[0]
    if abs(int(cleared[70, 39, 1]) - 140) > 25:
        raise SystemExit(f"clothes piece was punched out {cleared[70, 39].tolist()}")
    torso = np.zeros((160, 120), dtype=bool)
    torso[20:150, 40:80] = True
    torso[80:92, 40:62] = False
    grown = _cover_old(torso, [[50, 30], [70, 28], [78, 36], [74, 48], [60, 52], [46, 48], [42, 36], [48, 32]])
    if not bool(grown[86, 50]):
        raise SystemExit("old garment was not covered")
    if bool(grown[0, 0]):
        raise SystemExit("torso cover includes the room")
    strand = edit.copy()
    strand[46:52, 28:34] = (80, 40, 20)
    bare = composite_frame(src, strand, oval)[0]
    if int(bare[48, 30, 0]) < 160:
        raise SystemExit(f"added hair stayed {bare[48, 30].tolist()}")
    navy = edit.copy()
    navy[50:70, 34:48] = (20, 30, 90)
    dress = composite_frame(src, navy, oval)[0]
    if int(dress[60, 40, 0]) > 80:
        raise SystemExit(f"dress was treated as hair {dress[60, 40].tolist()}")
    charcoal = edit.copy()
    charcoal[46:60, 26:34] = (35, 35, 38)
    shirt = composite_frame(src, charcoal, oval)[0]
    if int(shirt[52, 30, 0]) > 80:
        raise SystemExit(f"black shirt treated as hair {shirt[52, 30].tolist()}")
    rewritten = src.copy()
    rewritten[10:110, 25:55] = (230, 190, 160)
    rewritten[12:36, 30:50] = (180, 120, 100)
    rewritten[48:78, 30:50] = (20, 30, 90)
    kept_body = composite_frame(src, rewritten, oval)[0]
    if abs(int(kept_body[90, 40, 0]) - 200) > 12:
        raise SystemExit(f"body replaced {kept_body[90, 40].tolist()}")
    if int(kept_body[60, 40, 2]) < 70:
        raise SystemExit(f"dress missing {kept_body[60, 40].tolist()}")
    bikini = src.copy()
    bikini[56:66, 36:44] = (180, 20, 40)
    shirt = edit.copy()
    shirt[48:78, 30:50] = (20, 30, 90)
    shirt[60, 40] = (210, 170, 150)
    laid = composite_frame(bikini, shirt, oval)[0]
    if int(laid[60, 40, 0]) > 160 and int(laid[60, 40, 1]) < 50:
        raise SystemExit(f"old outfit through the shirt {laid[60, 40].tolist()}")
    from tempfile import TemporaryDirectory

    with TemporaryDirectory() as raw:
        root = Path(raw)
        src_dir, edit_dir, out_dir = root / "src", root / "edit", root / "out"
        for folder in (src_dir, edit_dir, out_dir):
            folder.mkdir()
        still = np.full((40, 30, 3), 128, np.uint8)
        still[8:36, 10:20] = (200, 150, 130)
        red = still.copy()
        red[16:30, 10:20] = (180, 20, 40)
        blue = still.copy()
        blue[16:30, 10:20] = (20, 20, 180)
        Image.fromarray(still).save(src_dir / "0001.png")
        Image.fromarray(still).save(src_dir / "0002.png")
        Image.fromarray(red).save(edit_dir / "0001.png")
        Image.fromarray(blue).save(edit_dir / "0002.png")
        if composite_dirs(src_dir, edit_dir, out_dir) != 2:
            raise SystemExit("frame count")
        alone = np.asarray(Image.open(out_dir / "0002.png"))
        if int(alone[22, 15, 2]) < 150:
            raise SystemExit(f"frame borrowed its neighbor {alone[22, 15].tolist()}")
    shown = src.copy()
    shown[60, 40] = (0, 255, 0)
    solid = composite_frame(shown, edit, oval)[0]
    if abs(int(solid[60, 40, 0]) - int(edit[60, 40, 0])) > 8:
        raise SystemExit(f"clothes went clear {solid[60, 40].tolist()}")
    hole = np.zeros((20, 20), dtype=bool)
    hole[2:18, 2:18] = True
    hole[8:12, 8:12] = False
    if not _seal(hole)[10, 10]:
        raise SystemExit("hole stayed")
    print("keep_clothes ok")


def _fit_args(argv: list[str]) -> tuple[list[str], float, float]:
    span, width = 6.0, 1.35
    rest: list[str] = []
    i = 0
    while i < len(argv):
        if argv[i] == "--span" and i + 1 < len(argv):
            span = min(8.0, max(3.0, float(argv[i + 1])))
            i += 2
        elif argv[i] == "--width" and i + 1 < len(argv):
            width = min(1.8, max(1.0, float(argv[i + 1])))
            i += 2
        else:
            rest.append(argv[i])
            i += 1
    return rest, span, width


def main() -> None:
    if len(sys.argv) == 2 and sys.argv[1] == "--self-check":
        self_check()
        return
    rest, span, width = _fit_args(sys.argv[1:])
    if len(rest) != 3:
        raise SystemExit("usage: keep_clothes.py src_dir edit_dir out_dir [--span N --width N]")
    count = composite_dirs(Path(rest[0]), Path(rest[1]), Path(rest[2]), span, width)
    print(f"keep_clothes {count}", flush=True)


if __name__ == "__main__":
    main()
