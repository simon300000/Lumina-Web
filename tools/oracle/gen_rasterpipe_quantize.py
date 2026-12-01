# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for K-Means without a LUT in processing_ops/kmeans_quantizer.py.

    tools/oracle/run.sh python tools/oracle/gen_rasterpipe_quantize.py

Runs upstream ec3df716. Images are formulas, which quantize.test.ts repeats; see picture(). Only the
SHA-256 of each result is stored. Writes tests/fixtures/rasterpipe/quantize/cases.json.
"""
from __future__ import annotations

import hashlib
from typing import Any

import numpy as np
from oracle_common import FIXTURES, deterministic, save_json, write_manifest

deterministic()

from core.pipeline.processing_ops import kmeans_quantizer

OUT = FIXTURES / "rasterpipe" / "quantize"
MASKS = {
    "none": lambda y, x: np.zeros_like(x, dtype=bool),
    "all": lambda y, x: np.ones_like(x, dtype=bool),
    "stripes": lambda y, x: (x + 2 * y) % 5 < 3,
    "two": lambda y, x: (y == 1) & (x < 2),
}


def picture(height: int, width: int, levels: int) -> np.ndarray:
    """Three smooth channels plus noise, each reduced to a number of levels."""
    y, x = np.mgrid[0:height, 0:width].astype(np.int64)
    noise = (x * 7919 + y * 104729 + x * y * 31) % 23
    channels = np.stack([x * 255 // width + noise, y * 255 // height + noise * 2, (x + y) * 2 + noise], axis=2) % 256
    step = 256 // levels
    return (channels // step * step).astype(np.uint8)


def main() -> None:
    cases: list[dict[str, Any]] = []

    def add(size: tuple[int, int], levels: int, colors: int, seed: int = 42, mask: str | None = None,
            clear: bool = True) -> None:
        if clear:
            kmeans_quantizer._kmeans_cache.clear()
        height, width = size
        rgb = picture(height, width, levels)
        before = rgb.copy()
        selected = None
        if mask is not None:
            y, x = np.mgrid[0:height, 0:width]
            selected = MASKS[mask](y, x)
        result = kmeans_quantizer.quantize_colors(rgb, colors, seed, mask=selected)
        assert np.array_equal(rgb, before) and result.dtype == np.uint8 and result.shape == rgb.shape
        assert not np.shares_memory(rgb, result)
        used = result.reshape(-1, 3) if selected is None else result[selected]
        cases.append({
            "size": list(size), "levels": levels, "colors": colors, "seed": seed, "mask": mask, "clear": clear,
            "unique": len(np.unique(used, axis=0)), "cached": len(kmeans_quantizer._kmeans_cache),
            "sha256": hashlib.sha256(result.tobytes()).hexdigest(),
        })

    for colors in (1, 2, 8, 48):
        add((40, 56), 256, colors)
    for colors in (0, -3):
        add((40, 56), 256, colors)
    add((40, 56), 256, 8, seed=7)
    add((3, 2), 256, 48)  # fewer pixels than colours
    add((1, 1), 256, 4)
    add((40, 56), 2, 8)  # at most 8 colours: returned unchanged
    add((40, 56), 2, 7)
    add((0, 5), 256, 4)
    for mask in MASKS:
        add((40, 56), 256, 8, mask=mask)
        add((40, 56), 2, 4, mask=mask)
    add((40, 56), 2, 8, mask="stripes")  # few colours inside the mask
    # 720 x 720 is above 500,000 pixels and is reduced for training; 707 x 707 is just below.
    add((707, 707), 256, 16)
    add((720, 720), 256, 16)
    # More than 500,000 pixels, but fewer inside the mask.
    add((900, 900), 256, 8, mask="stripes")
    # The cache: hits do not change the order, and the fifth result removes the oldest one.
    add((20, 24), 256, 3)
    for colors in (4, 5, 6, 3, 7, 3):
        add((20, 24), 256, colors, clear=False)
    add((20, 24), 256, 3, mask="stripes", clear=False)
    add((20, 24), 256, 3, mask="stripes", clear=False)

    errors = []
    for shape in ((3, 4), (4, 3, 1), (4,)):
        try:
            kmeans_quantizer.quantize_colors(picture(4, 3, 256), 2, mask=np.ones(shape, dtype=bool))
        except ValueError as error:
            errors.append({"shape": list(shape), "message": str(error)})
    assert len(errors) == 3
    lab = np.zeros((4, 3))
    try:
        kmeans_quantizer.quantize_colors(
            picture(4, 3, 256), 2, mask=np.eye(4, 3, dtype=bool), lut_lab=lab, lut_rgb=lab.astype(np.uint8),
            lut_tree=kmeans_quantizer.KDTree(lab), use_lut_constrained=True)
    except ValueError as error:
        lut_mask_error = str(error)
    save_json(OUT / "cases.json", {"cases": cases, "mask_errors": errors, "lut_mask_error": lut_mask_error})
    write_manifest(OUT, source="Upstream ec3df716 results for synthetic images (formulas)", license="AGPL-3.0-only")
    print(len(cases), "cases")


if __name__ == "__main__":
    main()
