# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for the pixel operations of the raster pipeline.

    tools/oracle/run.sh python tools/oracle/gen_rasterpipe_ops.py

Runs color_histogram, bilateral_filter, median_filter, dynamic_range_compressor and
isolated_pixel_cleanup of upstream ec3df716. All input is synthetic. Writes
tests/fixtures/rasterpipe/ops/: arrays.npz, and cases.json, where {"array": key} refers to an
array and "dtype" is the type that upstream returned.
"""
from __future__ import annotations

from typing import Any

import numpy as np
from oracle_common import FIXTURES, array_digest, deterministic, save_json, save_npz, write_manifest

deterministic()

from core.isolated_pixel_cleanup import cleanup_isolated_pixels, cleanup_isolated_pixels_with_target_map
from core.pipeline.processing_ops.bilateral_filter import apply_bilateral_filter
from core.pipeline.processing_ops.color_histogram import count_visible_rgb
from core.pipeline.processing_ops.dynamic_range_compressor import (
    apply_auto_dynamic_range,
    apply_auto_dynamic_range_to_colors,
    compute_target_l_range,
)
from core.pipeline.processing_ops.median_filter import apply_median_filter

OUT = FIXTURES / "rasterpipe" / "ops"
arrays: dict[str, np.ndarray] = {}
cases: list[dict[str, Any]] = []


def ref(a: np.ndarray) -> dict[str, Any]:
    a = np.asarray(a)
    # npy.ts has no bool images: masks are stored as 0 and 1.
    stored = a.astype(np.uint8) if a.dtype == np.bool_ else a
    key = array_digest(stored)[:16]
    arrays.setdefault(key, np.array(stored))
    return {"array": key, "dtype": a.dtype.str}


def add(fn: str, name: str, args: dict[str, Any], result: dict[str, Any]) -> None:
    cases.append({"fn": fn, "name": name, "args": args, "result": result})


def histogram(rng: np.random.Generator) -> None:
    noise = rng.integers(0, 256, (40, 56, 3), dtype=np.uint8)
    few = rng.integers(0, 3, (520, 515, 3), dtype=np.uint8) * 100  # crosses the 512 pixel tiles
    # More than 65,536 colours in the first tile, so the second one uses the full histogram.
    y, x = np.mgrid[0:300, 0:600]
    many = np.stack([y % 256, x % 256, (y * 7 + x // 256) % 256], axis=2).astype(np.uint8)
    for name, rgb, mask in [
        ("noise", noise, rng.random((40, 56)) < 0.7),
        ("all masked out", noise, np.zeros((40, 56), bool)),
        ("one pixel", noise[:1, :1], np.ones((1, 1), bool)),
        ("empty", noise[:0], np.zeros((0, 56), bool)),
        ("tiles", few, rng.random((520, 515)) < 0.9),
        ("many colours", many, np.ones((300, 600), bool)),
    ]:
        colors, counts = count_visible_rgb(rgb, mask)
        add("count_visible_rgb", name, {"rgb": ref(rgb), "mask": ref(mask)},
            {"colors": ref(colors), "counts": ref(counts)})


def filters(rng: np.random.Generator) -> None:
    y, x = np.mgrid[0:40, 0:56]
    smooth = np.stack([x * 4, y * 6, (x + y) * 2], axis=2)
    image = np.clip(smooth + rng.integers(-25, 26, (40, 56, 3)), 0, 255).astype(np.uint8)
    for rgb, size in [(image, "40x56"), (image[:1, :1], "1x1"), (image[:3, :2], "3x2")]:
        rgb = rgb.copy()
        for sigma in (0, 10, 37.5):
            add("bilateral", f"{size} sigma={sigma}", {"rgb": ref(rgb), "sigma": sigma},
                {"rgb": ref(apply_bilateral_filter(rgb, sigma))})
        for kernel in (0, 1, 2, 3, 4, 7):
            add("median", f"{size} kernel={kernel}", {"rgb": ref(rgb), "kernel": kernel},
                {"rgb": ref(apply_median_filter(rgb, kernel))})


def dynamic_range(rng: np.random.Generator) -> None:
    gray = np.repeat(np.arange(256, dtype=np.uint8)[None, :, None], 3, axis=2)
    noise = rng.integers(0, 256, (24, 32, 3), dtype=np.uint8)
    flat = np.full((4, 4, 3), 90, np.uint8)
    narrow = (np.full((4, 4, 3), 90) + (np.indices((4, 4)).sum(0)[..., None] * 2)).astype(np.uint8)
    targets = [(10.0, 90.0), (20.0, 60.0), (0.0, 50.0), (60.0, 100.0), (45.0, 46.0), (0.0, 99.5),
               (0.5, 98.0), (0.0, 100.0), (27.0, 214.0), (50.0, 50.0), (70.0, 20.0)]
    for name, rgb in [("gray", gray), ("noise", noise), ("flat", flat), ("narrow", narrow), ("empty", noise[:0])]:
        for low, high in targets:
            out, info = apply_auto_dynamic_range(rgb, low, high)
            add("dynamic_range", f"{name} {low}..{high}", {"rgb": ref(rgb), "low": low, "high": high},
                {"rgb": ref(out), "info": info})
    colors = [(0, 0, 0), (255, 255, 255), (200, 30, 90), (12, 220, 140)]
    for name, values, low, high in [("colours", colors, 20.0, 70.0), ("none", [], 20.0, 70.0),
                                    ("not narrower", colors, 0.0, 100.0)]:
        out, info = apply_auto_dynamic_range_to_colors(values, low, high)
        add("dynamic_range_colors", name, {"colors": values, "low": low, "high": high},
            {"colors": [list(c) for c in out], "info": info})
    for name, lab in [
        ("normal", [[27.0, 128, 128], [214.0, 120, 140], [99.5, 1, 2]]),
        ("one colour", [[50.0, 1, 1]]),
        ("same L", [[50.0, 1, 1], [50.0, 2, 2]]),
        ("empty", np.zeros((0, 3))),
    ]:
        result = compute_target_l_range(np.asarray(lab, dtype=np.float64))
        add("target_l_range", name, {"lab": ref(np.asarray(lab, dtype=np.float64).reshape(-1, 3))},
            {"range": None if result is None else list(result)})


def cleanup(rng: np.random.Generator) -> None:
    def regions(height: int, width: int, layers: int, colours: int, noise: float) -> tuple[np.ndarray, np.ndarray]:
        stacks = rng.integers(0, 4, (colours, layers)).astype(np.int32)
        palette = rng.integers(0, 256, (colours, 3), dtype=np.uint8)
        y, x = np.mgrid[0:height, 0:width]
        index = (y // 9 * 3 + x // 11) % colours
        changed = rng.random((height, width)) < noise
        index[changed] = rng.integers(0, colours, int(changed.sum()))
        return stacks[index], palette[index]

    inputs: list[tuple[str, np.ndarray, np.ndarray]] = [
        ("regions", *regions(48, 60, 5, 12, 0.15)),
        ("tiles", *regions(260, 259, 5, 10, 0.1)),  # crosses the 256 pixel tiles
        ("checked tie order", *regions(24, 24, 5, 40, 1.0)),
        ("one pixel", *regions(1, 1, 5, 2, 0.0)),
        ("one row", *regions(1, 30, 5, 4, 0.8)),
        ("one column", *regions(30, 1, 5, 4, 0.8)),
        ("empty", np.zeros((0, 4, 5), np.int32), np.zeros((0, 4, 3), np.uint8)),
    ]
    material, rgb = regions(40, 40, 6, 12, 0.2)
    material[rng.random((40, 40)) < 0.1] = -1
    inputs.append(("with -1", material, rgb))
    # Base 4: 4**27 - 1 is above 2**53 and fits int64, 4**32 - 1 does not and needs record ids.
    for layers in (26, 27, 31, 32, 40):
        material, rgb = regions(20, 24, layers, 16, 0.3)
        # Stacks that only differ in the last layer have the same float64 code above 2**53.
        material[::5, ::5] = material[1::5, 1::5][:4, :5]
        material[::5, ::5, -1] = (material[::5, ::5, -1] + 1) % 4
        inputs.append((f"{layers} layers", material, rgb))

    for name, material, rgb in inputs:
        before = material.copy(), rgb.copy()
        out_rgb, out_material = cleanup_isolated_pixels(material, rgb)
        assert np.array_equal(before[0], material) and np.array_equal(before[1], rgb)
        add("cleanup", name, {"material": ref(material), "rgb": ref(rgb)},
            {"rgb": ref(out_rgb), "material": ref(out_material), "copied": out_rgb is not rgb})
        target = np.roll(rgb, 1, axis=2)
        out_rgb, out_material, out_target = cleanup_isolated_pixels_with_target_map(material, rgb, target)
        add("cleanup_target", name, {"material": ref(material), "rgb": ref(rgb), "target": ref(target)},
            {"rgb": ref(out_rgb), "material": ref(out_material), "target": ref(out_target)})
    try:
        cleanup_isolated_pixels_with_target_map(inputs[0][1], inputs[0][2], inputs[0][2][:1])
    except ValueError as error:
        add("cleanup_target_error", "other shape",
            {"material": ref(inputs[0][1]), "rgb": ref(inputs[0][2]), "target": ref(inputs[0][2][:1])},
            {"message": str(error)})


def main() -> None:
    rng = np.random.default_rng(20261202)
    histogram(rng)
    filters(rng)
    dynamic_range(rng)
    cleanup(rng)
    save_npz(OUT / "arrays.npz", **arrays)
    save_json(OUT / "cases.json", {"cases": cases})
    write_manifest(OUT, source="Upstream ec3df716 results for synthetic input (formulas and a fixed seed)",
                   license="AGPL-3.0-only")
    print(len(cases), "cases,", len(arrays), "arrays,", (OUT / "arrays.npz").stat().st_size, "bytes")


if __name__ == "__main__":
    main()
