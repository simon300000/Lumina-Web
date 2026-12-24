# SPDX-License-Identifier: AGPL-3.0-only
"""References of lumina_kernels.rasterize_touched for web/src/lib/rasterio_features.ts (rasterize).

    tools/oracle/run.sh python tools/oracle/gen_numerics_rasterize_touched.py

Upstream e31d78c8 replaced rasterio by lumina-kernels. The inputs are the `rasterize` cases of
tests/fixtures/numerics/rasterio/cases.json, in the same order. Writes
tests/fixtures/numerics/rasterize_touched/cases.json: per case the label and {"ones", "sha256", "rows"} as there.
"""
from __future__ import annotations

import hashlib
import json

import numpy as np
from lumina_kernels import rasterize_touched
from oracle_common import FIXTURES, deterministic, save_json, write_manifest

OUT = FIXTURES / "numerics" / "rasterize_touched"


def run_case(case: dict) -> dict:
    rings = [ring for polygon in case["polygons"] for ring in polygon]
    xy = np.array([value for ring in rings for value in ring], dtype=np.float64).reshape(-1, 2)
    ring_offsets = np.cumsum([0, *(len(ring) // 2 for ring in rings)], dtype=np.int64)
    polygon_offsets = np.cumsum([0, *(len(polygon) for polygon in case["polygons"])], dtype=np.int64)
    pixel, _, west, _, _, north = case["transform"]
    mask = rasterize_touched(xy, ring_offsets, polygon_offsets, case["h"], case["w"], west, north, pixel)
    data = np.ascontiguousarray(mask, dtype=np.uint8)
    out = {"ones": int(data.sum()), "sha256": hashlib.sha256(data.tobytes()).hexdigest()[:24]}
    if data.size <= 800:
        out["rows"] = ["".join(map(str, row)) for row in data.tolist()]
    return {"label": case["label"], "out": out}


def main() -> None:
    deterministic()
    cases = json.loads((FIXTURES / "numerics/rasterio/cases.json").read_text())["cases"]
    OUT.mkdir(parents=True, exist_ok=True)
    save_json(OUT / "cases.json", {"cases": [run_case(case) for case in cases if case["kind"] == "rasterize"]})
    write_manifest(OUT, source="the inputs of tests/fixtures/numerics/rasterio (synthetic)", license="AGPL-3.0-only")


if __name__ == "__main__":
    main()
