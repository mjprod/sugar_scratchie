"""MLX FLUX.3 Klein edit. One process, one model. Do not import the diffusers pipeline here."""

import os
import random
import tempfile
from pathlib import Path

from mflux.models.common.compute_precision.compute_precision import ComputePrecision
from mflux.models.flux3.variants.edit.flux3_klein_edit import Flux3KleinEdit


def default_model_path() -> Path:
    raw = os.environ.get("MFLUX_MODEL_PATH", "").strip()
    if raw:
        return Path(raw).expanduser()
    return Path.home() / "models/mflux/flux-3-image-klein-mflux-q8"


def require_grid(width: int, height: int) -> None:
    if width % 16 or height % 16:
        raise ValueError(f"mflux size must be a multiple of 16, got {width}x{height}")


class MfluxBackend:
    def __init__(self, model_path: str | os.PathLike | None = None):
        path = Path(model_path).expanduser() if model_path else default_model_path()
        if not (path / "transformer").is_dir():
            raise FileNotFoundError(f"mflux weights are missing at {path}")
        self.model = Flux3KleinEdit(
            quantize=8,
            model_path=str(path),
            compute_precision=ComputePrecision.dtype_for("float16"),
        )

    def generate(
        self,
        *,
        prompt: str,
        image_paths: list[str],
        seed: int,
        steps: int,
        width: int,
        height: int,
    ):
        require_grid(width, height)
        if image_paths:
            generated = self.model.generate_image(
                seed=int(seed),
                prompt=prompt,
                num_inference_steps=int(steps),
                height=int(height),
                width=int(width),
                guidance=None,
                image_paths=list(image_paths),
            )
        else:
            # Same loaded weights. A second Flux3Klein instance would load the model again.
            generated = self.model._generate(
                seed=int(seed),
                prompt=prompt,
                num_inference_steps=int(steps),
                height=int(height),
                width=int(width),
                guidance=None,
            )
        return generated.image


def job_seed(job: dict) -> int:
    if job.get("seed") is None:
        return random.randrange(1 << 31)
    return int(job["seed"])


def write_refs(images) -> tuple[tempfile.TemporaryDirectory, list[str]]:
    folder = tempfile.TemporaryDirectory(prefix="mflux-ref-")
    paths = []
    for index, image in enumerate(images):
        path = Path(folder.name) / f"{index}.png"
        image.save(path, format="PNG")
        paths.append(str(path))
    return folder, paths
