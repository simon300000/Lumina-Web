# SPDX-License-Identifier: AGPL-3.0-only
"""Shared helpers for gen_*.py. Run generators with ``tools/oracle/run.sh python``.

    from oracle_common import FIXTURES, deterministic, save_json, save_npz, write_manifest
    deterministic()            # before calling upstream code
    from core.x import y       # imports come from the pristine copy
"""
from __future__ import annotations

import hashlib
import json
import os
import random
import sys
from pathlib import Path
from typing import Any

if "ORACLE_UPSTREAM" not in os.environ:
    raise SystemExit("run this through tools/oracle/run.sh python <script>")

import cv2
import numpy as np

ROOT = Path(os.environ["ORACLE_ROOT"])
UPSTREAM = Path(os.environ["ORACLE_UPSTREAM"])
DATA = Path(os.environ["ORACLE_DATA_DIR"])  # scratch space, below build/oracle
FIXTURES = ROOT / "tests" / "fixtures"  # small, committed
LOCAL = ROOT / "tests" / "local-data"  # large, not committed


def deterministic(seed: int = 0) -> None:
    """Resets every random source and calls cv2.setNumThreads(1) (or ORACLE_CV_THREADS).

    On macOS (GCD), 1 makes cv2.parallel_for_ run on the calling thread. getNumThreads() still
    returns the number of cores, so OpenCV chooses the same algorithms as by default. Do not
    change this to 0: it is also serial, but getNumThreads() becomes 1 and some single-channel
    INTER_LINEAR resizes change. Values above 1 do not limit the threads. Thread use outside
    parallel_for_ is not affected. See probe_cv_threads.py.

    Upstream itself seeds cv2 before K-Means. Call this again before each case that uses
    another random source, so cases do not depend on their order.
    """
    random.seed(seed)
    np.random.seed(seed)
    cv2.setRNGSeed(seed)
    cv2.setNumThreads(int(os.environ.get("ORACLE_CV_THREADS", "1")))


def sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def array_digest(array: np.ndarray) -> str:
    """SHA-256 of dtype, shape and little-endian C-order bytes."""
    a = np.ascontiguousarray(array)
    if a.dtype.byteorder == ">":
        a = a.astype(a.dtype.newbyteorder("<"))
    head = f"{a.dtype.str}|{','.join(map(str, a.shape))}|".encode()
    return hashlib.sha256(head + a.tobytes()).hexdigest()


def _json_default(value: Any) -> Any:
    if isinstance(value, np.generic):
        return value.item()
    if isinstance(value, np.ndarray):
        return value.tolist()
    raise TypeError(f"not JSON serializable: {type(value).__name__}")


def save_json(path: Path, value: Any) -> None:
    """Writes JSON, keeping key order and full float64 precision. NaN/Infinity raise."""
    path.parent.mkdir(parents=True, exist_ok=True)
    text = json.dumps(value, ensure_ascii=False, indent=1, allow_nan=False, default=_json_default)
    path.write_text(text + "\n", encoding="utf-8")


def save_npz(path: Path, **arrays: np.ndarray) -> None:
    """Writes a compressed npz. Byte-reproducible; object arrays are rejected."""
    for name, array in arrays.items():
        if np.asarray(array).dtype.hasobject:
            raise TypeError(f"{name}: object arrays are not allowed")
    path.parent.mkdir(parents=True, exist_ok=True)
    np.savez_compressed(path, **arrays)


def write_manifest(directory: Path, *, source: str, license: str, extra: dict | None = None) -> None:
    """Writes manifest.json with the origin, license and SHA-256 of every file in directory."""
    files = sorted(p for p in directory.rglob("*") if p.is_file() and p.name != "manifest.json")
    save_json(directory / "manifest.json", {
        "generator": Path(sys.argv[0]).name,
        "source": source,
        "license": license,
        **(extra or {}),
        "files": {
            p.relative_to(directory).as_posix(): {"bytes": p.stat().st_size, "sha256": sha256_file(p)}
            for p in files
        },
    })


def use_python_vector_mesher() -> None:
    """Makes build_mesh use its Python meshes, which web/ ports, instead of lumina_svg_core.build_layer_meshes.

    Both build the same solids, but the C++ one cuts them into other triangles. Upstream takes the Python way when
    the C++ function returns None (core/vector_engine.py _materialize_vector_slabs)."""
    import core.vector_engine

    core.vector_engine._materialize_native_layer_meshes = lambda *args, **kwargs: None
