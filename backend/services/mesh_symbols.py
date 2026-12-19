from __future__ import annotations

import json
from pathlib import Path
from typing import Any

MOTION_SYMBOL_POINT_COUNT = 12
PHOTO_SYMBOL_POINT_COUNT = 16
# Photo anchors may cluster; the bubble ring separates finds. Canvas px.
# Matches PHOTO_SYMBOL_MIN_DISTANCES_PX in src/meshGeometry.ts.
PHOTO_SYMBOL_MIN_DISTANCE_PX = 32
# Default for motion (video flow) callers.
SYMBOL_POINT_COUNT = MOTION_SYMBOL_POINT_COUNT


def _load_mesh(mesh_path: Path) -> dict[str, Any]:
    if not mesh_path.exists():
        raise FileNotFoundError(f"Mesh not found: {mesh_path}")
    try:
        data = json.loads(mesh_path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        raise ValueError(f"Invalid mesh JSON: {mesh_path}") from exc
    if not isinstance(data, dict):
        raise ValueError(f"Mesh JSON must be an object: {mesh_path}")
    return data


def _write_mesh(mesh_path: Path, data: dict[str, Any]) -> None:
    mesh_path.parent.mkdir(parents=True, exist_ok=True)
    mesh_path.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")


def _normalize_points(raw: list[Any]) -> list[dict[str, float]]:
    points: list[dict[str, float]] = []
    for entry in raw:
        if not isinstance(entry, dict):
            continue
        try:
            u = float(entry["u"])
            v = float(entry["v"])
        except (KeyError, TypeError, ValueError):
            continue
        if not (0 <= u <= 1 and 0 <= v <= 1):
            continue
        points.append({"u": u, "v": v})
    return points


def read_symbol_points(mesh_path: Path) -> list[dict[str, float]]:
    data = _load_mesh(mesh_path)
    raw = data.get("symbolPoints")
    if not isinstance(raw, list):
        return []
    return _normalize_points(raw)


def symbol_points_complete(mesh_path: Path, count: int = SYMBOL_POINT_COUNT) -> bool:
    return len(read_symbol_points(mesh_path)) == count


def write_symbol_points(
    mesh_path: Path,
    points: list[dict[str, float]],
    count: int = SYMBOL_POINT_COUNT,
) -> None:
    normalized = _normalize_points(points)
    if len(normalized) != count:
        raise ValueError(f"Expected {count} symbol points, got {len(normalized)}")
    data = _load_mesh(mesh_path)
    data["symbolPoints"] = normalized
    _write_mesh(mesh_path, data)


def clear_symbol_points(mesh_path: Path) -> None:
    if not mesh_path.exists():
        return
    data = _load_mesh(mesh_path)
    if "symbolPoints" not in data:
        return
    del data["symbolPoints"]
    _write_mesh(mesh_path, data)


def _body_cells(data: dict[str, Any], erosion: int) -> list[tuple[float, float, float, float]]:
    """Interior garment cells (u0, u1, v0, v1) of a static photo mesh.

    Mirrors `collectBodyCells` in src/meshGeometry.ts: a cell is on the body when
    all four corners are garment + visible; `erosion` skips border rings.
    """
    mesh = data.get("mesh") or {}
    cols, rows = int(mesh.get("cols", 0)), int(mesh.get("rows", 0))
    uv = data.get("uv")
    frames = data.get("frames")
    if cols < 2 or rows < 2 or not isinstance(uv, list) or len(uv) != cols * rows:
        return []
    garment = data.get("garment")
    vis = frames[0].get("vis") if isinstance(frames, list) and frames else None

    def on_body(col: int, row: int) -> bool:
        index = row * cols + col
        if garment is not None and not garment[index]:
            return False
        return bool(vis[index]) if vis is not None else True

    def cell_on_body(col: int, row: int) -> bool:
        return all(on_body(col + dc, row + dr) for dr in (0, 1) for dc in (0, 1))

    cells: list[tuple[float, float, float, float]] = []
    for row in range(rows - 1):
        for col in range(cols - 1):
            if not cell_on_body(col, row):
                continue
            interior = True
            for dy in range(-erosion, erosion + 1):
                for dx in range(-erosion, erosion + 1):
                    nc, nr = col + dx, row + dy
                    if nc < 0 or nr < 0 or nc >= cols - 1 or nr >= rows - 1 or not cell_on_body(nc, nr):
                        interior = False
                        break
                if not interior:
                    break
            if not interior:
                continue
            (ux0, vy0), (ux1, vy1) = uv[row * cols + col], uv[(row + 1) * cols + col + 1]
            pad_u, pad_v = abs(ux1 - ux0) * 0.2, abs(vy1 - vy0) * 0.2
            cells.append(
                (
                    min(ux0, ux1) + pad_u,
                    max(ux0, ux1) - pad_u,
                    min(vy0, vy1) + pad_v,
                    max(vy0, vy1) - pad_v,
                )
            )
    return cells


def top_up_symbol_points(
    mesh_path: Path,
    target: int = PHOTO_SYMBOL_POINT_COUNT,
    *,
    seed: int | str | None = None,
    candidates: int = 200,
) -> int:
    """Grow a photo mesh's symbolPoints to `target`, keeping the existing points.

    Each new point is a random garment sample at least PHOTO_SYMBOL_MIN_DISTANCE_PX
    from the points already placed. If a batch is entirely closer than that, the
    farthest sample is kept so the set can still fill. Meshes with no points, or
    already at or above `target`, are left alone. Returns how many points were added.
    """
    import random

    data = _load_mesh(mesh_path)
    raw = data.get("symbolPoints")
    points = _normalize_points(raw) if isinstance(raw, list) else []
    if not points or len(points) >= target:
        return 0

    # Same fallback ladder as `randomSymbolPoints` in src/meshGeometry.ts: eroded
    # interior first, relax one ring only when the garment is too thin.
    cells = _body_cells(data, 2)
    if len(cells) < max(12, target * 2):
        cells = _body_cells(data, 1)
    if len(cells) < max(8, target):
        cells = _body_cells(data, 0)
    if not cells:
        return 0

    canvas = data.get("canvas") or {}
    width, height = float(canvas.get("width", 390)), float(canvas.get("height", 672))
    rng = random.Random(str(seed if seed is not None else mesh_path))

    def sample() -> dict[str, float]:
        u0, u1, v0, v1 = rng.choice(cells)
        return {"u": u0 + rng.random() * (u1 - u0), "v": v0 + rng.random() * (v1 - v0)}

    def min_dist_sq(candidate: dict[str, float]) -> float:
        return min(
            ((candidate["u"] - p["u"]) * width) ** 2 + ((candidate["v"] - p["v"]) * height) ** 2
            for p in points
        )

    min_sep_sq = PHOTO_SYMBOL_MIN_DISTANCE_PX * PHOTO_SYMBOL_MIN_DISTANCE_PX
    added = 0
    while len(points) < target:
        best: dict[str, float] | None = None
        best_d = -1.0
        placed = False
        for _ in range(candidates):
            candidate = sample()
            dist_sq = min_dist_sq(candidate)
            if dist_sq >= min_sep_sq:
                points.append(candidate)
                placed = True
                break
            if dist_sq > best_d:
                best, best_d = candidate, dist_sq
        if not placed:
            if best is None:
                break
            points.append(best)
        added += 1
    data["symbolPoints"] = points
    _write_mesh(mesh_path, data)
    return added
