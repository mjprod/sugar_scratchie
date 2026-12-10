"""Lucida FP16 matte on Apple MLX.

The graph is server/lucida_mlx.py (BiRefNet MLX port, MIT). Weights are
mlx-community/Lucida-fp16, already NHWC fp16. RGB stays the crop. Alpha is
the sigmoid matte resized back to that crop.
"""

from __future__ import annotations

import json
import sys
import time
from pathlib import Path

import mlx.core as mx
import numpy as np
from PIL import Image

import lucida_mlx as lx

# Same folded BiRefNet graph. HR-matting is the MLX conversion of
# ZhengPeng7/BiRefNet_HR-matting and runs at 2048. The general BiRefNet and Lucida run at 1024.
ENGINES = {
    "lucida": (Path.home() / ".local/share/sugar-dress-lucida/model.safetensors", 1024),
    "birefnet": (Path.home() / ".local/share/sugar-dress-birefnet/model.safetensors", 1024),
    "birefnet-hr": (Path.home() / ".local/share/sugar-dress-birefnet-hr/model.safetensors", 2048),
}

_models: dict = {}
_load_seconds: dict[str, float] = {}


def crop_pixels(im: Image.Image, x: float, y: float, w: float, h: float) -> Image.Image:
    iw, ih = im.size
    x0 = max(0, min(iw - 1, int(round(x))))
    y0 = max(0, min(ih - 1, int(round(y))))
    x1 = max(x0 + 1, min(iw, int(round(x + w))))
    y1 = max(y0 + 1, min(ih, int(round(y + h))))
    return im.crop((x0, y0, x1, y1))


def _numpy_weights(path: Path) -> dict:
    raw = mx.load(str(path))
    return {key: np.array(value) for key, value in raw.items()}


def _fold(sd: dict, conv: str, bn: str | None):
    """BN scale on output channels. Weights are already NHWC fp16, so no transpose."""
    weight = sd[conv + ".weight"].astype(np.float64)
    bias = sd.get(conv + ".bias", np.zeros(weight.shape[0], np.float64)).astype(np.float64)
    if bn is not None and bn + ".weight" in sd:
        scale = sd[bn + ".weight"] / np.sqrt(sd[bn + ".running_var"].astype(np.float64) + 1e-5)
        weight = weight * scale.reshape(-1, *([1] * (weight.ndim - 1)))
        bias = (bias - sd[bn + ".running_mean"]) * scale + sd[bn + ".bias"]
    return weight.astype(np.float16), bias.astype(np.float16)


def _mlx_state(sd: dict) -> list[tuple[str, mx.array]]:
    """Map the published checkpoint onto the folded BiRefNet graph."""
    out: dict[str, np.ndarray] = {}
    for key, value in sd.items():
        if not key.startswith("bb.") or key.endswith(("relative_position_index", "num_batches_tracked")):
            continue
        out[key] = value.astype(np.float16)
    blocks = sorted({key.split(".dec_att.")[0] for key in sd if ".dec_att." in key})
    for blk in blocks:
        dst = "squeeze_module" if blk == "squeeze_module.0" else blk
        out[dst + ".conv_in.weight"], out[dst + ".conv_in.bias"] = _fold(sd, blk + ".conv_in", blk + ".bn_in")
        out[dst + ".conv_out.weight"], out[dst + ".conv_out.bias"] = _fold(sd, blk + ".conv_out", blk + ".bn_out")
        att = blk + ".dec_att"
        pairs = [(att + ".aspp1", dst + ".dec_att.aspp1")] + [
            (f"{att}.aspp_deforms.{i}", f"{dst}.dec_att.aspp_deforms.{i}") for i in range(3)
        ]
        for src_m, dst_m in pairs:
            for conv in ("offset_conv", "modulator_conv"):
                out[f"{dst_m}.{conv}.weight"], out[f"{dst_m}.{conv}.bias"] = _fold(
                    sd, f"{src_m}.atrous_conv.{conv}", None
                )
            out[f"{dst_m}.regular_conv.weight"], out[f"{dst_m}.regular_conv.bias"] = _fold(
                sd, f"{src_m}.atrous_conv.regular_conv", f"{src_m}.bn"
            )
        out[dst + ".dec_att.gap_conv.weight"], out[dst + ".dec_att.gap_conv.bias"] = _fold(
            sd, att + ".global_avg_pool.1", att + ".global_avg_pool.2"
        )
        out[dst + ".dec_att.conv1.weight"], out[dst + ".dec_att.conv1.bias"] = _fold(sd, att + ".conv1", att + ".bn1")
    dec = "decoder."
    for i in range(1, 6):
        for conv in ("conv1", "conv_out"):
            out[f"{dec}ipt_blk{i}.{conv}.weight"], out[f"{dec}ipt_blk{i}.{conv}.bias"] = _fold(
                sd, f"{dec}ipt_blk{i}.{conv}", None
            )
    for i in (2, 3, 4):
        out[f"{dec}lateral_block{i}.weight"], out[f"{dec}lateral_block{i}.bias"] = _fold(
            sd, f"{dec}lateral_block{i}.conv", None
        )
        out[f"{dec}gdt_convs_{i}.weight"], out[f"{dec}gdt_convs_{i}.bias"] = _fold(
            sd, f"{dec}gdt_convs_{i}.0", f"{dec}gdt_convs_{i}.1"
        )
        out[f"{dec}gdt_attn_{i}.weight"], out[f"{dec}gdt_attn_{i}.bias"] = _fold(sd, f"{dec}gdt_convs_attn_{i}.0", None)
    out[dec + "conv_out1.weight"], out[dec + "conv_out1.bias"] = _fold(sd, dec + "conv_out1", None)
    return [(key, mx.array(value)) for key, value in out.items()]


def engine(name: str = "lucida"):
    if name in _models:
        return _models[name]
    spec = ENGINES.get(name)
    if spec is None:
        raise SystemExit(f"未知引擎 {name}")
    path, size = spec
    if not path.is_file():
        raise SystemExit(f"{name} 還沒下載")
    started = time.perf_counter()
    model = lx.Model({"model_type": "birefnet", "backbone": "swin_v1_l", "input_size": size})
    model.load_weights(_mlx_state(_numpy_weights(path)), strict=True)
    mx.eval(model.parameters())
    _models[name] = model
    _load_seconds[name] = time.perf_counter() - started
    return model


def matte_rgba(rgb: np.ndarray, name: str = "lucida") -> tuple[Image.Image, float, int]:
    mx.reset_peak_memory()
    started = time.perf_counter()
    alpha = np.clip(lx.predict(engine(name), rgb), 0, 1)
    mx.eval(mx.array(0))
    seconds = time.perf_counter() - started
    peak = int(mx.get_peak_memory())
    channel = (alpha * 255).round().astype(np.uint8)
    rgba = np.dstack([rgb, channel])
    return Image.fromarray(rgba, "RGBA"), seconds, peak


def run_job(job: dict) -> dict:
    src = Path(job["src"])
    out = Path(job["out"])
    im = Image.open(src).convert("RGB")
    name = job.get("engine") or "lucida"
    if "x" in job:
        im = crop_pixels(im, float(job["x"]), float(job["y"]), float(job["w"]), float(job["h"]))
    rgba, seconds, peak = matte_rgba(np.asarray(im), name)
    out.parent.mkdir(parents=True, exist_ok=True)
    rgba.save(out)
    mask = out.with_name(out.stem + "-alpha.png")
    rgba.getchannel("A").save(mask)
    return {
        "ok": True,
        "engine": name,
        "load_seconds": round(_load_seconds.get(name, 0.0), 3),
        "seconds": round(seconds, 3),
        "peak_bytes": peak,
        "width": rgba.size[0],
        "height": rgba.size[1],
        "alpha": str(mask),
    }


def serve() -> None:
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            result = run_job(json.loads(line))
        except Exception as err:
            result = {"ok": False, "error": str(err)}
        print("LUCIDA " + json.dumps(result), flush=True)


def self_check() -> None:
    rgb = np.zeros((64, 48, 3), np.uint8)
    rgb[16:48, 12:36] = (180, 40, 40)
    rgba, seconds, peak = matte_rgba(rgb)
    if rgba.size != (48, 64):
        raise SystemExit(f"size {rgba.size}")
    if rgba.getpixel((24, 32))[:3] != (180, 40, 40):
        raise SystemExit("rgb changed")
    if rgba.getpixel((24, 32))[3] == 0:
        raise SystemExit("center alpha dropped")
    print(
        "lucida ok",
        json.dumps(
            {
                "load_seconds": round(_load_seconds.get("lucida", 0), 3),
                "seconds": round(seconds, 3),
                "peak_bytes": peak,
                "width": rgba.size[0],
                "height": rgba.size[1],
            }
        ),
    )


if __name__ == "__main__":
    if len(sys.argv) == 2 and sys.argv[1] == "--serve":
        serve()
    elif len(sys.argv) == 2 and sys.argv[1] == "--self-check":
        self_check()
    elif len(sys.argv) == 3:
        print(json.dumps(run_job({"src": sys.argv[1], "out": sys.argv[2]})))
    else:
        raise SystemExit("usage: lucida_matte.py --self-check | --serve | src out")
