"""Local clothing image-to-prompt. Qwen3-VL-8B-Instruct 8-bit on MLX.

Start:
  ~/.local/share/sugar-dress-qwen-vl/venv/bin/python server/clothing_prompt_api.py
Stop:
  kill the process listening on 127.0.0.1:5191
"""

from __future__ import annotations

import asyncio
import hashlib
import io
import os
import tempfile
import time
from collections import OrderedDict
from contextlib import asynccontextmanager
from pathlib import Path

import mlx.core as mx
from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from PIL import Image
from starlette.concurrency import run_in_threadpool

MODEL_ID = "mlx-community/Qwen3-VL-8B-Instruct-8bit"
HOST = "127.0.0.1"
PORT = 5191
TEMPERATURE = 0.1
MAX_TOKENS = 512
LONG_EDGE = {"default": 1024, "high": 1536}
SYSTEM = """You are a professional fashion analyst writing one clothing prompt from a photo.

Always write at the most detailed level, up to 120 words. Do not shorten a simple garment. Name every visible piece.

Include construction, cut, silhouette, coverage, fabric, color, texture, edges, fastenings, and every distinctive design detail that is visible.

If any cloth is sheer, mesh, or transparent, say so and say where that transparent cloth is. If the garment has a cutout, an open panel, or openwork, describe that opening: where it is, its shape, and how much it reveals. Do not skip a transparent panel or a cutout.

If the front is laced, say how open the lacing is. Name where the lacing starts, where it stops, and how wide the gap is between the two cloth edges: closed, a narrow gap, or a wide opening. Do not skip the lacing gap.

Describe where the cloth edge sits on the breast. If the cloth covers only the upper breast and leaves the lower curve bare, say that. If it leaves the side of the breast bare, say that. Name where the cloth stops and which part of the breast stays outside the cloth.

Do not give the prompt any chance to change the person's breast size. Fabric, cut, lacing, boning, seams, and trim are parts of the garment. Do not say they compress, flatten, bind, squeeze, lift, pad, support, mold, enlarge, or reduce the breasts. Do not say the cloth hugs, cinches, holds, or reshapes the breasts. Do not describe the breasts as filled or changed by the garment.

If the outfit has a skirt or a dress, say where the hem sits on the leg: the upper thigh, mid-thigh, above the knee, at the knee, below the knee, or at the ankle.

Every word must contribute meaningful visual information.

Avoid redundant adjectives, repeated descriptions and generic quality keywords.

Use one continuous natural-language paragraph.

Describe the garment itself without transferring the reference wearer's body shape or proportions.

Describe only the clothes worn on the body. Do not describe headwear. No hat, headband, tiara, hair ornament, or anything worn on the head.

Do not describe the person's identity, face, hair, pose, or background.
Do not invent hidden or unobservable details.

Output only the final clothing prompt."""

CACHE_MAX = 64
MAX_UPLOAD_BYTES = 15 * 1024 * 1024
GEN_LOCK = asyncio.Lock()


class LruCache(OrderedDict):
    def set(self, key: str, value: dict) -> None:
        if key in self:
            del self[key]
        self[key] = value
        while len(self) > CACHE_MAX:
            self.popitem(last=False)


STATE: dict = {"model": None, "processor": None, "config": None, "cache": LruCache()}


def fit_long_edge(image: Image.Image, long_edge: int) -> Image.Image:
    image = image.convert("RGB")
    width, height = image.size
    edge = max(width, height)
    if edge <= long_edge:
        return image
    scale = long_edge / edge
    return image.resize((max(1, round(width * scale)), max(1, round(height * scale))), Image.Resampling.LANCZOS)


def prepare_image(raw: bytes, detail: str) -> tuple[Image.Image, tuple[int, int]]:
    if detail not in LONG_EDGE:
        raise ValueError("detail must be default or high")
    try:
        image = Image.open(io.BytesIO(raw))
        image.load()
    except Exception as err:
        raise ValueError("Could not read the image") from err
    fitted = fit_long_edge(image, LONG_EDGE[detail])
    return fitted, fitted.size


def load_engine() -> None:
    from mlx_vlm import load
    from mlx_vlm.utils import load_config

    model, processor = load(MODEL_ID)
    STATE["model"] = model
    STATE["processor"] = processor
    STATE["config"] = load_config(MODEL_ID)


def describe(image: Image.Image, temperature: float = TEMPERATURE) -> dict:
    from mlx_vlm.generate import stream_generate
    from mlx_vlm.prompt_utils import apply_chat_template

    prompt = apply_chat_template(
        STATE["processor"],
        STATE["config"],
        [
            {"role": "system", "content": SYSTEM},
            {"role": "user", "content": "Analyze the clothing in this image."},
        ],
        num_images=1,
        enable_thinking=False,
    )
    with tempfile.NamedTemporaryFile(suffix=".png", delete=False) as handle:
        path = handle.name
    try:
        image.save(path, format="PNG")
        started = time.perf_counter()
        first = None
        parts: list[str] = []
        last = None
        for chunk in stream_generate(
            STATE["model"],
            STATE["processor"],
            prompt,
            image=[path],
            max_tokens=MAX_TOKENS,
            temperature=temperature,
            skip_special_tokens=True,
            enable_thinking=False,
        ):
            last = chunk
            if chunk.text:
                if first is None:
                    first = time.perf_counter()
                parts.append(chunk.text)
        finished = time.perf_counter()
    finally:
        Path(path).unlink(missing_ok=True)
    text = "".join(parts).strip()
    if text.startswith("<think>"):
        end = text.find("</think>")
        text = text[end + len("</think>") :].strip() if end >= 0 else text
    tokens = int(getattr(last, "generation_tokens", 0) or 0)
    gen_seconds = max(finished - (first or started), 1e-6)
    return {
        "prompt": text,
        "generated_tokens": tokens,
        "tokens_per_second": round(tokens / gen_seconds, 2) if tokens else 0,
        "preprocess_ms": 0,
        "ttft_ms": round(((first or finished) - started) * 1000, 1),
        "generation_ms": round((finished - (first or started)) * 1000, 1),
        "peak_memory_gb": round(float(getattr(last, "peak_memory", 0) or 0), 3),
    }


def warmup() -> None:
    sample = Image.new("RGB", (64, 96), (210, 210, 214))
    describe(sample)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    if str(mx.default_device()) != "Device(gpu, 0)" or not mx.metal.is_available():
        raise RuntimeError(f"MLX is not on the Apple GPU: {mx.default_device()}")
    load_engine()
    warmup()
    yield


app = FastAPI(lifespan=lifespan)
_cors = os.environ.get(
    "CLOTHING_PROMPT_CORS",
    "https://127.0.0.1:5080,https://localhost:5080,http://127.0.0.1:5180,http://localhost:5180",
)
app.add_middleware(
    CORSMiddleware,
    allow_origins=[origin.strip() for origin in _cors.split(",") if origin.strip()],
    allow_methods=["GET", "POST"],
    allow_headers=["*"],
)


@app.get("/health")
def health():
    return {
        "ok": STATE["model"] is not None,
        "model": MODEL_ID,
        "device": str(mx.default_device()),
        "metal": mx.metal.is_available(),
    }


@app.post("/api/clothing-to-prompt")
async def clothing_to_prompt(
    file: UploadFile = File(...),
    detail: str = Form("default"),
    fresh: str = Form(""),
):
    total = time.perf_counter()
    name = (file.filename or "").lower()
    if file.content_type not in {"image/jpeg", "image/png", "image/webp"} and not name.endswith(
        (".jpg", ".jpeg", ".png", ".webp")
    ):
        raise HTTPException(415, "Use a JPEG, PNG, or WebP image")
    raw = await file.read()
    if not raw:
        raise HTTPException(400, "An image is required")
    if len(raw) > MAX_UPLOAD_BYTES:
        raise HTTPException(413, "Image is too large")
    key = hashlib.sha256(raw).hexdigest() + ":" + detail
    if fresh != "1":
        cached = STATE["cache"].get(key)
        if cached:
            return {**cached, "processing_time_ms": round((time.perf_counter() - total) * 1000, 1), "cached": True}
    prep = time.perf_counter()
    try:
        image, size = prepare_image(raw, detail)
    except ValueError as err:
        raise HTTPException(400, str(err)) from err
    prep_ms = round((time.perf_counter() - prep) * 1000, 1)
    async with GEN_LOCK:
        result = await run_in_threadpool(describe, image, 0.6 if fresh == "1" else TEMPERATURE)
    result["preprocess_ms"] = prep_ms
    body = {
        "prompt": result["prompt"],
        "processing_time_ms": round((time.perf_counter() - total) * 1000, 1),
        "input_image_resolution": {"width": size[0], "height": size[1]},
        "generated_tokens": result["generated_tokens"],
        "tokens_per_second": result["tokens_per_second"],
        "model": MODEL_ID,
        "preprocess_ms": result["preprocess_ms"],
        "ttft_ms": result["ttft_ms"],
        "generation_ms": result["generation_ms"],
        "peak_memory_gb": result["peak_memory_gb"],
        "cached": False,
    }
    STATE["cache"].set(key, {k: v for k, v in body.items() if k != "processing_time_ms"})
    return body


def self_check() -> None:
    wide = fit_long_edge(Image.new("RGB", (2000, 1000), (1, 2, 3)), 1024)
    small = fit_long_edge(Image.new("RGB", (400, 800), (1, 2, 3)), 1024)
    if wide.size != (1024, 512) or small.size != (400, 800):
        raise SystemExit(f"resize {wide.size} {small.size}")
    prepared, size = prepare_image(
        _png(Image.new("RGB", (3000, 1500), (9, 9, 9))),
        "high",
    )
    if size != (1536, 768) or prepared.mode != "RGB":
        raise SystemExit(f"high {size} {prepared.mode}")
    for line in (
        "Always write at the most detailed level, up to 120 words.",
        "Do not shorten a simple garment.",
        "one continuous natural-language paragraph",
        "without transferring the reference wearer's body shape",
        "Output only the final clothing prompt.",
        "Do not describe headwear.",
        "clothes worn on the body",
        "sheer, mesh, or transparent",
        "cutout, an open panel, or openwork",
        "covers only the upper breast and leaves the lower curve bare",
        "leaves the side of the breast bare",
        "where the hem sits on the leg",
        "Do not give the prompt any chance to change the person's breast size.",
        "Do not say the cloth hugs, cinches, holds, or reshapes the breasts.",
        "how wide the gap is between the two cloth edges",
        "Do not skip the lacing gap.",
    ):
        if line not in SYSTEM:
            raise SystemExit(f"prompt rule missing: {line}")
    print("clothing prompt ok")


def _png(image: Image.Image) -> bytes:
    buf = io.BytesIO()
    image.save(buf, format="PNG")
    return buf.getvalue()


if __name__ == "__main__":
    import sys

    if "--self-check" in sys.argv:
        self_check()
    else:
        import uvicorn

        uvicorn.run(app, host=HOST, port=PORT, log_level="info")
