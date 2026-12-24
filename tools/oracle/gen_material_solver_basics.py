# SPDX-License-Identifier: AGPL-3.0-only
"""Reference results of the basic part of core/material_color_solver.py and of core/material_lut_synthesis.py.

    ORACLE_DATA=material-solver tools/oracle/run.sh python tools/oracle/gen_material_solver_basics.py

Solver part: sRGB/linear conversions, rgb_to_lab, beer_lambert_layer, forward_model, predict_material_recipe_srgb,
find_white_material_index and forward_batch_model, on inputs made here with formulas and a fixed random generator.
Synthesis part: validate_stage_a_solver_parameters, load_material_params, load_multiple_materials, the slot name and
preview colour helpers, and infer_material_archive_base_channel_idx. The material archives are written by this script
to tests/fixtures/material_solver/materials (read by the Web test as the user's library "materials/").

Writes tests/fixtures/material_solver/expected.json. The comparison rules are in web/test/material_solver_basics.test.ts.
"""
from __future__ import annotations

import json
import shutil
from pathlib import Path
from typing import Any

import numpy as np

from oracle_common import FIXTURES, deterministic, save_json

deterministic()

from core import material_color_solver as solver
from core import material_lut_synthesis as synthesis
from core.material_color_solver import MaterialParams

OUT = FIXTURES / "material_solver"
MATERIALS = OUT / "materials"
rng = np.random.default_rng(20261202)


def floats(array: Any) -> list[float]:
    return [float(x) for x in np.asarray(array, dtype=np.float64).reshape(-1)]


def ints(array: Any) -> list[int]:
    return [int(x) for x in np.asarray(array).reshape(-1)]


def error(exc: BaseException) -> dict[str, Any]:
    text = str(exc)
    if str(MATERIALS) in text:
        raise RuntimeError(f"local path in an error message: {text}")
    return {"error": [type(exc).__name__, text]}


def params_json(p: MaterialParams) -> dict[str, Any]:
    return {
        "name": p.name, "directory_name": p.directory_name, "E": floats(p.E), "k": floats(p.k),
        "C0_white": floats(p.C0_white), "estimated_rgb": ints(p.estimated_rgb),
        "estimated_rgb_dtype": p.estimated_rgb.dtype.name, "material_type": p.material_type,
        "backing_only": p.backing_only, "material_id": p.material_id, "revision_id": p.revision_id,
        "content_hash": p.content_hash,
    }


def material(name: str, E: list[float], k: list[float], rgb: list[int] | None = None) -> MaterialParams:
    E_arr = np.asarray(E, dtype=np.float64)
    return MaterialParams(
        name=name, directory_name=name, E=E_arr, k=np.asarray(k, dtype=np.float64),
        C0_white=np.asarray([0.9, 0.9, 0.9]),
        estimated_rgb=np.asarray(rgb, dtype=np.uint8) if rgb else solver.linear_to_srgb_uint8(E_arr.reshape(1, 3))[0],
    )


# ---------------------------------------------------------------------------- solver basics

def solver_cases() -> dict[str, Any]:
    result: dict[str, Any] = {}
    codes = np.arange(256, dtype=np.uint8)
    result["srgb_to_linear"] = floats(solver.srgb_to_linear(codes))

    # Linear values: the sRGB codes, the rounding boundaries (k + 0.5) / 255 mapped back, their neighbours,
    # out-of-range values that are clipped, and random values.
    boundaries = (np.arange(256, dtype=np.float64) + 0.5) / 255.0
    lin_b = np.where(boundaries <= 0.04045, boundaries / 12.92, ((boundaries + 0.055) / 1.055) ** 2.4)
    linear = np.concatenate([
        solver.srgb_to_linear(codes), lin_b, np.nextafter(lin_b, 0.0), np.nextafter(lin_b, 1.0),
        [-1.0, -0.0, 0.0, 0.0031308, np.nextafter(0.0031308, 1.0), 1.0, 1.5, 5e-324],
        rng.random(4000),
    ])
    result["linear_inputs"] = floats(linear)
    result["linear_to_srgb_float"] = floats(solver.linear_to_srgb_float(linear))
    result["linear_to_srgb_uint8"] = ints(solver.linear_to_srgb_uint8(linear))

    grid = np.stack(np.meshgrid(np.arange(0, 256, 17), np.arange(0, 256, 17), np.arange(0, 256, 17), indexing="ij"),
                    axis=-1).reshape(-1, 3)
    srgb = np.concatenate([grid, rng.integers(0, 256, (3000, 3))]).astype(np.uint8)
    result["lab_inputs"] = ints(srgb)
    lab = solver.rgb_to_lab(srgb)
    result["rgb_to_lab"] = floats(lab)
    result["rgb_to_lab_float32_bits"] = [int(x) for x in lab.astype(np.float32).view(np.uint32).reshape(-1)]

    # Random materials and recipes.
    mats = []
    for i in range(8):
        E = rng.random(3)
        k = rng.random(3) * 12.0 + 0.05
        mats.append(material(f"m{i}", E.tolist(), k.tolist()))
    mats.append(material("white", [0.97, 0.96, 0.95], [3.0, 3.1, 3.2]))
    result["materials"] = [params_json(m) for m in mats]
    result["materials_estimated_rgb"] = [ints(m.estimated_rgb) for m in mats]

    layer_cases = []
    for _ in range(200):
        C_prev = rng.random(3)
        m = mats[int(rng.integers(0, len(mats)))]
        t = float(rng.choice([0.04, 0.08, 0.1, 0.0, 0.32]))
        layer_cases.append({
            "C_prev": floats(C_prev), "material": m.name, "t": t,
            "value": floats(solver.beer_lambert_layer(C_prev, m.E, m.k, t)),
        })
    result["beer_lambert_layer"] = layer_cases

    recipes = []
    for n in [0, 1, 2, 5, 10, 30]:
        for _ in range(30):
            recipe = rng.integers(0, len(mats), n)
            h = float(rng.choice(solver.ALLOWED_LAYER_HEIGHTS_MM))
            sub = rng.random(3)
            entry: dict[str, Any] = {"recipe": ints(recipe), "h": h, "substrate": floats(sub)}
            entry["forward_white"] = floats(solver.forward_model(recipe, mats, h))
            entry["forward_substrate"] = floats(solver.forward_model(recipe, mats, h, sub))
            entry["predict_white"] = ints(solver.predict_material_recipe_srgb(recipe, mats, h))
            entry["predict_black"] = ints(solver.predict_material_recipe_srgb(recipe, mats, h, substrate="black"))
            recipes.append(entry)
    result["recipes"] = recipes
    try:
        solver.predict_material_recipe_srgb(np.asarray([0]), mats, 0.08, substrate="grey")
    except ValueError as exc:
        result["predict_bad_substrate"] = error(exc)

    batch = rng.integers(0, len(mats), (300, 7))
    result["batch_recipes"] = ints(batch)
    result["forward_batch"] = floats(solver.forward_batch_model(batch, mats, 0.08))
    sub = np.asarray([0.2, 0.5, 0.9])
    result["forward_batch_substrate"] = floats(solver.forward_batch_model(batch, mats, 0.04, sub))
    result["forward_batch_empty_rows"] = list(solver.forward_batch_model(np.zeros((0, 4), np.int64), mats, 0.08).shape)
    result["forward_batch_zero_layers"] = floats(solver.forward_batch_model(np.zeros((3, 0), np.int64), mats, 0.08, sub))
    errors = {}
    for label, call in {
        "one_dim": lambda: solver.forward_batch_model(np.zeros(3, np.int64), mats, 0.08),
        "no_materials": lambda: solver.forward_batch_model(np.zeros((2, 2), np.int64), [], 0.08),
    }.items():
        try:
            call()
        except ValueError as exc:
            errors[label] = error(exc)
    result["forward_batch_errors"] = errors

    white_cases = []
    palettes = [mats, mats[:8], [], [material("w2", [0.7, 0.7, 0.7], [1, 1, 1]), material("w3", [0.75, 0.7, 0.7], [1, 1, 1])],
                [material("a", [0.8, 0.8, 0.8], [1, 1, 1]), material("b", [0.8, 0.8, 0.8], [1, 1, 1])]]
    for palette in palettes:
        for threshold in [None, 0.1, 0.35, 0.5]:
            kwargs = {} if threshold is None else {"max_linear_distance": threshold}
            white_cases.append({
                "names": [m.name for m in palette], "threshold": threshold,
                "value": solver.find_white_material_index(palette, **kwargs),
            })
    result["find_white"] = white_cases
    result["palettes"] = {m.name: params_json(m) for p in palettes for m in p}
    return result


# ---------------------------------------------------------------------------- synthesis

def stage_a(E: Any = None, k: Any = None, C0: Any = None, *, fitted: Any = None) -> dict[str, Any]:
    payload: dict[str, Any] = {"parameters": {"channels": [{"E": E or [0.8, 0.2, 0.1], "k": k or [2.0, 4.0, 6.0]}]}}
    if C0 is not None:
        payload["parameters"]["substrates"] = [{"substrate_id": "black", "C0": [0, 0, 0]}, {"substrate_id": "white", "C0": C0}]
    if fitted is not None:
        payload["fitted_substrates"] = fitted
    return payload


STAGE_A_CASES: list[tuple[str, Any]] = [
    ("ok", stage_a(C0=[0.9, 0.85, 0.8])),
    ("fitted", stage_a(fitted={"white": {"C0": [0.5, 0.5, 0.5]}})),
    ("substrates_first_white", {"parameters": {"channels": [{"E": [0.1, 0.1, 0.1], "k": [1, 1, 1]}],
                                               "substrates": [{"substrate_id": "white", "C0": [0.2, 0.2, 0.2]},
                                                              {"substrate_id": "white", "C0": [0.3, 0.3, 0.3]}]},
                                "fitted_substrates": {"white": {"C0": [0.4, 0.4, 0.4]}}}),
    ("white_C0_null_uses_fitted", {"parameters": {"channels": [{"E": [0.1, 0.1, 0.1], "k": [1, 1, 1]}],
                                                  "substrates": [{"substrate_id": "white", "C0": None}]},
                                   "fitted_substrates": {"white": {"C0": [0.4, 0.4, 0.4]}}}),
    ("not_dict", [1, 2]),
    ("none", None),
    ("parameters_missing", {}),
    ("parameters_list", {"parameters": []}),
    ("channels_missing", {"parameters": {}}),
    ("channels_empty", {"parameters": {"channels": []}}),
    ("channel_not_dict", {"parameters": {"channels": [5]}}),
    ("E_missing", {"parameters": {"channels": [{"k": [1, 1, 1]}]}}),
    ("E_tuple_like_string", stage_a(E="abc", C0=[0.5, 0.5, 0.5])),
    ("E_short", stage_a(E=[0.5, 0.5], C0=[0.5, 0.5, 0.5])),
    ("E_long", stage_a(E=[0.5, 0.5, 0.5, 0.5], C0=[0.5, 0.5, 0.5])),
    ("E_nested", stage_a(E=[[0.5], [0.5], [0.5]], C0=[0.5, 0.5, 0.5])),
    ("E_ragged", stage_a(E=[[0.5], 0.5, 0.5], C0=[0.5, 0.5, 0.5])),
    ("E_none_element", stage_a(E=[None, 0.5, 0.5], C0=[0.5, 0.5, 0.5])),
    ("E_strings", stage_a(E=["0.5", " 0.25 ", "1e-1"], C0=[0.5, 0.5, 0.5])),
    ("E_bad_string", stage_a(E=["x", 0.5, 0.5], C0=[0.5, 0.5, 0.5])),
    ("E_bools", stage_a(E=[True, False, True], C0=[0.5, 0.5, 0.5])),
    ("E_dict_element", stage_a(E=[{}, 0.5, 0.5], C0=[0.5, 0.5, 0.5])),
    ("E_above_one", stage_a(E=[1.0000001, 0.5, 0.5], C0=[0.5, 0.5, 0.5])),
    ("E_int_too_large", stage_a(E=[10 ** 400, 0.5, 0.5], C0=[0.5, 0.5, 0.5])),
    ("C0_negative", stage_a(C0=[0.5, -0.5, 0.5])),
    ("E_negative", stage_a(E=[-0.0, -1e-9, 0.5], C0=[0.5, 0.5, 0.5])),
    ("E_nan", stage_a(E=[float("nan"), 0.5, 0.5], C0=[0.5, 0.5, 0.5])),
    ("E_inf", stage_a(E=[float("inf"), 0.5, 0.5], C0=[0.5, 0.5, 0.5])),
    ("k_zero", stage_a(k=[0.0, 1.0, 1.0], C0=[0.5, 0.5, 0.5])),
    ("k_negative", stage_a(k=[-1.0, 1.0, 1.0], C0=[0.5, 0.5, 0.5])),
    ("k_large", stage_a(k=[1e300, 1.0, 1.0], C0=[0.5, 0.5, 0.5])),
    ("k_int_large", stage_a(k=[10 ** 30, 1, 1], C0=[0.5, 0.5, 0.5])),
    ("C0_missing", stage_a()),
    ("C0_out_of_range", stage_a(C0=[0.5, 0.5, 2.0])),
    ("fitted_not_dict", stage_a(fitted=[1])),
    ("fitted_white_not_dict", stage_a(fitted={"white": 3})),
    ("substrates_not_list", {"parameters": {"channels": [{"E": [0.1, 0.1, 0.1], "k": [1, 1, 1]}],
                                            "substrates": {"substrate_id": "white", "C0": [0.2, 0.2, 0.2]}}}),
]


def write_json(path: Path, value: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2), encoding="utf-8")


def make_materials() -> list[str]:
    if MATERIALS.exists():
        shutil.rmtree(MATERIALS)
    good_stage_a = stage_a(C0=[0.9, 0.85, 0.8])
    archives: dict[str, tuple[Any, Any]] = {
        "PLA White": ({"material_name": "PLA 白", "material_summary": {"estimated_rgb": [250, 248, 245]},
                       "material_type": " PLA "}, stage_a(E=[0.95, 0.94, 0.93], C0=[0.9, 0.9, 0.9])),
        "PLA Red": ({"material_name": "PLA Red", "material_type": ""}, good_stage_a),
        "Brand/PLA Blue": ({"material_name": "", "material_summary": {"estimated_rgb": [10.9, 20, 255]},
                            "material_type": 7}, stage_a(E=[0.05, 0.1, 0.7], fitted={"white": {"C0": [0.8, 0.8, 0.8]}})),
        "short rgb": ({"material_summary": {"estimated_rgb": [1, 2]}}, good_stage_a),
        "rgb not list": ({"material_summary": "x"}, good_stage_a),
        "rgb overflow": ({"material_summary": {"estimated_rgb": [300, 0, 0]}}, good_stage_a),
        "rgb negative": ({"material_summary": {"estimated_rgb": [-1, 0, 0]}}, good_stage_a),
        "rgb string": ({"material_summary": {"estimated_rgb": ["12", 0, 0, 9]}}, good_stage_a),
        "rgb none": ({"material_summary": {"estimated_rgb": [None, 0, 0]}}, good_stage_a),
        "custom params": ({"stage_a_params_file": " sub\\params.json "}, None),
        "params dotdot": ({"stage_a_params_file": "../PLA Red/stage_A_parameters.json"}, good_stage_a),
        "params absolute": ({"stage_a_params_file": "/stage_A_parameters.json"}, good_stage_a),
        "params backslash root": ({"stage_a_params_file": "\\stage_A_parameters.json"}, good_stage_a),
        "params drive": ({"stage_a_params_file": "C:stage_A_parameters.json"}, good_stage_a),
        "params number": ({"stage_a_params_file": 5}, good_stage_a),
        "params null": ({"stage_a_params_file": None, "material_name": "null params"}, good_stage_a),
        "params empty": ({"stage_a_params_file": "  "}, good_stage_a),
        "params missing": ({"stage_a_params_file": "missing.json"}, good_stage_a),
        "params is dir": ({"stage_a_params_file": "sub"}, good_stage_a),
        "params dot": ({"stage_a_params_file": "./stage_A_parameters.json"}, good_stage_a),
        "bad stage json": ({}, "not json"),
        "bad stage utf8": ({}, b"\xff\xfe{}"),
        "stage not dict": ({}, [1, 2, 3]),
        "bad E": ({}, stage_a(E=[2, 0, 0], C0=[0.5, 0.5, 0.5])),
        "archive list": ([1], good_stage_a),
        "archive broken": ("{", good_stage_a),
        "no archive": (None, good_stage_a),
        "own ids": ({"material_name": "Own ids", "material_id": "mat_own", "revision_id": "rev_own"}, good_stage_a),
        "wrong ids": ({"material_name": "Wrong ids", "material_id": 5, "revision_id": ["x"]}, good_stage_a),
        "synced": ({"material_name": "Synced", "material_id": "mat_old", "revision_id": "rev_old"}, good_stage_a),
        "changed after sync": ({"material_name": "Changed", "material_id": "mat_old"}, good_stage_a),
        "_sync/PLA Synced": ({"material_name": "Synced"}, good_stage_a),
        "Brand/_solver_cache/x": ({"material_name": "cache"}, good_stage_a),
    }
    names = []
    for name, (archive, stage) in archives.items():
        directory = MATERIALS / name
        directory.mkdir(parents=True, exist_ok=True)
        names.append(name)
        if isinstance(archive, str):
            (directory / "material.json").write_text(archive, encoding="utf-8")
        elif archive is not None:
            write_json(directory / "material.json", archive)
        if name == "custom params":
            write_json(directory / "sub" / "params.json", stage_a(E=[0.3, 0.3, 0.3], C0=[0.6, 0.6, 0.6]))
            continue
        if name == "params is dir":
            write_json(directory / "sub" / "x.json", {})
        if isinstance(stage, bytes):
            (directory / "stage_A_parameters.json").write_bytes(stage)
        elif isinstance(stage, str):
            (directory / "stage_A_parameters.json").write_text(stage, encoding="utf-8")
        elif stage is not None:
            write_json(directory / "stage_A_parameters.json", stage)
    # Git keeps no empty directories: this one only holds a text file.
    (MATERIALS / "no archive dir").mkdir()
    (MATERIALS / "no archive dir" / "notes.txt").write_text("not an archive", encoding="utf-8")
    return names + ["no archive dir", "missing dir", "Brand", "Brand/../PLA Red", "", "  ", ".", "/abs", "a\x00b"]


def write_sync_index() -> None:
    """The registry identity of two installed materials; the second one was edited after the installation."""
    content_hash = synthesis.load_material_params("synced", sync_by_directory={}).content_hash
    entry = {"revision_id": "rev_sync", "channel": "official", "display": {"material_name": "x"}}
    write_json(MATERIALS / "_sync" / "index.json", {"schema_version": 1, "installed": {
        "mat_sync": {**entry, "local_directory": "synced", "content_hash": content_hash},
        "mat_sync_2": {**entry, "local_directory": "changed after sync", "content_hash": "sha256:" + "0" * 64},
    }})


def slot_cases() -> dict[str, Any]:
    """material_output_names, with_independent_backing and the locked revisions."""
    palette = synthesis.load_multiple_materials(["PLA White", "PLA Red", "custom params"])
    locked = synthesis.capture_locked_material_revisions(palette)
    changed = [dict(locked[0]), {**locked[1], "content_hash": "sha256:other"}, dict(locked[2])]
    return {
        "output_names": [[names, backing, synthesis.material_output_names(names, backing)] for names, backing in [
            (["a", "b"], "c"), (["a", "b"], "a"), (["a"], None), (["a"], ""), ([], "c"), (None, "c")]],
        "backing_only": [[backing, [m.backing_only for m in synthesis.with_independent_backing(palette, backing)]]
                         for backing in ["custom params", "PLA White", None]],
        "locked": locked,
        "verify": [{"locked": value, "expected": synthesis.verify_locked_material_revisions(value, palette)} for value in [
            locked, changed, locked[:2], [], [None, *locked[1:]], [{**locked[0], "extra": 1}, *locked[1:]],
            [{"source_slot_key": "PLA White"}, *locked[1:]], [locked[1], locked[0], locked[2]]]],
    }


def call(fn: Any) -> dict[str, Any]:
    try:
        value = fn()
    except Exception as exc:  # noqa: BLE001 - every error is part of the reference
        return error(exc)
    return {"value": value}


def synthesis_cases() -> dict[str, Any]:
    result: dict[str, Any] = {}
    result["validate"] = [
        {"label": label, "payload_json": json.dumps(payload),
         **call(lambda p=payload, l=label: [floats(v) for v in synthesis.validate_stage_a_solver_parameters(p, material_label=l)])}
        for label, payload in STAGE_A_CASES
    ]
    result["validate_label"] = [
        {"label": label, **call(lambda l=label: synthesis.validate_stage_a_solver_parameters(None, material_label=l))}
        for label in ["", "  ", "x"]
    ]

    names = make_materials()
    synthesis.MATERIALS_DIR = str(MATERIALS)
    write_sync_index()
    result["slots"] = slot_cases()
    loads = []
    for name in names:
        loads.append({"name": name, "materials_dir": None,
                      **call(lambda n=name: params_json(synthesis.load_material_params(n)))})
    for name in ["_sync/PLA Synced", "Brand/_solver_cache/x", "PLA Red", "missing dir"]:
        loads.append({"name": name, "materials_dir": "materials",
                      **call(lambda n=name: params_json(synthesis.load_material_params(n, materials_dir=str(MATERIALS))))})
    result["load_material_params"] = loads

    multi = []
    for names_list in [["PLA White", "PLA Red", "Brand/PLA Blue"], [], ["PLA Red", "missing dir"]]:
        multi.append({"names": names_list, **call(lambda l=names_list: [params_json(p) for p in synthesis.load_multiple_materials(l)])})
    result["load_multiple_materials"] = multi

    loaded = synthesis.load_multiple_materials(["PLA White", "PLA Red", "Brand/PLA Blue"])
    result["slot_names"] = synthesis.build_material_slot_names(loaded)
    result["preview_colors"] = {str(k): v for k, v in synthesis.build_material_preview_colors(loaded).items()}

    infer_cases = [
        (["a", "b"], ["Red", "White"], None),
        (["a", "b"], ["Red", "Blue"], None),
        (["PLA 白", "b"], [], None),
        (["x/white", "b"], [], None),
        (["x", "b-w"], [], None),
        (["x", "W"], [], None),
        (["x", "whitish"], [], None),
        (["x", "y", "z"], ["a"], {"0": [0, 0, 0], "1": [240, 240, 240, 255], "2": [250, 250, 250]}),
        (["x", "y"], [], {"0": [200, 200, 200], "1": [100, 100, 100]}),
        (["x", "y"], [], {"0": [165, 245, 245], "1": [300, 245, 245]}),
        (["x", "y"], [], {"0": ["240", "240", 240.9], "1": [None, 1, 2]}),
        (["x", "y"], [], {"0": [1, 2], "1": "abc"}),
        (["x", "y"], [], [1, 2]),
        (["x", "y"], [], {"1": [245, 245, 245], "0": [246, 245, 245]}),
        (["x", "y"], [], {"0": [-1, 245, 245], "1": [True, 245, 245]}),
        ([None, 0, ""], [None, "", 0], {}),
        ([], [], {}),
        (["x", "y"], ["  WHITE  ", "y"], None),
        (["x"], ["a_b_W_c"], None),
    ]
    result["infer_base_channel"] = [
        {"selected": s, "slots": n, "preview": p, **call(lambda s=s, n=n, p=p: synthesis.infer_material_archive_base_channel_idx(s, n, p))}
        for s, n, p in infer_cases
    ]
    # Integer keys, as in a session that was not serialized: the Web session data only has string keys.
    result["infer_base_channel_int_keys"] = synthesis.infer_material_archive_base_channel_idx(
        ["x", "y"], [], {1: [245, 245, 245], "0": [10, 10, 10]})
    return result


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    expected = {"solver": solver_cases(), "synthesis": synthesis_cases()}
    text = json.dumps(expected, ensure_ascii=False)
    for bad in ("/Users/", "/private/", "/var/folders/"):
        if bad in text:
            raise RuntimeError(f"local path in the reference: {bad}")
    save_json(OUT / "expected.json", expected)


main()
