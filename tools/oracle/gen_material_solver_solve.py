# SPDX-License-Identifier: AGPL-3.0-only
"""Reference results of the solver part of core/material_color_solver.py.

    ORACLE_DATA=material-solver-solve tools/oracle/run.sh python tools/oracle/gen_material_solver_solve.py

Covers the beam search (solve_image_colors), the MITM solver and its helpers (solve_image_colors_optimal,
_compute_material_affines, _enumerate_cumulative_affines, _pick_mitm_split, _resolve_alpha_cutoff), the colour
suggester (suggest_colors_for_target, _greedy_lab_spacing_dedup, _mitm_chunk_size_for), map_pixels_to_materials,
_pad_with_white_bottom and ensure_not_worse_than_smaller_N. Inputs are a few palettes made here from a fixed random
generator (one with an exact duplicate material for ties, one opaque palette for the transmittance cutoff, one without
white) and some tens of target colours (with duplicates, white, black and the palette's own colours).

Writes tests/fixtures/material_solver_solve/expected.json. The comparison rules are in
web/test/material_solver_solve.test.ts.
"""
from __future__ import annotations

import hashlib
import json
from typing import Any, Callable

import numpy as np

from oracle_common import FIXTURES, deterministic, save_json

deterministic()

from core import material_color_solver as solver
from core.material_color_solver import MaterialParams

OUT = FIXTURES / "material_solver_solve"
rng = np.random.default_rng(20261203)


def floats(array: Any) -> list[float]:
    return [float(x) for x in np.asarray(array, dtype=np.float64).reshape(-1)]


def ints(array: Any) -> list[int]:
    return [int(x) for x in np.asarray(array).reshape(-1)]


def call(fn: Callable[[], Any]) -> dict[str, Any]:
    try:
        return {"value": fn()}
    except Exception as exc:  # noqa: BLE001 - every error is part of the reference
        return {"error": [type(exc).__name__, str(exc)]}


def material(name: str, E: Any, k: Any) -> MaterialParams:
    E_arr = np.asarray(E, dtype=np.float64)
    return MaterialParams(
        name=name, directory_name=name, E=E_arr, k=np.asarray(k, dtype=np.float64),
        C0_white=np.asarray([0.9, 0.9, 0.9]), estimated_rgb=solver.linear_to_srgb_uint8(E_arr.reshape(1, 3))[0],
    )


def random_material(name: str, k_scale: float = 12.0, k_min: float = 0.05) -> MaterialParams:
    return material(name, rng.random(3), rng.random(3) * k_scale + k_min)


WHITE = material("white", [0.95, 0.94, 0.93], [3.0, 3.2, 3.4])
_r = [random_material(f"r{i}") for i in range(5)]
PALETTES: dict[str, list[MaterialParams]] = {
    "p4": [_r[0], _r[1], WHITE, _r[2]],
    "p5": [WHITE, _r[0], _r[1], _r[3], _r[4]],
    # r1 twice: every recipe has an equal twin, so ties decide.
    "p6dup": [_r[1], _r[2], _r[3], _r[1], WHITE, _r[4]],
    "opaque": [random_material("o0", 40.0, 30.0), random_material("o1", 40.0, 30.0), WHITE],
    "nowhite": [material("dark0", [0.3, 0.1, 0.05], [8, 9, 10]), material("dark1", [0.05, 0.2, 0.4], [7, 6, 5]),
                material("grey", [0.5, 0.5, 0.5], [4, 4, 4])],
}


def palette_json(palette: list[MaterialParams]) -> list[dict[str, Any]]:
    return [{"name": m.name, "E": floats(m.E), "k": floats(m.k), "C0_white": floats(m.C0_white),
             "estimated_rgb": ints(m.estimated_rgb)} for m in palette]


def colors(count: int, palette: list[MaterialParams]) -> np.ndarray:
    fixed = [[255, 255, 255], [0, 0, 0], [128, 128, 128]] + [ints(m.estimated_rgb) for m in palette]
    random = rng.integers(0, 256, (count, 3)).tolist()
    rows = fixed + random
    rows.insert(5, rows[7])  # a duplicate target
    return np.asarray(rows, dtype=np.uint8)


def triple(result: tuple[np.ndarray, np.ndarray, np.ndarray]) -> dict[str, Any]:
    matched, recipes, delta_e = result
    return {"matched": ints(matched), "matched_dtype": matched.dtype.name, "recipes": ints(recipes),
            "recipes_shape": list(recipes.shape), "recipes_dtype": recipes.dtype.name,
            "delta_e": floats(delta_e)}


# ---------------------------------------------------------------------------- beam search

def beam_cases() -> list[dict[str, Any]]:
    cases = []
    specs = [
        ("p4", 5, 0.08, "white", 32, 60),
        ("p6dup", 6, 0.04, "black", 32, 40),
        ("p5", 10, 0.1, "white", 8, 30),
        ("p4", 12, 0.08, "white", 32, 15),
        ("opaque", 5, 0.08, "white", 1, 20),
        ("p4", 5, 0.08, "grey", 1000, 20),
    ]
    for palette, n, h, substrate, beam, count in specs:
        targets = colors(count, PALETTES[palette])
        cases.append({"palette": palette, "layer_count": n, "h": h, "substrate": substrate, "beam_width": beam,
                      "colors": ints(targets),
                      **call(lambda: triple(solver.solve_image_colors(
                          targets, PALETTES[palette], n, h, substrate, beam)))})
    empty = np.zeros((0, 3), np.uint8)
    for label, fn in {
        "empty": lambda: triple(solver.solve_image_colors(empty, PALETTES["p4"], 6)),
        "layers_4": lambda: triple(solver.solve_image_colors(empty, PALETTES["p4"], 4)),
        "layers_31": lambda: triple(solver.solve_image_colors(empty, PALETTES["p4"], 31)),
        "no_materials": lambda: triple(solver.solve_image_colors(empty, [], 5)),
        "height": lambda: triple(solver.solve_image_colors(empty, PALETTES["p4"], 5, 0.05)),
    }.items():
        cases.append({"label": label, **call(fn)})
    return cases


# ---------------------------------------------------------------------------- MITM

def optimal_cases() -> list[dict[str, Any]]:
    cases = []
    specs: list[tuple[str, int, float, str, dict[str, Any], int]] = [
        ("p4", 5, 0.08, "white", {}, 100),
        ("p4", 10, 0.08, "black", {}, 50),
        ("p6dup", 6, 0.04, "white", {}, 80),
        ("p5", 8, 0.1, "white", {}, 40),
        ("opaque", 7, 0.08, "white", {"buffer_layers": 1}, 40),
        ("opaque", 7, 0.08, "white", {"buffer_layers": 3}, 40),
        ("opaque", 7, 0.08, "black", {"alpha_cutoff": 0.05}, 40),
        ("opaque", 6, 0.08, "white", {"alpha_cutoff": 1.0}, 40),
        ("opaque", 6, 0.08, "white", {"alpha_cutoff": 0.0, "buffer_layers": 5}, 40),
        ("nowhite", 9, 0.04, "grey", {}, 30),
    ]
    for palette, n, h, substrate, options, count in specs:
        targets = colors(count, PALETTES[palette])
        cases.append({"palette": palette, "layer_count": n, "h": h, "substrate": substrate, "options": options,
                      "colors": ints(targets),
                      **call(lambda: triple(solver.solve_image_colors_optimal(
                          targets, PALETTES[palette], n, h, substrate, **options)))})
    empty = np.zeros((0, 3), np.uint8)
    one = np.asarray([[10, 20, 30]], np.uint8)
    for label, fn in {
        "empty": lambda: triple(solver.solve_image_colors_optimal(empty, PALETTES["p4"], 6)),
        "layers_4": lambda: triple(solver.solve_image_colors_optimal(one, PALETTES["p4"], 4)),
        "layers_11": lambda: triple(solver.solve_image_colors_optimal(one, PALETTES["p4"], 11)),
        "no_materials": lambda: triple(solver.solve_image_colors_optimal(one, [], 5)),
        "height": lambda: triple(solver.solve_image_colors_optimal(one, PALETTES["p4"], 5, 0.12)),
        "negative_cutoff": lambda: triple(solver.solve_image_colors_optimal(one, PALETTES["p4"], 5, alpha_cutoff=-0.5)),
    }.items():
        cases.append({"label": label, **call(fn)})
    return cases


def helper_cases() -> dict[str, Any]:
    result: dict[str, Any] = {}
    affines = solver._compute_material_affines(PALETTES["p4"], 0.08)
    result["affines_p4"] = {"a": floats(affines.a), "b": floats(affines.b)}
    enumerations = []
    for depth in [0, 1, 3]:
        alpha, beta, recipes = solver._enumerate_cumulative_affines(affines, depth)
        enumerations.append({"depth": depth, "alpha": floats(alpha), "beta": floats(beta), "recipes": ints(recipes),
                             "recipes_shape": list(recipes.shape), "recipes_dtype": recipes.dtype.name})
    result["enumerate_p4"] = enumerations
    result["enumerate_negative"] = call(lambda: solver._enumerate_cumulative_affines(affines, -1) and None)
    # 130 materials: the int8 recipe column cannot hold every index.
    wide = solver._MaterialAffineSet(a=np.full((130, 3), 0.5), b=np.full((130, 3), 0.1))
    result["enumerate_130"] = call(lambda: ints(solver._enumerate_cumulative_affines(wide, 1)[2]))
    result["pick_split"] = [list(solver._pick_mitm_split(n, 4)) for n in range(-1, 12)]
    result["resolve_cutoff"] = [
        {"alpha_cutoff": c, "buffer_layers": b, **call(lambda c=c, b=b: solver._resolve_alpha_cutoff(affines, c, b))}
        for c, b in [(None, 0), (None, -2), (None, 1), (None, 3), (0.0, 4), (0.25, 0), (2, 0), (-0.1, 0)]
    ]
    result["chunk_size_for"] = [
        {"k_bot": k, "budget": budget, "value": solver._mitm_chunk_size_for(k, budget)}
        for k, budget in [(1, None), (0, None), (625, None), (3125, None), (1024, 1000), (1024, 0), (10, 239),
                          (10**9, None)]
    ]
    labs = rng.random((40, 3)) * np.asarray([4.0, 6.0, 6.0])
    labs[5] = labs[2]
    result["dedup_labs"] = floats(labs)
    result["dedup"] = [
        {"min_spacing": s, "limit": limit, "value": ints(solver._greedy_lab_spacing_dedup(labs, s, limit))}
        for s, limit in [(1.5, 20), (0.0, 10), (3.0, 40), (1.5, 1), (1.5, 0), (1.5, -1), (100.0, 5)]
    ]
    result["dedup_empty"] = ints(solver._greedy_lab_spacing_dedup(np.zeros((0, 3)), 1.0, 5))
    short = np.asarray([[0, 1, 2], [3, 3, 1]], dtype=np.int64)
    result["pad"] = [
        {"target": t, "white": w, **call(lambda t=t, w=w: {
            "value": ints(p := solver._pad_with_white_bottom(short, t, w)), "shape": list(p.shape),
            "dtype": p.dtype.name})}
        for t, w in [(3, 9), (5, 2), (7, 0), (2, 1)]
    ]
    result["pad_1d"] = call(lambda: solver._pad_with_white_bottom(np.zeros(3, np.int64), 5, 0) and None)
    result["pad_empty"] = call(lambda: list(solver._pad_with_white_bottom(np.zeros((0, 2), np.int64), 4, 1).shape))
    return result


# ---------------------------------------------------------------------------- suggestions

def suggestion_cases() -> list[dict[str, Any]]:
    cases = []
    specs: list[tuple[str, list[int], int, float, str, dict[str, Any]]] = [
        ("p4", [200, 40, 40], 6, 0.08, "white", {}),
        ("p4", [10, 10, 10], 6, 0.08, "black", {"top_k": 5, "min_spacing": 0.0}),
        ("p5", [90, 160, 220], 9, 0.08, "white", {}),
        ("p5", [250, 250, 250], 9, 0.04, "white", {"top_k": 3, "min_spacing": 10.0}),
        ("p6dup", [120, 60, 200], 5, 0.04, "white", {"top_k": 7, "min_spacing": 0.0}),
        ("p6dup", [30, 200, 90], 6, 0.1, "black", {"top_k": 1}),
        ("opaque", [128, 128, 128], 7, 0.08, "white", {"top_k": 50, "min_spacing": 2.5}),
    ]
    for palette, target, n, h, substrate, options in specs:
        cases.append({"palette": palette, "target": target, "layer_count": n, "h": h, "substrate": substrate,
                      "options": options, **call(lambda: [
                          {"matched_rgb": ints(s.matched_rgb), "matched_dtype": s.matched_rgb.dtype.name,
                           "recipe": ints(s.recipe), "recipe_dtype": s.recipe.dtype.name, "delta_e": s.delta_e}
                          for s in solver.suggest_colors_for_target(
                              np.asarray(target, np.uint8), PALETTES[palette], n, h, substrate, **options)])})
    p4 = PALETTES["p4"]
    for label, fn in {
        "shape": lambda: solver.suggest_colors_for_target(np.asarray([1, 2, 3, 4]), p4, 5),
        "layers_4": lambda: solver.suggest_colors_for_target([1, 2, 3], p4, 4),
        "layers_11": lambda: solver.suggest_colors_for_target([1, 2, 3], p4, 11),
        "no_materials": lambda: solver.suggest_colors_for_target([1, 2, 3], [], 5),
        "height": lambda: solver.suggest_colors_for_target([1, 2, 3], p4, 5, 0.2),
        "substrate": lambda: solver.suggest_colors_for_target([1, 2, 3], p4, 5, 0.08, "grey"),
        "top_k": lambda: solver.suggest_colors_for_target([1, 2, 3], p4, 5, top_k=0),
        "min_spacing": lambda: solver.suggest_colors_for_target([1, 2, 3], p4, 5, min_spacing=-1.0),
    }.items():
        cases.append({"label": label, **call(lambda fn=fn: fn() and None)})
    return cases


# ---------------------------------------------------------------------------- pixel mapping

def digest(array: np.ndarray) -> str:
    return hashlib.sha256(np.ascontiguousarray(array).astype(array.dtype.newbyteorder("<")).tobytes()).hexdigest()


def mapping_cases() -> tuple[list[dict[str, Any]], np.ndarray]:
    cases = []
    unique = np.asarray([[5, 6, 7], [200, 1, 1], [0, 0, 0], [5, 6, 8], [17, 99, 250], [5, 6, 7]], dtype=np.uint8)
    matched = rng.integers(0, 256, (6, 3)).astype(np.uint8)
    recipes = rng.integers(0, 6, (6, 4)).astype(np.int32)
    base = {"unique": ints(unique), "matched": ints(matched), "recipes": ints(recipes), "layers": 4}
    small = unique[rng.integers(0, 6, 35)].reshape(5, 7, 3)
    cases.append({**base, "image": ints(small), "h": 5, "w": 7,
                  **call(lambda: {"matched": ints((r := solver.map_pixels_to_materials(small, unique, matched, recipes, 5, 7))[0]),
                                  "matrix": ints(r[1]), "dtypes": [r[0].dtype.name, r[1].dtype.name]})})
    # 600 x 500 pixels: two lookup blocks. The image is saved as mapping_large_rows.bin (see main()).
    large = unique[rng.integers(0, 6, 300_000)].reshape(600, 500, 3)
    cases.append({**base, "image": "mapping_large_rows.bin", "h": 600, "w": 500,
                  **call(lambda: {"matched_digest": digest((r := solver.map_pixels_to_materials(large, unique, matched, recipes, 600, 500))[0]),
                                  "matrix_digest": digest(r[1])})})
    absent = np.asarray([[[5, 6, 9], [1, 1, 1]], [[200, 1, 1], [0, 0, 1]]], dtype=np.uint8)
    cases.append({**base, "image": ints(absent), "h": 2, "w": 2,
                  **call(lambda: {"matched": ints((r := solver.map_pixels_to_materials(absent, unique, matched, recipes, 2, 2))[0]),
                                  "matrix": ints(r[1]), "dtypes": [r[0].dtype.name, r[1].dtype.name]})})
    beyond = np.asarray([[[255, 255, 255]]], dtype=np.uint8)
    cases.append({**base, "image": ints(beyond), "h": 1, "w": 1,
                  **call(lambda: solver.map_pixels_to_materials(beyond, unique, matched, recipes, 1, 1) and None)})
    reshape = np.zeros((2, 3, 3), dtype=np.uint8)
    cases.append({**base, "image": ints(reshape), "h": 3, "w": 3,
                  **call(lambda: solver.map_pixels_to_materials(reshape, unique, matched, recipes, 3, 3) and None)})
    return cases, large


# ---------------------------------------------------------------------------- not worse than smaller N

def not_worse_cases() -> list[dict[str, Any]]:
    cases = []
    specs: list[tuple[str, int, float, str, dict[str, Any], int]] = [
        ("p4", 8, 0.08, "white", {}, 30),
        ("p5", 7, 0.04, "black", {}, 25),
        ("p4", 7, 0.08, "white", {"white_material_index": 0}, 20),
        ("opaque", 12, 0.08, "white", {"min_layer_count": 8}, 20),
        ("nowhite", 7, 0.08, "white", {}, 10),
        ("p4", 5, 0.08, "white", {}, 10),
        ("p4", 7, 0.08, "white", {"min_layer_count": 7}, 10),
    ]

    def run(palette: str, n: int, h: float, substrate: str, options: dict[str, Any], targets: np.ndarray) -> Any:
        base = solver.solve_image_colors(targets, PALETTES[palette], n, h, substrate)
        matched, recipes, delta_e, stats = solver.ensure_not_worse_than_smaller_N(
            targets, PALETTES[palette], *base, target_layer_count=n, layer_height_mm=h, substrate=substrate, **options)
        return {"baseline": triple(base), "result": triple((matched, recipes, delta_e)),
                "stats": json.loads(json.dumps(stats))}

    for palette, n, h, substrate, options, count in specs:
        targets = colors(count, PALETTES[palette])
        cases.append({"palette": palette, "layer_count": n, "h": h, "substrate": substrate, "options": options,
                      "colors": ints(targets), **call(lambda: run(palette, n, h, substrate, options, targets))})
    p4 = PALETTES["p4"]
    one = np.asarray([[10, 20, 30]], np.uint8)
    m1, r1, d1 = np.asarray([[1, 2, 3]], np.uint8), np.zeros((1, 6), np.int32), np.asarray([4.0])
    empty_stats = solver.ensure_not_worse_than_smaller_N(
        np.zeros((0, 3), np.uint8), p4, np.zeros((0, 3), np.uint8), np.zeros((0, 6), np.int32), np.zeros(0),
        target_layer_count=6)[3]
    cases.append({"label": "empty", "value": json.loads(json.dumps(empty_stats))})
    for label, fn in {
        "target_31": lambda: solver.ensure_not_worse_than_smaller_N(one, p4, m1, r1, d1, target_layer_count=31),
        "min_4": lambda: solver.ensure_not_worse_than_smaller_N(one, p4, m1, r1, d1, target_layer_count=6, min_layer_count=4),
        "height": lambda: solver.ensure_not_worse_than_smaller_N(one, p4, m1, r1, d1, target_layer_count=6, layer_height_mm=0.3),
        "substrate": lambda: solver.ensure_not_worse_than_smaller_N(one, p4, m1, r1, d1, target_layer_count=6, substrate="grey"),
        "shape": lambda: solver.ensure_not_worse_than_smaller_N(one, p4, m1, r1, d1, target_layer_count=7),
        "white_index": lambda: solver.ensure_not_worse_than_smaller_N(one, p4, m1, r1, d1, target_layer_count=6, white_material_index=4),
        "white_index_negative": lambda: solver.ensure_not_worse_than_smaller_N(one, p4, m1, r1, d1, target_layer_count=6, white_material_index=-1),
    }.items():
        cases.append({"label": label, **call(lambda fn=fn: fn() and None)})
    return cases


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    mapping, large = mapping_cases()
    expected = {
        "palettes": {name: palette_json(p) for name, p in PALETTES.items()},
        "beam": beam_cases(),
        "optimal": optimal_cases(),
        "helpers": helper_cases(),
        "suggest": suggestion_cases(),
        "mapping": mapping,
        "not_worse": not_worse_cases(),
    }
    # The large mapping image, as one byte per pixel: the row of its colour in `unique`.
    unique = np.asarray(mapping[0]["unique"], dtype=np.uint8).reshape(-1, 3)
    codes = solver.pack_rgb24(large.reshape(-1, 3))
    first = {}
    for i, code in enumerate(solver.pack_rgb24(unique).tolist()):
        first.setdefault(code, i)
    rows = np.asarray([first[c] for c in codes.tolist()], dtype=np.uint8)
    (OUT / "mapping_large_rows.bin").write_bytes(rows.tobytes())
    text = json.dumps(expected, ensure_ascii=False)
    for bad in ("/Users/", "/private/", "/var/folders/"):
        if bad in text:
            raise RuntimeError(f"local path in the reference: {bad}")
    save_json(OUT / "expected.json", expected)


main()
