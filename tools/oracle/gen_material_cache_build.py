# SPDX-License-Identifier: AGPL-3.0-only
"""Reference results of build_material_solver_cache (core/material_cache.py) on larger palettes.

    ORACLE_DATA=material-cache-build tools/oracle/run.sh python tools/oracle/gen_material_cache_build.py

The small builds of gen_material_cache.py fit in one chunk. These builds use several chunks (so the sorted runs
are merged), grid 2048 (the signed int32 bucket index wraps) and a forced exact table. The arrays are recorded by
array_digest (dtype, shape and bytes), with the first rows in full; also the metadata (without the id and times),
the progress calls (without the elapsed time) and the validation errors.

Writes tests/fixtures/material_cache/build.json. The rules are in web/test/material_cache_build.test.ts.
"""
from __future__ import annotations

import json
from typing import Any

import numpy as np

from oracle_common import FIXTURES, array_digest, deterministic

deterministic()

from core import material_cache as mc
from core.material_color_solver import MaterialParams, linear_to_srgb_uint8

OUT = FIXTURES / "material_cache"


def material(name: str, E: list[float], k: list[float]) -> MaterialParams:
    E_arr = np.asarray(E, dtype=np.float64)
    return MaterialParams(
        name=name, directory_name=f"Brand/{name}", E=E_arr, k=np.asarray(k, dtype=np.float64),
        C0_white=np.asarray([0.9, 0.9, 0.9]), estimated_rgb=linear_to_srgb_uint8(E_arr.reshape(1, 3))[0],
    )


rng = np.random.default_rng(20261204)
MATERIALS = [
    material(f"M{i}", list(rng.uniform(0.01, 0.95, 3)), list(rng.uniform(4.0, 18.0, 3))) for i in range(17)
]

BUILDS = [
    # 6 ** 8 = 1,679,616 combinations: K_bot = 1296, about 202 tops per chunk, 7 chunks.
    ("six_by_eight_g64", 6, 8, 0.08, "white", {"grid_resolution": 64}),
    ("six_by_eight_g256_black", 6, 8, 0.04, "black", {"grid_resolution": 256}),
    # Grid 2048: L index * 2048 ** 2 overflows int32.
    ("five_by_seven_g2048", 5, 7, 0.1, "white", {"grid_resolution": 2048}),
    ("four_by_nine_g8", 4, 9, 0.08, "white", {"grid_resolution": 8}),
    # Exact table forced for a palette that auto mode would bucket.
    ("eleven_by_five_exact", 11, 5, 0.08, "white", {"mode": "exact"}),
    ("three_by_five_auto", 3, 5, 0.04, "black", {}),
]

ARRAYS = ("lab_centers", "recipes", "achieved_srgb", "achieved_lab", "center_delta_e", "uniform_recipes",
          "uniform_achieved_srgb")


def main() -> None:
    out: dict[str, Any] = {
        "materials": [
            {"name": m.name, "directory_name": m.directory_name, "E": m.E.tolist(), "k": m.k.tolist(),
             "C0_white": m.C0_white.tolist(), "estimated_rgb": m.estimated_rgb.tolist()} for m in MATERIALS
        ],
        "builds": [],
        "errors": [],
    }
    for name, count, layers, height, substrate, kwargs in BUILDS:
        calls = []
        cache = mc.build_material_solver_cache(
            MATERIALS[:count], layers, height, substrate,
            progress_callback=lambda f, info: calls.append(
                [f, {k: v for k, v in info.items() if k != "elapsed_seconds"}]),
            **kwargs,
        )
        arrays = {key: getattr(cache, key) for key in ARRAYS}
        out["builds"].append({
            "name": name, "materials": count, "layer_count": layers, "layer_height_mm": height,
            "substrate": substrate, "kwargs": kwargs,
            "digests": {key: array_digest(a) for key, a in arrays.items()},
            "head": {key: np.asarray(a[:5], dtype=np.float64).tolist() for key, a in arrays.items()},
            "metadata": {k: v for k, v in cache.metadata.items()
                         if k not in ("cache_id", "built_at", "build_time_seconds")},
            "progress": calls,
        })
    for materials, layers, height, substrate, kwargs in [
        (3, 4, 0.08, "white", {}), (3, 11, 0.08, "white", {}), (3, 5, 0.05, "white", {}),
        (3, 5, 0.08, "grey", {}), (3, 5, 0.08, "white", {"grid_resolution": 7}),
        (3, 5, 0.08, "white", {"grid_resolution": 4096}), (0, 5, 0.08, "white", {}),
        (17, 6, 0.08, "white", {}), (17, 6, 0.08, "white", {"mode": "exact"}),
    ]:
        try:
            mc.build_material_solver_cache(MATERIALS[:materials], layers, height, substrate, **kwargs)
            result = None
        except ValueError as exc:
            result = [type(exc).__name__, str(exc)]
        out["errors"].append([materials, layers, height, substrate, kwargs, result])
    (OUT / "build.json").write_text(json.dumps(out, ensure_ascii=False, allow_nan=False) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
