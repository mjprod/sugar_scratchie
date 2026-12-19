"""Keep the source person's skin color, face, and body on every edit.

Skin is sampled from the face, so a garment cannot tint it. The torso is
widened only when the new chest is narrower and the pose still lines up.
Cap is 1.22. A 1.7 stretch ballooned shoulders, so that stays off.
The source head is pasted back with scale and position only. It is not
rotated: leveling the eyes is what left the head crooked. Hair and ears
come with the face. A turned or side-view generation is still replaced,
because a redrawn face was not the same person.
ponytail: one paste plus a box over the hair. Ears wider than about half
a face, or hair below the chin, stay generated. Upgrade path is a hair matte.
"""
import json
import math
import subprocess
import sys
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFilter

FACE_PY = Path.home() / ".local/share/sugar-dress-face/bin/python"
FACE_SCRIPT = Path(__file__).with_name("face_landmarker.py")
EXTRACT = Path(__file__).with_name("extract_person.py")
CLOTHES = Path(__file__).with_name("extract_clothes.py")
LEFFA_PY = Path.home() / ".local/share/Leffa/.venv/bin/python"
# ATR ids. Torso cloth is copied. A limb pixel is copied only when it is not skin.
WORN_IDS = (4, 5, 6, 7, 8, 17)
HAT_ID = 1
FACE_ID = 11
HAIR_ID = 2
MAX_BODY = 1.22
# Gray bikini and lingerie only. The edit often draws the breast at about half
# the source width, and the shoulder measurement below never sees that.
# ponytail: 2.0 puts a half-width bust back to the source width. Wider than
# that is a bad matte, not a chest, so stop there.
BUST_CAP = 2.0
# The body outline matches. The hanging lower edge and the side of the breast
# are drawn inside the original. Move only those, a little past the original.
# ponytail: fixed face-height shift, not a measured breast. A wide stretch flattened the chest.
CURVE_DROP = 0.14
SIDE_OUT = 0.10


def channels(rgb):
    r = rgb[:, :, 0].astype(np.float32)
    g = rgb[:, :, 1].astype(np.float32)
    b = rgb[:, :, 2].astype(np.float32)
    y = 0.299 * r + 0.587 * g + 0.114 * b
    cb = 128 - 0.168736 * r - 0.331264 * g + 0.5 * b
    cr = 128 + 0.5 * r - 0.418688 * g - 0.081312 * b
    chroma = np.hypot(cb - 128, cr - 128)
    return r, g, b, y, cb, cr, chroma


def skin_mask(rgb, chroma_lo, chroma_hi, red_gap=70):
    r, g, b, y, cb, cr, chroma = channels(rgb)
    return (
        (cr > cb + 2)
        & (chroma > chroma_lo)
        & (chroma < chroma_hi)
        & (y > 80)
        & (y < 235)
        & (g + 8 >= b)
        & ((r - g) > 8)
        & ((r - g) < red_gap)
    )


def median(values):
    if values.size == 0:
        return None
    return float(np.median(values))


def blur(mask, radius):
    """Separable box blur. ponytail: one pass, not a bilateral filter."""
    weight = mask.astype(np.float32)
    if radius < 1:
        return weight
    kernel = np.ones(radius * 2 + 1, np.float32)
    kernel /= kernel.sum()
    horizontal = np.apply_along_axis(lambda row: np.convolve(row, kernel, mode="same"), 1, weight)
    return np.apply_along_axis(lambda row: np.convolve(row, kernel, mode="same"), 0, horizontal)


def face_marks(path):
    if not FACE_PY.is_file() or not FACE_SCRIPT.is_file():
        return [], []
    run = subprocess.run(
        [str(FACE_PY), str(FACE_SCRIPT), str(path)],
        capture_output=True,
        text=True,
    )
    if run.returncode != 0 or not run.stdout.strip():
        return [], []
    data = json.loads(run.stdout)
    points = data.get("points") or []
    eyes = data.get("eyes") or []
    nose = data.get("nose")
    if len(points) < 8:
        return [], [], None
    if not (isinstance(nose, list) and len(nose) == 2):
        nose = None
    return points, eyes if len(eyes) == 2 else [], nose


def face_points(path):
    points, _eyes, _nose = face_marks(path)
    return points


def source_yaw(points, nose):
    """How far the nose sits off the middle of the face, in degrees."""
    if not nose or len(points) < 8:
        return None
    xs = [p[0] for p in points]
    width = max(xs) - min(xs)
    if width < 4:
        return None
    offset = nose[0] - (min(xs) + max(xs)) / 2
    return abs(math.degrees(math.atan2(offset, width * 0.5)))


def pose_keeps_face(points, nose, limit=30):
    """A mild angle can keep the original face. A side view is redrawn.
    ponytail: nose offset from the face oval, not a 3D head pose.
    Upgrade path is the landmarker yaw.
    """
    yaw = source_yaw(points, nose)
    return yaw is not None and yaw <= limit


def face_box(path):
    points = face_points(path)
    if len(points) < 8:
        return None
    xs = [p[0] for p in points]
    ys = [p[1] for p in points]
    return min(xs), min(ys), max(xs), max(ys)


def face_rect(points):
    if len(points) < 3:
        return None
    xs = [p[0] for p in points]
    ys = [p[1] for p in points]
    x0, y0, x1, y1 = min(xs), min(ys), max(xs), max(ys)
    w, h = x1 - x0, y1 - y0
    if w < 8 or h < 8:
        return None
    return x0, y0, w, h


def face_similarity(src, dst):
    """Map src oval onto dst. x' = a x + c y + tx, y' = b x + d y + ty."""
    n = len(src)
    if n < 8 or n != len(dst):
        return None
    sx = sy = dx = dy = 0.0
    for s, d in zip(src, dst):
        sx += s[0]
        sy += s[1]
        dx += d[0]
        dy += d[1]
    sx /= n
    sy /= n
    dx /= n
    dy /= n
    spread = dot = cross = 0.0
    for s, d in zip(src, dst):
        x, y = s[0] - sx, s[1] - sy
        u, v = d[0] - dx, d[1] - dy
        spread += x * x + y * y
        dot += x * u + y * v
        cross += x * v - y * u
    if spread < 1:
        return None
    norm = float(np.hypot(dot, cross))
    if norm < 1e-3:
        return None
    scale = norm / spread
    cos = dot / norm
    sin = cross / norm
    a = scale * cos
    b = scale * sin
    c = -b
    d = a
    tx = dx - (a * sx + c * sy)
    ty = dy - (b * sx + d * sy)
    err = 0.0
    for s, p in zip(src, dst):
        err += float(np.hypot(a * s[0] + c * s[1] + tx - p[0], b * s[0] + d * s[1] + ty - p[1]))
    turn = abs(math.degrees(math.atan2(sin, cos)))
    return a, b, c, d, tx, ty, scale, turn, err / n


def _pair(eyes):
    a, b = eyes
    if a[0] > b[0]:
        a, b = b, a
    return a, b


def _into(pts, src_shape, dst_shape):
    if not pts:
        return pts
    sh, sw = src_shape[:2]
    dh, dw = dst_shape[:2]
    if (sh, sw) == (dh, dw):
        return pts
    return [[p[0] * dw / sw, p[1] * dh / sh] for p in pts]


def face_anchor(pose, ref_pts, gen_pts, ref_shape, gen_shape):
    """Clothes edits keep the original face position. Posing follows the new head."""
    if pose and len(gen_pts) >= 8:
        return gen_pts
    if len(ref_pts) >= 8:
        return _into(ref_pts, ref_shape, gen_shape)
    return gen_pts


def _eye_roll(src_eyes, dst_eyes):
    """How far the new head's eyes tilt relative to the source face.

    ponytail: clamped to 30 degrees so a bad landmark pair cannot spin the head.
    """
    if not src_eyes or not dst_eyes or len(src_eyes) != 2 or len(dst_eyes) != 2:
        return 0.0
    left, right = _pair(src_eyes)
    dst_left, dst_right = _pair(dst_eyes)
    src_span = math.hypot(right[0] - left[0], right[1] - left[1])
    dst_span = math.hypot(dst_right[0] - dst_left[0], dst_right[1] - dst_left[1])
    if src_span < 4 or dst_span < 4:
        return 0.0
    src_ang = math.atan2(right[1] - left[1], right[0] - left[0])
    dst_ang = math.atan2(dst_right[1] - dst_left[1], dst_right[0] - dst_left[0])
    roll = dst_ang - src_ang
    while roll > math.pi:
        roll -= 2 * math.pi
    while roll < -math.pi:
        roll += 2 * math.pi
    cap = math.radians(30)
    return max(-cap, min(cap, roll))


def _head_cap(pts):
    """Hair and ears above the chin. The new neckline stays below this box.

    ponytail: a fixed box, not a hair segmenter. An ear tip past the box stays generated.
    """
    xs = [p[0] for p in pts]
    ys = [p[1] for p in pts]
    x0, x1 = min(xs), max(xs)
    y0, y1 = min(ys), max(ys)
    fw, fh = max(1.0, x1 - x0), max(1.0, y1 - y0)
    cx = (x0 + x1) / 2
    side = fw * 0.5
    top = y0 - fh * 0.95
    return [
        [cx - fw * 0.5 - side, y0 + fh * 0.35],
        [cx - fw * 0.5 - side, top + fh * 0.2],
        [cx - fw * 0.25, top],
        [cx + fw * 0.25, top],
        [cx + fw * 0.5 + side, top + fh * 0.2],
        [cx + fw * 0.5 + side, y0 + fh * 0.35],
        [cx + fw * 0.42, y1],
        [cx - fw * 0.42, y1],
    ]


def _cover_mask(w, h, groups, blur_r):
    mask = Image.new("L", (w, h), 0)
    draw = ImageDraw.Draw(mask)
    for points, grow in groups:
        if len(points) < 3:
            continue
        cx = sum(p[0] for p in points) / len(points)
        cy = sum(p[1] for p in points) / len(points)
        poly = [(cx + (p[0] - cx) * grow, cy + (p[1] - cy) * grow) for p in points]
        draw.polygon(poly, fill=255)
    return mask.filter(ImageFilter.GaussianBlur(blur_r))


def paste_face(generated, reference, src_pts, dst_pts, src_eyes=None, dst_eyes=None, flat=False, hair=True, matte=None):
    """Put the source head back, rolled so the eyes match the generated head.

    ponytail: the hair box is still a fixed polygon. `matte` drops the
    original backdrop inside that box. Upgrade path is a hair matte.
    """
    _ = flat
    h, w = generated.shape[:2]
    rh, rw = reference.shape[:2]
    if len(src_pts) < 8 or len(dst_pts) < 8:
        return generated, "face kept"
    ref_img = Image.fromarray(reference, mode="RGB")
    pts = src_pts
    eyes = src_eyes
    if (rh, rw) != (h, w):
        ref_img = ref_img.resize((w, h), Image.Resampling.BICUBIC)
        pts = [[p[0] * w / rw, p[1] * h / rh] for p in src_pts]
        if eyes:
            eyes = [[p[0] * w / rw, p[1] * h / rh] for p in eyes]
    src = face_rect(pts)
    dst = face_rect(dst_pts)
    if src is None or dst is None:
        return generated, "face kept"
    if dst[2] * dst[3] > w * h * 0.5:
        return generated, "face kept"
    fit = face_similarity(pts, dst_pts)
    if fit is None and not flat:
        return generated, "face kept"
    if fit is not None and not (0.2 <= fit[6] <= 2.8):
        return generated, "face kept"
    src_cx = src[0] + src[2] / 2
    src_cy = src[1] + src[3] / 2
    dst_cx = dst[0] + dst[2] / 2
    dst_cy = dst[1] + dst[3] / 2
    face_scale = dst[3] / src[3]
    roll = _eye_roll(eyes, dst_eyes)
    if eyes and dst_eyes and len(eyes) == 2 and len(dst_eyes) == 2:
        left, right = _pair(eyes)
        dst_left, dst_right = _pair(dst_eyes)
        src_span = math.hypot(right[0] - left[0], right[1] - left[1])
        dst_span = math.hypot(dst_right[0] - dst_left[0], dst_right[1] - dst_left[1])
        if src_span >= 4 and dst_span >= 4 and 0.5 <= dst_span / src_span <= 2:
            face_scale = dst_span / src_span
            src_cx = (left[0] + right[0]) / 2
            src_cy = (left[1] + right[1]) / 2
            dst_cx = (dst_left[0] + dst_right[0]) / 2
            dst_cy = (dst_left[1] + dst_right[1]) / 2
    ct, st = math.cos(roll), math.sin(roll)
    inv = 1 / face_scale
    coeffs = (
        ct * inv,
        st * inv,
        src_cx - (ct * dst_cx + st * dst_cy) * inv,
        -st * inv,
        ct * inv,
        src_cy - (-st * dst_cx + ct * dst_cy) * inv,
    )
    warped = np.asarray(ref_img.transform((w, h), Image.AFFINE, coeffs, resample=Image.Resampling.BICUBIC))

    def fwd(p):
        dx, dy = p[0] - src_cx, p[1] - src_cy
        return (
            face_scale * (ct * dx - st * dy) + dst_cx,
            face_scale * (st * dx + ct * dy) + dst_cy,
        )

    blur_r = max(1, round(dst[3] * 0.025))
    groups = [([fwd(p) for p in pts], 1.06)]
    groups.append((dst_pts, 1.04))
    if hair:
        groups.append((_head_cap(dst_pts), 1.0))
    mask = _cover_mask(w, h, groups, blur_r)
    px, py = int(round(dst_cx)), int(round(dst_cy))
    if px < 0 or py < 0 or px >= w or py >= h or mask.getpixel((px, py)) < 200:
        return generated, "face kept"
    alpha = np.asarray(mask).astype(np.float32)[:, :, None] / 255
    if matte is not None and getattr(matte, "shape", None) and matte.shape[:2] == (rh, rw):
        matte_img = Image.fromarray(matte, mode="L")
        if (rh, rw) != (h, w):
            matte_img = matte_img.resize((w, h), Image.Resampling.BILINEAR)
        warped_matte = np.asarray(
            matte_img.transform((w, h), Image.AFFINE, coeffs, resample=Image.Resampling.BILINEAR)
        ).astype(np.float32) / 255
        alpha *= warped_matte[:, :, None]
    out = np.clip(np.rint(generated * (1 - alpha) + warped * alpha), 0, 255).astype(np.uint8)
    return out, "face pasted"


def sample_view(reference, face):
    h, w = reference.shape[:2]
    if face:
        x0, y0, x1, y1 = face
        dx = (x1 - x0) * 0.12
        dy = (y1 - y0) * 0.15
        xa = max(0, int(x0 + dx))
        xb = min(w, int(x1 - dx))
        ya = max(0, int(y0 + dy))
        yb = min(h, int(y1 - dy))
        if xb - xa >= 4 and yb - ya >= 4:
            return reference[ya:yb, xa:xb]
    return reference[: max(8, int(h * 0.22))]


def hold_skin_grade(generated, reference, gen_person, ref_person):
    """Shift generated skin onto the source skin's brightness and color. Clothes stay.

    ponytail: one median offset, capped at 80 brightness and 24 color. Local shading stays.
    Upgrade path is a local match when the body light and the face light differ on purpose.
    """
    if (
        gen_person is None
        or ref_person is None
        or gen_person.shape[:2] != generated.shape[:2]
        or ref_person.shape[:2] != reference.shape[:2]
    ):
        return generated, "grade kept"
    ref_skin = skin_mask(reference, 6, 52) & (ref_person > 32)
    gen_r, gen_g, gen_b, gen_y, gen_cb, gen_cr, _ = channels(generated)
    cloth = (gen_b > gen_g + 12) | ((gen_r - gen_g > 90) & (gen_g < 100))
    hard = skin_mask(generated, 8, 58, red_gap=95) & ~cloth & (gen_person > 32)
    if int(ref_skin.sum()) < 32 or int(hard.sum()) < 32:
        return generated, "grade kept"
    _, _, _, ref_y, ref_cb, ref_cr, _ = channels(reference)
    dy = max(-80.0, min(80.0, median(ref_y[ref_skin]) - median(gen_y[hard])))
    dcb = max(-24.0, min(24.0, median(ref_cb[ref_skin]) - median(gen_cb[hard])))
    dcr = max(-24.0, min(24.0, median(ref_cr[ref_skin]) - median(gen_cr[hard])))
    weight = np.where(cloth | (gen_person <= 32), 0, blur(hard, 2))
    y = gen_y + dy
    cb = gen_cb + dcb
    cr = gen_cr + dcr
    out_r = np.clip(np.rint(y + 1.402 * (cr - 128)), 0, 255)
    out_g = np.clip(np.rint(y - 0.344136 * (cb - 128) - 0.714136 * (cr - 128)), 0, 255)
    out_b = np.clip(np.rint(y + 1.772 * (cb - 128)), 0, 255)
    mix = weight[:, :, None]
    painted = np.stack([out_r, out_g, out_b], axis=2)
    out = np.clip(np.rint(generated.astype(np.float32) * (1 - mix) + painted * mix), 0, 255).astype(np.uint8)
    return out, "grade held"


def match_skin(generated, reference, face=None, person=None):
    # No silhouette means the room would be painted. Leave the picture alone.
    if person is None or person.shape[:2] != generated.shape[:2]:
        return generated, "kept generated"
    view = sample_view(reference, face)
    _, _, _, ref_y, ref_cb, ref_cr, _ = channels(view)
    ref_skin = skin_mask(view, 6, 52)
    if int(ref_skin.sum()) < 32:
        return generated, "kept generated"
    kept = ref_y[ref_skin]
    lo, hi = np.percentile(kept, [30, 75])
    mid = ref_skin & (ref_y >= lo) & (ref_y <= hi)
    if int(mid.sum()) < 32:
        mid = ref_skin
    target_y = median(ref_y[mid])
    target_cb = median(ref_cb[mid])
    target_cr = median(ref_cr[mid])
    ref_spread = float(np.std(ref_y[mid]))
    gen_r, gen_g, gen_b, gen_y, _, _, _ = channels(generated)
    hard = skin_mask(generated, 8, 58, red_gap=95)
    cloth = (gen_b > gen_g + 12) | ((gen_r - gen_g > 90) & (gen_g < 100))
    on_person = person > 32
    hard = hard & ~cloth & on_person
    if int(hard.sum()) < 32:
        return generated, "kept generated"
    weight = blur(hard, 2)
    weight = np.where(cloth | ~on_person, 0, weight)
    gen_spread = float(np.std(gen_y[hard]))
    scale = 1.0
    if ref_spread >= 4 and gen_spread >= 4:
        # The body is often much brighter than the face. Pull that gap down
        # to the source face, instead of keeping the generated wash-out.
        scale = min(1.0, max(0.35, ref_spread / gen_spread))
    mid_y = median(gen_y[hard])
    y = target_y + (gen_y - mid_y) * scale
    cb = np.full(y.shape, target_cb, np.float32)
    cr = np.full(y.shape, target_cr, np.float32)
    out_r = np.clip(np.rint(y + 1.402 * (cr - 128)), 0, 255)
    out_g = np.clip(np.rint(y - 0.344136 * (cb - 128) - 0.714136 * (cr - 128)), 0, 255)
    out_b = np.clip(np.rint(y + 1.772 * (cb - 128)), 0, 255)
    mix = weight[:, :, None]
    painted = np.stack([out_r, out_g, out_b], axis=2)
    out = generated.astype(np.float32) * (1 - mix) + painted * mix
    return np.clip(np.rint(out), 0, 255).astype(np.uint8), "skin matched"


def bounds(person):
    ys, xs = np.nonzero(person > 16)
    if xs.size < 80:
        return None
    return int(xs.min()), int(ys.min()), int(xs.max()), int(ys.max())


def torso_chord(person, y, min_x, max_x):
    h, w = person.shape
    if y < 0 or y >= h:
        return None
    cx = (min_x + max_x) // 2
    row = person[y]
    if row[cx] <= 16:
        return None
    left = cx
    right = cx
    while left > 0 and row[left - 1] > 16:
        left -= 1
    while right < w - 1 and row[right + 1] > 16:
        right += 1
    if right - left < 4:
        return None
    return left, right


def band_width(person, box, y0, y1):
    widths = []
    for y in range(max(box[1], int(y0)), min(box[3], int(np.ceil(y1))) + 1):
        chord = torso_chord(person, y, box[0], box[2])
        if chord:
            widths.append(chord[1] - chord[0] + 1)
    if not widths:
        return None
    return max(widths)


def bust_band(box):
    """Below the shoulders, where the breast is the wide part. 0.16–0.30 is the shoulder line."""
    top = box[1]
    body_h = box[3] - box[1] + 1
    return top + body_h * 0.27, top + body_h * 0.36


def bust_widths(person, box):
    y0, y1 = bust_band(box)
    widths = []
    for y in range(max(box[1], int(y0)), min(box[3], int(np.ceil(y1))) + 1):
        chord = torso_chord(person, y, box[0], box[2])
        if chord:
            widths.append(chord[1] - chord[0] + 1)
    return widths


def bust_scale(src, dst):
    """Widen a gray-path bust back toward the source. Never shrink. 1 means leave it."""
    left = bounds(src)
    right = bounds(dst)
    if not left or not right:
        return 1.0
    src_h = left[3] - left[1] + 1
    dst_h = right[3] - right[1] + 1
    if src_h < 8 or dst_h < 8 or abs(src_h - dst_h) / src_h > 0.45:
        return 1.0
    if abs((left[0] + left[2]) - (right[0] + right[2])) / 2 > src.shape[1] * 0.18:
        return 1.0
    src_w = bust_widths(src, left)
    dst_w = bust_widths(dst, right)
    if len(src_w) < 3 or len(dst_w) < 3:
        return 1.0
    src_bust = sorted(src_w)[len(src_w) // 2]
    dst_bust = sorted(dst_w)[len(dst_w) // 2]
    ratio = (src_bust / src_h) / (dst_bust / dst_h)
    if ratio < 1.06:
        return 1.0
    return min(ratio, BUST_CAP)


def fit_bust(rgb, matte, scale):
    """Stretch the bust band out to the source width. Shoulders and waist stay."""
    if scale < 1.06:
        return rgb
    box = bounds(matte)
    if not box:
        return rgb
    y0, y1 = bust_band(box)
    h, w = matte.shape
    y_lo = max(0, int(y0))
    y_hi = min(h - 1, int(np.ceil(y1)))
    chords = []
    for y in range(y_lo, y_hi + 1):
        chord = torso_chord(matte, y, box[0], box[2])
        if chord:
            chords.append(chord)
    if len(chords) < 3:
        return rgb
    widths = sorted(chord[1] - chord[0] + 1 for chord in chords)
    column = widths[len(widths) // 2]
    mid = chords[len(chords) // 2]
    cx = (mid[0] + mid[1]) / 2
    out = np.array(rgb, copy=True)
    span = max(1, y_hi - y_lo)
    for y in range(y_lo, y_hi + 1):
        gain = 1 - abs((y - y_lo) / span * 2 - 1)
        gain = gain * gain * (3 - 2 * gain)
        if gain < 0.02:
            continue
        local = 1 + (scale - 1) * gain
        new_half = column / 2 * local
        x0 = max(0, int(np.floor(cx - new_half)))
        x2 = min(w - 1, int(np.ceil(cx + new_half)))
        for x in range(x0, x2 + 1):
            src_x = cx + (x - cx) / local
            xa = max(0, min(w - 1, int(np.floor(src_x))))
            xb = max(0, min(w - 1, xa + 1))
            mix = min(1.0, max(0.0, src_x - xa))
            sample = rgb[y, xa] * (1 - mix) + rgb[y, xb] * mix
            edge = new_half - abs(x - cx)
            feather = max(0.0, min(1.0, edge / 2 if edge < 2 else 1.0))
            out[y, x] = np.round(sample * feather + rgb[y, x] * (1 - feather)).astype(np.uint8)
    return out


def _face_box(face_pts):
    if len(face_pts) < 8:
        return None
    xs = [p[0] for p in face_pts]
    ys = [p[1] for p in face_pts]
    fh = max(ys) - min(ys)
    if fh < 12 or max(xs) - min(xs) < 12:
        return None
    return (min(xs) + max(xs)) / 2, max(ys), fh


def drop_lower_curve(rgb, face_pts):
    """Drop the lower edge and push the side breast out. Face and waist stay."""
    box = _face_box(face_pts)
    if not box:
        return rgb, "curve kept"
    cx, chin, fh = box
    h, w = rgb.shape[:2]
    y0 = chin + fh * 1.05
    y_peak = chin + fh * 1.50
    y1 = chin + fh * 1.80
    if y1 - y_peak < 4 or y0 >= h:
        return rgb, "curve kept"
    y0i = max(0, int(np.floor(y0)))
    y1i = min(h - 1, int(np.ceil(y1)))
    x0 = max(0, int(cx - fh * 0.9))
    x1 = min(w, int(cx + fh * 0.9) + 1)
    if x1 - x0 < 4:
        return rgb, "curve kept"
    yy, xx = np.mgrid[y0i : y1i + 1, x0:x1]
    yy = yy.astype(np.float32)
    xx = xx.astype(np.float32)
    up = np.clip((yy - y0) / (y_peak - y0), 0, 1)
    down = np.clip((y1 - yy) / (y1 - y_peak), 0, 1)
    vgain = np.where(yy <= y_peak, np.sin(up * np.pi / 2), np.sin(down * np.pi / 2))
    right = xx >= cx
    cup = np.where(right, cx + fh * 0.28, cx - fh * 0.28)
    outward = np.where(right, xx - cup, cup - xx)
    outer = np.clip(outward / (fh * 0.27), 0, 1)
    member = np.clip((fh * 0.85 - np.abs(xx - cx)) / (fh * 0.15), 0, 1)
    gain = vgain * member
    shift_y = fh * CURVE_DROP * gain
    shift_x = fh * SIDE_OUT * gain * outer * np.where(right, 1.0, -1.0)
    src_y = np.clip(yy - shift_y, 0, h - 1.001)
    src_x = np.clip(xx - shift_x, 0, w - 1.001)
    ya = np.floor(src_y).astype(np.int32)
    yb = np.minimum(ya + 1, h - 1)
    xa = np.floor(src_x).astype(np.int32)
    xb = np.minimum(xa + 1, w - 1)
    ty = (src_y - ya)[..., None]
    tx = (src_x - xa)[..., None]
    pix = rgb.astype(np.float32)
    top = pix[ya, xa] * (1 - tx) + pix[ya, xb] * tx
    bot = pix[yb, xa] * (1 - tx) + pix[yb, xb] * tx
    sample = top * (1 - ty) + bot * ty
    out = np.array(rgb, copy=True)
    out[y0i : y1i + 1, x0:x1] = np.clip(np.rint(sample), 0, 255).astype(np.uint8)
    return out, "curve dropped"


def body_scale(src, dst):
    """How much to widen the generated chest. Never shrink. 1 means leave it."""
    left = bounds(src)
    right = bounds(dst)
    if not left or not right:
        return 1.0
    src_h = left[3] - left[1] + 1
    dst_h = right[3] - right[1] + 1
    if src_h < 8 or dst_h < 8 or abs(src_h - dst_h) / src_h > 0.2:
        return 1.0
    if abs((left[0] + left[2]) - (right[0] + right[2])) / 2 > src.shape[1] * 0.1:
        return 1.0
    src_bust = band_width(src, left, left[1] + src_h * 0.16, left[1] + src_h * 0.30)
    dst_bust = band_width(dst, right, right[1] + dst_h * 0.16, right[1] + dst_h * 0.30)
    if not src_bust or not dst_bust:
        return 1.0
    ratio = (src_bust / src_h) / (dst_bust / dst_h)
    if ratio < 1.06:
        return 1.0
    return min(ratio, MAX_BODY)


def fit_torso(rgb, matte, scale):
    if scale < 1.06:
        return rgb
    box = bounds(matte)
    if not box:
        return rgb
    h, w = matte.shape
    body_h = box[3] - box[1] + 1
    head = box[1] + body_h * 0.12
    waist = None
    for y in range(int(head + body_h * 0.34), int(head + body_h * 0.5) + 1):
        chord = torso_chord(matte, y, box[0], box[2])
        if chord and (waist is None or chord[1] - chord[0] < waist[1] - waist[0]):
            waist = chord
    if waist is None:
        return rgb
    column = waist[1] - waist[0] + 1
    cx = (waist[0] + waist[1]) / 2
    out = np.array(rgb, copy=True)
    y1 = min(h - 1, int(head + body_h * 0.32))
    for y in range(max(0, int(head + body_h * 0.14)), y1 + 1):
        t = (y - (head + body_h * 0.14)) / max(1, body_h * 0.08)
        if y > head + body_h * 0.22:
            t = ((head + body_h * 0.32) - y) / max(1, body_h * 0.1)
        gain = min(1.0, max(0.0, t))
        gain = gain * gain * (3 - 2 * gain)
        if gain < 0.02:
            continue
        local = 1 + (scale - 1) * gain
        new_half = column / 2 * local
        x0 = max(0, int(np.floor(cx - new_half)))
        x2 = min(w - 1, int(np.ceil(cx + new_half)))
        for x in range(x0, x2 + 1):
            src_x = cx + (x - cx) / local
            xa = max(0, min(w - 1, int(np.floor(src_x))))
            xb = max(0, min(w - 1, xa + 1))
            mix = min(1.0, max(0.0, src_x - xa))
            sample = rgb[y, xa] * (1 - mix) + rgb[y, xb] * mix
            edge = new_half - abs(x - cx)
            feather = max(0.0, min(1.0, edge / 2 if edge < 2 else 1.0))
            out[y, x] = np.round(sample * feather + rgb[y, x] * (1 - feather)).astype(np.uint8)
    return out


def person_matte(path):
    im = Image.open(path)
    w, h = im.size
    import tempfile

    with tempfile.TemporaryDirectory() as folder:
        out = Path(folder) / "matte.png"
        run = subprocess.run(
            [sys.executable, str(EXTRACT), str(path), str(out), "0", "0", str(w), str(h), "modnet"],
            capture_output=True,
            text=True,
        )
        if run.returncode != 0 or not out.is_file():
            return None
        matte = Image.open(out).convert("RGBA")
        if matte.size != (w, h):
            return None
        return np.asarray(matte)[:, :, 3]


def fit_body(generated, src_path, ref_path):
    try:
        src_matte = person_matte(ref_path)
        dst_matte = person_matte(src_path)
    except Exception:
        return generated, "body kept"
    if src_matte is None or dst_matte is None:
        return generated, "body kept"
    if dst_matte.shape[:2] != generated.shape[:2]:
        return generated, "body kept"
    scale = body_scale(src_matte, dst_matte)
    if scale < 1.06:
        return generated, "body kept"
    return fit_torso(generated, dst_matte, scale), f"body widened {scale:.2f}"


def fill_person(image):
    return np.full(image.shape[:2], 255, np.uint8)


def flat_gray(image, matte, gray=208):
    """Person stays. Everything else becomes one light gray, including the floor shadow."""
    if matte is None or matte.shape[:2] != image.shape[:2]:
        return image
    weight = (matte.astype(np.float32) / 255)[:, :, None]
    plate = np.full_like(image, gray)
    return np.clip(np.rint(image * weight + plate * (1 - weight)), 0, 255).astype(np.uint8)


def _skin_px(rgb):
    r = rgb[:, :, 0].astype(np.int16)
    g = rgb[:, :, 1].astype(np.int16)
    b = rgb[:, :, 2].astype(np.int16)
    return (r > 95) & (g > 40) & (b > 20) & (r > g) & (r > b) & ((r - g) > 15) & ((r - b) > 15)


def _skip_dress(reason):
    sys.stderr.write(f"dress lock skipped: {reason}\n")
    return None


def read_label_pair(ref_path, src_path):
    """One SCHP pass for the source and the result. None keeps the old body fit."""
    if not LEFFA_PY.is_file() or not CLOTHES.is_file():
        return None
    folder = Path(ref_path).parent
    ref_out = folder / "ref-labels.png"
    src_out = folder / "src-labels.png"
    run = subprocess.run(
        [str(LEFFA_PY), str(CLOTHES), "--labels", str(ref_path), str(ref_out), str(src_path), str(src_out)],
        capture_output=True,
        text=True,
    )
    if run.returncode != 0 or not ref_out.is_file() or not src_out.is_file():
        sys.stderr.write("labels skipped\n")
        return None
    return np.asarray(Image.open(ref_out)), np.asarray(Image.open(src_out))


def figure_anchors(labels):
    person = labels > 0
    ys, xs = np.nonzero(person)
    if xs.size < 40:
        return None
    top, bot = int(ys.min()), int(ys.max())
    body_h = bot - top + 1
    if body_h < 20:
        return None
    best = None
    for y in range(top + int(body_h * 0.14), top + int(body_h * 0.28) + 1):
        if y < 0 or y >= labels.shape[0]:
            continue
        cols = np.nonzero(person[y])[0]
        if cols.size < 2:
            continue
        width = int(cols[-1] - cols[0])
        if best is None or width > best[0]:
            best = (width, int(cols[0]), int(cols[-1]), y)
    if best is None or best[0] < 8:
        return None
    y_hip = min(bot, top + int(body_h * 0.55))
    hip_cols = np.nonzero(person[y_hip])[0]
    if hip_cols.size < 2:
        return None
    hip = ((hip_cols[0] + hip_cols[-1]) / 2, float(y_hip))
    return (float(best[1]), float(best[3])), (float(best[2]), float(best[3])), hip, body_h


def _affine(src_pts, dst_pts):
    """Map destination pixels back to the source image."""
    rows = []
    target = []
    for (x, y), (u, v) in zip(dst_pts, src_pts):
        rows.append([x, y, 1, 0, 0, 0])
        rows.append([0, 0, 0, x, y, 1])
        target.append(u)
        target.append(v)
    coeff = np.linalg.solve(np.asarray(rows, np.float64), np.asarray(target, np.float64))
    if not np.isfinite(coeff).all():
        return None
    return tuple(float(v) for v in coeff)


def _similarity(src_pts, dst_pts):
    """Uniform scale and shift from the shoulder line. No shear, so the arms stay straight.

    ponytail: shoulders only, the hip point is not used. Upgrade path is a pose-landmark warp.
    """
    src_w = math.hypot(src_pts[1][0] - src_pts[0][0], src_pts[1][1] - src_pts[0][1])
    dst_w = math.hypot(dst_pts[1][0] - dst_pts[0][0], dst_pts[1][1] - dst_pts[0][1])
    if src_w < 8 or dst_w < 8:
        return None
    scale = src_w / dst_w
    src_x = (src_pts[0][0] + src_pts[1][0]) / 2
    src_y = (src_pts[0][1] + src_pts[1][1]) / 2
    dst_x = (dst_pts[0][0] + dst_pts[1][0]) / 2
    dst_y = (dst_pts[0][1] + dst_pts[1][1]) / 2
    return (scale, 0.0, src_x - dst_x * scale, 0.0, scale, src_y - dst_y * scale)


def _warp(rgb, labels, coeff, size):
    image = Image.fromarray(rgb, "RGB").transform(size, Image.AFFINE, coeff, resample=Image.Resampling.BILINEAR)
    parsed = Image.fromarray(labels.astype(np.uint8), "L").transform(
        size, Image.AFFINE, coeff, resample=Image.Resampling.NEAREST
    )
    return np.asarray(image), np.asarray(parsed)


def _filter(mask, radius, grow):
    size = max(1, int(radius)) * 2 + 1
    image = Image.fromarray(np.where(mask, np.uint8(255), np.uint8(0)), "L")
    kernel = ImageFilter.MaxFilter(size) if grow else ImageFilter.MinFilter(size)
    return np.asarray(image.filter(kernel)) > 127


def _close(mask, radius):
    return _filter(_filter(mask, radius, True), radius, False)


def _bleed(image, hole, skin):
    color = image.astype(np.float32)
    known = skin & ~hole
    pending = hole.copy()
    for _ in range(24):
        if not pending.any():
            break
        weight = np.zeros(hole.shape, np.float32)
        acc = np.zeros_like(color)
        for dy, dx in ((0, 1), (0, -1), (1, 0), (-1, 0)):
            near = np.roll(known, (dy, dx), (0, 1))
            paint = np.roll(color, (dy, dx), (0, 1))
            if dy > 0:
                near[:dy, :] = False
            elif dy < 0:
                near[dy:, :] = False
            if dx > 0:
                near[:, :dx] = False
            elif dx < 0:
                near[:, dx:] = False
            weight += near
            acc += paint * near[:, :, None]
        take = pending & (weight > 0)
        if not take.any():
            break
        color[take] = acc[take] / weight[take, None]
        known[take] = True
        pending[take] = False
    out = np.array(image, copy=True)
    done = hole & known
    out[done] = np.clip(np.rint(color[done]), 0, 255).astype(np.uint8)
    return out


def _binary(mask):
    if mask.dtype == bool:
        return mask
    return mask > (32 if int(mask.max()) > 32 else 0)


def _widen_bust(rgb, cloth, top, body_h, shoulder_w):
    """Widen the outfit across the chest. Shoulder rows are above this band.

    ponytail: one horizontal scale of cloth pixels, capped at 1.12. Upgrade path
    is a garment-only warp.
    """
    if shoulder_w < 8 or body_h < 24:
        return rgb, cloth
    y_lo = top + int(body_h * 0.32)
    y_hi = top + int(body_h * 0.46)
    out = np.array(rgb, copy=True)
    mask = cloth.copy()
    h, w = cloth.shape
    span = max(1, y_hi - y_lo)
    cloth_u8 = np.where(cloth, np.uint8(255), np.uint8(0))
    for y in range(max(0, y_lo), min(h - 1, y_hi) + 1):
        gain = 1 - abs((y - y_lo) / span * 2 - 1)
        gain = gain * gain * (3 - 2 * gain)
        if gain < 0.05:
            continue
        wear = torso_chord(cloth_u8, y, 0, w - 1)
        if not wear:
            continue
        wear_w = wear[1] - wear[0] + 1
        target = shoulder_w * (0.86 + 0.06 * gain)
        if wear_w >= target or wear_w < 4:
            continue
        local = min(1.12, target / wear_w)
        cx = (wear[0] + wear[1]) / 2
        new_half = wear_w / 2 * local
        x0 = max(0, int(math.floor(cx - new_half)))
        x2 = min(w - 1, int(math.ceil(cx + new_half)))
        row = out[y].copy()
        row_on = mask[y].copy()
        for x in range(x0, x2 + 1):
            src_x = cx + (x - cx) / local
            xa = max(0, min(w - 1, int(math.floor(src_x))))
            xb = max(0, min(w - 1, xa + 1))
            if not cloth[y, xa] and not cloth[y, xb]:
                continue
            mix = min(1.0, max(0.0, src_x - xa))
            sample = rgb[y, xa].astype(np.float32) * (1 - mix) + rgb[y, xb].astype(np.float32) * mix
            row[x] = np.clip(np.rint(sample), 0, 255).astype(np.uint8)
            row_on[x] = True
        out[y] = row
        mask[y] = row_on
        cloth_u8[y] = np.where(row_on, np.uint8(255), np.uint8(0))
    return out, mask


def enlarge_bust(rgb, matte, ref_matte):
    """Make the chest wider than the source. The shoulder line is above this band.

    ponytail: one horizontal scale, capped at 1.18, only from 34% to 46% down
    the body. Upgrade path is a garment-only warp.
    """
    ref_pts = figure_anchors(_binary(ref_matte).astype(np.uint8))
    dst_pts = figure_anchors(_binary(matte).astype(np.uint8))
    if ref_pts is None or dst_pts is None:
        return rgb
    body_h = ref_pts[3]
    top = int(ref_pts[2][1] - body_h * 0.55)
    y_lo = max(0, top + int(body_h * 0.34))
    y_hi = min(rgb.shape[0] - 1, top + int(body_h * 0.46))
    if y_hi - y_lo < 4:
        return rgb
    shoulder_w = abs(ref_pts[1][0] - ref_pts[0][0])
    center = (ref_pts[0][0] + ref_pts[1][0]) / 2
    # Inside the ribcage. The hanging arm is outside this window and is not resampled.
    chest_half = shoulder_w * 0.36
    ref_u8 = np.where(_binary(ref_matte), np.uint8(255), np.uint8(0))
    gen_u8 = np.where(_binary(matte), np.uint8(255), np.uint8(0))

    def chest_chord(mask, y):
        chord = torso_chord(mask, y, 0, mask.shape[1] - 1)
        if not chord:
            return None
        left = max(chord[0], int(math.floor(center - chest_half)))
        right = min(chord[1], int(math.ceil(center + chest_half)))
        if right - left < 4:
            return None
        return left, right

    widths = []
    for y in range(y_lo, y_hi + 1):
        chord = chest_chord(ref_u8, y)
        if chord:
            widths.append(chord[1] - chord[0] + 1)
    if len(widths) < 3:
        return rgb
    target = sorted(widths)[len(widths) // 2] * 1.12
    out = np.array(rgb, copy=True)
    span = max(1, y_hi - y_lo)
    h, w = gen_u8.shape
    for y in range(y_lo, y_hi + 1):
        gain = 1 - abs((y - y_lo) / span * 2 - 1)
        gain = gain * gain * (3 - 2 * gain)
        if gain < 0.08:
            continue
        wear = chest_chord(gen_u8, y)
        if not wear:
            continue
        wear_w = wear[1] - wear[0] + 1
        if wear_w >= target or wear_w < 4:
            continue
        local = min(1.18, 1 + (target / wear_w - 1) * gain)
        if local < 1.02:
            continue
        cx = (wear[0] + wear[1]) / 2
        new_half = min(wear_w / 2 * local, chest_half)
        x0 = max(0, int(math.floor(cx - new_half)))
        x2 = min(w - 1, int(math.ceil(cx + new_half)))
        row = out[y].copy()
        for x in range(x0, x2 + 1):
            src_x = cx + (x - cx) / local
            xa = max(0, min(w - 1, int(math.floor(src_x))))
            xb = max(0, min(w - 1, xa + 1))
            mix = min(1.0, max(0.0, src_x - xa))
            sample = rgb[y, xa].astype(np.float32) * (1 - mix) + rgb[y, xb].astype(np.float32) * mix
            edge = new_half - abs(x - cx)
            feather = 1.0 if edge >= 2 else max(0.0, edge / 2)
            row[x] = np.clip(np.rint(sample * feather + rgb[y, x].astype(np.float32) * (1 - feather)), 0, 255).astype(np.uint8)
        out[y] = row
    return out


def push_breast_edge(rgb, matte, ref_matte, arms=None):
    """Move only the breast edge outside the original edge. The sternum, waist, and arms stay.

    ponytail: the outer shell of the chest band slides outward, capped inside the ribcage.
    Arm pixels are not sampled and not written. Upgrade path is a garment-only warp.
    """
    ref_pts = figure_anchors(_binary(ref_matte).astype(np.uint8))
    dst_pts = figure_anchors(_binary(matte).astype(np.uint8))
    if ref_pts is None or dst_pts is None:
        return rgb
    body_h = ref_pts[3]
    top = int(ref_pts[2][1] - body_h * 0.55)
    y_lo = max(0, top + int(body_h * 0.34))
    y_hi = min(rgb.shape[0] - 1, top + int(body_h * 0.46))
    if y_hi - y_lo < 4:
        return rgb
    shoulder_w = abs(ref_pts[1][0] - ref_pts[0][0])
    center = (ref_pts[0][0] + ref_pts[1][0]) / 2
    chest_half = shoulder_w * 0.36
    ref_u8 = np.where(_binary(ref_matte), np.uint8(255), np.uint8(0))
    gen_u8 = np.where(_binary(matte), np.uint8(255), np.uint8(0))

    def chest_chord(mask, y):
        chord = torso_chord(mask, y, 0, mask.shape[1] - 1)
        if not chord:
            return None
        left = max(chord[0], int(math.floor(center - chest_half)))
        right = min(chord[1], int(math.ceil(center + chest_half)))
        if arms is not None and y < arms.shape[0]:
            row = arms[y]
            x = min(max(int(round(center)), 0), row.shape[0] - 1)
            scan = x
            while scan > left and not row[scan]:
                scan -= 1
            if row[scan]:
                left = max(left, scan + 1)
            scan = x
            while scan < right and scan < row.shape[0] and not row[scan]:
                scan += 1
            if scan < row.shape[0] and row[scan]:
                right = min(right, scan - 1)
        if right - left < 4:
            return None
        return left, right

    out = np.array(rgb, copy=True)
    span = max(1, y_hi - y_lo)
    h, w = gen_u8.shape

    def shell(row, src_row, dest, inner, outer):
        if abs(inner - dest) < 1 or abs(inner - outer) < 1:
            return
        x0 = max(0, int(math.floor(min(dest, inner))))
        x1 = min(w - 1, int(math.ceil(max(dest, inner))))
        for x in range(x0, x1 + 1):
            t = (x - dest) / (inner - dest)
            if t < 0 or t > 1:
                continue
            if arms is not None and y < arms.shape[0] and arms[y, x]:
                continue
            src_x = outer + t * (inner - outer)
            xa = max(0, min(w - 1, int(math.floor(src_x))))
            xb = max(0, min(w - 1, xa + 1))
            if arms is not None and y < arms.shape[0] and (arms[y, xa] or arms[y, xb]):
                continue
            mix = min(1.0, max(0.0, src_x - xa))
            sample = src_row[xa].astype(np.float32) * (1 - mix) + src_row[xb].astype(np.float32) * mix
            feather = 1.0 if t < 0.8 else (1 - t) / 0.2
            row[x] = np.clip(np.rint(sample * feather + row[x].astype(np.float32) * (1 - feather)), 0, 255).astype(np.uint8)

    for y in range(y_lo, y_hi + 1):
        gain = 1 - abs((y - y_lo) / span * 2 - 1)
        gain = gain * gain * (3 - 2 * gain)
        if gain < 0.08:
            continue
        ref = chest_chord(ref_u8, y)
        wear = chest_chord(gen_u8, y)
        if not ref or not wear:
            continue
        row = out[y].copy()
        src_row = rgb[y]
        for sign in (-1, 1):
            gen_half = (center - wear[0]) if sign < 0 else (wear[1] - center)
            ref_half = (center - ref[0]) if sign < 0 else (ref[1] - center)
            if gen_half < 2 or ref_half < 2:
                continue
            target = min(ref_half * 1.12, chest_half)
            local = gen_half + (target - gen_half) * gain
            if local < gen_half + 0.4:
                continue
            inner = center + sign * gen_half * 0.62
            outer = center + sign * gen_half
            dest = center + sign * local
            shell(row, src_row, dest, inner, outer)
        out[y] = row
    return out


def _distal_hand(labels, arm_id, shoulder):
    ys, xs = np.nonzero(labels == arm_id)
    if xs.size < 16:
        return None
    dist = (xs - shoulder[0]) ** 2 + (ys - shoulder[1]) ** 2
    keep = dist >= np.quantile(dist, 0.68)
    if int(keep.sum()) < 8:
        return None
    mask = np.zeros(labels.shape, np.bool_)
    mask[ys[keep], xs[keep]] = True
    return mask


def restore_hands(rgb, gen_labels, ref_labels, shoulders=None):
    """Put each generated hand back on the source hand. The torso is not moved.

    ponytail: one translation of the far end of each arm. Upgrade path is a pose-landmark warp.
    """
    if shoulders is None:
        pts = figure_anchors((ref_labels > 0).astype(np.uint8))
        if pts is None:
            return rgb, 0
        shoulders = (pts[0], pts[1])
    out = np.array(rgb, copy=True)
    moved = 0
    h, w = rgb.shape[:2]
    limit = 0.45 * max(h, w)
    for arm_id, shoulder in ((14, shoulders[0]), (15, shoulders[1])):
        src = _distal_hand(ref_labels, arm_id, shoulder)
        dst = _distal_hand(gen_labels, arm_id, shoulder)
        if src is None or dst is None:
            continue
        sy, sx = np.nonzero(src)
        dy, dxs = np.nonzero(dst)
        shift_x = float(sx.mean() - dxs.mean())
        shift_y = float(sy.mean() - dy.mean())
        if math.hypot(shift_x, shift_y) < 3 or math.hypot(shift_x, shift_y) > limit:
            continue
        ix = int(round(shift_x))
        iy = int(round(shift_y))
        if ix == 0 and iy == 0:
            continue
        out = _bleed(out, dst, ~dst)
        ny = dy + iy
        nx = dxs + ix
        ok = (ny >= 0) & (ny < h) & (nx >= 0) & (nx < w)
        out[ny[ok], nx[ok]] = rgb[dy[ok], dxs[ok]]
        moved += 1
    return out, moved


def _hand_tip(labels, arm_id, shoulder, limit):
    """The end of the arm only. A long strip is the forearm and is left alone."""
    ys, xs = np.nonzero(labels == arm_id)
    if xs.size < 20:
        return None
    dist = (xs - shoulder[0]) ** 2 + (ys - shoulder[1]) ** 2
    keep = dist >= np.quantile(dist, 0.88)
    if int(keep.sum()) < 6:
        return None
    yk, xk = ys[keep], xs[keep]
    if yk.max() - yk.min() > limit or xk.max() - xk.min() > limit:
        return None
    mask = np.zeros(labels.shape, np.bool_)
    mask[yk, xk] = True
    return mask


def keep_source_hands(generated, reference, gen_labels, ref_labels):
    """Replace a melted hand with the source hand when it is already in the same place.

    ponytail: the fingertip only. A hand that moved is left where the model drew it.
    Upgrade path is a pose-landmark warp.
    """
    if generated.shape != reference.shape or gen_labels.shape[:2] != generated.shape[:2]:
        return generated, 0
    if ref_labels.shape[:2] != reference.shape[:2]:
        return generated, 0
    pts = figure_anchors((ref_labels > 0).astype(np.uint8))
    if pts is None:
        return generated, 0
    out = np.array(generated, copy=True)
    replaced = 0
    limit = 0.16 * max(generated.shape[:2])
    shift_limit = 0.03 * max(generated.shape[:2])
    for arm_id, shoulder in ((14, pts[0]), (15, pts[1])):
        src = _hand_tip(ref_labels, arm_id, shoulder, limit)
        dst = _hand_tip(gen_labels, arm_id, shoulder, limit)
        if src is None or dst is None:
            continue
        sy, sx = np.nonzero(src)
        dy, dxs = np.nonzero(dst)
        if math.hypot(float(sx.mean() - dxs.mean()), float(sy.mean() - dy.mean())) > shift_limit:
            continue
        out[src] = reference[src]
        replaced += 1
    return out, replaced


def place_dress(reference, generated, ref_matte, gen_matte):
    """Move the whole result onto the source body. The outfit stays one picture.

    ponytail: uniform scale from the shoulders, then the chest band inside the
    ribcage. The arms are outside that band. Upgrade path is a pose-landmark warp.
    """
    if ref_matte.shape[:2] != reference.shape[:2] or gen_matte.shape[:2] != generated.shape[:2]:
        return _skip_dress("mask size")
    gh, gw = generated.shape[:2]
    rh, rw = reference.shape[:2]
    if (rh, rw) != (gh, gw):
        if rh < 8 or rw < 8 or abs(rw / rh - gw / gh) > 0.08:
            return _skip_dress("frame")
        reference = np.asarray(Image.fromarray(reference, "RGB").resize((gw, gh), Image.Resampling.LANCZOS))
        ref_matte = np.asarray(
            Image.fromarray(ref_matte.astype(np.uint8), "L").resize((gw, gh), Image.Resampling.NEAREST)
        )
    ref_m = _binary(ref_matte)
    gen_m = _binary(gen_matte)
    src_pts = figure_anchors(gen_m.astype(np.uint8))
    dst_pts = figure_anchors(ref_m.astype(np.uint8))
    if src_pts is None or dst_pts is None:
        return _skip_dress("anchors")
    src_body, dst_body = src_pts[3], dst_pts[3]
    if src_body < 8 or not (0.75 <= dst_body / src_body <= 1.35):
        return _skip_dress("height")
    src_w = math.hypot(src_pts[0][0] - src_pts[1][0], src_pts[0][1] - src_pts[1][1])
    dst_w = math.hypot(dst_pts[0][0] - dst_pts[1][0], dst_pts[0][1] - dst_pts[1][1])
    if src_w < 8 or dst_w < 8 or not (0.75 <= dst_w / src_w <= 1.35):
        return _skip_dress("shoulders")
    coeff = _similarity(src_pts, dst_pts)
    if coeff is None:
        return _skip_dress("affine")
    size = (reference.shape[1], reference.shape[0])
    warped, warped_m = _warp(generated, gen_m.astype(np.uint8) * 255, coeff, size)
    warped = np.array(warped, copy=True)
    warped_m = np.asarray(warped_m) > 127
    person = np.maximum(ref_m.astype(np.float32), warped_m.astype(np.float32))
    alpha = np.clip(blur(person, 1), 0, 1)[:, :, None]
    placed = np.clip(
        np.rint(reference.astype(np.float32) * (1 - alpha) + warped.astype(np.float32) * alpha),
        0,
        255,
    ).astype(np.uint8)
    grown = enlarge_bust(placed, np.where(warped_m, 255, 0).astype(np.uint8), np.where(ref_m, 255, 0).astype(np.uint8))
    return grown


def wear_on_source(reference, generated, ref_person, gen_person, ref_labels=None, gen_labels=None):
    """Keep the source photo. Lay the new outfit on it in one piece.

    ponytail: one 3-point affine. Cloth is the parsed garment plus every
    non-skin pixel inside the body, so a missed label does not open a hole.
    Nothing is moved on its own. Upgrade path is a garment-only warp.
    """
    if ref_person.shape[:2] != reference.shape[:2] or gen_person.shape[:2] != generated.shape[:2]:
        return _skip_dress("mask size")
    gh, gw = generated.shape[:2]
    rh, rw = reference.shape[:2]
    if (rh, rw) != (gh, gw):
        if rh < 8 or rw < 8 or abs(rw / rh - gw / gh) > 0.08:
            return _skip_dress("frame")
        reference = np.asarray(Image.fromarray(reference, "RGB").resize((gw, gh), Image.Resampling.LANCZOS))
        ref_person = np.asarray(
            Image.fromarray(_binary(ref_person).astype(np.uint8) * 255, "L").resize((gw, gh), Image.Resampling.NEAREST)
        )
        if ref_labels is not None:
            ref_labels = np.asarray(
                Image.fromarray(ref_labels.astype(np.uint8), "L").resize((gw, gh), Image.Resampling.NEAREST)
            )
    ref_m = _binary(ref_person)
    gen_m = _binary(gen_person)
    src_pts = figure_anchors(gen_m.astype(np.uint8))
    dst_pts = figure_anchors(ref_m.astype(np.uint8))
    if src_pts is None or dst_pts is None:
        return _skip_dress("anchors")
    src_body, dst_body = src_pts[3], dst_pts[3]
    if src_body < 8 or not (0.8 <= dst_body / src_body <= 1.35):
        return _skip_dress("height")
    src_w = math.hypot(src_pts[0][0] - src_pts[1][0], src_pts[0][1] - src_pts[1][1])
    dst_w = math.hypot(dst_pts[0][0] - dst_pts[1][0], dst_pts[0][1] - dst_pts[1][1])
    if src_w < 8 or dst_w < 8 or not (0.8 <= dst_w / src_w <= 1.35):
        return _skip_dress("shoulders")
    coeff = _affine(src_pts[:3], dst_pts[:3])
    if coeff is None:
        return _skip_dress("affine")
    size = (reference.shape[1], reference.shape[0])
    warped, warped_m = _warp(generated, gen_m.astype(np.uint8) * 255, coeff, size)
    warped = np.array(warped, copy=True)
    warped_m = np.asarray(warped_m) > 127
    labels = None
    if gen_labels is not None and gen_labels.shape[:2] == generated.shape[:2]:
        _, labels = _warp(generated, gen_labels, coeff, size)
        labels = np.array(labels, copy=True)
    top = int(min(dst_pts[0][1], dst_pts[1][1], dst_pts[2][1]) - dst_body * 0.22)
    top = max(0, top)
    skin = _skin_px(warped)
    parsed = np.zeros(warped_m.shape, bool)
    if labels is not None:
        parsed = np.isin(labels, WORN_IDS) | (labels == HAT_ID)
        parsed = _close(parsed, max(3, min(18, dst_body // 45)))
    torso = np.zeros(warped_m.shape, bool)
    y0 = min(warped_m.shape[0] - 1, top + int(dst_body * 0.16))
    y1 = min(warped_m.shape[0], top + int(dst_body * 0.92))
    torso[y0:y1] = True
    worn = (parsed | ((warped_m & ~skin) & torso)) & (_filter(ref_m, 2, True) | warped_m)
    if int(worn.sum()) < max(30, int(0.01 * worn.size)):
        return _skip_dress("no clothes")
    person = int(ref_m.sum())
    if person > 0 and int(worn.sum()) > 0.92 * person:
        return _skip_dress("clothes covered the body")
    warped, worn = _widen_bust(warped, worn, top, dst_body, dst_w)
    protect = np.zeros(worn.shape, bool)
    if ref_labels is not None and ref_labels.shape[:2] == reference.shape[:2]:
        protect = np.isin(ref_labels, (HAIR_ID, FACE_ID))
    worn[protect] = False
    alpha = np.clip(blur(worn.astype(np.float32), 1), 0, 1)
    alpha[protect] = 0
    base = np.array(reference, copy=True)
    if ref_labels is not None and ref_labels.shape[:2] == reference.shape[:2]:
        old_cloth = np.isin(ref_labels, WORN_IDS) & (alpha < 0.25) & ~protect
        near = _filter(worn, max(3, dst_body // 60), True)
        old_cloth &= near
        if 0 < int(old_cloth.sum()) < 0.2 * max(1, person):
            base = _bleed(base, old_cloth, _skin_px(reference) & ~old_cloth)
    mix = alpha[:, :, None]
    out = np.clip(np.rint(base.astype(np.float32) * (1 - mix) + warped.astype(np.float32) * mix), 0, 255).astype(np.uint8)
    return out


def self_check():
    reference = np.zeros((24, 24, 3), np.uint8)
    reference[:, :] = (200, 160, 140)
    reference[0:6, :] = (230, 190, 165)
    generated = np.zeros((24, 24, 3), np.uint8)
    generated[:, :] = (230, 150, 110)
    generated[0:4, :] = (250, 210, 180)
    generated[20:24, 0:4] = (240, 110, 150)
    generated[20:24, 20:24] = (20, 40, 90)
    out, note = match_skin(generated, reference, (0, 0, 24, 24), fill_person(generated))
    if note != "skin matched":
        raise SystemExit(note)
    skin = out[12, 12].tolist()
    if abs(skin[0] - 200) > 12 or abs(skin[1] - 160) > 14:
        raise SystemExit(f"skin stayed tan {skin}")
    other = out[16, 16].tolist()
    if abs(other[0] - skin[0]) > 16:
        raise SystemExit(f"skin hues split {skin} {other}")
    if out[22, 2].tolist() != [240, 110, 150]:
        raise SystemExit(f"pink cloth moved {out[22, 2].tolist()}")
    if out[22, 22].tolist() != [20, 40, 90]:
        raise SystemExit(f"room moved {out[22, 22].tolist()}")
    plain = np.zeros((8, 8, 3), np.uint8)
    plain[2, 2] = (24, 36, 72)
    kept, kept_note = match_skin(plain, np.zeros((8, 8, 3), np.uint8))
    if kept_note != "kept generated" or not np.array_equal(kept, plain):
        raise SystemExit("empty skin rewrote the image")
    dressed = np.zeros((40, 40, 3), np.uint8)
    dressed[:16, :] = (200, 160, 140)
    dressed[16:, :] = (232, 214, 186)
    orange = np.full((40, 40, 3), (230, 150, 110), np.uint8)
    fixed, fixed_note = match_skin(orange, dressed, (2, 1, 38, 14), fill_person(orange))
    if fixed_note != "skin matched" or int(fixed[20, 20, 1]) > 175:
        raise SystemExit(f"clothes recolored the skin {fixed[20, 20].tolist()}")
    washed = np.zeros((32, 32, 3), np.uint8)
    washed[:12, :] = (200, 160, 140)
    washed[12:, :] = (240, 210, 200)
    source = np.full((32, 32, 3), (200, 160, 140), np.uint8)
    pulled, pulled_note = match_skin(washed, source, (0, 0, 32, 12), fill_person(washed))
    if pulled_note != "skin matched" or int(pulled[22, 16, 0]) > 215:
        raise SystemExit(f"bright body stayed pale {pulled[22, 16].tolist()}")
    room = np.full((24, 24, 3), (220, 180, 160), np.uint8)
    room[:, :12] = (230, 150, 110)
    only_body = np.zeros((24, 24), np.uint8)
    only_body[:, :12] = 255
    guarded, guarded_note = match_skin(room, reference, (0, 0, 24, 24), only_body)
    if guarded_note != "skin matched" or guarded[4, 18].tolist() != [220, 180, 160]:
        raise SystemExit(f"room was recolored {guarded[4, 18].tolist()}")

    def silhouette(bust_half):
        person = np.zeros((80, 60), np.uint8)
        person[8:18, 26:34] = 255
        person[18:28, 22:38] = 255
        person[28:46, 30 - bust_half : 30 + bust_half] = 255
        person[46:72, 24:36] = 255
        return person

    wide = silhouette(14)
    narrow = silhouette(8)
    scale = body_scale(wide, narrow)
    if scale < 1.06 or scale > MAX_BODY:
        raise SystemExit(f"body scale {scale}")
    if body_scale(wide, wide) != 1:
        raise SystemExit("matching torso was resized")
    rgb = np.full((80, 60, 3), 10, np.uint8)
    rgb[30, 24] = (255, 0, 0)
    rgb[10, 30] = (0, 255, 0)
    moved = fit_torso(rgb, narrow, scale)
    peak = int(np.argmax(moved[30, :, 0]))
    if peak >= 24:
        raise SystemExit(f"chest edge stayed {peak}")
    if moved[10, 30, 1] != 255:
        raise SystemExit("shoulder moved")

    def oval(x, y, w, h):
        return [
            [x, y],
            [x + w / 2, y],
            [x + w, y],
            [x + w, y + h / 2],
            [x + w, y + h],
            [x + w / 2, y + h],
            [x, y + h],
            [x, y + h / 2],
        ]

    reference = np.zeros((80, 80, 3), np.uint8)
    reference[:, :] = (0, 0, 255)
    reference[10:31, 10:31] = (255, 0, 0)
    generated_face = np.full((80, 80, 3), (0, 255, 0), np.uint8)
    src_pts = oval(10, 10, 20, 20)
    dst_pts = oval(30, 20, 20, 20)
    pasted, pasted_note = paste_face(generated_face, reference, src_pts, dst_pts)
    if pasted_note != "face pasted" or pasted[30, 40].tolist() != [255, 0, 0]:
        raise SystemExit(f"face paste missed {pasted_note} {pasted[30, 40].tolist()}")
    if pasted[0, 0].tolist() != [0, 255, 0]:
        raise SystemExit(f"face paste covered the corner {pasted[0, 0].tolist()}")
    person = np.zeros((80, 80), np.uint8)
    person[10:31, 10:31] = 255
    held, held_note = paste_face(generated_face, reference, src_pts, dst_pts, matte=person)
    leaked = np.where((pasted == (0, 0, 255)).all(axis=2))
    if held_note != "face pasted" or held[30, 40].tolist() != [255, 0, 0] or len(leaked[0]) == 0:
        raise SystemExit(f"backdrop test missing {held_note}")
    if not any(held[y, x].tolist() == [0, 255, 0] for y, x in zip(leaked[0], leaked[1])):
        raise SystemExit("head box kept the backdrop")
    spun = [[-p[1] + 40, p[0]] for p in src_pts]
    turned = face_similarity(src_pts, spun)
    if turned is None or turned[7] <= 18:
        raise SystemExit(f"turn not detected {turned}")
    kept_face, kept_note = paste_face(generated_face, reference, src_pts, spun)
    if kept_note != "face pasted" or kept_face[20, 20].tolist() != [255, 0, 0]:
        raise SystemExit(f"turned head was not replaced {kept_note} {kept_face[20, 20].tolist()}")
    mild = oval(12, 10, 20, 20)
    mild_paste, mild_note = paste_face(generated_face, reference, src_pts, mild)
    if mild_note != "face pasted" or mild_paste[20, 20].tolist() != [255, 0, 0]:
        raise SystemExit(f"small face shift was rejected {mild_note} {mild_paste[20, 20].tolist()}")
    wonky = [p[:] for p in dst_pts]
    wonky[2] = [wonky[2][0] + 14, wonky[2][1] - 10]
    wonky_fit = face_similarity(src_pts, wonky)
    wonky_box = face_rect(wonky)
    if wonky_fit is None or wonky_box is None or wonky_fit[8] <= wonky_box[3] * 0.12:
        raise SystemExit(f"wonky face was still a clean fit {wonky_fit}")
    wonky_paste, wonky_note = paste_face(generated_face, reference, src_pts, wonky)
    wonky_at = (int(wonky_box[1] + wonky_box[3] / 2), int(wonky_box[0] + wonky_box[2] / 2))
    if wonky_note != "face pasted" or wonky_paste[wonky_at].tolist() != [255, 0, 0]:
        raise SystemExit(f"redrawn face was kept {wonky_note} {wonky_paste[wonky_at].tolist()}")
    # Source eyes tilt 12 degrees. Level destination eyes must roll the face onto them.
    ang = math.radians(12)
    mid = (30.0, 36.0)
    half = 12.0
    dx, dy = half * math.cos(ang), half * math.sin(ang)
    src_eyes = [[mid[0] - dx, mid[1] - dy], [mid[0] + dx, mid[1] + dy]]
    nose = (mid[0] - 18 * math.sin(ang), mid[1] + 18 * math.cos(ang))
    tilted = np.zeros((80, 80, 3), np.uint8)
    tilted[:, :] = (0, 0, 255)
    ny, nx = int(round(nose[1])), int(round(nose[0]))
    tilted[ny - 1 : ny + 2, nx - 1 : nx + 2] = (255, 0, 0)
    leveled, level_note = paste_face(
        generated_face, tilted, oval(12, 18, 40, 44), oval(32, 10, 40, 44), src_eyes, [[38, 28], [62, 28]]
    )
    if level_note != "face pasted" or leveled[46, 50, 0] < 200 or leveled[46, 46, 0] > 40:
        raise SystemExit(f"face missed the new eye line {level_note} {leveled[46, 50].tolist()} {leveled[46, 46].tolist()}")
    front = oval(10, 10, 40, 50)
    if not pose_keeps_face(front, [30, 30]) or pose_keeps_face(front, [14, 30]):
        raise SystemExit("side face was kept or a front face was redrawn")
    flat, flat_note = paste_face(
        generated_face, tilted, oval(12, 18, 40, 44), oval(32, 10, 40, 44), src_eyes, [[38, 28], [62, 28]], True
    )
    if flat_note != "face pasted" or flat[46, 50, 0] < 200 or flat[46, 46, 0] > 40:
        raise SystemExit(f"face missed the new eye line {flat_note} {flat[46, 50].tolist()} {flat[46, 46].tolist()}")
    # The face oval stops at the forehead. Hair and ears above it must come back too.
    src_head = np.full((80, 80, 3), (0, 0, 255), np.uint8)
    src_head[8, 20] = (255, 255, 0)
    capped, cap_note = paste_face(generated_face, src_head, oval(10, 10, 20, 20), oval(30, 30, 20, 20))
    if cap_note != "face pasted" or capped[28, 40].tolist() != [255, 255, 0]:
        raise SystemExit(f"ear stayed generated {cap_note} {capped[28, 40].tolist()}")
    if capped[70, 40].tolist() != [0, 255, 0]:
        raise SystemExit(f"head cap covered below the chin {capped[70, 40].tolist()}")
    bare, bare_note = paste_face(
        generated_face, src_head, oval(10, 10, 20, 20), oval(30, 30, 20, 20), hair=False
    )
    if bare_note != "face pasted" or bare[28, 40].tolist() == [255, 255, 0]:
        raise SystemExit(f"face-only paste covered the hair {bare_note} {bare[28, 40].tolist()}")
    scene = np.zeros((8, 8, 3), np.uint8)
    scene[:, :] = (0, 255, 0)
    matte = np.zeros((8, 8), np.uint8)
    matte[2:6, 2:6] = 255
    grayed = flat_gray(scene, matte)
    if grayed[0, 0].tolist() != [208, 208, 208] or grayed[4, 4].tolist() != [0, 255, 0]:
        raise SystemExit(f"gray ground missed {grayed[0, 0].tolist()} {grayed[4, 4].tolist()}")

    def bust_person(bust_half):
        person = np.zeros((100, 80), np.uint8)
        person[5:18, 34:46] = 255
        person[18:27, 18:62] = 255
        person[28:40, 40 - bust_half : 40 + bust_half] = 255
        person[40:95, 30:50] = 255
        return person

    full = bust_person(16)
    half = bust_person(8)
    restored = bust_scale(full, half)
    if restored < 1.9 or restored > BUST_CAP:
        raise SystemExit(f"half bust not restored {restored}")
    if bust_scale(half, full) != 1 or bust_scale(full, full) != 1:
        raise SystemExit("bust was shrunk or a match was resized")
    if bust_scale(bust_person(16), bust_person(4)) != BUST_CAP:
        raise SystemExit("bust cap missed")
    bust_rgb = np.full((100, 80, 3), 10, np.uint8)
    bust_rgb[33, 33] = (255, 0, 0)
    bust_rgb[22, 40] = (0, 255, 0)
    widened = fit_bust(bust_rgb, half, restored)
    peak = int(np.argmax(widened[33, :, 0]))
    if peak >= 33:
        raise SystemExit(f"bust edge stayed {peak}")
    if widened[22, 40, 1] != 255:
        raise SystemExit("shoulder moved with the bust")

    face = [[45, 20], [75, 20], [75, 60], [45, 60], [50, 28], [70, 28], [70, 54], [50, 54]]
    rgb = np.zeros((220, 160, 3), np.uint8)
    rgb[120, 71] = (255, 0, 0)
    rgb[120, 82] = (255, 255, 0)
    rgb[30, 60] = (0, 255, 0)
    rgb[90, 71] = (255, 0, 255)
    rgb[190, 60] = (0, 0, 255)
    rgb[120, 98] = (0, 255, 255)
    moved, note = drop_lower_curve(rgb, face)
    if note != "curve dropped":
        raise SystemExit(note)
    reds = np.argwhere((moved[:, :, 0] > 40) & (moved[:, :, 1] < 20) & (moved[:, :, 2] < 20))
    if len(reds) == 0 or int(reds[:, 0].max()) < 123:
        raise SystemExit(f"lower edge stayed {reds.tolist()}")
    side = np.argwhere((moved[:, :, 0] > 15) & (moved[:, :, 1] > 15) & (moved[:, :, 2] < 20))
    if len(side) == 0 or int(side[:, 1].max()) < 84 or int(side[:, 0].max()) < 123:
        raise SystemExit(f"side breast stayed {side.tolist()}")
    if moved[30, 60, 1] != 255 or moved[190, 60, 2] != 255:
        raise SystemExit("face or waist moved with the curve")
    if moved[90, 71, 0] != 255 or moved[120, 98, 1] != 255:
        raise SystemExit("upper chest or arm moved with the curve")
    source_skin = np.zeros((32, 32, 3), np.uint8)
    source_skin[:, :] = (180, 140, 120)
    bright_skin = np.zeros((32, 32, 3), np.uint8)
    bright_skin[:, :] = (230, 190, 170)
    bright_skin[0:8, 0:8] = (20, 40, 180)
    person = np.full((32, 32), 255, np.uint8)
    graded, grade_note = hold_skin_grade(bright_skin, source_skin, person, person)
    if grade_note != "grade held" or graded[2, 2].tolist() != [20, 40, 180] or graded[20, 20, 0] >= 230:
        raise SystemExit(f"skin grade missed {grade_note} {graded[2, 2].tolist()} {graded[20, 20].tolist()}")
    ref = [[0, 0], [10, 0], [10, 10], [0, 10], [2, 2], [8, 2], [8, 8], [2, 8]]
    gen = [[5, 5], [15, 5], [15, 15], [5, 15], [7, 7], [13, 7], [13, 13], [7, 13]]
    moved = face_anchor(False, ref, gen, (100, 50), (200, 100))
    if moved[1][0] != 20 or moved[1][1] != 0:
        raise SystemExit(f"clothes edit moved the face {moved[1]}")
    if face_anchor(True, ref, gen, (100, 100), (100, 100))[0] != [5, 5]:
        raise SystemExit("pose did not follow the new head")

    ref_img = np.full((120, 80, 3), 180, np.uint8)
    ref_lab = np.zeros((120, 80), np.uint8)
    ref_lab[8:24, 32:48] = FACE_ID
    ref_img[8:24, 32:48] = (200, 160, 140)
    ref_img[16, 40] = (0, 255, 0)
    ref_lab[26:90, 14:24] = 14
    ref_lab[26:90, 56:66] = 15
    ref_img[26:90, 14:24] = (200, 160, 140)
    ref_img[26:90, 56:66] = (200, 160, 140)
    ref_img[28, 14] = (255, 0, 0)
    ref_img[28, 66] = (255, 0, 0)
    ref_lab[26:72, 24:56] = 4
    ref_img[26:72, 24:56] = (10, 20, 180)
    ref_lab[72:110, 30:40] = 12
    ref_lab[72:110, 42:52] = 13
    ref_img[72:110, 30:52] = (200, 160, 140)
    gen_img = np.full((120, 80, 3), 20, np.uint8)
    gen_lab = np.zeros((120, 80), np.uint8)
    gen_lab[12:28, 34:50] = FACE_ID
    gen_img[12:28, 34:50] = (235, 210, 190)
    gen_lab[30:94, 18:32] = 14
    gen_lab[30:94, 48:62] = 15
    gen_img[30:94, 18:32] = (235, 210, 190)
    gen_img[30:94, 48:62] = (235, 210, 190)
    gen_lab[30:76, 32:48] = 4
    gen_img[30:76, 32:48] = (0, 160, 40)
    gen_lab[48:54, 38:42] = 0
    gen_person = np.array(gen_lab, copy=True)
    gen_person[48:54, 38:42] = 4
    locked = wear_on_source(ref_img, gen_img, ref_lab, gen_person, ref_lab, gen_lab)
    if locked is None:
        raise SystemExit("dress lock skipped")
    if locked[28, 14].tolist() != [255, 0, 0] or locked[28, 66].tolist() != [255, 0, 0]:
        raise SystemExit(f"shoulders moved {locked[28, 14].tolist()} {locked[28, 66].tolist()}")
    if locked[16, 40].tolist() != [0, 255, 0]:
        raise SystemExit(f"face moved {locked[16, 40].tolist()}")
    if locked[50, 18].tolist() != [200, 160, 140]:
        raise SystemExit(f"arm skin replaced {locked[50, 18].tolist()}")
    if locked[2, 2].tolist() != [180, 180, 180]:
        raise SystemExit(f"background replaced {locked[2, 2].tolist()}")
    if locked[50, 40, 1] < 80 or locked[50, 40, 2] > locked[50, 40, 1]:
        raise SystemExit(f"clothes missed the chest {locked[50, 40].tolist()}")
    chest = np.zeros((100, 80), np.uint8)
    chest[8:96, 22:58] = 255
    chest[28:70, 16:64] = 255
    narrow = np.zeros_like(chest)
    narrow[10:90, 28:52] = 255
    picture = np.full((100, 80, 3), 30, np.uint8)
    picture[40:55, 28:52] = (0, 180, 40)
    picture[20, 30] = (255, 0, 0)
    picture[46, 4] = (0, 0, 255)
    grown = enlarge_bust(picture, narrow, chest)
    if grown[20, 30].tolist() != [255, 0, 0]:
        raise SystemExit(f"bust widen moved the shoulder {grown[20, 30].tolist()}")
    if grown[46, 4].tolist() != [0, 0, 255]:
        raise SystemExit(f"bust widen moved the arm {grown[46, 4].tolist()}")
    edge = int(np.argmax(grown[46, :, 1] > 40))
    if edge >= 28:
        raise SystemExit(f"chest edge stayed {edge}")
    shifted = np.full((100, 80, 3), 12, np.uint8)
    shifted[12:92, 20:64] = (240, 200, 180)
    shifted[36:60, 30:54] = (0, 160, 40)
    shift_m = np.zeros((100, 80), np.uint8)
    shift_m[12:92, 20:64] = 255
    placed = place_dress(picture, shifted, chest, shift_m)
    if placed is None:
        raise SystemExit("place dress skipped")
    if placed[2, 2].tolist() != [30, 30, 30]:
        raise SystemExit(f"background was not the source {placed[2, 2].tolist()}")
    if placed[46, 40, 1] < 80:
        raise SystemExit(f"outfit was replaced {placed[46, 40].tolist()}")
    edge_pic = np.full((100, 80, 3), 30, np.uint8)
    edge_pic[40:55, 28:52] = (0, 180, 40)
    edge_pic[20, 30] = (255, 0, 0)
    edge_pic[46, 4] = (0, 0, 255)
    edge_pic[41, 40] = (255, 255, 0)
    edge_pic[70, 20] = (0, 255, 255)
    edged = push_breast_edge(edge_pic, narrow, chest)
    if edged[20, 30].tolist() != [255, 0, 0]:
        raise SystemExit(f"breast edge moved the shoulder {edged[20, 30].tolist()}")
    if edged[46, 4].tolist() != [0, 0, 255]:
        raise SystemExit(f"breast edge moved the arm {edged[46, 4].tolist()}")
    if edged[41, 40].tolist() != [255, 255, 0]:
        raise SystemExit(f"breast edge widened the sternum {edged[41, 40].tolist()}")
    if edged[70, 20].tolist() != [0, 255, 255]:
        raise SystemExit(f"breast edge widened the waist {edged[70, 20].tolist()}")
    breast_edge = int(np.argmax(edged[41, :, 1] > 40))
    if breast_edge >= 28:
        raise SystemExit(f"breast edge stayed {breast_edge}")
    arm_pic = np.array(edge_pic, copy=True)
    arm_pic[41, 26:32] = (200, 160, 40)
    arm_mask = np.zeros((100, 80), np.bool_)
    arm_mask[41, 26:32] = True
    held = push_breast_edge(arm_pic, narrow, chest, arm_mask)
    if held[41, 28].tolist() != [200, 160, 40]:
        raise SystemExit(f"breast edge smeared the arm {held[41, 28].tolist()}")
    if np.any(np.all(held[41, :26] == (200, 160, 40), axis=1)):
        raise SystemExit("breast edge copied the arm outward")
    ref_arms = np.zeros((100, 80), np.uint8)
    gen_arms = np.zeros_like(ref_arms)
    ref_arms[30:72, 6:14] = 14
    gen_arms[30:72, 24:32] = 14
    hands = np.full((100, 80, 3), 20, np.uint8)
    hands[58:72, 24:32] = (0, 0, 255)
    hands[40, 28] = (0, 255, 0)
    hands[46, 40] = (255, 0, 0)
    parked, hand_count = restore_hands(hands, gen_arms, ref_arms, ((40, 20), (70, 20)))
    if hand_count != 1:
        raise SystemExit(f"hand count {hand_count}")
    if parked[65, 10, 2] < 200:
        raise SystemExit(f"hand missed the source {parked[65, 10].tolist()}")
    if parked[65, 28, 2] > 40:
        raise SystemExit(f"hand stayed put {parked[65, 28].tolist()}")
    if parked[40, 28].tolist() != [0, 255, 0] or parked[46, 40].tolist() != [255, 0, 0]:
        raise SystemExit(f"hand move touched the body {parked[40, 28].tolist()} {parked[46, 40].tolist()}")
    same_ref = np.zeros((100, 80), np.uint8)
    same_gen = np.zeros_like(same_ref)
    same_ref[8:96, 20:60] = 1
    same_gen[8:96, 20:60] = 1
    same_ref[40:90, 8:14] = 14
    same_gen[40:90, 8:14] = 14
    source_hands = np.full((100, 80, 3), 20, np.uint8)
    melted = np.full((100, 80, 3), 20, np.uint8)
    source_hands[84:90, 8:14] = (0, 0, 255)
    melted[84:90, 8:14] = (255, 0, 0)
    melted[50, 10] = (0, 255, 0)
    kept, kept_count = keep_source_hands(melted, source_hands, same_gen, same_ref)
    if kept_count != 1 or kept[86, 10].tolist() != [0, 0, 255]:
        raise SystemExit(f"source hand was not kept {kept_count} {kept[86, 10].tolist()}")
    if kept[50, 10].tolist() != [0, 255, 0]:
        raise SystemExit(f"source hand moved the forearm {kept[50, 10].tolist()}")
    far_gen = np.zeros_like(same_gen)
    far_gen[8:96, 20:60] = 1
    far_gen[40:90, 48:54] = 14
    far = np.array(melted, copy=True)
    far[84:90, 48:54] = (255, 0, 0)
    skipped, skip_count = keep_source_hands(far, source_hands, far_gen, same_ref)
    if skip_count != 0 or skipped[86, 50].tolist() != [255, 0, 0]:
        raise SystemExit(f"moved hand was copied {skip_count} {skipped[86, 50].tolist()}")
    print("skin-lock self-check ok")


def main(argv):
    if "--self-check" in argv:
        self_check()
        return
    src, ref, dest = argv[1], argv[2], argv[3]
    generated = np.asarray(Image.open(src).convert("RGB"))
    try:
        reference = np.asarray(Image.open(ref).convert("RGB"))
        src_matte = None if "--pose" in argv else person_matte(ref)
        dst_matte = None if "--pose" in argv else person_matte(src)
        placed = None
        if (
            "--dress" in argv
            and "--pose" not in argv
            and "--gray" not in argv
            and src_matte is not None
            and dst_matte is not None
        ):
            try:
                placed = place_dress(reference, generated, src_matte, dst_matte)
            except Exception as err:
                sys.stderr.write(f"dress lock skipped: {err}\n")
                placed = None
        if placed is not None:
            fitted, body_note = placed, "body locked"
        elif (
            "--wear" in argv
            and "--pose" not in argv
            and "--gray" not in argv
            and src_matte is not None
            and dst_matte is not None
            and dst_matte.shape[:2] == generated.shape[:2]
        ):
            body_note = "breast edge"
            try:
                pair = read_label_pair(ref, src)
            except Exception as err:
                sys.stderr.write(f"hand lock skipped: {err}\n")
                pair = None
            if pair is None or pair[1].shape[:2] != generated.shape[:2]:
                fitted = generated
                body_note = "breast edge skipped"
            else:
                arms = np.isin(pair[1], (14, 15))
                fitted = push_breast_edge(generated, dst_matte, src_matte, arms)
                fitted, hands = keep_source_hands(fitted, reference, pair[1], pair[0])
                if hands:
                    body_note = f"{body_note}; hands {hands}"
        elif (
            src_matte is not None
            and dst_matte is not None
            and dst_matte.shape[:2] == generated.shape[:2]
        ):
            if "--gray" in argv:
                scale = bust_scale(src_matte, dst_matte)
                fitted = fit_bust(generated, dst_matte, scale) if scale >= 1.06 else generated
                body_note = f"bust restored {scale:.2f}" if scale >= 1.06 else "body kept"
            else:
                scale = body_scale(src_matte, dst_matte)
                fitted = fit_torso(generated, dst_matte, scale) if scale >= 1.06 else generated
                body_note = f"body widened {scale:.2f}" if scale >= 1.06 else "body kept"
        else:
            fitted, body_note = generated, "body kept"
        if src_matte is not None and dst_matte is not None and "--pose" not in argv:
            skin_matte = src_matte if placed is not None else dst_matte
            fitted, grade_note = hold_skin_grade(fitted, reference, skin_matte, src_matte)
            body_note = f"{body_note}; {grade_note}"
        ref_pts, ref_eyes, _ref_nose = face_marks(ref)
        gen_pts, gen_eyes, _gen_nose = face_marks(src)
        pose = "--pose" in argv
        dst_pts = face_anchor(pose, ref_pts, gen_pts, reference.shape, generated.shape)
        dst_eyes = (
            gen_eyes
            if pose and len(gen_pts) >= 8
            else _into(ref_eyes, reference.shape, generated.shape)
            if len(ref_pts) >= 8
            else gen_eyes
        )
        pasted, face_note = paste_face(
            fitted,
            reference,
            ref_pts,
            dst_pts,
            ref_eyes,
            dst_eyes,
            True,
            matte=src_matte,
        )
        if "--gray" in argv:
            pasted = flat_gray(pasted, dst_matte)
            body_note = f"{body_note}; gray ground"
        out, note = pasted, f"{body_note}; {face_note}; skin kept"
    except Exception as err:
        out, note = generated, f"kept generated ({err})"
    Image.fromarray(out, mode="RGB").save(dest)
    print(note, flush=True)


if __name__ == "__main__":
    main(sys.argv)
