# SPDX-License-Identifier: AGPL-3.0-only
"""Types used by processing_ops/kmeans_quantizer.py in LUT-constrained K-Means.

    tools/oracle/run.sh python tools/oracle/gen_rasterpipe_kmeans.py

Needs tests/fixtures/common. Loads LUTs in the same way as the product (LuminaImageProcessor),
runs upstream's constrained K-Means and records the arrays given to numpy.allclose, which
compares the old and new centres. Writes tests/fixtures/rasterpipe/kmeans/types.json.
"""
from __future__ import annotations

import os
from unittest import mock

import numpy as np
from oracle_common import FIXTURES, deterministic, save_json, write_manifest

deterministic()

from core.image_processing import LuminaImageProcessor
from core.pipeline.processing_ops import kmeans_quantizer

OUT = FIXTURES / "rasterpipe" / "kmeans"
LUTS = [
    ("bw.npy", "BW (Black & White)"), ("cmyw4.npy", "4-Color (CMYW)"), ("rybw4.npy", "4-Color (RYBW)"),
    ("cmyw6.npy", "6-Color (CMYWGK 1296)"), ("ext5.npy", "5-Color Extended"), ("max8.npy", "8-Color Max"),
    ("merged.npz", "Merged"), ("merged_placeholder.npy", "Merged"), ("rybw4_flat.json", "4-Color (RYBW)"),
    ("rybw4_keyed.json", "4-Color (RYBW)"), ("rybw4_keyed.msgpack", "4-Color (RYBW)"),
    ("model_package.msgpack", "4-Color (RYBW)"),
]


def main() -> None:
    os.chdir(FIXTURES)
    rgb = np.random.default_rng(7).integers(0, 256, (24, 30, 3), dtype=np.uint8)
    real_allclose = np.allclose
    results = []
    for name, mode in LUTS:
        processor = LuminaImageProcessor(f"common/luts/{name}", mode, use_lut_constrained=True)
        seen: list[list[str]] = []

        def allclose(a, b, **kwargs):
            types = [np.asarray(a).dtype.str, np.asarray(b).dtype.str]
            if types not in seen:
                seen.append(types)
            return real_allclose(a, b, **kwargs)

        kmeans_quantizer._kmeans_cache.clear()
        with mock.patch.object(np, "allclose", allclose):
            kmeans_quantizer.quantize_colors(
                rgb, 8, lut_lab=processor.lut_lab, lut_rgb=processor.lut_rgb, lut_tree=processor.kdtree,
                use_lut_constrained=True)
        results.append({
            "lut": name, "mode": mode, "entries": len(processor.lut_rgb),
            "lut_rgb": processor.lut_rgb.dtype.str, "lut_lab": processor.lut_lab.dtype.str,
            "ref_stacks": processor.ref_stacks.dtype.str, "allclose": seen,
        })
        print(results[-1])
    save_json(OUT / "types.json", {"luts": results})
    write_manifest(OUT, source="Upstream ec3df716 types for the synthetic LUTs in ../../common",
                   license="AGPL-3.0-only")


if __name__ == "__main__":
    main()
