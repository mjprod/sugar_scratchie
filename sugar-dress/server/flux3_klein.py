"""Local FLUX 3 Image Klein worker. Keep weights outside the website repo.

The checkpoint is step-distilled: 16 flow-map jumps, not a 4-step model.
Cutting steps changes the jump schedule, so speed comes from skipping the
Qwen3.5 prompt upsampler and keeping the weights on the GPU.
"""

from __future__ import annotations

import json
import os
import sys
import tempfile
import time
from pathlib import Path

os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")

MARKER = "FLUX3_JSON:"
# Distilled schedule for a person edit. Do not lower this to "go faster".
STEPS = 16
# Take Dress and Generate outfit.
TAKE_DRESS_STEPS = 4
# Auto Bikini and Lingerie.
BIKINI_STEPS = 4
# Image Clothes On.
CLOTHES_STEPS = 8
# Image Cosplay.
COSPLAY_STEPS = 7
# Image Regenerate.
REGEN_STEPS = 8
# Upsampler is greedy and usually stops well under this. The library default
# is 3584, which lets a runaway caption dominate the whole job.
QUALITY_MAX_NEW_TOKENS = 768
# The upsampler replaces the request with its own caption and drops the chest
# line. Append the same keep-identical line after that caption.
CHEST_MARK = "Preserve the original body exactly, especially the chest."
CHEST_LOCK = (
    " Preserve the original body exactly, especially the chest."
    " Keep the exact same bust size and silhouette as the source image."
    " Do not make the chest smaller. Do not flatten the breasts."
    " Do not compress the bust under the clothing."
    " The garment must be constructed around the existing body geometry and must drape over the original breast volume."
    " The final clothing silhouette must clearly reflect the original chest shape underneath the fabric."
)

_upsampler_block = None


# Take Dress condition image. Same long-edge cap as other clothing refs.
# ponytail: 448 loses fine lace. Upgrade path is a larger cap if the product shot goes soft.
GARMENT_LONG = 448


def should_upsample(job: dict) -> bool:
    """Chest lines are sent as written. The upsampler drops them. Take Dress skips it."""
    if job.get("flat_lay") or not job.get("upsample"):
        return False
    prompt = job.get("prompt") or ""
    lowered = prompt.lower()
    return not any(word in lowered for word in ("chest", "bust", "breast"))


def chest_lock(prompt: str) -> str:
    if CHEST_MARK not in prompt:
        return ""
    return CHEST_LOCK


def device() -> str:
    import torch

    if torch.backends.mps.is_available():
        return "mps"
    if torch.cuda.is_available():
        return "cuda"
    return "cpu"


def tune(torch) -> None:
    torch.set_float32_matmul_precision("high")


def use_diffusers_runtime() -> None:
    # 192GB unified memory. The default MPS watermark flushes the PyTorch cache mid-step.
    # mflux does not use this. Set it only on the diffusers path.
    os.environ["PYTORCH_MPS_HIGH_WATERMARK_RATIO"] = "0.0"
    os.environ.setdefault("PYTORCH_ENABLE_MPS_FALLBACK", "1")


def load_pipe():
    use_diffusers_runtime()
    import torch
    from diffusers import ModularPipeline

    tune(torch)
    repo = "black-forest-labs/flux-3-image-klein"
    pipe = ModularPipeline.from_pretrained(repo)
    pipe.load_components(dtype=torch.bfloat16)
    pipe.to(device())
    return pipe


def use_upsampler(pipe, enabled: bool) -> None:
    """Pop or restore the prompt-upsampler block. Components stay loaded.

    `pipe.blocks` is a deepcopy, so the live graph is `pipe._blocks`.
    """
    global _upsampler_block
    blocks = pipe._blocks.sub_blocks
    if enabled:
        if "prompt_upsampler" not in blocks and _upsampler_block is not None:
            blocks.insert("prompt_upsampler", _upsampler_block, 0)
        return
    if "prompt_upsampler" in blocks:
        _upsampler_block = blocks.pop("prompt_upsampler")


def fit_cover(im, width: int, height: int):
    """Uniform scale, then a center crop. A different output frame must not stretch the person."""
    from PIL import Image

    w, h = im.size
    if w == width and h == height:
        return im
    scale = max(width / w, height / h)
    nw = max(width, int(round(w * scale)))
    nh = max(height, int(round(h * scale)))
    im = im.resize((nw, nh), Image.Resampling.LANCZOS)
    left = max(0, (nw - width) // 2)
    top = max(0, (nh - height) // 2)
    return im.crop((left, top, left + width, top + height))


def fit_garment(im):
    """Downscale a Take Dress reference. Never upscale. The output frame stays full size."""
    from PIL import Image

    w, h = im.size
    long = max(w, h)
    if long <= GARMENT_LONG:
        return im
    scale = GARMENT_LONG / long
    return im.resize((max(1, round(w * scale)), max(1, round(h * scale))), Image.Resampling.LANCZOS)


def inference_steps(job: dict) -> int:
    if job.get("flat_lay"):
        return TAKE_DRESS_STEPS
    if job.get("eight"):
        return BIKINI_STEPS
    if job.get("cosplay"):
        return COSPLAY_STEPS
    if job.get("clothes"):
        return CLOTHES_STEPS
    if job.get("regen"):
        return REGEN_STEPS
    return STEPS


def open_job_images(job: dict):
    """First reference is the person, or the garment when this is Take Dress."""
    from PIL import Image

    images = []
    width = int(job["width"])
    height = int(job["height"])
    for index, path in enumerate(job.get("images") or []):
        im = Image.open(path).convert("RGB")
        if index == 0:
            im = fit_garment(im) if job.get("flat_lay") else fit_cover(im, width, height)
        images.append(im)
    return images


def generate(pipe, job: dict) -> str:
    import torch

    use_upsampler(pipe, should_upsample(job))
    kwargs = {
        "prompt": job["prompt"],
        "width": int(job["width"]),
        "height": int(job["height"]),
        "num_inference_steps": inference_steps(job),
        "output": "images",
    }
    if job.get("upsample") and should_upsample(job):
        kwargs["max_new_tokens"] = int(job.get("max_new_tokens") or QUALITY_MAX_NEW_TOKENS)
    lock = chest_lock(job.get("prompt") or "")
    images = open_job_images(job)
    if images:
        kwargs["image"] = images
    patched = None
    if lock and should_upsample(job):
        import diffusers.modular_pipelines.flux3.prompt_upsampler as pup

        patched = pup.upsample_prompt

        def upsample_prompt(*args, **kwargs):
            caption = patched(*args, **kwargs)
            if CHEST_LOCK not in caption:
                caption = caption.rstrip() + CHEST_LOCK
            sys.stderr.write("chest lock appended\n")
            sys.stderr.flush()
            return caption

        pup.upsample_prompt = upsample_prompt
    try:
        with torch.inference_mode():
            image = pipe(**kwargs)[0]
    finally:
        if patched is not None:
            import diffusers.modular_pipelines.flux3.prompt_upsampler as pup

            pup.upsample_prompt = patched
    out = Path(tempfile.mkdtemp(prefix="flux3-klein-out-")) / "out.png"
    image.save(out, compress_level=1)
    return str(out)


def save_png(image) -> str:
    out = Path(tempfile.mkdtemp(prefix="flux3-klein-out-")) / "out.png"
    image.save(out, compress_level=1)
    return str(out)


def generate_mflux(backend, job: dict) -> str:
    from mflux_backend import job_seed, require_grid, write_refs

    images = open_job_images(job)
    width = int(job["width"])
    height = int(job["height"])
    require_grid(width, height)
    steps = inference_steps(job)
    folder = None
    paths: list[str] = []
    if images:
        folder, paths = write_refs(images)
    started = time.perf_counter()
    try:
        image = backend.generate(
            prompt=job["prompt"],
            image_paths=paths,
            seed=job_seed(job),
            steps=steps,
            width=width,
            height=height,
        )
    finally:
        if folder is not None:
            folder.cleanup()
    sys.stderr.write(f"mflux steps={steps} {width}x{height} {time.perf_counter() - started:.1f}s\n")
    sys.stderr.flush()
    return save_png(image)


def reply(payload: dict) -> None:
    sys.stdout.write(MARKER + json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def image_backend() -> str:
    return os.environ.get("FLUX_IMAGE_BACKEND", "mflux").strip().lower() or "mflux"


def serve() -> None:
    sys.stderr.write("loading weights\n")
    sys.stderr.flush()
    name = image_backend()
    if name == "mflux":
        from mflux_backend import MfluxBackend

        backend = MfluxBackend()
        run = generate_mflux
        engine = backend
    elif name == "diffusers":
        engine = load_pipe()
        run = generate
    else:
        raise SystemExit(f"unknown FLUX_IMAGE_BACKEND {name}")
    sys.stderr.write("FLUX3_READY\n")
    sys.stderr.flush()
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            path = run(engine, json.loads(line))
            reply({"ok": True, "path": path})
        except Exception as err:
            reply({"ok": False, "error": str(err)})


def check_blocks() -> None:
    use_diffusers_runtime()
    os.environ["HF_HUB_OFFLINE"] = "1"
    from diffusers import ModularPipeline

    pipe = ModularPipeline.from_pretrained(
        "black-forest-labs/flux-3-image-klein",
        local_files_only=True,
    )
    assert list(pipe._blocks.sub_blocks)[0] == "prompt_upsampler"
    use_upsampler(pipe, False)
    assert "prompt_upsampler" not in pipe._blocks.sub_blocks
    use_upsampler(pipe, True)
    assert list(pipe._blocks.sub_blocks)[0] == "prompt_upsampler"
    use_upsampler(pipe, False)
    assert "prompt_upsampler" not in pipe._blocks.sub_blocks
    print("flux3 block toggle ok")


if __name__ == "__main__":
    if "--check-cover" in sys.argv:
        from PIL import Image

        im = Image.new("RGB", (200, 100), (0, 0, 255))
        im.paste(Image.new("RGB", (40, 100), (255, 0, 0)), (80, 0))
        fitted = fit_cover(im, 50, 50)
        if fitted.size != (50, 50):
            raise SystemExit(f"cover size {fitted.size}")
        if fitted.getpixel((25, 25))[0] < 200 or fitted.getpixel((2, 25))[2] < 200:
            raise SystemExit(f"cover stretched {fitted.getpixel((25, 25))} {fitted.getpixel((2, 25))}")
        print("flux3 cover ok")
        if chest_lock("plain edit") or "smaller" in CHEST_LOCK.replace("Do not make the chest smaller.", ""):
            raise SystemExit("chest lock leaked")
        kept = chest_lock(f"edit. {CHEST_MARK}, not the breast.")
        if kept != CHEST_LOCK or CHEST_MARK not in f"x {CHEST_MARK}":
            raise SystemExit("chest lock missed the bikini prompt")
        print("flux3 chest lock ok")
        if should_upsample({"upsample": True, "prompt": "Draw the chest larger than the chest in the first image."}):
            raise SystemExit("chest prompt was rewritten")
        if should_upsample({"upsample": True, "prompt": "change the pose of the bust"}):
            raise SystemExit("bust prompt was rewritten")
        if not should_upsample({"upsample": True, "prompt": "a red dress on a white background"}):
            raise SystemExit("plain prompt skipped the upsampler")
        if should_upsample({"upsample": False, "prompt": "a red dress"}):
            raise SystemExit("upsample flag ignored")
        if should_upsample({"upsample": True, "flat_lay": True, "prompt": "a red dress"}):
            raise SystemExit("flat lay ran the upsampler")
        garment = fit_garment(Image.new("RGB", (2000, 3000), (1, 2, 3)))
        if max(garment.size) != GARMENT_LONG or abs(garment.size[0] / garment.size[1] - 2 / 3) > 0.01:
            raise SystemExit(f"garment cap {garment.size}")
        if fit_garment(Image.new("RGB", (200, 100))).size != (200, 100):
            raise SystemExit("garment was upscaled")
        if (
            inference_steps({"flat_lay": True}) != TAKE_DRESS_STEPS
            or inference_steps({"clothes": True}) != CLOTHES_STEPS
            or inference_steps({"cosplay": True}) != COSPLAY_STEPS
            or inference_steps({"eight": True}) != BIKINI_STEPS
            or inference_steps({"regen": True}) != REGEN_STEPS
            or inference_steps({}) != STEPS
        ):
            raise SystemExit("take dress steps leaked")
        print("flux3 chest prompt stays")
    elif "--check-blocks" in sys.argv:
        check_blocks()
    elif "--serve" in sys.argv:
        serve()
    else:
        sys.stderr.write("usage: flux3_klein.py --serve | --check-blocks\n")
        sys.exit(2)
