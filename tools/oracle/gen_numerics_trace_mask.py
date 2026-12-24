# SPDX-License-Identifier: AGPL-3.0-only
"""References of lumina_kernels.trace_mask for web/src/lib/trace_mask.ts.

    tools/oracle/run.sh python tools/oracle/gen_numerics_trace_mask.py

The inputs are the 4-connected masks of the `shapes` cases of tests/fixtures/numerics/rasterio/cases.json that upstream's
callers can produce, and random masks. Writes tests/fixtures/numerics/trace_mask/cases.json: per case the label, w, h, the
rows of the mask, and for flip_y False and True either the packed result {"xy", "rings", "polygons"} or, for large
results, its lengths and the SHA-256 of xy (float64), ring_offsets and polygon_offsets (int64).
"""
from __future__ import annotations

import hashlib
import json

import numpy as np
from lumina_kernels import trace_mask
from oracle_common import FIXTURES, deterministic, save_json, write_manifest

OUT = FIXTURES / "numerics" / "trace_mask"


def describe(mask: np.ndarray, flip_y: bool) -> dict:
    xy, rings, polygons = trace_mask(np.ascontiguousarray(mask), flip_y=flip_y)
    if len(xy) <= 200:
        return {"xy": xy.ravel().tolist(), "rings": rings.tolist(), "polygons": polygons.tolist()}
    digest = hashlib.sha256(xy.tobytes() + rings.tobytes() + polygons.tobytes()).hexdigest()
    return {"lengths": [len(xy), len(rings), len(polygons)], "sha256": digest}


def main() -> None:
    deterministic()
    masks = [(case["label"], np.array(case["mask"], dtype=bool).reshape(case["h"], case["w"]))
             for case in json.loads((FIXTURES / "numerics/rasterio/cases.json").read_text())["cases"]
             if case["kind"] == "shapes" and case["product"] and case["connectivity"] == 4]
    rng = np.random.default_rng(1207)
    for height, width, share in [(1, 9, 0.5), (9, 1, 0.5), (31, 17, 0.4), (40, 60, 0.6), (64, 64, 0.75), (120, 90, 0.9)]:
        masks.append((f"random {height}x{width}, {share}", rng.random((height, width)) < share))
    y, x = np.mgrid[0:16, 0:16]
    masks.append(("checkerboard", (x + y) % 2 == 0))
    masks.append(("holes that touch at a corner", ~(((x // 4 + y // 4) % 2 == 0) & (x > 3) & (x < 12) & (y > 3) & (y < 12))))
    masks.append(("empty", np.zeros((4, 5), dtype=bool)))
    cases = [{"label": label, "w": mask.shape[1], "h": mask.shape[0],
              "mask": ["".join(map(str, row)) for row in mask.astype(int).tolist()],
              "out": describe(mask, False), "flipped": describe(mask, True)} for label, mask in masks]
    OUT.mkdir(parents=True, exist_ok=True)
    save_json(OUT / "cases.json", {"cases": cases})
    write_manifest(OUT, source="synthetic masks, some of them from tests/fixtures/numerics/rasterio", license="AGPL-3.0-only")
    print(len(cases), "cases")


if __name__ == "__main__":
    main()
