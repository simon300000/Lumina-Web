# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for the edit projection of core/pipeline/s03_color_replacement.run (ctx["edit_projection"],
modes "delta" and "recipe_masks", also projected recipe override masks) and for replacement records with a
source_scope in _resolve_replayed_color_replacement_jobs (core/color_replay_scope.decode_color_scope).

    tools/oracle/run.sh python tools/oracle/gen_rasterpipe_s03_projection.py

Writes tests/fixtures/rasterpipe/s03_projection/: cases.json and arrays.npz.
- "runs": S03 run cases. inputs are the plain ctx values; "arrays" the ctx arrays (matched_rgb, material_matrix,
  mask_solid); "paths" the .npy files of *_path keys ({"array": ...}, or "missing" for a path that does not exist,
  or "garbage" for a file that is not an npy); "masks" the recipe override masks (a pickle upstream). The result
  is matched_rgb, material_matrix and height_identity_rgb (each with its dtype), or the error.
- "scopes": direct calls of _resolve_replayed_color_replacement_jobs; the result is the list of
  [replacement hex, mask], or the error.
Arrays are stored once by content; bool arrays as uint8 0/1 with "dtype": "bool". Inputs are copies taken before
the call.
"""
from __future__ import annotations

import pickle
import tempfile
from pathlib import Path
from typing import Any

import numpy as np
from oracle_common import FIXTURES, array_digest, deterministic, save_json, save_npz, write_manifest

deterministic()

from core.color_replay_scope import capture_color_scope  # noqa: E402
from core.pipeline import s03_color_replacement as s03  # noqa: E402
from utils.lut_manager import LUTManager  # noqa: E402

OUT = FIXTURES / "rasterpipe" / "s03_projection"
arrays: dict[str, np.ndarray] = {}
scratch = Path(tempfile.mkdtemp())
LOCAL = (str(scratch), str(FIXTURES), "/Users/", "/private/", "/var/folders/")


def clean(text: str) -> str:
    for local in LOCAL:
        if local in text:
            raise RuntimeError(f"local path in the reference: {text}")
    return text


def ref(a: Any) -> dict[str, Any]:
    a = np.asarray(a)
    stored = a.astype(np.uint8) if a.dtype == np.bool_ else np.array(a, copy=True)
    key = array_digest(stored)[:16]
    arrays.setdefault(key, np.array(stored, copy=True))
    return {"array": key, "dtype": a.dtype.name, "shape": list(a.shape)}


def error(exc: BaseException) -> dict[str, str]:
    return {"type": type(exc).__name__, "message": clean(str(exc))}


rng = np.random.default_rng(2604)
TH, TW = 6, 8
target_solid = rng.random((TH, TW)) < 0.85
fresh_rgb = rng.integers(0, 256, (TH, TW, 3)).astype(np.uint8)
fresh_matrix = rng.integers(0, 4, (TH, TW, 5)).astype(np.int32)
fresh_matrix[~target_solid] = -1

lut_meta = LUTManager.load_lut_with_metadata(str(FIXTURES / "common" / "luts" / "rybw4.npy"))[2]


def source_set(shape: tuple[int, int], layers: int, dtype: Any = np.int32) -> dict[str, np.ndarray]:
    """A preview grid: pristine and edited RGB/material (some pixels changed) and its solid mask."""
    h, w = shape
    solid = rng.random((h, w)) < 0.85
    pristine_rgb = rng.integers(0, 256, (h, w, 3)).astype(np.uint8)
    pristine_mat = rng.integers(0, 4, (h, w, layers)).astype(dtype)
    pristine_mat[~solid] = -1
    edited_rgb = pristine_rgb.copy()
    edited_mat = pristine_mat.copy()
    changed = (rng.random((h, w)) < 0.35) & solid
    edited_rgb[changed] = [10, 200, 30]
    edited_mat[changed] = np.arange(layers, dtype=dtype) % 4
    # An edit outside the solid area is not replayed.
    edited_rgb[~solid] = [1, 2, 3]
    return {"matched_rgb": edited_rgb, "original_matched_rgb": pristine_rgb, "mask_solid": solid,
            "material_matrix": edited_mat, "original_material_matrix": pristine_mat}


small = source_set((4, 5), 5)
large = source_set((9, 11), 6, np.int64)
same = source_set((TH, TW), 5)

runs: list[dict[str, Any]] = []


def add_run(name: str, projection: Any, paths: dict[str, Any], *, overrides: Any = None,
            masks: dict[str, np.ndarray] | None = None, lut: bool = False, extra: dict[str, Any] | None = None,
            matrix: np.ndarray | None = None) -> None:
    deterministic()
    ctx: dict[str, Any] = {
        "matched_rgb": fresh_rgb.copy(), "material_matrix": np.array(fresh_matrix if matrix is None else matrix),
        "mask_solid": target_solid.copy(), "processor": None, "lut_metadata": lut_meta if lut else None,
        "color_layers": None, "layer_height_mm": None,
        "slot_names": ["White", "Red", "Yellow", "Blue"],
        **(extra or {}),
    }
    if projection is not None:
        ctx["edit_projection"] = projection
    stored_paths: dict[str, Any] = {}
    for key, value in paths.items():
        path = scratch / f"{name}_{key}.npy"
        if isinstance(value, str) and value == "missing":
            stored_paths[key] = "missing"
        elif isinstance(value, str) and value == "garbage":
            path.write_bytes(b"not an npy file")
            stored_paths[key] = "garbage"
        else:
            np.save(path, value)
            stored_paths[key] = ref(value)
        ctx[f"{key}_path"] = str(path)
    if overrides is not None:
        ctx["recipe_overrides"] = overrides
        path = scratch / f"{name}_masks.pkl"
        with path.open("wb") as f:
            pickle.dump(masks, f)
        ctx["recipe_override_masks_path"] = str(path)
    plain_inputs = {k: v for k, v in ctx.items()
                    if k not in {"matched_rgb", "material_matrix", "mask_solid", "processor", "lut_metadata"}
                    and not k.endswith("_path")}
    case: dict[str, Any] = {
        "name": name, "lut": "rybw4.npy" if lut else None, "inputs": plain_inputs,
        "arrays": {k: ref(ctx[k]) for k in ("matched_rgb", "material_matrix", "mask_solid")},
        "paths": stored_paths,
        "masks": None if masks is None else [[k, ref(v)] for k, v in masks.items()],
    }
    try:
        assert s03.run(ctx) is ctx
        case["result"] = {k: ref(ctx[k]) for k in ("matched_rgb", "material_matrix", "height_identity_rgb")}
    except Exception as exc:  # noqa: BLE001 - the error is the reference
        case["error"] = error(exc)
    runs.append(case)


def delta(shape: tuple[int, int]) -> dict[str, Any]:
    return {"mode": "delta", "source_shape": list(shape)}


all_small = dict(small)
all_large = dict(large)

# ---- delta ----
add_run("delta_upscale", delta((4, 5)), all_small, extra={"material_base_channel_idx": 1})
add_run("delta_downscale_int64_six_layers", delta((9, 11)), all_large)
add_run("delta_same_size_lut_metadata", delta((TH, TW)), dict(same), lut=True)
add_run("delta_ignores_height_identity", delta((4, 5)),
        {**all_small, "height_identity_rgb": np.zeros((TH, TW, 3), np.uint8)})
add_run("delta_str_and_float_shape", {"mode": "delta", "source_shape": ["4", 5.9]}, all_small)
add_run("delta_tuple_shape", {"mode": "delta", "source_shape": (4, 5)}, all_small)
add_run("delta_with_overrides", delta((4, 5)), all_small, lut=True,
        overrides=[{"region_id": "a", "recipe": [3, 2, 1, 0, 1]}, {"region_id": "b", "recipe": [1, 1]}],
        masks={"a": np.eye(4, 5, dtype=bool), "b": np.pad(np.ones((2, 2), bool), ((0, 2), (3, 0)))})
# ---- recipe_masks ----
add_run("recipe_masks", {"mode": "recipe_masks", "source_shape": [4, 5]},
        {"matched_rgb": small["matched_rgb"], "material_matrix": small["material_matrix"],
         "height_identity_rgb": small["matched_rgb"]},
        lut=True, overrides=[{"region_id": "a", "recipe": [2, 2, 2, 2, 2]}, {"region_id": "c", "recipe": [1]}],
        masks={"a": np.tri(4, 5, dtype=bool), "c": np.ones((4, 5), np.uint8)})
add_run("recipe_masks_without_overrides", {"mode": "recipe_masks", "source_shape": [9, 11]}, {})
add_run("recipe_masks_mask_wrong_shape", {"mode": "recipe_masks", "source_shape": [4, 5]}, {}, lut=True,
        overrides=[{"region_id": "a", "recipe": [2]}], masks={"a": np.ones((5, 5), bool)})
add_run("recipe_masks_no_metadata_base_channel", {"mode": "recipe_masks", "source_shape": [4, 5]}, {},
        overrides=[{"region_id": "a", "recipe": [3, 1]}], masks={"a": np.ones((4, 5), bool)},
        extra={"material_base_channel_idx": 2})
# ---- invalid metadata ----
add_run("projection_not_dict", "delta", all_small)
add_run("projection_empty_dict", {}, all_small)
add_run("source_shape_three", {"mode": "delta", "source_shape": [4, 5, 1]}, all_small)
add_run("source_shape_str", {"mode": "delta", "source_shape": "45"}, all_small)
add_run("mode_unknown", {"mode": "pixels", "source_shape": [4, 5]}, all_small)
add_run("mode_none", {"mode": None, "source_shape": [4, 5]}, all_small)
add_run("source_shape_zero", delta((0, 5)), all_small)
add_run("source_shape_not_number", {"mode": "delta", "source_shape": ["x", 5]}, all_small)
add_run("source_shape_none", {"mode": "delta", "source_shape": [None, 5]}, all_small)
# ---- invalid delta artifacts ----
add_run("delta_missing_original_rgb_path", delta((4, 5)),
        {k: v for k, v in all_small.items() if k != "original_matched_rgb"})
add_run("delta_missing_file", delta((4, 5)), {**all_small, "original_material_matrix": "missing"})
add_run("delta_garbage_file", delta((4, 5)), {**all_small, "mask_solid": "garbage"})
add_run("delta_solid_uint8", delta((4, 5)), {**all_small, "mask_solid": small["mask_solid"].astype(np.uint8)})
add_run("delta_rgb_int16", delta((4, 5)), {**all_small, "matched_rgb": small["matched_rgb"].astype(np.int16)})
add_run("delta_material_float", delta((4, 5)),
        {**all_small, "material_matrix": small["material_matrix"].astype(np.float32)})
add_run("delta_wrong_source_shape", delta((5, 4)), all_small)
add_run("delta_fresh_matrix_2d", delta((4, 5)), all_small, matrix=fresh_matrix[:, :, 0])

# ---- source_scope ----
scopes: list[dict[str, Any]] = []
s_rgb = rng.integers(0, 3, (TH, TW, 3)).astype(np.uint8) * 100
s_quant = rng.integers(0, 2, (TH, TW, 3)).astype(np.uint8) * 255
color = tuple(int(v) for v in s_rgb[0, 0])
other = tuple(int(v) for v in s_rgb[1, 1])
hex_of = "#{:02x}{:02x}{:02x}".format
scope_same = capture_color_scope(s_rgb, color, target_solid)
scope_none_solid = capture_color_scope(s_rgb, other, None)
small_rgb = small["original_matched_rgb"]
scope_small = capture_color_scope(small_rgb, tuple(int(v) for v in small_rgb[0, 0]), small["mask_solid"])
scope_empty = capture_color_scope(s_rgb, (7, 7, 7), None)


def add_scope(name: str, records: Any, *, solid: Any = "target", quantized: Any = "quant") -> None:
    mask = target_solid if isinstance(solid, str) and solid == "target" else solid
    quant = s_quant if isinstance(quantized, str) and quantized == "quant" else quantized
    case: dict[str, Any] = {
        "name": name, "records": records, "matched": ref(s_rgb),
        "quantized": None if quant is None else ref(quant), "solid": None if mask is None else ref(mask),
    }
    try:
        jobs = s03._resolve_replayed_color_replacement_jobs(records, s_rgb.copy(), quant, mask)
        case["result"] = [[h, ref(m)] for h, m in jobs]
    except Exception as exc:  # noqa: BLE001 - the error is the reference
        case["error"] = error(exc)
    scopes.append(case)


add_scope("same_shape", [{"source": hex_of(*color), "replacement": "#ff0000", "source_scope": scope_same}])
add_scope("scope_without_solid_and_legacy", [
    {"source": hex_of(*other), "replacement": "#00ff00", "source_scope": scope_none_solid},
    {"source": hex_of(*color), "replacement": "#0000ff"},
])
add_scope("projected", [{"source": "#010203", "replacement": "#123456", "source_scope": scope_small}])
add_scope("solid_none", [{"source": hex_of(*color), "replacement": "#ff0000", "source_scope": scope_same}],
          solid=None)
add_scope("empty_scope", [{"source": hex_of(*color), "replacement": "#ff0000", "source_scope": scope_empty}])
add_scope("bad_source_skips_scope", [{"source": "zz", "replacement": "#ff0000", "source_scope": "junk"}])
add_scope("damaged_bits", [{"source": "#000000", "replacement": "#ff0000",
                            "source_scope": {"shape": [TH, TW], "bits": "AAAA"}}])
add_scope("not_base64", [{"source": "#000000", "replacement": "#ff0000",
                          "source_scope": {"shape": [TH, TW], "bits": "!!"}}])
add_scope("bad_shape", [{"source": "#000000", "replacement": "#ff0000",
                         "source_scope": {"shape": [TH], "bits": scope_same["bits"]}}])
add_scope("wrong_size", [{"source": "#000000", "replacement": "#ff0000",
                          "source_scope": {"shape": [TH, TW + 1], "bits": scope_same["bits"]}}])

save_json(OUT / "cases.json", {"runs": runs, "scopes": scopes, "numpy": np.__version__})
save_npz(OUT / "arrays.npz", **arrays)
write_manifest(OUT, source="Upstream ec3df716 results for synthetic input (fixed seed) and the rybw4 fixture LUT",
               license="AGPL-3.0-only")
for c in runs:
    print("run", c["name"], c.get("error"))
for c in scopes:
    print("scope", c["name"], c.get("error"), len(c.get("result") or []))
print(len(arrays), "arrays", (OUT / "arrays.npz").stat().st_size, "bytes")
