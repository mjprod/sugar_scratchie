"""Cut the worn clothes out of a photo. The pixels stay where they are.

SCHP (MIT) labels the person. Only cloth classes are kept. Face, skin,
hair, and the room become transparent. This is not a flat lay.
"""
import os
import sys
from pathlib import Path

import numpy as np
from PIL import Image

LEFFA_PY = Path.home() / ".local/share/Leffa/.venv/bin/python"
SCHP_ROOT = Path.home() / ".local/share/Leffa/preprocess/humanparsing"
ONNX = Path.home() / ".local/share/Leffa/ckpts/humanparsing/parsing_atr.onnx"

# ATR label order. Cloth is what is worn, not the body under it.
LABELS = (
    "Background",
    "Hat",
    "Hair",
    "Sunglasses",
    "Upper-clothes",
    "Skirt",
    "Pants",
    "Dress",
    "Belt",
    "Left-shoe",
    "Right-shoe",
    "Face",
    "Left-leg",
    "Right-leg",
    "Left-arm",
    "Right-arm",
    "Bag",
    "Scarf",
)
CLOTH = {LABELS.index(name) for name in ("Upper-clothes", "Skirt", "Pants", "Dress", "Belt", "Scarf")}
BODY = {
    LABELS.index(name)
    for name in ("Face", "Hair", "Hat", "Sunglasses", "Left-arm", "Right-arm", "Left-leg", "Right-leg")
}


def use_leffa_python() -> None:
    if not LEFFA_PY.is_file():
        raise SystemExit("SCHP 還沒裝好")
    if Path(sys.executable).resolve() == LEFFA_PY.resolve():
        return
    os.execv(str(LEFFA_PY), [str(LEFFA_PY), *sys.argv])


def _odd(n: int) -> int:
    n = max(3, n)
    return n if n % 2 else n + 1


def _skin(rgb: np.ndarray) -> np.ndarray:
    r = rgb[:, :, 0].astype(np.int16)
    g = rgb[:, :, 1].astype(np.int16)
    b = rgb[:, :, 2].astype(np.int16)
    return (r > 95) & (g > 40) & (b > 20) & (r > g) & (r > b) & ((r - g) > 15) & ((r - b) > 15)


def _stocking(rgb: np.ndarray, labels: np.ndarray) -> np.ndarray:
    """Leg pixels that are not skin. Nude stockings that pass the skin test are dropped with the leg."""
    legs = np.isin(labels, [LABELS.index("Left-leg"), LABELS.index("Right-leg")])
    return legs & ~_skin(rgb)


def refine_mask(rgb: np.ndarray, labels: np.ndarray, headwear: bool = False) -> np.ndarray:
    """Snap the coarse parse to the garment edge and drop leftover skin.

    ponytail: one GrabCut pass inside the dilated parse. A skin-coloured
    garment (more than half the mask) is left alone. Upgrade path is a
    higher-res parser, not a bigger kernel.
    """
    cloth_ids = set(CLOTH)
    body_ids = set(BODY)
    if headwear:
        hat = LABELS.index("Hat")
        cloth_ids.add(hat)
        body_ids.discard(hat)
    cloth = np.isin(labels, list(cloth_ids)).astype(np.uint8)
    stocking = _stocking(rgb, labels) if headwear else None
    if stocking is not None:
        cloth = np.where(stocking, np.uint8(1), cloth)
    if int(cloth.sum()) < 30 or min(rgb.shape[:2]) < 64:
        return np.where(cloth, 255, 0).astype(np.uint8)
    import cv2

    step = _odd(int(round(min(rgb.shape[:2]) / 100)))
    kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (step, step))
    core = cv2.erode(cloth, kernel)
    if int(core.sum()) < 30:
        core = cloth
    outer = cv2.dilate(cloth, kernel)
    gc = np.full(cloth.shape, cv2.GC_BGD, np.uint8)
    gc[outer > 0] = cv2.GC_PR_BGD
    gc[cloth > 0] = cv2.GC_PR_FGD
    gc[core > 0] = cv2.GC_FGD
    body = np.isin(labels, list(body_ids))
    if stocking is not None:
        body = body & ~stocking
    gc[body] = cv2.GC_BGD
    bgd = np.zeros((1, 65), np.float64)
    fgd = np.zeros((1, 65), np.float64)
    cv2.grabCut(np.ascontiguousarray(rgb), gc, None, bgd, fgd, 2, cv2.GC_INIT_WITH_MASK)
    keep = np.where((gc == cv2.GC_FGD) | (gc == cv2.GC_PR_FGD), np.uint8(255), np.uint8(0))
    keep[outer == 0] = 0
    keep[body] = 0
    small = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3))
    keep = cv2.morphologyEx(keep, cv2.MORPH_CLOSE, small)
    # Skin-coloured cloth stays. A thong or beige panty is the garment, not a hole.
    skin = _skin(rgb) & (keep > 0) & ~np.isin(labels, list(cloth_ids))
    cloth_n = int((keep > 0).sum())
    if cloth_n and int(skin.sum()) <= cloth_n * 0.45:
        count, parts, stats, _ = cv2.connectedComponentsWithStats(skin.astype(np.uint8), 8)
        for i in range(1, count):
            if stats[i, cv2.CC_STAT_AREA] >= 80:
                keep[parts == i] = 0
    count, parts, stats, _ = cv2.connectedComponentsWithStats((keep > 0).astype(np.uint8), 8)
    if count > 1:
        areas = stats[1:, cv2.CC_STAT_AREA]
        # 2% of a dress drops the panties. Keep a small real piece.
        keep_ids = 1 + np.flatnonzero(areas >= max(30, int(areas.max() * 0.002)))
        keep = np.where(np.isin(parts, keep_ids), np.uint8(255), np.uint8(0))
    # One-pixel ramp so the parse stairs don't read as a cut.
    soft = cv2.GaussianBlur(keep, (0, 0), 1.0)
    band = cv2.dilate(keep, np.ones((3, 3), np.uint8))
    soft[band == 0] = 0
    soft[cv2.erode(keep, np.ones((3, 3), np.uint8)) > 0] = 255
    return soft


def _dilate(mask: np.ndarray, radius: int) -> np.ndarray:
    import cv2

    kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (radius * 2 + 1, radius * 2 + 1))
    return cv2.dilate(mask.astype(np.uint8), kernel) > 0


def refine_parts(rgb: np.ndarray, labels: np.ndarray) -> dict[str, np.ndarray]:
    """Split arms and the top. Skin on the sleeve line stays with the arm.

    ponytail: a 3px contact band, not a second network. Upgrade path is a
    sleeve-specific edge model.
    """
    left = labels == LABELS.index("Left-arm")
    right = labels == LABELS.index("Right-arm")
    cloth = labels == LABELS.index("Upper-clothes")
    skin = _skin(rgb)
    arms = left | right
    band = _dilate(arms, 3) & _dilate(cloth, 3)
    near_left = _dilate(left, 4)
    near_right = _dilate(right, 4) & ~near_left
    steal = band & skin & cloth
    left = left | (steal & near_left)
    right = right | (steal & near_right)
    cloth = cloth & ~steal
    give = band & ~skin & (left | right)
    cloth = cloth | give
    left = left & ~give
    right = right & ~give & ~left
    return {"left_arm": left, "right_arm": right, "upper_clothes": cloth}


def cut_clothes(rgb: np.ndarray, labels: np.ndarray, headwear: bool = False) -> Image.Image:
    if rgb.shape[:2] != labels.shape[:2]:
        raise SystemExit(f"mask {labels.shape} != image {rgb.shape[:2]}")
    alpha = refine_mask(rgb, labels, headwear)
    if int((alpha > 0).sum()) < 30:
        raise SystemExit("這張圖沒有分出衣服")
    return Image.fromarray(np.dstack([rgb, alpha]), "RGBA")


_parse_session = None


def _schp_session():
    global _parse_session
    import onnxruntime as ort

    if _parse_session is None:
        if not ONNX.is_file():
            raise SystemExit("SCHP 權重不在")
        opts = ort.SessionOptions()
        opts.log_severity_level = 3
        _parse_session = ort.InferenceSession(
            str(ONNX),
            sess_options=opts,
            providers=["CoreMLExecutionProvider", "CPUExecutionProvider"],
        )
    return _parse_session


def parse(rgb: Image.Image) -> np.ndarray:
    import torch
    import torchvision.transforms as transforms

    sys.path.insert(0, str(SCHP_ROOT))
    from datasets.simple_extractor_dataset import SimpleFolderDataset
    from utils.transforms import transform_logits

    transform = transforms.Compose(
        [
            transforms.ToTensor(),
            transforms.Normalize(mean=[0.406, 0.456, 0.485], std=[0.225, 0.224, 0.229]),
        ]
    )
    image, meta = SimpleFolderDataset(rgb.convert("RGB"), [512, 512], transform)[0]
    output = _schp_session().run(None, {"input.1": image.unsqueeze(0).numpy().astype(np.float32)})
    logits = torch.nn.functional.interpolate(
        torch.from_numpy(output[1][0]).unsqueeze(0),
        size=(512, 512),
        mode="bilinear",
        align_corners=True,
    )
    logits = logits.squeeze(0).permute(1, 2, 0).numpy()
    restored = transform_logits(
        logits,
        meta["center"],
        meta["scale"],
        int(meta["width"]),
        int(meta["height"]),
        input_size=[512, 512],
    )
    return np.argmax(restored, axis=2).astype(np.uint8)


def self_check() -> None:
    labels = np.zeros((16, 16), np.uint8)
    labels[1:9, 1:9] = LABELS.index("Upper-clothes")
    labels[1, 12] = LABELS.index("Face")
    rgb = np.full((16, 16, 3), 20, np.uint8)
    rgb[1:9, 1:9] = (24, 36, 72)
    out = cut_clothes(rgb, labels)
    if out.getpixel((2, 2)) != (24, 36, 72, 255):
        raise SystemExit("cloth pixel dropped")
    if out.getpixel((12, 1))[3] != 0 or out.getpixel((0, 0))[3] != 0:
        raise SystemExit("face or room was kept")
    labels[14, 14] = LABELS.index("Hat")
    rgb[14, 14] = (200, 20, 20)
    if cut_clothes(rgb, labels).getpixel((14, 14))[3] != 0:
        raise SystemExit("hat was kept")
    if cut_clothes(rgb, labels, headwear=True).getpixel((14, 14))[3] == 0:
        raise SystemExit("headwear dropped")
    labels[0, 14] = LABELS.index("Left-leg")
    rgb[0, 14] = (230, 180, 150)
    labels[0, 15] = LABELS.index("Right-leg")
    rgb[0, 15] = (12, 12, 16)
    bare = cut_clothes(rgb, labels, headwear=True)
    if bare.getpixel((14, 0))[3] != 0:
        raise SystemExit("bare leg was kept")
    if bare.getpixel((15, 0))[3] == 0:
        raise SystemExit("stocking dropped")
    if cut_clothes(rgb, labels).getpixel((15, 0))[3] != 0:
        raise SystemExit("stocking leaked into clothes on")
    big = np.full((96, 96, 3), 20, np.uint8)
    big[20:70, 25:70] = (24, 36, 90)
    big[40:55, 40:55] = (210, 160, 140)
    big_labels = np.zeros((96, 96), np.uint8)
    big_labels[20:70, 25:70] = LABELS.index("Upper-clothes")
    big_labels[40:55, 40:55] = LABELS.index("Left-arm")
    big_labels[5, 5] = LABELS.index("Face")
    panty = np.zeros((120, 120, 3), np.uint8)
    panty[:, :] = (8, 16, 40)
    panty[10:90, 20:100] = (30, 40, 90)
    panty[96:108, 70:82] = (230, 190, 170)
    panty_labels = np.zeros((120, 120), np.uint8)
    panty_labels[10:90, 20:100] = LABELS.index("Dress")
    panty_labels[96:108, 70:82] = LABELS.index("Pants")
    kept_bottom = cut_clothes(panty, panty_labels)
    if kept_bottom.getpixel((74, 100))[3] < 200:
        raise SystemExit("underwear was dropped")
    cleaned = cut_clothes(big, big_labels)
    if cleaned.getpixel((34, 26))[3] < 250:
        raise SystemExit("cloth core was dropped")
    if cleaned.getpixel((47, 47))[3] != 0:
        raise SystemExit("skin inside the garment was kept")
    if cleaned.getpixel((2, 2))[3] != 0:
        raise SystemExit("room was pulled into the garment")
    sleeve = np.zeros((24, 24, 3), np.uint8)
    sleeve_labels = np.zeros((24, 24), np.uint8)
    sleeve[4:20, 4:16] = (20, 40, 120)
    sleeve_labels[4:20, 4:16] = LABELS.index("Upper-clothes")
    sleeve[8:16, 14:22] = (210, 160, 140)
    sleeve_labels[8:16, 14:22] = LABELS.index("Left-arm")
    sleeve[10, 13] = (210, 160, 140)
    sleeve_labels[10, 13] = LABELS.index("Upper-clothes")
    sleeve[12, 15] = (20, 40, 120)
    sleeve_labels[12, 15] = LABELS.index("Left-arm")
    parts = refine_parts(sleeve, sleeve_labels)
    if not parts["left_arm"][10, 13] or parts["upper_clothes"][10, 13]:
        raise SystemExit("sleeve skin stayed on the clothes")
    if not parts["upper_clothes"][12, 15] or parts["left_arm"][12, 15]:
        raise SystemExit("sleeve cloth stayed on the arm")
    if not parts["upper_clothes"][6, 6] or parts["left_arm"][6, 6]:
        raise SystemExit("cloth core moved")
    if not parts["left_arm"][10, 20] or parts["upper_clothes"][10, 20]:
        raise SystemExit("arm core moved")
    if parts["right_arm"].any():
        raise SystemExit("right arm appeared")
    if not ONNX.is_file():
        raise SystemExit("SCHP 權重不在")
    blank = Image.new("RGB", (64, 96), (8, 30, 80))
    parsed = parse(blank)
    if parsed.shape != (96, 64):
        raise SystemExit(f"parse shape {parsed.shape}")
    print("extract-clothes self-check ok")


def write_parts(src: Path, dest: Path) -> None:
    image = Image.open(src).convert("RGB")
    parts = refine_parts(np.asarray(image), parse(image))
    dest.mkdir(parents=True, exist_ok=True)
    for name, mask in parts.items():
        Image.fromarray(np.where(mask, np.uint8(255), np.uint8(0)), "L").save(dest / f"{name}.png")
    print("extract: parts", flush=True)


def main() -> None:
    headwear = "--headwear" in sys.argv
    argv = [arg for arg in sys.argv[1:] if arg != "--headwear"]
    if argv == ["--self-check"]:
        use_leffa_python()
        self_check()
        return
    use_leffa_python()
    if len(argv) == 3 and argv[0] == "--parts":
        write_parts(Path(argv[1]), Path(argv[2]))
        return
    if argv and argv[0] == "--labels":
        if len(argv) < 3 or len(argv) % 2 == 0:
            raise SystemExit("usage: extract_clothes.py --labels src labels.png [src labels.png ...]")
        for index in range(1, len(argv), 2):
            image = Image.open(argv[index]).convert("RGB")
            Image.fromarray(parse(image), "L").save(argv[index + 1])
        print("extract: labels", flush=True)
        return
    if len(argv) != 2:
        raise SystemExit("usage: extract_clothes.py src out [--headwear] | --parts src dir | --labels src labels.png | --self-check")
    src, dest = Path(argv[0]), Path(argv[1])
    rgb = np.asarray(Image.open(src).convert("RGB"))
    cut_clothes(rgb, parse(Image.fromarray(rgb, "RGB")), headwear).save(dest)
    print("extract: clothes", flush=True)


if __name__ == "__main__":
    main()
