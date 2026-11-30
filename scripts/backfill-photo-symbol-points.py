#!/usr/bin/env python3
"""Grow photo-scratch meshes from 12 to 16 symbol points (keeps the existing 12).

Photo scratch now needs PHOTO_SYMBOL_POINT_COUNT points per slot. Run this once
after upgrading so published cards keep their body-symbol hunt:

    .venv/bin/python scripts/backfill-photo-symbol-points.py [--dry-run] [cards_dir]
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from backend.services.mesh_symbols import (  # noqa: E402
    PHOTO_SYMBOL_POINT_COUNT,
    read_symbol_points,
    top_up_symbol_points,
)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("cards_dir", nargs="?", default=str(ROOT / "public" / "cards"))
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()

    meshes = sorted(Path(args.cards_dir).glob("*/photo-scratch/*/mesh.json"))
    upgraded = skipped = 0
    failed: list[Path] = []
    for path in meshes:
        have = len(read_symbol_points(path))
        if have == 0 or have >= PHOTO_SYMBOL_POINT_COUNT:
            skipped += 1
            continue
        if args.dry_run:
            print(f"would upgrade {path} ({have} -> {PHOTO_SYMBOL_POINT_COUNT})")
            upgraded += 1
            continue
        top_up_symbol_points(path, PHOTO_SYMBOL_POINT_COUNT, seed=str(path.relative_to(args.cards_dir)))
        now = len(read_symbol_points(path))
        if now >= PHOTO_SYMBOL_POINT_COUNT:
            print(f"upgraded {path} ({have} -> {now})")
            upgraded += 1
        else:
            # No garment cells to place points on; re-place symbols in the photo picker.
            print(f"FAILED {path} (still {now}/{PHOTO_SYMBOL_POINT_COUNT} points)", file=sys.stderr)
            failed.append(path)
    print(f"{upgraded} upgraded, {skipped} skipped, {len(failed)} failed, {len(meshes)} meshes")
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
