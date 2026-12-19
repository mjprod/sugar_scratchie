from __future__ import annotations

import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
ESBUILD = ROOT / "node_modules" / "esbuild" / "bin" / "esbuild"
LIB_CHECK_SRC = ROOT / "scripts" / "dress-flow-lib-check.ts"
FLOW_DIR = ROOT / "flows"
DRESS_FLOW = ROOT / "scripts" / "dress-flow.py"


def _bundle_lib_check(tmp_path: Path) -> Path:
    out = tmp_path / "dress-flow-lib-check.mjs"
    built = subprocess.run(
        [
            str(ESBUILD),
            str(LIB_CHECK_SRC),
            "--bundle",
            "--platform=node",
            "--format=esm",
            "--log-level=error",
            f"--outfile={out}",
        ],
        cwd=ROOT,
        capture_output=True,
        text=True,
    )
    assert built.returncode == 0, built.stderr
    return out


def test_dress_flow_lib_checks(tmp_path):
    bundle = _bundle_lib_check(tmp_path)
    ran = subprocess.run(["node", str(bundle)], cwd=ROOT, capture_output=True, text=True)
    assert ran.returncode == 0, ran.stderr or ran.stdout


def test_dress_flow_plan_example_files(tmp_path):
    bundle_dir = tmp_path / "plan"
    bundle_dir.mkdir()
    _bundle_lib_check(bundle_dir)
    flows = sorted(FLOW_DIR.glob("*.json"))
    assert flows, "expected example flow JSON files"
    for path in flows:
        ran = subprocess.run(
            [sys.executable, str(DRESS_FLOW), str(path), "--plan"],
            cwd=ROOT,
            capture_output=True,
            text=True,
        )
        assert ran.returncode == 0, f"{path.name}: {ran.stderr or ran.stdout}"