# SPDX-License-Identifier: AGPL-3.0-only
"""Time and peak memory of upstream's large material candidate runtimes and dynamic solver on this machine.

    ORACLE_DATA=material-bench tools/oracle/run.sh python tools/oracle/bench_material_budget.py <case> [<case> ...]

The same cases, materials and targets as tests/e2e/material_budget_bench.spec.ts (web/src/engine/e2e_material_bench.ts),
with the same SHA-256 digests of the results, so that the two can be compared. Run one case per process: the peak RSS
(resource.getrusage, ru_maxrss) is for the whole process. A watchdog ends the process (exit 3) when the peak RSS
goes over BENCH_RSS_LIMIT_GIB (default 16). Cache files go to a new directory below build/oracle/data/material-bench.
Prints one JSON line per case, starting with "BENCH ".

Threads: ORACLE_THREADS (OpenMP/BLAS, default 1) is reported; upstream's candidate build uses
`build_worker_count` threads (os.cpu_count() capped at 16 by default) and the dynamic search its parallelism plan.
"""
from __future__ import annotations

import hashlib
import json
import os
import resource
import sys
import threading
import time

import numpy as np

from oracle_common import DATA

GIB = 1024**3
RSS_LIMIT = float(os.environ.get("BENCH_RSS_LIMIT_GIB", "16")) * GIB

from core import material_candidate_cache as mcc  # noqa: E402
from core import material_color_solver as solver  # noqa: E402
from core import material_dynamic_solver as dyn  # noqa: E402
from core.material_color_solver import MaterialParams  # noqa: E402

MATERIALS = [
    ("PLA White", [0.92, 0.91, 0.90], [9.0, 9.2, 9.4]),
    ("PLA Red", [0.70, 0.04, 0.03], [6.0, 14.0, 15.0]),
    ("PLA Blue", [0.03, 0.10, 0.65], [12.0, 9.0, 5.0]),
    ("PLA Yellow", [0.85, 0.70, 0.02], [5.0, 6.0, 16.0]),
    ("PLA Black", [0.01, 0.01, 0.012], [20.0, 20.0, 20.0]),
    ("PLA Cyan", [0.02, 0.45, 0.60], [11.0, 6.5, 5.5]),
    ("PLA Magenta", [0.62, 0.05, 0.40], [6.5, 13.0, 7.0]),
    ("PLA Green", [0.05, 0.55, 0.12], [12.0, 5.5, 11.0]),
]

CASES = {
    "smoke_cand": dict(kind="candidate", material_count=8, layer_count=8, budget=1_048_576),
    "smoke_dyn": dict(kind="dynamic", material_count=8, min_layers=5, max_layers=7, budget=131_072, side=4),
    "cand33m_10": dict(kind="candidate", material_count=8, layer_count=10, budget=33_554_432),
    "cand67m_10": dict(kind="candidate", material_count=8, layer_count=10, budget=67_108_864),
    "cand33m_20": dict(kind="candidate", material_count=8, layer_count=20, budget=33_554_432),
    "cand67m_20": dict(kind="candidate", material_count=8, layer_count=20, budget=67_108_864),
    "dyn1m_5_20": dict(kind="dynamic", material_count=8, min_layers=5, max_layers=20, budget=1_048_576, side=16),
}


def materials(count: int) -> list[MaterialParams]:
    out = []
    for name, E, k in MATERIALS[:count]:
        e = np.asarray(E, dtype=np.float64)
        out.append(MaterialParams(
            name=name, directory_name=f"Brand/{name}", E=e, k=np.asarray(k, dtype=np.float64),
            C0_white=np.asarray([0.9, 0.9, 0.9], dtype=np.float64),
            estimated_rgb=solver.linear_to_srgb_uint8(e.reshape(1, 3))[0],
        ))
    return out


def targets(side: int) -> np.ndarray:
    step = 256 / side
    values = [int(i * step + step / 2) for i in range(side)]
    return np.asarray([[r, g, b] for r in values for g in values for b in values], dtype=np.uint8)


def sha(array: np.ndarray, dtype: str | None = None) -> str:
    a = np.ascontiguousarray(array if dtype is None else np.asarray(array).astype(dtype))
    return hashlib.sha256(a.tobytes()).hexdigest()


def peak_rss() -> int:
    return resource.getrusage(resource.RUSAGE_SELF).ru_maxrss  # bytes on macOS


def watchdog() -> None:
    while True:
        if peak_rss() > RSS_LIMIT:
            print(f"BENCH-ABORT peak RSS {peak_rss()} over the limit", flush=True)
            os._exit(3)
        time.sleep(0.5)


def run(name: str) -> dict:
    case = CASES[name]
    mats = materials(case["material_count"])
    root = DATA / "bench" / f"{name}-{time.time_ns()}"
    result: dict = {
        "name": name, "cpu_count": os.cpu_count(), "oracle_threads": os.environ.get("OMP_NUM_THREADS"),
        "rss_start_bytes": peak_rss(),
    }
    if case["kind"] == "candidate":
        n = case["layer_count"]
        config = mcc.MaterialCandidateCacheConfig.persisted_for_budget(case["budget"])
        result["build_workers"] = mcc._resolve_candidate_build_worker_count(config.build_worker_count)
        t = time.perf_counter()
        runtime = mcc.build_material_candidate_runtime(
            materials=mats, layer_count=n, layer_height_mm=0.08, substrate="white", config=config)
        result["build_s"] = round(time.perf_counter() - t, 3)
        result["rss_after_build_bytes"] = peak_rss()
        result["candidate_count"] = int(runtime.valid_cell_count)
        result["layer_dp_build"] = runtime.metadata.get("layer_dp_build")
        result["digest"] = {
            "recipes": sha(runtime.candidate_recipes), "srgb": sha(runtime.achieved_srgb),
            "lab": sha(runtime.achieved_lab, "float32"), "pinned": sha(runtime.pinned_mask, "uint8"),
        }
        t = time.perf_counter()
        path = mcc.save_material_candidate_runtime(runtime, cache_root=root)
        result["save_s"] = round(time.perf_counter() - t, 3)
        result["npz_bytes"] = path.stat().st_size
        del runtime
        t = time.perf_counter()
        loaded = mcc.load_material_candidate_runtime(mats, n, 0.08, "white", candidate_budget=case["budget"], cache_root=root)
        result["load_s"] = round(time.perf_counter() - t, 3)
        result["loaded_same"] = loaded is not None and sha(loaded.candidate_recipes) == result["digest"]["recipes"]
    else:
        from core.task_parallelism import resolve_task_parallelism_plan

        config = dyn.DynamicMaterialSolveConfig(case["min_layers"], case["max_layers"], 0.0)
        tgt = targets(case["side"])
        t = time.perf_counter()
        built = dyn.prepare_dynamic_material_catalog(
            mats, 0, 0.08, "white", config, material_candidate_budget=case["budget"], catalog_cache_root=root)
        result["catalog_build_s"] = round(time.perf_counter() - t, 3)
        result["rss_after_catalog_bytes"] = peak_rss()
        catalog = built.catalog
        result["catalog_cache_hit"] = bool(built.cache_hit)
        result["catalog_rows_before_dedup"] = int(built.candidate_count_before_dedup)
        result["catalog_rows"] = int(catalog.score_srgb.shape[0])
        result["catalog_digest"] = {"srgb": sha(catalog.score_srgb, "uint8"), "recipes": sha(catalog.print_recipes, "int32")}
        result["search_plan_workers"] = resolve_task_parallelism_plan(
            "material", work_items=len(tgt), work_units=len(tgt) * int(catalog.score_srgb.shape[0]),
            min_parallel_work_units=dyn._MIN_PARALLEL_SEARCH_COMPARISONS, hard_max_workers=None, outer_demand=1,
        ).workers
        t = time.perf_counter()
        again = dyn.prepare_dynamic_material_catalog(
            mats, 0, 0.08, "white", config, material_candidate_budget=case["budget"], catalog_cache_root=root)
        result["catalog_load_s"] = round(time.perf_counter() - t, 3)
        result["catalog_load_hit"] = bool(again.cache_hit)
        t = time.perf_counter()
        solved = dyn.solve_dynamic_material_colors(
            tgt, mats, 0, 0.08, "white", config, material_candidate_budget=case["budget"], catalog_cache_root=root)
        result["solve_s"] = round(time.perf_counter() - t, 3)
        result["target_count"] = int(tgt.shape[0])
        result["engine"] = solved.engine
        rows = []
        deltas = []
        for match in solved.matches:
            s = match.selected
            rows.append([*s.matched_srgb, s.actual_layer_count, *s.print_recipe_bottom_to_top])
            deltas.append(s.delta_e00)
        result["selected_digest"] = sha(np.asarray(rows), "int32")
        result["mean_delta_e00"] = float(np.mean(deltas))
    result["peak_rss_bytes"] = peak_rss()
    return result


if __name__ == "__main__":
    threading.Thread(target=watchdog, daemon=True).start()
    names = sys.argv[1:]
    for name in names:
        if name not in CASES:
            raise SystemExit(f"unknown case {name}; known: {', '.join(CASES)}")
    for name in names:
        print("BENCH " + json.dumps(run(name)), flush=True)
