# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for core/gradient_group_analyzer.py.

    tools/oracle/run.sh python tools/oracle/gen_gradient_groups.py

Runs upstream ec3df716 on synthetic images. Writes tests/fixtures/gradient_groups/:
  cases.json   one entry per image and parameter set: the parameters, and either the JSON of the groups,
               the remap plan and the key of the region id map, or the error
  arrays.npz   the images, masks and region id maps
"""
from __future__ import annotations

from typing import Any

import numpy as np
from oracle_common import FIXTURES, deterministic, save_json, save_npz, write_manifest

deterministic()

from core import gradient_group_analyzer as gga

OUT = FIXTURES / "gradient_groups"


def ramp(width: int, height: int, start, end, steps: int) -> tuple[np.ndarray, np.ndarray]:
    """A horizontal ramp, and the same ramp cut into `steps` bands."""
    t = np.linspace(0.0, 1.0, width)[None, :, None]
    start, end = np.asarray(start, np.float64), np.asarray(end, np.float64)
    smooth = np.rint(start + (end - start) * t).astype(np.uint8).repeat(height, axis=0)
    band = np.minimum((t * steps).astype(int), steps - 1)
    centres = (band + 0.5) / steps
    banded = np.rint(start + (end - start) * centres).astype(np.uint8).repeat(height, axis=0)
    return smooth, banded


def images() -> dict[str, tuple[np.ndarray, np.ndarray, np.ndarray]]:
    """matched_rgb, quantized_rgb and mask_solid for each image."""
    rng = np.random.default_rng(7)
    out: dict[str, tuple[np.ndarray, np.ndarray, np.ndarray]] = {}
    h, w = 60, 120
    smooth, banded = ramp(w, h, (200, 120, 60), (240, 170, 110), 4)
    edge = banded.copy()
    edge[:, 90:] = (20, 60, 200)  # a real edge to another colour
    source = smooth.copy()
    source[:, 90:] = (20, 60, 200)
    out["ramp_edge"] = (edge, source, np.ones((h, w), bool))
    # Two blobs of the same gradient, one of them small, and a hole in the mask.
    matched = np.zeros((80, 140, 3), np.uint8)
    quantized = np.zeros_like(matched)
    s1, b1 = ramp(60, 40, (90, 140, 200), (120, 180, 230), 3)
    s2, b2 = ramp(20, 26, (90, 140, 200), (120, 180, 230), 3)
    matched[5:45, 5:65], quantized[5:45, 5:65] = b1, s1
    matched[50:76, 100:120], quantized[50:76, 100:120] = b2, s2
    mask = matched.any(axis=2)
    mask[15:20, 20:30] = False
    out["blobs"] = (matched, quantized, mask)
    # A chain whose ends are far apart in Lab.
    s3, b3 = ramp(150, 50, (40, 40, 220), (230, 60, 160), 9)
    out["chain"] = (b3, s3, np.ones((50, 150), bool))
    out["single_colour"] = (np.full((30, 40, 3), 77, np.uint8), np.full((30, 40, 3), 77, np.uint8), np.ones((30, 40), bool))
    out["no_solid"] = (edge, source, np.zeros((h, w), bool))
    noise = rng.integers(0, 4, (40, 50)) * 20 + 100
    out["noise"] = (np.repeat(noise[..., None], 3, axis=2).astype(np.uint8),
                    np.repeat((noise + rng.integers(0, 3, (40, 50)))[..., None], 3, axis=2).astype(np.uint8),
                    rng.random((40, 50)) < 0.9)
    return out


PARAMS = {
    "default": {},
    "eight": {"region_connectivity": 8},
    "merge": {"merge_small_regions": True, "small_region_threshold": 1500, "min_region_pixels": 50},
    "small": {"min_region_pixels": 1, "min_boundary_pixels": 1, "min_material_pixels": 1},
    "strict": {"boundary_delta_e": 0.0},
    "wide": {"boundary_delta_e": 40.0, "max_matched_de": 100.0, "min_region_pixels": 10},
}


def main() -> None:
    arrays: dict[str, np.ndarray] = {}
    cases: list[dict[str, Any]] = []
    for name, (matched, quantized, mask) in images().items():
        for key, value in (("matched", matched), ("quantized", quantized), ("mask", mask)):
            arrays[f"{name}_{key}"] = value
        for params_name, params in PARAMS.items():
            case: dict[str, Any] = {"image": name, "params": params}
            try:
                analysis = gga.analyze_gradient_groups_with_region_id_map(
                    matched_rgb=matched, quantized_rgb=quantized, mask_solid=mask,
                    params=gga.GradientGroupAnalysisParams(**params))
                case["groups"] = gga.gradient_groups_to_json(analysis.groups)
                case["remap"] = gga.build_banding_remap_plan(analysis.groups)
                key = f"{name}_{params_name}_regions"
                arrays[key] = analysis.region_id_map
                case["region_id_map"] = key
            except Exception as error:  # noqa: BLE001
                case["error"] = {"type": type(error).__name__, "message": str(error)}
            cases.append(case)
    # Wrong shapes.
    matched, quantized, mask = images()["ramp_edge"]
    for label, kwargs in {"matched_2d": {"matched_rgb": matched[..., 0]}, "matched_4": {"matched_rgb": np.dstack([matched, matched[..., :1]])},
                          "quantized": {"quantized_rgb": quantized[:-1]}, "mask": {"mask_solid": mask[:, :-1]}}.items():
        arguments = {"matched_rgb": matched, "quantized_rgb": quantized, "mask_solid": mask, **kwargs}
        try:
            gga.analyze_gradient_groups(**arguments)
            cases.append({"shape_error": label, "error": None})
        except Exception as error:  # noqa: BLE001
            cases.append({"shape_error": label, "error": {"type": type(error).__name__, "message": str(error)}})
    # Invalid parameters.
    invalid = []
    for params in ({"boundary_delta_e": -1.0}, {"min_boundary_pixels": 0}, {"min_material_pixels": 0}, {"max_matched_de": -0.5},
                   {"min_region_pixels": 0}, {"region_connectivity": 6}, {"small_region_threshold": 0}):
        try:
            gga.GradientGroupAnalysisParams(**params)
            invalid.append({"params": params, "error": None})
        except Exception as error:  # noqa: BLE001
            invalid.append({"params": params, "error": {"type": type(error).__name__, "message": str(error)}})
    # Ordering with ties.
    order_cases = []
    for regions in ([(100, (0.0, 0.0)), (100, (5.0, 0.0)), (50, (1.0, 0.0)), (50, (-1.0, 0.0))],
                    [(10, (3.0, 4.0)), (20, (0.0, 0.0)), (10, (-3.0, -4.0)), (20, (6.0, 8.0))], [(1, (0.0, 0.0))], []):
        raw = [gga.GradientGroupRegion(region_index=i + 1, pixel_count=count, bbox=(0, 0, 1, 1), centroid=centroid)
               for i, (count, centroid) in enumerate(regions)]
        ordered = gga._order_regions_by_spatial_adjacency(raw)
        order_cases.append({"regions": [[count, list(centroid)] for count, centroid in regions],
                            "order": [r.region_index for r in ordered]})
    save_json(OUT / "cases.json", {"cases": cases, "invalid_params": invalid, "order": order_cases,
                                   "multiplier": gga.REGION_ID_ENCODING_MULTIPLIER})
    save_npz(OUT / "arrays.npz", **arrays)
    write_manifest(OUT, source="Upstream ec3df716 outputs for inputs made by gen_gradient_groups.py", license="AGPL-3.0-only")


if __name__ == "__main__":
    main()
