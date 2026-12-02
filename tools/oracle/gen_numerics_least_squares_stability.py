# SPDX-License-Identifier: AGPL-3.0-only
"""How stable is scipy.optimize.least_squares in the original itself? No TypeScript is involved.

    tools/oracle/run.sh python tools/oracle/gen_numerics_least_squares_stability.py

Upstream's only reachable call is _fit_component() in core/single_stage/material_calibration.py: two
parameters (E, k) with bounds, method="trf", 2-point differences, linear loss, default tolerances and
max_nfev=2000. It reads only result.x. _refine_with_delta_e() of core/colorchecker also calls
least_squares(), but nothing calls that function, so it is not covered here.

Every case runs the original _fit_component(). Afterwards it runs RUNS more times with one change: each
SVD inside the solver permutes the rows and columns of its matrix, calls the same scipy.linalg.svd()
(LAPACK gesdd of Accelerate) and undoes the permutation. This is the same decomposition in exact
arithmetic and only changes its rounding. Residuals, differences and everything else stay as they are.

RUNS. If no run of a case changes, the chance that a random permutation changes it is below 3 / RUNS
with 95% confidence (rule of three). RUNS = 200 gives 1.5%. This was fixed before the first run. It does
not cover other sources of rounding, other LAPACK libraries, exp() or other processors.

CLASSIFICATION, fixed before the first run and before any TypeScript existed. Each run is compared with
the unchanged run. A case is "stable" if for all RUNS runs:
  - status, nfev, njev, active_mask, or the class and message of an error, are the same,
  - every parameter meets least_squares_parameters of tests/fixtures/tolerances.json
    (relative 1e-8 or absolute 1e-10),
  - the cost does not change by more than iterative_fit allows for an increase (relative 1e-6, in both
    directions; equal costs always pass), and
  - E, k, C0_white and C0_black, rounded to 6 decimals as upstream stores them, are the same.
Otherwise it is "unstable". Unstable cases are still compared in full; they never count as passed.
Case data is synthetic. It says nothing about how often real photos are unstable.

Writes tests/fixtures/numerics/least_squares/:
  stability_inputs.npz   the data of every case
  stability_runs.npz     x, cost, optimality, nfev, njev, status and active_mask of every run
  stability.json         results, classification, margins, seeds, permutation digests and environment
"""
from __future__ import annotations

import hashlib
import os
import platform
from typing import Any

import numpy as np
import scipy
import scipy.linalg
import scipy.optimize
import scipy.optimize._lsq.trf as trf_module
from core.single_stage import material_calibration as mc
from core.single_stage.kit import SINGLE_STAGE_SPEC
from oracle_common import FIXTURES, deterministic, save_json, save_npz, write_manifest

OUT = FIXTURES / "numerics" / "least_squares"
RUNS = 200
SEED = 20261205
GTOL = FTOL = XTOL = 1e-8  # defaults of least_squares(); upstream does not change them

deterministic()
rng = np.random.default_rng(SEED)
inputs: dict[str, np.ndarray] = {}
runs: dict[str, np.ndarray] = {}
report: list[dict[str, Any]] = []

# ------------------------------------------------------------------ recording

real_svd = scipy.linalg.svd
real_check = trf_module.check_termination
state: dict[str, Any] = {}


def svd(a: np.ndarray, full_matrices: bool = True) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    generator = state["generator"]
    if generator is None:
        return real_svd(a, full_matrices=full_matrices)
    rows, columns = generator.permutation(a.shape[0]), generator.permutation(a.shape[1])
    state["digest"].update(np.concatenate([rows, columns]).astype("<i8").tobytes())
    u, s, vt = real_svd(a[rows][:, columns], full_matrices=full_matrices)
    u_back, vt_back = np.empty_like(u), np.empty_like(vt)
    u_back[rows], vt_back[:, columns] = u, vt
    unchanged = real_svd(a, full_matrices=full_matrices)[1]
    state["svd_calls"] += 1
    if unchanged[0] > 0:
        difference = float(np.max(np.abs(s - unchanged)) / unchanged[0])
        state["svd_changed"] += difference > 0
        state["svd_largest"] = max(state["svd_largest"], difference)
    return u_back, s, vt_back


def check_termination(*args: Any) -> Any:
    state["last_check"] = args
    return real_check(*args)


def least_squares(*args: Any, **kwargs: Any) -> Any:
    state["kwargs"] = {name: kwargs[name] for name in kwargs if name != "bounds"}
    state["result"] = scipy.optimize.least_squares(*args, **kwargs)
    return state["result"]


trf_module.svd = svd
trf_module.check_termination = check_termination
mc.least_squares = least_squares


def fit(case: tuple[np.ndarray, np.ndarray, np.ndarray], generator: np.random.Generator | None) -> dict[str, Any]:
    state.update(generator=generator, last_check=None, result=None, kwargs=None)
    try:
        returned = mc._fit_component(*(a.copy() for a in case))
    except Exception as exc:  # noqa: BLE001
        return {"error": [type(exc).__name__, str(exc)]}
    result = state["result"]
    assert state["kwargs"] == {"method": "trf", "max_nfev": 2000}
    return {
        "x": result.x.copy(), "cost": float(result.cost), "optimality": float(result.optimality),
        "nfev": int(result.nfev), "njev": int(result.njev), "status": int(result.status),
        "active_mask": [int(v) for v in result.active_mask],
        # What upstream keeps: E, k, C0_white and C0_black with 6 decimals
        "stored": [round(float(v), 6) for v in returned[:4]],
        "check": state["last_check"],
    }


# ------------------------------------------------------------- classification

def changes(base: dict[str, Any], run: dict[str, Any]) -> list[str]:
    if "error" in base or "error" in run:
        return [] if base.get("error") == run.get("error") else ["error"]
    found = [name for name in ("status", "nfev", "njev", "active_mask", "stored") if base[name] != run[name]]
    difference = np.abs(run["x"] - base["x"])
    if np.any((difference > 1e-10) & (difference > 1e-8 * np.abs(base["x"]))):
        found.append("x")
    if run["cost"] != base["cost"] and abs(run["cost"] - base["cost"]) > 1e-6 * abs(base["cost"]):
        found.append("cost")
    return found


def margins(run: dict[str, Any]) -> dict[str, Any]:
    """Each value is divided by its limit, so the condition holds below 1. ftol also needs ratio > 0.25."""
    values: dict[str, Any] = {"gtol": run["optimality"] / GTOL, "optimality": run["optimality"]}
    if run["check"] is not None:
        d_f, f, dx_norm, x_norm, ratio = (float(v) for v in run["check"][:5])
        assert tuple(run["check"][5:]) == (FTOL, XTOL)
        values.update(
            dF=d_f, F=f, dx_norm=dx_norm, x_norm=x_norm, ratio=ratio,
            ftol=d_f / (FTOL * f) if f > 0 else None, xtol=dx_norm / (XTOL * (XTOL + x_norm)),
        )
    return values


def plain(run: dict[str, Any]) -> dict[str, Any]:
    if "error" in run:
        return run
    return {**{k: v for k, v in run.items() if k not in ("x", "check")}, "x": run["x"].tolist(), "margins": margins(run)}


def add(name: str, thickness: np.ndarray, white: np.ndarray, black: np.ndarray) -> None:
    case = tuple(np.asarray(a, dtype=np.float64) for a in (thickness, white, black))
    for part, array in zip(("thickness", "white", "black"), case, strict=True):
        inputs[f"{name}.{part}"] = array
    index = len(report)
    state.update(svd_calls=0, svd_changed=0, svd_largest=0.0, digest=hashlib.sha256())
    base = fit(case, None)
    # Run r of case i uses default_rng([SEED, i, r]): for each SVD, one permutation of rows, then of columns.
    results = [fit(case, np.random.default_rng([SEED, index, r])) for r in range(RUNS)]
    assert changes(base, fit(case, None)) == []  # the unchanged run is repeatable
    found = [changes(base, run) for run in results]
    reasons = sorted({reason for run in found for reason in run})
    entry: dict[str, Any] = {
        "name": name, "samples": len(case[0]), "stable": not reasons, "base": plain(base),
        "changed_runs": sum(bool(run) for run in found),
        "changes": {reason: sum(reason in run for run in found) for reason in reasons},
        "svd": {"calls": state["svd_calls"], "other_singular_values": int(state["svd_changed"]),
                "largest_relative_change": state["svd_largest"], "permutations_sha256": state["digest"].hexdigest()},
        # Every distinct way in which a run differed, with its first run
        "examples": [],
    }
    seen: set[tuple[Any, ...]] = set()
    for r, (run, reason) in enumerate(zip(results, found, strict=True)):
        key = (*reason, run.get("status"), run.get("nfev"))
        if reason and key not in seen:
            seen.add(key)
            entry["examples"].append({"run": r, "changed": reason, **plain(run)})
    if "error" not in base and all("error" not in run for run in results):
        x = np.array([run["x"] for run in results])
        entry["largest"] = {
            "x_absolute": np.max(np.abs(x - base["x"]), axis=0).tolist(),
            "x_relative": [float(v) for v in np.max(np.abs(x - base["x"]), axis=0) / np.abs(base["x"])],
            "cost_absolute": max(abs(run["cost"] - base["cost"]) for run in results),
            "cost_relative": max(abs(run["cost"] - base["cost"]) for run in results) / base["cost"] if base["cost"] else None,
        }
        runs[name + ".x"] = x
        runs[name + ".cost_optimality"] = np.array([[run["cost"], run["optimality"]] for run in results])
        runs[name + ".nfev_njev_status_mask"] = np.array(
            [[run["nfev"], run["njev"], run["status"], *run["active_mask"]] for run in results], dtype=np.int32)
    report.append(entry)


# ---------------------------------------------------------------------- cases

LAYERS = np.array(SINGLE_STAGE_SPEC.step_layers, dtype=np.float64)
THICKNESS = LAYERS * SINGLE_STAGE_SPEC.layer_height_mm


def observe(e: float, k: float, c0: float, thickness: np.ndarray, noise: float, quantize: bool = True) -> np.ndarray:
    """Like the medians upstream takes from an 8-bit photo, with noise added in linear RGB."""
    linear = np.clip(e + (c0 - e) * np.exp(-k * thickness) + rng.normal(0, noise, thickness.shape), 0, 1)
    return mc._srgb_to_linear(mc._linear_to_srgb_uint8(linear)) if quantize else linear


def synthetic(name: str, e: float, k: float, noise: float, *, white: float = 0.85, black: float = 0.02,
              thickness: np.ndarray = THICKNESS, quantize: bool = True) -> None:
    add(name, thickness, observe(e, k, white, thickness, noise, quantize),
        observe(e, k, black, thickness, noise, quantize))


# One card (18 cells), from transparent to opaque and from dark to light, with low and high noise
for e_value in (0.01, 0.2, 0.5, 0.9):
    for k_value in (0.2, 1.0, 4.0, 15.0, 60.0):
        for noise_level in (0.002, 0.02):
            synthetic(f"card_e{e_value}_k{k_value}_n{noise_level}", e_value, k_value, noise_level)
# Several runs joined, as _refit_combined_samples() does
for count in (2, 3, 8):
    synthetic(f"joined_{count}", 0.35, 5.0, 0.01, thickness=np.tile(THICKNESS, count))
# Other layer heights (kits can have their own), and few samples
for height in (0.08, 0.2):
    synthetic(f"layer_height_{height}", 0.4, 3.0, 0.005, thickness=LAYERS * height)
synthetic("three_samples", 0.4, 3.0, 0.0, thickness=np.array([0.0, 0.2, 1.0]))
synthetic("no_zero_thickness", 0.4, 3.0, 0.005, thickness=THICKNESS + 0.04)
synthetic("without_rounding", 0.4, 3.0, 0.005, quantize=False)
synthetic("exact", 0.4, 3.0, 0.0, quantize=False)
# Results and starting points at or near the bounds of E (0 to 1) and k (1e-6 to 200)
synthetic("e_at_0", 0.0, 8.0, 0.01)
synthetic("e_at_1", 1.0, 8.0, 0.01)
synthetic("k_small", 0.5, 0.01, 0.0005, quantize=False)
synthetic("k_200", 0.3, 199.0, 0.0, quantize=False)
synthetic("k_above_200", 0.3, 800.0, 0.0, quantize=False)
add("e_start_at_0", THICKNESS, np.maximum(0.8 - THICKNESS, 0.0), np.zeros(18))
add("e_start_at_1", THICKNESS, np.minimum(0.5 + THICKNESS, 1.0), np.minimum(0.1 + THICKNESS, 1.0))
# Degenerate data: one or both parameters have no effect
add("all_equal", THICKNESS, np.full(18, 0.5), np.full(18, 0.5))
add("all_zero", THICKNESS, np.zeros(18), np.zeros(18))
add("all_one", THICKNESS, np.ones(18), np.ones(18))
add("no_thickness", np.zeros(18), np.linspace(0.2, 0.8, 18), np.linspace(0.1, 0.3, 18))
add("same_thickness", np.full(18, 0.4), np.linspace(0.2, 0.8, 18), np.linspace(0.1, 0.3, 18))
add("opaque", THICKNESS, np.where(THICKNESS == 0, 0.85, 0.3), np.where(THICKNESS == 0, 0.02, 0.3))
add("transparent", THICKNESS, np.full(18, 0.85), np.full(18, 0.02))
add("rising_and_falling", THICKNESS, 0.5 + 0.3 * np.sin(8 * THICKNESS), 0.5 + 0.3 * np.cos(8 * THICKNESS))
add("one_sample", np.array([0.4]), np.array([0.5]), np.array([0.2]))
# Errors
nan_obs, inf_obs = np.linspace(0.8, 0.3, 18), np.linspace(0.8, 0.3, 18)
nan_obs[5], inf_obs[5] = np.nan, np.inf
add("nan_observation", THICKNESS, nan_obs, np.full(18, 0.2))
add("inf_observation", THICKNESS, inf_obs, np.full(18, 0.2))
nan_last = np.linspace(0.8, 0.3, 18)
nan_last[-1] = np.nan
add("nan_at_largest_thickness", THICKNESS, nan_last, np.full(18, 0.2))
add("negative_thickness", -THICKNESS * 1000, np.linspace(0.8, 0.3, 18), np.full(18, 0.2))

save_npz(OUT / "stability_inputs.npz", **inputs)
save_npz(OUT / "stability_runs.npz", **runs)
save_json(OUT / "stability.json", {
    "runs_per_case": RUNS, "seed": SEED,
    "environment": {
        "python": platform.python_version(), "numpy": np.__version__, "scipy": scipy.__version__,
        "system": platform.system() + " " + platform.mac_ver()[0], "machine": platform.machine(),
        "scipy_lapack": scipy.__config__.CONFIG["Build Dependencies"]["lapack"]["name"],
        "svd": "scipy.linalg.svd, lapack_driver='gesdd' (dgesdd$NEWLAPACK of Accelerate, part of the system above)",
        "threads": {name: os.environ.get(name) for name in ("OMP_NUM_THREADS", "VECLIB_MAXIMUM_THREADS")},
    },
    "stable": [entry["name"] for entry in report if entry["stable"]],
    "unstable": [entry["name"] for entry in report if not entry["stable"]],
    "cases": report,
})
write_manifest(OUT, source="Synthetic data; results from SciPy 1.18.1 and NumPy 2.5.5 (macOS arm64 wheels)",
               license="AGPL-3.0-only")
print(f"{len(report)} cases, {sum(not entry['stable'] for entry in report)} unstable")
