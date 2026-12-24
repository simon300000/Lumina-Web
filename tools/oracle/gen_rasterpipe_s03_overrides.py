# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for the recipe overrides of core/pipeline/s03_color_replacement.run (recipe_overrides with
recipe_override_masks_path).

    tools/oracle/run.sh python tools/oracle/gen_rasterpipe_s03_overrides.py

Upstream reads the masks with pickle; the Web stores the same dict (region_id -> bool (H, W)) as an npz
(format of converterapi). Here each case writes the pickle to a temporary file. Writes
tests/fixtures/rasterpipe/s03_overrides/: cases.json (ctx inputs, masks and the results: matched_rgb,
material_matrix with its dtype, slot_names, preview_colors, color_conf, or the error) and arrays.npz.
The LUT metadata comes from LUTManager.load_lut_with_metadata of the named fixture LUT.
"""
from __future__ import annotations

import pickle
import tempfile
from pathlib import Path
from typing import Any

import numpy as np
from oracle_common import FIXTURES, array_digest, deterministic, save_json, save_npz, write_manifest

deterministic()

from core.pipeline import s03_color_replacement as s03
from utils.lut_manager import LUTManager

OUT = FIXTURES / "rasterpipe" / "s03_overrides"
arrays: dict[str, np.ndarray] = {}
cases: list[dict[str, Any]] = []
scratch = Path(tempfile.mkdtemp())


def ref(a: np.ndarray) -> dict[str, Any]:
    a = np.asarray(a)
    stored = a.astype(np.uint8) if a.dtype == np.bool_ else a
    key = array_digest(stored)[:16]
    arrays.setdefault(key, np.array(stored))
    return {"array": key, "dtype": a.dtype.name}


def plain(value: Any) -> Any:
    if isinstance(value, dict):
        if all(isinstance(k, str) for k in value):
            return {k: plain(v) for k, v in value.items()}
        return [[plain(k), plain(v)] for k, v in value.items()]  # int keys: [key, value] pairs
    if isinstance(value, (list, tuple)):
        return [plain(v) for v in value]
    if isinstance(value, np.generic):
        return value.item()
    return value


rng = np.random.default_rng(1437)
H, W = 6, 8
solid = rng.random((H, W)) < 0.8
base_matrix = rng.integers(0, 4, (H, W, 5)).astype(np.uint8)
matched = rng.integers(0, 256, (H, W, 3)).astype(np.uint8)
left = np.zeros((H, W), bool)
left[:, :3] = True
top = np.zeros((H, W), bool)
top[:2] = True
outside = ~solid
masks_main = {"left": left, "top": top}

lut_meta = {name: LUTManager.load_lut_with_metadata(str(FIXTURES / "common" / "luts" / name))[2]
            for name in ["rybw4.npy", "model_package.msgpack", "rybw4_keyed.json"]}
model_recipe = None
try:
    runtime_recipes = None
    from core.predictive_lut import resolve_predictive_runtime  # noqa: E402
    meta = lut_meta["model_package.msgpack"]
    runtime = resolve_predictive_runtime(meta, float(getattr(meta, "layer_height_mm", 0.08)), 5,
                                         getattr(meta, "layer_order", "Top2Bottom"))
    if runtime is not None:
        model_recipe = [int(v) for v in np.asarray(runtime.candidate_recipes)[3]]
except Exception:  # noqa: BLE001 - only picks a recipe for a case
    model_recipe = None


def add(name: str, overrides: Any, masks: Any, *, lut: str | None = "rybw4.npy", matrix: np.ndarray | None = None,
        extra: dict[str, Any] | None = None, masks_file: str = "pickle") -> None:
    material_in = np.array(base_matrix if matrix is None else matrix, copy=True)
    ctx: dict[str, Any] = {
        "matched_rgb": matched.copy(), "material_matrix": material_in, "mask_solid": solid.copy(),
        "processor": None, "lut_metadata": lut_meta[lut] if lut else None, "color_layers": None,
        "layer_height_mm": None, "recipe_overrides": overrides,
        "slot_names": ["White", "Red", "Yellow", "Blue"],
        "preview_colors": {0: [255, 255, 255, 255], 1: [220, 20, 60, 255]},
        "color_conf": {"preview": {0: [255, 255, 255, 255]}, "slots": ["White", "Red", "Yellow", "Blue"]},
        **(extra or {}),
    }
    path = scratch / f"{len(cases)}.pkl"
    if masks_file == "pickle":
        with path.open("wb") as f:
            pickle.dump(masks, f)
    elif masks_file == "corrupt":
        path.write_bytes(b"not a pickle")
    ctx["recipe_override_masks_path"] = str(path)
    inputs = {k: plain(v) for k, v in ctx.items()
              if k not in {"matched_rgb", "material_matrix", "mask_solid", "processor", "lut_metadata",
                           "recipe_override_masks_path"}}
    case: dict[str, Any] = {
        "name": name, "lut": lut, "inputs": inputs, "material": ref(material_in), "masks_file": masks_file,
        "matched": ref(matched), "solid": ref(solid),
        "masks": [[k, ref(v)] for k, v in masks.items()] if isinstance(masks, dict) else None,
    }
    try:
        s03.run(ctx)
        case["result"] = {
            "matched_rgb": ref(ctx["matched_rgb"]), "material_matrix": ref(ctx["material_matrix"]),
            "slot_names": plain(ctx.get("slot_names")), "preview_colors": plain(ctx.get("preview_colors")),
            "color_conf": plain(ctx.get("color_conf")),
        }
        if "cloisonne_recipe_mask" in ctx:
            case["result"]["cloisonne_recipe_mask"] = ref(ctx["cloisonne_recipe_mask"])
    except Exception as e:  # noqa: BLE001 - recorded
        case["error"] = {"type": type(e).__name__, "message": str(e)}
    cases.append(case)


add("basic", [{"region_id": "left", "recipe": [3, 2, 1, 0, 1]}, {"region_id": "top", "recipe": [1, 1]}], masks_main)
add("bottom2top", [{"region_id": "left", "recipe": [2, 3], "layer_order": "Bottom2Top"}], masks_main)
add("more_layers", [{"region_id": "top", "recipe": [1, 2, 3, 0, 1, 2, 3]}], masks_main)
add("color_layers", [{"region_id": "top", "recipe": [2]}], masks_main, extra={"color_layers": 7})
add("missing_region", [{"region_id": "nope", "recipe": [1]}, "junk", {"region_id": " left ", "recipe": [0, 0]}],
    masks_main)
add("outside_solid", [{"region_id": "out", "recipe": [3, 3, 3, 3, 3]}], {"out": outside})
add("virtual", [
    {"region_id": "left", "recipe": [4, 1, 0, 0, 0],
     "virtual_materials": [{"name": "Gold", "hex": "#d4af37"}]},
    {"region_id": "top", "recipe": [0, 5, 4], "virtual_materials": [{"name": "Teal", "hex": "#008080"},
                                                                  {"name": "gold", "hex": "#D4AF37"}]},
], masks_main)
add("virtual_bad_hex", [{"region_id": "left", "recipe": [4], "virtual_materials": [{"name": "X", "hex": "zz"}]}],
    masks_main)
add("virtual_wide", [{"region_id": "top", "recipe": [4, 0], "virtual_materials": [{"name": "V", "hex": "#123456"}]}],
    masks_main, extra={"slot_names": ["A"] * 300}, lut=None)
add("no_metadata", [{"region_id": "left", "recipe": [2, 2]}], masks_main, lut=None,
    extra={"material_base_channel_idx": 1, "selected_materials": ["a", "b", "c"]})
# Material archives: recipes number the virtual materials after the selected materials, the matrix after all
# physical slots (with the backing-only one).
archive = {"material_source": "material_archive", "selected_materials": ["a", "b", "c"],
           "slot_names": ["A", "B", "C", "Backing"], "material_backing_material_dir_name": "d"}
archive_overrides = [
    {"region_id": "left", "recipe": [3, 1, 0, 4, 2], "virtual_materials": [{"name": "Gold", "hex": "#d4af37"},
                                                                          {"name": "Teal", "hex": "008080"}]},
    {"region_id": "top", "recipe": [2, 3], "virtual_materials": [{"name": "teal", "hex": "008080"}]},
]
add("archive_backing_only", archive_overrides, masks_main, lut=None, extra=archive)
add("archive_backing_selected", archive_overrides, masks_main, lut=None,
    extra={**archive, "material_backing_material_dir_name": "b"})
add("archive_no_virtual", [{"region_id": "left", "recipe": [2, 1]}], masks_main, lut=None, extra=archive)
dynamic = {**archive, "material_dynamic_layer_count_enabled": True, "material_min_layer_count": 5,
           "material_max_layer_count": 7, "material_backing_material_index": 3}
add("archive_dynamic_padding", [{
    "region_id": "left", "recipe": [3, 1, 0, 2, 1], "virtual_materials": [{"name": "Gold", "hex": "#d4af37"}],
    "actual_recipe_top_to_bottom": [3, 1, 0, 2, 1], "print_recipe_top_to_bottom": [3, 1, 0, 2, 1, 3, 3],
    "actual_layer_count": 5, "padding_layer_count": 2,
}], masks_main, lut=None, matrix=np.zeros((H, W, 7), np.uint8), extra=dynamic)
add("cloisonne", [{"region_id": "left", "recipe": [2, 1]}, {"region_id": "out", "recipe": [1]},
                  {"region_id": "top", "recipe": [3]}], {**masks_main, "out": outside},
    extra={"enable_cloisonne": True})
add("keyed_json", [{"region_id": "left", "recipe": [1, 2, 3, 0, 1]}], masks_main, lut="rybw4_keyed.json")
if model_recipe is not None:
    add("model_package", [{"region_id": "left", "recipe": model_recipe}, {"region_id": "top", "recipe": [9, 9]}],
        masks_main, lut="model_package.msgpack")
add("int_matrix", [{"region_id": "left", "recipe": [3, 1]}], masks_main,
    matrix=np.where(solid[..., None], base_matrix.astype(np.int64), -1))
add("missing_file", [{"region_id": "left", "recipe": [3]}], masks_main, masks_file="missing")
add("corrupt_file", [{"region_id": "left", "recipe": [3]}], masks_main, masks_file="corrupt")
add("empty_masks", [{"region_id": "left", "recipe": [3]}], {})

save_json(OUT / "cases.json", {"cases": cases})
save_npz(OUT / "arrays.npz", **arrays)
write_manifest(OUT, source="Upstream e31d78c8 results for synthetic input (fixed seed) and fixture LUTs",
               license="AGPL-3.0-only")
