# SPDX-License-Identifier: AGPL-3.0-only
"""Reference results of the material-archive branch with dynamic layer counts.

    ORACLE_DATA=rasterpipe-archive-dynamic tools/oracle/run.sh python tools/oracle/gen_rasterpipe_archive_dynamic.py

Covers core/pipeline/p03_core_processing.py _run_material_archive_branch with material_dynamic_layer_count_enabled
(_load_dynamic_preview_analysis, the dynamic solve and its errors, the cleanup with the target map, the replay of
preview replacements), and core/pipeline/s03_color_replacement.py _apply_dynamic_material_archive_color_replacements
(directly and through run) and the dynamic branch of the recipe overrides.

The materials are the synthetic ones of tests/fixtures/material_cache/expected.json (read only). The solver caches go
to a scratch directory (LUMINA_RUNTIME_CACHE_DIR below build/oracle), which starts empty. Images come from
tests/fixtures/common/images. Upstream reads recipe override masks from a pickle, written here to the scratch
directory; the Web test stores the same masks in converterapi's npz format.

Writes tests/fixtures/rasterpipe/archive_dynamic/{cases.json,arrays.npz}. The comparison rules are in
web/test/pipeline/archive_dynamic.test.ts.
"""
from __future__ import annotations

import copy
import json
import os
import pickle
import shutil
from typing import Any

import numpy as np

from oracle_common import DATA, FIXTURES, deterministic, save_json, save_npz, write_manifest

deterministic()
CACHE = DATA / "runtime-cache"
if CACHE.exists():
    shutil.rmtree(CACHE)
CACHE.mkdir(parents=True)
os.environ["LUMINA_RUNTIME_CACHE_DIR"] = str(CACHE)
SCRATCH = DATA / "scratch"
if SCRATCH.exists():
    shutil.rmtree(SCRATCH)
SCRATCH.mkdir(parents=True)

from core.material_color_solver import MaterialParams  # noqa: E402
from core.pipeline import p03_core_processing as p03  # noqa: E402
from core.pipeline import s03_color_replacement as s03  # noqa: E402

OUT = FIXTURES / "rasterpipe" / "archive_dynamic"
_expected = json.loads((FIXTURES / "material_cache" / "expected.json").read_text(encoding="utf-8"))
ALL = [
    MaterialParams(
        name=m["name"], directory_name=m["directory_name"], E=np.asarray(m["E"], dtype=np.float64),
        k=np.asarray(m["k"], dtype=np.float64), C0_white=np.asarray(m["C0_white"], dtype=np.float64),
        estimated_rgb=np.asarray(m["estimated_rgb"], dtype=np.uint8), material_type=m["material_type"],
    )
    for m in _expected["materials"]
]
WHITE, RED, BLUE, YELLOW, BLACK = 0, 1, 2, 3, 4
assert [ALL[i].name for i in (WHITE, RED, BLUE, YELLOW, BLACK)] == [
    "PLA White", "PLA Red", "PLA Blue", "PLA Yellow", "PLA Black"]
LOCAL = (str(DATA), str(FIXTURES), "/Users/", "/private/", "/var/folders/")

arrays: dict[str, np.ndarray] = {}


def clean_text(text: str) -> str:
    for local in LOCAL:
        if local in text:
            raise RuntimeError(f"local path in the reference: {text}")
    return text


def store(prefix: str, value: Any, seen: dict[int, str]) -> Any:
    """JSON form of a value; arrays go to arrays.npz (one entry per distinct array object)."""
    if isinstance(value, np.ndarray):
        if id(value) not in seen:
            name = f"{prefix}{len(arrays)}"
            # A copy: the state when stored, even if upstream later changes the array in place.
            arrays[name] = np.array(value, copy=True, order="C")
            seen[id(value)] = name
        return {"array": seen[id(value)], "dtype": value.dtype.name, "shape": list(value.shape)}
    if isinstance(value, BaseException):
        return {"exception": type(value).__name__}
    if isinstance(value, dict):
        return {str(k): store(prefix, v, seen) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [store(prefix, v, seen) for v in value]
    if isinstance(value, np.generic):
        return value.item()
    if isinstance(value, MaterialParams):
        raise TypeError("MaterialParams in an output")
    if isinstance(value, str):
        return clean_text(value)
    return value


def error(exc: BaseException) -> list[str]:
    return [type(exc).__name__, clean_text(str(exc))]


def p03_ctx(image: str, mode: str, width_mm: float, quantize: int, materials: list[int], **extra: Any) -> dict:
    return {
        "material_source": "material_archive", "image_path": image, "target_width_mm": width_mm,
        "modeling_mode": mode, "quantize_colors": quantize, "materials": materials, "color_layers": 5,
        "layer_height_mm": 0.08, "material_substrate": "white", "material_dynamic_layer_count_enabled": True,
        **extra,
    }


def python_ctx(spec: dict[str, Any]) -> dict[str, Any]:
    ctx = {k: copy.deepcopy(v) for k, v in spec.items() if k != "materials"}
    ctx["image_path"] = str(FIXTURES / spec["image_path"])
    ctx["_material_params"] = [ALL[i] for i in spec["materials"]]
    return ctx


def outputs(before: dict[str, Any], after: dict[str, Any], prefix: str) -> dict[str, Any]:
    seen: dict[int, str] = {}
    changed = {}
    for key, value in after.items():
        if key in before and before[key] is value:
            continue
        changed[key] = store(prefix, value, seen)
    return {"keys": list(after.keys()), "changed": changed}


def hex_of(rgb: np.ndarray) -> str:
    return "#%02x%02x%02x" % tuple(int(v) for v in rgb)


def most_common(image: np.ndarray, mask: np.ndarray, rank: int) -> str:
    colors, counts = np.unique(image[mask].reshape(-1, 3), axis=0, return_counts=True)
    order = np.argsort(-counts, kind="stable")
    return hex_of(colors[order[min(rank, len(order) - 1)]])


bases: dict[str, dict[str, Any]] = {}
specs: dict[str, dict[str, Any]] = {}


def run_p03(name: str, spec: dict[str, Any], paths: dict[str, np.ndarray] | None = None) -> dict[str, Any]:
    deterministic()
    ctx = python_ctx(spec)
    for key, array in (paths or {}).items():
        path = SCRATCH / f"{name}_{key}.npy"
        np.save(path, array)
        ctx[f"{key}_path"] = str(path)
    before = dict(ctx)
    result = p03.run(ctx)
    assert result is ctx
    out = outputs(before, ctx, f"{name}/")
    bases[name] = ctx
    specs[name] = spec
    stored_paths = {k: store(f"{name}/in", v, {}) for k, v in (paths or {}).items()}
    return {"name": name, "input": spec, "paths": stored_paths, **out}


def replay_regions(base: dict[str, Any]) -> list[dict[str, Any]]:
    return [
        {"matched": most_common(base["matched_rgb"], base["mask_solid"], 0), "replacement": "#3366cc"},
        {"quantized": most_common(base["quantized_image"], base["mask_solid"], 1), "replacement": "#e0c020"},
        {"matched": most_common(base["matched_rgb"], base["mask_solid"], 2), "replacement": "#12"},
    ]


def p03_cases() -> list[dict[str, Any]]:
    cases = []
    pixel = p03_ctx("common/images/pixel_art.png", "pixel", 3.2, 64, [WHITE, RED, BLUE],
                    material_backing_material_index=0, material_min_layer_count=5, material_max_layer_count=6,
                    material_delta_e00_tolerance=0.5)
    cases.append(run_p03("pixel_art_m3_5_6", pixel))
    cases.append(run_p03("hifi_photo_m3_5_5_tol0", p03_ctx(
        "common/images/photo.png", "high-fidelity", 3.0, 6, [WHITE, RED, YELLOW], material_base_channel_idx=0,
        material_min_layer_count=5, material_max_layer_count=5, material_delta_e00_tolerance=0.0)))
    alpha = p03_ctx("common/images/alpha.png", "pixel", 3.0, 4, [WHITE, BLACK], enable_cleanup=False,
                    material_backing_material_index=1, material_min_layer_count=5, material_max_layer_count=7,
                    material_delta_e00_tolerance=1.0)
    cases.append(run_p03("alpha_m2_5_7_nocleanup", alpha))
    cases.append(run_p03("transparent", p03_ctx(
        "common/images/fully_transparent.png", "high-fidelity", 2.0, 8, [WHITE, RED],
        material_backing_material_index=0, material_min_layer_count=5, material_max_layer_count=6)))
    # Errors recorded by _record_dynamic_material_error.
    cases.append(run_p03("no_backing_index", p03_ctx(
        "common/images/pixel_art.png", "pixel", 1.6, 64, [WHITE, RED], material_min_layer_count=5,
        material_max_layer_count=6)))
    cases.append(run_p03("min_below_five", {**pixel, "material_min_layer_count": 4}))
    # Replay of preview replacements.
    cases.append(run_p03("pixel_art_m3_5_6_replay", {
        **pixel, "replacement_regions": replay_regions(bases["pixel_art_m3_5_6"])}))
    cases.append(run_p03("alpha_m2_5_7_replay", {
        **alpha, "replacement_regions": replay_regions(bases["alpha_m2_5_7_nocleanup"])}))
    # Reuse of the dynamic preview analysis (puzzle workers): accepted, and rejected arrays.
    base = bases["pixel_art_m3_5_6"]
    good = {k: base[k] for k in ("matched_rgb", "mask_solid", "quantized_image", "material_matrix")}
    reuse = {**pixel, "reuse_preview_analysis": True}
    cases.append(run_p03("reuse", reuse, good))
    cases.append(run_p03("reuse_wrong_layers", reuse, {**good, "material_matrix": base["material_matrix"][:, :, :5]}))
    cases.append(run_p03("reuse_int64_matrix", reuse, {**good, "material_matrix": base["material_matrix"].astype(np.int64)}))
    cases.append(run_p03("reuse_missing_path", reuse, {k: v for k, v in good.items() if k != "quantized_image"}))
    return cases


def s03_direct_cases() -> list[dict[str, Any]]:
    cases = []
    base = bases["pixel_art_m3_5_6"]
    spec = specs["pixel_art_m3_5_6"]
    replacements = {
        most_common(base["matched_rgb"], base["mask_solid"], 0): "#3366cc",
        most_common(base["matched_rgb"], base["mask_solid"], 1).upper(): " #80FF40 ",
        "#123456": "#ffffff",
        most_common(base["matched_rgb"], base["mask_solid"], 2): "not a colour",
    }
    variants = [
        ("dict", base["quantized_image"], base["material_matrix"], replacements),
        ("no_replacements", base["quantized_image"], base["material_matrix"], {}),
        ("only_invalid_target", base["quantized_image"], base["material_matrix"],
         {most_common(base["matched_rgb"], base["mask_solid"], 0): "#12"}),
        ("target_map_wrong_shape", base["quantized_image"][:4], base["material_matrix"], replacements),
        ("target_map_none", None, base["material_matrix"], replacements),
        ("matrix_width", base["quantized_image"], base["material_matrix"][:, :, :5], replacements),
    ]
    for name, target_map, matrix, repl in variants:
        deterministic()
        jobs = s03._color_replacement_jobs(
            s03._normalize_color_replacements_input(repl), base["matched_rgb"], base["mask_solid"])
        record: dict[str, Any] = {"name": name, "base": "pixel_art_m3_5_6", "replacements": repl,
                                  "target_map": "none" if target_map is None else store(f"d_{name}/in", target_map, {}),
                                  "matrix": store(f"d_{name}/in", matrix, {})}
        try:
            result = s03._apply_dynamic_material_archive_color_replacements(
                base["matched_rgb"], matrix, base["mask_solid"], target_map, jobs,
                [ALL[i] for i in spec["materials"]], backing_material_index=0, min_layer_count=5,
                max_layer_count=6, delta_e00_tolerance=0.5, layer_height_mm=0.08, substrate="white",
                dynamic_layer_info=base["material_dynamic_layer_info"],
                material_solver_info=base["material_solver_info"])
            seen: dict[int, str] = {id(base["matched_rgb"]): "input:matched_rgb", id(matrix): "input:matrix"}
            if target_map is not None:
                seen[id(target_map)] = "input:target_map"
            record["result"] = store(f"d_{name}/", list(result), seen)
        except Exception as exc:  # noqa: BLE001 - the error is the reference
            record["error"] = error(exc)
        cases.append(record)
    return cases


def s03_run_ctx(base_name: str, **extra: Any) -> dict[str, Any]:
    base = bases[base_name]
    spec = specs[base_name]
    ctx = {k: copy.deepcopy(v) for k, v in spec.items() if k not in {"materials", "image_path", "replacement_regions"}}
    ctx.update({
        "_material_params": [ALL[i] for i in spec["materials"]],
        "matched_rgb": base["matched_rgb"].copy(), "material_matrix": base["material_matrix"].copy(),
        "mask_solid": base["mask_solid"].copy(), "quantized_image": base["quantized_image"].copy(),
        "material_dynamic_layer_info": copy.deepcopy(base["material_dynamic_layer_info"]),
        "material_solver_info": copy.deepcopy(base["material_solver_info"]),
        **extra,
    })
    return ctx


def s03_run_cases() -> list[dict[str, Any]]:
    cases = []
    base = bases["pixel_art_m3_5_6"]
    h, w = base["mask_solid"].shape
    region_a = np.zeros((h, w), dtype=bool)
    region_a[: h // 2, : w // 2] = True
    region_b = np.zeros((h, w), dtype=bool)
    region_b[h // 2:, w // 3:] = True
    good = {"region_id": "a", "recipe": [9, 9], "actual_recipe_top_to_bottom": [1, 2, 0, 1, 2],
            "print_recipe_top_to_bottom": [1, 2, 0, 1, 2, 0], "actual_layer_count": 5, "padding_layer_count": 1}
    six = {"region_id": "b", "recipe": [], "actual_recipe_top_to_bottom": [2, 2, 1, 1, 0, 0],
           "print_recipe_top_to_bottom": [2, 2, 1, 1, 0, 0], "actual_layer_count": 6, "padding_layer_count": 0}
    virtual = {"region_id": "b", "actual_recipe_top_to_bottom": [3, 1, 0, 0, 0],
               "print_recipe_top_to_bottom": [3, 1, 0, 0, 0, 0], "actual_layer_count": 5, "padding_layer_count": 1,
               "virtual_materials": [{"index": 3, "name": "Mint", "hex": "#40e0a0"}]}
    specs_run = [
        ("replacements", {"color_replacements": {most_common(base["matched_rgb"], base["mask_solid"], 0): "#3366cc",
                                                  most_common(base["matched_rgb"], base["mask_solid"], 1): "#c03030"}},
         None, None),
        ("replacements_without_target_map",
         {"quantized_image": None,
          "color_replacements": {most_common(base["matched_rgb"], base["mask_solid"], 0): "#3366cc"}}, None, None),
        ("overrides", {"recipe_overrides": [good, six, "not a dict", {"region_id": "missing"}]},
         {"a": region_a, "b": region_b}, None),
        ("override_virtual", {"recipe_overrides": [virtual], "slot_names": ["W", "R", "B"],
                              "preview_colors": {0: [255, 255, 255, 255]}}, {"b": region_b}, None),
        ("override_bad_padding", {"recipe_overrides": [{**good, "padding_layer_count": 0}]}, {"a": region_a}, None),
        ("override_bad_backing", {"recipe_overrides": [{**good, "print_recipe_top_to_bottom": [1, 2, 0, 1, 2, 2]}]},
         {"a": region_a}, None),
        ("override_too_short", {"recipe_overrides": [{**good, "actual_recipe_top_to_bottom": [1, 2, 0, 1],
                                                      "print_recipe_top_to_bottom": [1, 2, 0, 1, 0, 0],
                                                      "actual_layer_count": 4, "padding_layer_count": 2}]},
         {"a": region_a}, None),
        ("override_matrix_width", {"recipe_overrides": [good]}, {"a": region_a}, base["material_matrix"][:, :, :5]),
        ("override_not_applied_region", {"recipe_overrides": [{**good, "padding_layer_count": 3}]}, {"x": region_a},
         None),
    ]
    for name, extra, masks, matrix in specs_run:
        deterministic()
        ctx = s03_run_ctx("pixel_art_m3_5_6", **extra)
        if matrix is not None:
            ctx["material_matrix"] = matrix.copy()
        if masks is not None:
            path = SCRATCH / f"{name}.pkl"
            with path.open("wb") as f:
                pickle.dump(masks, f)
            ctx["recipe_override_masks_path"] = str(path)
        inputs = {k: store(f"r_{name}/in", v, {}) for k, v in ctx.items()
                  if k not in {"_material_params", "recipe_override_masks_path"}}
        record: dict[str, Any] = {
            "name": name, "inputs": inputs, "keys_in": list(ctx.keys()),
            "masks": None if masks is None else [[k, store(f"r_{name}/mask", v, {})] for k, v in masks.items()],
        }
        before = dict(ctx)
        snapshot = {k: v.copy() for k, v in ctx.items() if isinstance(v, np.ndarray)}
        try:
            assert s03.run(ctx) is ctx
            record.update(outputs(before, ctx, f"r_{name}/"))
        except Exception as exc:  # noqa: BLE001 - the error is the reference
            record["error"] = error(exc)
        # Input arrays that are still the same object but were changed in place, with their state afterwards.
        record["changed_in_place"] = {
            k: store(f"r_{name}/inplace", v, {}) for k, v in ctx.items()
            if k in snapshot and before[k] is v
            and (v.shape != snapshot[k].shape or not np.array_equal(v, snapshot[k]))}
        cases.append(record)
    return cases


def main() -> None:
    p03_list = p03_cases()
    direct = s03_direct_cases()
    runs = s03_run_cases()
    save_npz(OUT / "arrays.npz", **arrays)
    save_json(OUT / "cases.json", {"p03": p03_list, "s03_direct": direct, "s03_run": runs, "numpy": np.__version__})
    write_manifest(OUT, source="Upstream ec3df716 results on tests/fixtures/common inputs and synthetic materials",
                   license="AGPL-3.0-only")
    for c in p03_list:
        ch = c["changed"]
        print("p03", c["name"], ch.get("error"), ch.get("material_solver_info", {}).get("path"),
              ch.get("color_layers"))
    for c in direct:
        print("direct", c["name"], c.get("error"))
    for c in runs:
        print("run", c["name"], c.get("error"), (c.get("changed") or {}).get("error"))
    print(len(arrays), "arrays", (OUT / "arrays.npz").stat().st_size, "bytes")


main()
