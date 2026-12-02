# SPDX-License-Identifier: AGPL-3.0-only
"""References for web/src/core/layered_coordinate_domain.ts (upstream
core/layered_coordinate_domain.py). Rules and references were committed before the port.

Inputs are the types that the product passes: numbers, and metadata made by to_metadata(),
including the forged metadata of the upstream unit tests. f64 values are the 64 bits of a
double ("f64:<hex>").
"""
from __future__ import annotations

import math
import struct
from types import SimpleNamespace

import numpy as np
from oracle_common import FIXTURES, deterministic, save_json, write_manifest

from core.layered_coordinate_domain import (
    LAYERED_COORDINATE_DOMAIN_CERTIFIED_KEY as CERTIFIED,
    LAYERED_COORDINATE_DOMAIN_KEY as KEY,
    LayeredCoordinateDomain,
    attach_layered_coordinate_domain,
    certify_layered_pattern_scene,
    read_layered_coordinate_domain,
)

deterministic()
OUT = FIXTURES / "layered_domain"

RULES = {
    "exact": "Everything is E: the bits of every float, integers, accepted or rejected, error type and text, and "
             "what the functions write to the scene metadata. No tolerance is used.",
    "fsum": "Each layer boundary is math.fsum of the heights below it (:145 and :230). A running sum, or NumPy's "
            "pairwise sum, gives other boundaries. The check in __post_init__ uses the same sums, so a domain with "
            "boundaries from another sum must be rejected.",
    "types": "Metadata only holds numbers and lists made by to_metadata(). JavaScript cannot tell 1 from 1.0, so "
             "1.0 for an integer (an error in Python) is not tested. Integers above 2**53 do not occur.",
}


def f64(value) -> str:
    return "f64:" + struct.pack(">d", float(value)).hex()


def describe(domain) -> dict:
    return {
        "version": domain.version, "xy_grid_mm": f64(domain.xy_grid_mm),
        "canvas_min_units": list(domain.canvas_min_units), "canvas_max_units": list(domain.canvas_max_units),
        "layer_heights_mm": [f64(v) for v in domain.layer_heights_mm],
        "layer_boundaries_mm": [f64(v) for v in domain.layer_boundaries_mm],
        "writer_canvas_bounds_mm": [f64(v) for v in domain.writer_canvas_bounds_mm],
        "writer_z_bounds_mm": [f64(v) for v in domain.writer_z_bounds_mm],
    }


def outcome(function):
    try:
        return {"value": function()}
    except Exception as error:  # noqa: BLE001 - errors are part of the reference
        return {"error": [type(error).__name__, str(error)]}


# ------------------------------------------------------------------ construction
heights: dict[str, list[float]] = {}
for height in (0.04, 0.06, 0.08, 0.1, 0.12, 0.16, 0.2):
    for count in (1, 2, 3, 5, 7, 8, 9, 10, 25, 129, 200):
        heights[f"{height}x{count}"] = [height] * count
    heights[f"first_layer_0.2_then_{height}x30"] = [0.2] + [height] * 30
heights["mixed"] = [0.2, 0.08, 0.08, 0.12, 0.1, 0.08, 0.04, 0.16, 0.08, 0.06, 0.1, 0.1]

cases = []
wrong = {"running_sum": 0, "pairwise_sum": 0}
for name, values in heights.items():
    result = outcome(lambda: describe(LayeredCoordinateDomain.from_canvas_and_layers(
        width_mm=100.0, height_mm=80.0, xy_grid_mm=2.0**-13, layer_heights_mm=tuple(values))))
    exact = [0.0] + [math.fsum(values[:i]) for i in range(1, len(values) + 1)]
    running = [0.0]
    for value in values:
        running.append(running[-1] + value)
    wrong["running_sum"] += running != exact
    wrong["pairwise_sum"] += [0.0] + [float(np.sum(np.array(values[:i]))) for i in range(1, len(values) + 1)] != exact
    cases.append({"name": name, "width": f64(100.0), "height": f64(80.0), "grid": f64(2.0**-13),
                  "layers": [f64(v) for v in values], **result})

test_height = 947.0 * (115.59999084472656 / 814.0)
for name, (width, height, grid, layers) in {
    "upstream_test": (115.59999084472656, test_height, 0.0001, (0.08,) * 5),
    "pixel_scale": (60.0, 45.0, 0.42, (0.08,) * 5), "small_pixel": (200.0, 133.3, 0.1, (0.1,) * 6),
    "half_unit": (0.25, 0.75, 0.5, (0.08,)), "half_unit_below": (float(np.nextafter(0.25, 0)), 1.0, 0.5, (0.08,)),
    "round_down": (10.49, 10.5, 1.0, (0.08,)), "large": (10000.0, 8000.0, 2.0**-8, (0.2,) * 20),
    "float32_down": (16777217.0, 16777219.0, 1.0, (0.1,)), "float32_up": (0.1, 0.7, 0.1, (0.3,)),
    "zero_width": (0.0, 10.0, 0.0001, (0.08,)), "nan_height": (10.0, math.nan, 0.0001, (0.08,)),
    "infinite_width": (math.inf, 10.0, 0.0001, (0.08,)), "negative_grid": (10.0, 10.0, -0.0001, (0.08,)),
    "zero_grid": (10.0, 10.0, 0.0, (0.08,)), "no_layers": (10.0, 10.0, 0.0001, ()),
    "negative_layer": (10.0, 10.0, 0.0001, (0.08, -0.01)), "nan_layer": (10.0, 10.0, 0.0001, (0.08, math.nan)),
    "layer_too_small": (10.0, 10.0, 0.0001, (1.0, 1e-20)),
    "huge_layers": (10.0, 10.0, 0.0001, (1.7e308, 1.7e308)),
}.items():
    cases.append({"name": name, "width": f64(width), "height": f64(height), "grid": f64(grid),
                  "layers": [f64(v) for v in layers],
                  **outcome(lambda: describe(LayeredCoordinateDomain.from_canvas_and_layers(
                      width_mm=width, height_mm=height, xy_grid_mm=grid, layer_heights_mm=layers)))})

# ---------------------------------------------------------------------- metadata
base = LayeredCoordinateDomain.from_canvas_and_layers(
    width_mm=10.0, height_mm=20.0, xy_grid_mm=0.0001, layer_heights_mm=(0.1,) * 10)
metadata = base.to_metadata()
assert LayeredCoordinateDomain.from_metadata(metadata) == base
running = [0.0]
for _ in range(10):
    running.append(running[-1] + 0.1)
assert running != metadata["layer_boundaries_mm"]
swapped = list(metadata["writer_canvas_bounds_mm"])
swapped[2] = 10.0 + 1e-9
UPDATES: dict[str, dict] = {
    "unchanged": {}, "version_999": {"version": 999}, "version_text": {"version": "1"}, "version_true": {"version": True},
    "version_null": {"version": None}, "grid_zero": {"xy_grid_mm": 0.0}, "grid_text": {"xy_grid_mm": "x"},
    "grid_null": {"xy_grid_mm": None}, "grid_list": {"xy_grid_mm": [1]}, "grid_changed": {"xy_grid_mm": 0.0002},
    "max_empty_area": {"canvas_max_units": [0, 10]}, "max_one_value": {"canvas_max_units": [5]},
    "max_text": {"canvas_max_units": "12"}, "max_fraction": {"canvas_max_units": [1.5, 2]},
    "max_boolean": {"canvas_max_units": [True, 2]}, "max_null": {"canvas_max_units": None},
    "min_above_max": {"canvas_min_units": [200000, 0]}, "min_moved": {"canvas_min_units": [-1, 0]},
    "heights_empty": {"layer_heights_mm": []}, "heights_zero": {"layer_heights_mm": [0.1] * 9 + [0.0]},
    "heights_null": {"layer_heights_mm": None}, "heights_text_item": {"layer_heights_mm": ["a"]},
    "heights_null_item": {"layer_heights_mm": [None]}, "boundaries_running_sum": {"layer_boundaries_mm": running},
    "boundaries_not_zero": {"layer_boundaries_mm": [0.1] + metadata["layer_boundaries_mm"][1:]},
    "boundaries_repeat": {"layer_boundaries_mm": [0.0, 0.08, 0.08]}, "boundaries_short": {"layer_boundaries_mm": [0.0]},
    "boundaries_missing_one": {"layer_boundaries_mm": metadata["layer_boundaries_mm"][:-1]},
    "canvas_three_values": {"writer_canvas_bounds_mm": metadata["writer_canvas_bounds_mm"][:3]},
    "canvas_wider": {"writer_canvas_bounds_mm": swapped}, "z_wider": {"writer_z_bounds_mm": [0.0, 1.5]},
    "z_negative_zero": {"writer_z_bounds_mm": [-0.0, metadata["writer_z_bounds_mm"][1]]},
    "z_one_value": {"writer_z_bounds_mm": [0.0]},
}
forged = [{"name": name, "updates": updates, **outcome(
    lambda: describe(LayeredCoordinateDomain.from_metadata({**metadata, **updates})))}
    for name, updates in UPDATES.items()]
missing = [{"key": key, **outcome(lambda: LayeredCoordinateDomain.from_metadata(
    {k: v for k, v in metadata.items() if k != key}) and None)} for key in metadata]
not_mapping = [{"value": value, **outcome(lambda: LayeredCoordinateDomain.from_metadata(value) and None)}
               for value in (None, 1, "text", [1])]

# ------------------------------------------------------------------------ scenes
x, y = base.writer_canvas_bounds_mm[2:]
z = base.writer_z_bounds_mm[1]


def above32(value: float) -> float:
    return float(np.nextafter(np.float32(value), np.float32(np.inf)))


BOUNDS: dict[str, object] = {
    "exact": [[0.0, 0.0, 0.0], [x, y, z]], "inside": [[1.0, 1.0, 0.0], [9.0, 19.0, 0.5]],
    "rounds_to_limit": [[0.0, 0.0, 0.0], [float(np.nextafter(x, math.inf)), y, z]],
    "negative_zero": [[-0.0, -0.0, -0.0], [x, y, z]], "negative_rounds_to_zero": [[-1e-50, 0.0, 0.0], [x, y, z]],
    "x_one_step": [[0.0, 0.0, 0.0], [above32(x), y, z]], "y_one_step": [[0.0, 0.0, 0.0], [x, above32(y), z]],
    "z_one_step": [[0.0, 0.0, 0.0], [x, y, above32(z)]], "x_below": [[-1e-6, 0.0, 0.0], [x, y, z]],
    "y_below": [[0.0, -1e-6, 0.0], [x, y, z]], "z_below": [[0.0, 0.0, -1e-6], [x, y, z]],
    "xy_and_z": [[-1.0, 0.0, -1.0], [x, y, z]], "nan": [[math.nan, 0.0, 0.0], [x, y, z]],
    "infinite": [[0.0, 0.0, 0.0], [math.inf, y, z]], "none": None,
}
certified = []
for name, bounds in BOUNDS.items():
    scene = SimpleNamespace(bounds=None if bounds is None else np.array(bounds), metadata={"other": 1, CERTIFIED: "old"})
    result = outcome(lambda: certify_layered_pattern_scene(scene, base))
    certified.append({
        "name": name, "bounds": None if bounds is None else [f64(v) for row in bounds for v in row], **result,
        "metadata_keys": sorted(scene.metadata), "certified": scene.metadata.get(CERTIFIED),
        "domain_attached": scene.metadata.get(KEY) == metadata})

attached = []
for name, value in (("object", {"other": 1, CERTIFIED: True}), ("none", None), ("list", [])):
    scene = SimpleNamespace(metadata=value)
    result = outcome(lambda: attach_layered_coordinate_domain(scene, base))
    attached.append({"name": name, **result, "metadata_keys": sorted(value) if isinstance(value, dict) else None})

READS: dict[str, object] = {
    "no_metadata": None, "empty": {}, "domain": {KEY: metadata}, "certified": {KEY: metadata, CERTIFIED: True},
    "marker_only": {CERTIFIED: True}, "marker_text": {KEY: metadata, CERTIFIED: "yes"},
    "marker_one": {KEY: metadata, CERTIFIED: 1}, "marker_false": {KEY: metadata, CERTIFIED: False},
    "marker_null": {KEY: metadata, CERTIFIED: None}, "bad_domain": {KEY: {}}, "null_domain": {KEY: None},
    "bad_domain_not_certified": {KEY: {**metadata, "version": 2}},
}
reads = []
for name, value in READS.items():
    for required in (False, True):
        def read():
            domain = read_layered_coordinate_domain(SimpleNamespace(metadata=value), require_certified=required)
            return None if domain is None else domain == base
        reads.append({"name": name, "metadata": value, "require_certified": required, **outcome(read)})

save_json(OUT / "cases.json", {
    "rules": RULES, "keys": [KEY, CERTIFIED], "cases": cases,
    "told_apart_from": {k: int(v) for k, v in wrong.items()}, "metadata": metadata, "forged": forged,
    "missing": missing, "not_mapping": not_mapping, "certified": certified, "attached": attached, "reads": reads})
write_manifest(OUT, source="generated by tools/oracle/gen_layered_domain.py; some inputs follow "
               "upstream/tests/test_layered_coordinate_domain_unit.py", license="AGPL-3.0-only",
               extra={"numpy": np.__version__})
print(len(cases), "constructions,", sum("error" in c for c in cases), "errors; told apart from", wrong)
for group in (cases, forged, missing, not_mapping, certified, attached, reads):
    for case in group:
        if "error" in case:
            print(case.get("name", case.get("key", case.get("value"))), case["error"])
