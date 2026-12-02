# SPDX-License-Identifier: AGPL-3.0-only
"""Step by step reference data for web/src/lib/least_squares.ts, from SciPy 1.18.1.

    tools/oracle/run.sh python tools/oracle/gen_numerics_least_squares.py [--check]

Runs the original _fit_component() on all 69 cases of stability_inputs.npz (written by
gen_numerics_least_squares_stability.py, which also says which cases are unstable) and records what goes
into and comes out of every step of the solver. Nothing is changed except that calls are recorded.
--check writes nothing to tests/fixtures. It saves the same files below build/oracle/data and compares
them with the committed ones (for example with ORACLE_THREADS=6).

Writes tests/fixtures/numerics/least_squares/:
  steps.npz   one array per kind of step, one row per call; COLUMNS below names the columns
  steps.json  the columns, the case names, and the final result or error of every case

There are always two parameters, so vectors take two columns and V takes four (row by row). `case` is the
index in steps.json. `jac` is the number of the Jacobian in its case, from 0, and `svd` the number of the
SVD. Jacobians are not stored: they follow exactly from the stored residuals (evals.*), and the first
8 bytes of the SHA-256 of their little-endian bytes show whether a rebuilt matrix is the same.

Rows with case -1 call the original step functions directly, for branches that the 69 cases do not reach.
Their J_h is extra.J[svd]. steps.json also has a few complete runs of least_squares() ("loops") with
residuals that only use + - * / and sqrt, which are written again in the test. They are not part of the
69 cases and their list of stable and unstable cases. Each runs LOOP_RUNS more times with permuted SVDs,
as in the stability check; "stable" says whether all of them agree by the same rules.
"""
from __future__ import annotations

import hashlib
import sys
from typing import Any

import numpy as np
import scipy.linalg
import scipy.optimize
import scipy.optimize._differentiable_functions as functions_module
import scipy.optimize._lsq.trf as trf
import scipy.optimize._numdiff as numdiff
from core.single_stage import material_calibration as mc
from oracle_common import DATA, FIXTURES, deterministic, save_json, save_npz, sha256_file, write_manifest

lsq_module = sys.modules["scipy.optimize._lsq.least_squares"]
OUT = FIXTURES / "numerics" / "least_squares"
CHECK = "--check" in sys.argv[1:]
PERMUTATIONS = 20
LOOP_RUNS = 200
SEED = 20261206

COLUMNS = {
    # least_squares() with rstep=1e-10 for the starting point, trf_bounds() with rstep=0 for each new point
    "feasible": "case rstep x0 x1 out0 out1",
    # approx_derivative(): the steps after _compute_absolute_step() and _adjust_scheme_to_bounds().
    # first_eval is the row of the residuals for x0 + h0 in evals.<case>; f0 is in row f0_eval.
    "jacobian": "case jac x0 x1 h0 h1 f0_eval first_eval",
    "gradient": "case jac g0 g1",
    "scaling": "case x0 x1 g0 g1 v0 v1 dv0 dv1",
    # svd() of J_augmented. Signs of U and V are not unique, so uf and V only make sense together.
    # The last columns show what PERMUTATIONS equivalent SVDs (rows and columns permuted, then undone) do
    # to the step of the first solve_lsq_trust_region() call: the largest differences of p and s from the
    # recorded ones, and how many gave another number of iterations. They excuse no difference.
    "svd": "case svd jac d0 d1 diag_h0 diag_h1 s0 s1 uf0 uf1 V00 V01 V10 V11 perm_s perm_p_abs perm_p_rel perm_iterations",
    "trust_region": "case step svd m uf0 uf1 s0 s1 V00 V01 V10 V11 Delta alpha_in p0 p1 alpha_out iterations",
    # branch: 0 = the step stays inside the bounds; otherwise the choice of select_step():
    # 1 = the restricted step, 2 = the reflected step, 3 = the gradient step. Values that were not
    # computed are NaN; r_value is infinite if no reflection was possible.
    "select_step": "case step svd x0 x1 diag_h0 diag_h1 g_h0 g_h1 p0 p1 p_h0 p_h1 d0 d1 Delta theta"
                   " step0 step1 step_h0 step_h1 predicted branch p_value r_value ag_value",
    "step_to_bound": "case x0 x1 s0 s1 min_step hit0 hit1",
    "intersect": "case x0 x1 s0 s1 Delta t1 t2",
    "minimize_1d": "case a b lb ub c t y",
    # evaluate_quadratic(J_h, g, s, diag) and build_quadratic_1d(J_h, g, s, diag, s0), where J_h = J * d of
    # this SVD. Without s0, s00, s01 and c are NaN.
    "evaluate": "case svd g0 g1 s0 s1 diag0 diag1 value",
    "build_1d": "case svd g0 g1 s0 s1 diag0 diag1 s00 s01 a b c",
    "radius": "case Delta actual predicted step_h_norm bound_hit out_Delta ratio",
    # status is 0 where check_termination() returns None
    "termination": "case dF F dx_norm x_norm ratio ftol xtol status",
    "active": "case x0 x1 rtol active0 active1",
}
WIDTHS = {name: len(columns.split()) for name, columns in COLUMNS.items()}

deterministic()
rows: dict[str, list[list[float]]] = {name: [] for name in COLUMNS}
hashes: dict[str, list[int]] = {"jacobian": [], "svd": []}
arrays: dict[str, np.ndarray] = {}
cases: list[dict[str, Any]] = []
now: dict[str, Any] = {}


def row(name: str, *values: Any) -> None:
    flat: list[float] = []
    for value in values:
        flat.extend(np.asarray(value, dtype=np.float64).ravel().tolist())
    assert len(flat) == WIDTHS[name], (name, len(flat), WIDTHS[name])
    rows[name].append(flat)


def digest(array: np.ndarray) -> int:
    data = np.ascontiguousarray(array).astype("<f8").tobytes()
    return int.from_bytes(hashlib.sha256(data).digest()[:8], "little")


def copies(args: tuple[Any, ...]) -> list[Any]:
    return [a.copy() if isinstance(a, np.ndarray) else a for a in args]


def patch(module: Any, name: str, wrapper: Any) -> None:
    original = getattr(module, name)
    setattr(module, name, lambda *args, **kwargs: wrapper(original, *args, **kwargs))


# ------------------------------------------------------------------ recording

def feasible(original: Any, x: np.ndarray, lb: np.ndarray, ub: np.ndarray, rstep: float = 1e-10) -> np.ndarray:
    before = x.copy()
    out = original(x, lb, ub, rstep=rstep)
    row("feasible", now["case"], rstep, before, out)
    return out


def adjust(original: Any, *args: Any) -> Any:
    out = original(*args)
    now["h"] = out[0].copy()
    return out


def derivative(original: Any, fun: Any, x0: np.ndarray, **kwargs: Any) -> Any:
    x, f0 = x0.copy(), kwargs["f0"].copy()
    assert kwargs["method"] == "2-point" and kwargs["rel_step"] is None
    f0_eval = max(i for i, saved in enumerate(now["f"]) if np.array_equal(saved, f0, equal_nan=True)
                  and np.array_equal(now["x"][i], x))
    first = len(now["f"])
    jacobian, info = original(fun, x0, **kwargs)
    now["jac"] += 1
    row("jacobian", now["case"], now["jac"], x, now["h"], f0_eval, first)
    hashes["jacobian"].append(digest(jacobian))
    return jacobian, info


def gradient(original: Any, jacobian: np.ndarray, f: np.ndarray) -> np.ndarray:
    out = original(jacobian, f)
    row("gradient", now["case"], now["jac"], out)
    return out


def scaling(original: Any, x: np.ndarray, g: np.ndarray, lb: np.ndarray, ub: np.ndarray) -> Any:
    before = copies((x, g))
    v, dv = original(x, g, lb, ub)
    row("scaling", now["case"], *before, v, dv)
    return v, dv


def svd(original: Any, a: np.ndarray, full_matrices: bool = True) -> Any:
    out = original(a, full_matrices=full_matrices)
    now["svd"] += 1
    now["first_step"] = True
    now["a"] = a.copy()
    hashes["svd"].append(digest(a))
    return out


def trust_region(original: Any, n: int, m: int, uf: np.ndarray, s: np.ndarray, v: np.ndarray, delta: float,
                 initial_alpha: float) -> Any:
    assert n == 2
    before = copies((uf, s, v))
    p, alpha, iterations = original(n, m, uf, s, v, delta, initial_alpha=initial_alpha)
    now["step"] += 1
    row("trust_region", now["case"], now["step"], now["svd"], m, *before, delta, initial_alpha, p, alpha, iterations)
    if now["first_step"]:
        now["first_step"] = False
        now["svd_args"] = (m, *before, delta, initial_alpha, p.copy(), iterations, original)
    return p, alpha, iterations


def permuted_svds(f: np.ndarray) -> list[float]:
    """Differences of s and p (absolute, and relative to |p|), and changed iteration counts."""
    m, _uf, s, _v, delta, alpha, p, iterations, solve = now["svd_args"]
    a = now["a"]
    augmented = np.zeros(a.shape[0])
    augmented[: len(f)] = f
    generator = np.random.default_rng([SEED, now["case"], now["svd"]])
    worst_s = worst_abs = worst_rel = 0.0
    changed = 0
    for _ in range(PERMUTATIONS):
        r, c = generator.permutation(a.shape[0]), generator.permutation(a.shape[1])
        u, s2, vt = scipy.linalg.svd(a[r][:, c], full_matrices=False)
        v2 = np.empty_like(vt)
        v2[:, c] = vt
        p2, _alpha, iterations2 = solve(2, m, u.T.dot(augmented[r]), s2, v2.T, delta, initial_alpha=alpha)
        difference = np.abs(p2 - p)
        worst_s = max(worst_s, float(np.max(np.abs(s2 - s))))
        worst_abs = max(worst_abs, float(np.max(difference)))
        with np.errstate(divide="ignore", invalid="ignore"):
            worst_rel = max(worst_rel, float(np.max(np.where(difference == 0, 0.0, difference / np.abs(p)))))
        changed += iterations2 != iterations
    return [worst_s, worst_abs, worst_rel, changed]


def select_step(original: Any, x: np.ndarray, j_h: np.ndarray, diag_h: np.ndarray, g_h: np.ndarray, p: np.ndarray,
                p_h: np.ndarray, d: np.ndarray, delta: float, lb: np.ndarray, ub: np.ndarray, theta: float) -> Any:
    before = copies((x, diag_h, g_h, p, p_h, d))
    if now["svd_args"] is not None:
        m, uf, s, v, *_ = now["svd_args"]
        assert np.array_equal(now["a"][:m], j_h)
        row("svd", now["case"], now["svd"], now["jac"], d, diag_h, s, uf, v, permuted_svds(now["f"][now["f_eval"]]))
        now["svd_args"] = None
    inside = bool(np.all((x + p >= lb) & (x + p <= ub)))
    now["values"] = {"evaluate": [], "minimize": []}
    step, step_h, predicted = original(x, j_h, diag_h, g_h, p, p_h, d, delta, lb, ub, theta)
    values = now["values"]
    if inside:
        branch, p_value, r_value, ag_value = 0, values["evaluate"][0], np.nan, np.nan
    else:
        (p_value,), ag_value = values["evaluate"], values["minimize"][-1]
        r_value = values["minimize"][0] if len(values["minimize"]) == 2 else np.inf
        branch = 1 if p_value < r_value and p_value < ag_value else 2 if r_value < p_value and r_value < ag_value else 3
    assert predicted == -(p_value, p_value, r_value, ag_value)[branch]
    row("select_step", now["case"], now["step"], now["svd"], *before, delta, theta, step, step_h, predicted, branch,
        p_value, r_value, ag_value)
    now["values"] = None
    return step, step_h, predicted


def step_to_bound(original: Any, x: np.ndarray, s: np.ndarray, lb: np.ndarray, ub: np.ndarray) -> Any:
    before = copies((x, s))
    min_step, hits = original(x, s, lb, ub)
    row("step_to_bound", now["case"], *before, min_step, hits)
    return min_step, hits


def intersect(original: Any, x: np.ndarray, s: np.ndarray, delta: float) -> Any:
    before = copies((x, s))
    out = original(x, s, delta)
    row("intersect", now["case"], *before, delta, *out)
    return out


def minimize(original: Any, a: float, b: float, lb: float, ub: float, c: float = 0) -> Any:
    t, y = original(a, b, lb, ub, c=c)
    row("minimize_1d", now["case"], a, b, lb, ub, c, t, y)
    now["values"]["minimize"].append(float(y))
    return t, y


def evaluate(original: Any, j_h: np.ndarray, g: np.ndarray, s: np.ndarray, diag: np.ndarray) -> Any:
    before = copies((g, s, diag))
    value = original(j_h, g, s, diag=diag)
    row("evaluate", now["case"], now["svd"], *before, value)
    now["values"]["evaluate"].append(float(value))
    return value


def build(original: Any, j_h: np.ndarray, g: np.ndarray, s: np.ndarray, diag: np.ndarray,
          s0: np.ndarray | None = None) -> Any:
    before = copies((g, s, diag, np.full(2, np.nan) if s0 is None else s0))
    out = original(j_h, g, s, diag=diag, s0=s0)
    row("build_1d", now["case"], now["svd"], *before, *out, *([np.nan] if s0 is None else []))
    return out


def radius(original: Any, *args: Any) -> Any:
    out = original(*args)
    row("radius", now["case"], *args, *out)
    return out


def termination(original: Any, *args: Any) -> Any:
    status = original(*args)
    row("termination", now["case"], *args, 0 if status is None else status)
    return status


def active(original: Any, x: np.ndarray, lb: np.ndarray, ub: np.ndarray, rtol: float = 1e-10) -> np.ndarray:
    out = original(x, lb, ub, rtol=rtol)
    row("active", now["case"], x, rtol, out)
    return out


patch(lsq_module, "make_strictly_feasible", feasible)
patch(numdiff, "_adjust_scheme_to_bounds", adjust)
patch(functions_module, "approx_derivative", derivative)
for target, wrapper in {
    "make_strictly_feasible": feasible, "compute_grad": gradient, "CL_scaling_vector": scaling, "svd": svd,
    "solve_lsq_trust_region": trust_region, "select_step": select_step, "step_size_to_bound": step_to_bound,
    "intersect_trust_region": intersect, "minimize_quadratic_1d": minimize, "evaluate_quadratic": evaluate,
    "build_quadratic_1d": build, "update_tr_radius": radius, "check_termination": termination,
    "find_active_constraints": active,
}.items():
    patch(trf, target, wrapper)

real_least_squares = scipy.optimize.least_squares


def least_squares(fun: Any, x0: np.ndarray, **kwargs: Any) -> Any:
    assert sorted(kwargs) == ["bounds", "max_nfev", "method"]
    assert kwargs["method"] == "trf" and kwargs["max_nfev"] == 2000
    assert [b.tolist() for b in kwargs["bounds"]] == [[0.0, 1e-6], [1.0, 200.0]]
    now["init"] = x0.copy()

    def recorded(x: np.ndarray) -> np.ndarray:
        f = fun(x)
        now["x"].append(x.copy())
        now["f"].append(f.copy())
        return f

    real_gradient = trf.compute_grad

    def current_f(jacobian: np.ndarray, f: np.ndarray) -> np.ndarray:
        # The residuals the solver uses from here on, as a row of evals
        now["f_eval"] = max(i for i, saved in enumerate(now["f"]) if np.array_equal(saved, f))
        return real_gradient(jacobian, f)

    trf.compute_grad = current_f
    try:
        now["result"] = real_least_squares(recorded, x0, **kwargs)
    finally:
        trf.compute_grad = real_gradient
    return now["result"]


mc.least_squares = least_squares

# ---------------------------------------------------------------------- cases

saved = np.load(OUT / "stability_inputs.npz")
names = list(dict.fromkeys(key.rsplit(".", 1)[0] for key in saved.files))
assert len(names) == 69
for index, name in enumerate(names):
    now.clear()
    now.update(case=index, jac=-1, svd=-1, step=-1, x=[], f=[], svd_args=None, values=None, init=None, result=None)
    entry: dict[str, Any] = {"name": name}
    try:
        returned = mc._fit_component(*(saved[f"{name}.{part}"].copy() for part in ("thickness", "white", "black")))
    except Exception as exc:  # noqa: BLE001
        entry["error"] = [type(exc).__name__, str(exc)]
    else:
        result = now["result"]
        entry.update(
            x=result.x.tolist(), cost=float(result.cost), optimality=float(result.optimality),
            grad=result.grad.tolist(), nfev=int(result.nfev), njev=int(result.njev), status=int(result.status),
            message=result.message, success=bool(result.success),
            active_mask=[int(v) for v in result.active_mask],
            returned=[float(v) for v in returned],  # E, k, C0_white, C0_black, rmse
            stored=[round(float(v), 6) for v in returned[:4]],
        )
    entry["init"] = None if now["init"] is None else [None if np.isnan(v) else float(v) for v in now["init"]]
    if now["f"]:
        arrays[f"evals.{index}.x"] = np.array(now["x"])
        arrays[f"evals.{index}.f"] = np.array(now["f"])
    cases.append(entry)

# ---------------------------------------------------------------- extra steps

rng = np.random.default_rng(SEED)
LB, UB = np.array([0.0, 1e-6]), np.array([1.0, 200.0])
extra_j = rng.normal(0, 1, (400, 4, 2))
now.clear()
now.update(case=-1, jac=-1, svd=-1, step=-1, first_step=False, svd_args=None, values=None)

# select_step() and everything it calls: steps across one or both bounds, in all directions
for k in range(len(extra_j)):
    now["svd"] = k
    j_h = extra_j[k] * np.array([[1.0, 10.0 ** rng.integers(-3, 4)]])
    extra_j[k] = j_h
    edge = rng.integers(0, 4, 2)  # near the lower bound, near the upper bound, or anywhere
    near = 10.0 ** rng.uniform(-8, -1, 2)
    inner = LB + (UB - LB) * rng.uniform(0.01, 0.99, 2)
    x = np.where(edge == 0, LB + near, np.where(edge == 1, UB - near, inner))
    g_h = j_h.T.dot(rng.normal(0, 1, 4))
    diag_h = np.abs(rng.normal(0, 1, 2)) * (rng.integers(0, 3, 2) > 0)
    d = 10.0 ** rng.uniform(-3, 2, 2)
    hessian = j_h.T.dot(j_h) + np.diag(diag_h)
    # The exact minimum, the gradient direction or any direction
    p_h = [-np.linalg.solve(hessian, g_h), -g_h, rng.normal(0, 1, 2)][k % 3]
    if k % 10 == 0:
        p_h[k // 10 % 2] = 0.0
    # As in the solver, the step is never longer than the trust region
    delta = float(np.sqrt(p_h[0] * p_h[0] + p_h[1] * p_h[1])) * (1.0 + 1e-9 if k % 2 else 3.0)
    trf.select_step(x, j_h, diag_h, g_h, d * p_h, p_h, d, delta, LB, UB, [0.995, 0.9999][k % 2])

# solve_lsq_trust_region(): full rank inside and outside the region, rank deficient, m < n, and
# starting values of alpha that are 0, useful, or outside its limits
for k in range(120):
    angle = rng.uniform(0, 2 * np.pi)
    v = np.array([[np.cos(angle), -np.sin(angle)], [np.sin(angle), np.cos(angle)]])
    s = np.sort(10.0 ** rng.uniform(-6, 2, 2))[::-1].copy()
    if k % 4 == 0:
        s[1] = [0.0, s[0] * 1e-16, s[0] * 1e-15][k // 4 % 3]  # on both sides of EPS * m * s[0]
    uf = rng.normal(0, 1, 2)
    trf.solve_lsq_trust_region(2, [4, 36, 1][k % 3], uf, s, v, 10.0 ** rng.uniform(-4, 4),
                               initial_alpha=[0.0, 10.0 ** rng.uniform(-6, 4), 1e12][k // 3 % 3])

now["values"] = {"evaluate": [], "minimize": []}
for a, b, low, high, c in (
    (1.0, -1.0, 0.0, 2.0, 0.5), (1.0, -1.0, 0.0, 0.5, 0.0), (1.0, -1.0, 0.5, 2.0, 0.0), (1.0, 5.0, 0.0, 2.0, 0.0),
    (-1.0, 1.0, 0.0, 2.0, 0.0), (-1.0, 2.0, 0.0, 2.0, 0.0), (0.0, 1.0, 0.0, 2.0, 1.0), (0.0, -1.0, 0.0, 2.0, 1.0),
    (0.0, 0.0, 0.0, 2.0, 1.0), (2.0, -2.0, 0.0, 1.0, 0.0),
):
    trf.minimize_quadratic_1d(a, b, low, high, c=c)
now["values"] = None
for x, step in (([0.5, 100.0], [0.5, 100.0]), ([0.5, 100.0], [0.0, 1.0]), ([0.5, 100.0], [0.0, 0.0]),
                ([0.5, 100.0], [-0.5, 1e-300]), ([0.0, 100.0], [-1.0, 1.0]), ([1.0, 200.0], [1.0, 1.0]),
                ([0.25, 150.0], [0.75, 50.0])):
    trf.step_size_to_bound(np.array(x), np.array(step), LB, UB)
for args in (
    (1.0, 0.5, 2.0, 1.0, False), (1.0, 0.5, 2.0, 1.0, True), (1.0, 1.5, 2.0, 1.0, True), (1.0, 1.5 + 1e-15, 2.0, 1.0, True),
    (1.0, 1.9, 2.0, 1.0, False), (1.0, 0.5 - 1e-16, 2.0, 0.7, False), (1.0, -1.0, 2.0, 0.7, False),
    (1.0, 0.0, 0.0, 0.7, True), (1.0, 1.0, 0.0, 0.7, True), (1.0, 1.0, -1.0, 0.7, True), (3.0, 2.0, 2.0, 2.9, True),
):
    trf.update_tr_radius(*args)
for args in (
    (1e-9, 1.0, 1e-3, 1.0, 1.0), (1e-9, 1.0, 1e-9, 1.0, 1.0), (1e-3, 1.0, 1e-9, 1.0, 1.0), (1e-3, 1.0, 1e-3, 1.0, 1.0),
    (1e-8, 1.0, 1e-3, 1.0, 1.0), (1e-9, 1.0, 1e-3, 1.0, 0.25), (1e-9, 1.0, 1e-3, 1.0, 0.2500000001),
    (1e-9, 1.0, 1e-9, 1.0, 0.1), (-1e-9, 1.0, 1e-3, 1.0, -1.0), (0.0, 0.0, 0.0, 0.0, 1.0),
    (1e-3, 1.0, 1e-8 * (1e-8 + 2.0), 2.0, 1.0), (1e-3, 1.0, 0.9999999e-16, 0.0, 1.0),
):
    trf.check_termination(*args, 1e-8, 1e-8)
for e in (0.0, 5e-324, 1e-10, 1.1e-10, 0.5, 1.0 - 1e-10, 1.0 - 2e-10, 1.0):
    for k_value in (1e-6, 1e-6 + 1e-10, 1e-6 + 2e-10, 5.0, 200.0 - 1.9e-8, 200.0 - 2.1e-8, 200.0):
        x = np.array([e, k_value])
        trf.make_strictly_feasible(x, LB, UB, rstep=1e-10)
        trf.make_strictly_feasible(x, LB, UB, rstep=0)
        trf.find_active_constraints(x, LB, UB, rtol=1e-8)
        for g in ([1.0, 1.0], [-1.0, -1.0], [0.0, -0.0], [1.0, 0.0]):
            trf.CL_scaling_vector(x, np.array(g), LB, UB)
arrays["extra.J"] = extra_j

# 2-point steps at the bounds: case -1, only x and h (there are no residuals)
for e in (0.0, 1e-9, 0.5, 1.0 - 1e-8, 1.0 - 1e-9, 1.0):
    for k_value in (1e-6, 1e-6 + 1e-9, 0.5, 5.0, 200.0 - 1e-6, 200.0):
        x = np.array([e, k_value])
        step = numdiff._compute_absolute_step(None, x, np.zeros(1), "2-point")
        numdiff._adjust_scheme_to_bounds(x, step, 1, "1-sided", LB, UB)
        row("jacobian", -1, -1, x, now["h"], -1, -1)
        hashes["jacobian"].append(0)

# -------------------------------------------------------------- complete loops


def loop_outside(x: np.ndarray) -> np.ndarray:
    return np.array([x[0] - 2.0, x[1] - 300.0, x[0] * x[1] - 1.0])


def loop_valley(x: np.ndarray) -> np.ndarray:
    return np.array([10.0 * (x[1] - 50.0 * x[0] * x[0]), 1.0 - x[0] * 1.25])


def loop_not_finite(x: np.ndarray) -> np.ndarray:
    # Not a number above x[0] = 0.5. The minimum without the square root would be at 0.9.
    with np.errstate(invalid="ignore"):
        return np.array([4.0 * (x[0] - 0.9), 0.01 * np.sqrt(0.5 - x[0]), 0.1 * (x[1] - 5.0)])


def loop_one_parameter(x: np.ndarray) -> np.ndarray:
    return np.array([x[0] - 0.3, x[0] * x[0] - 0.05, 0.25])


LOOPS = {
    "outside": (loop_outside, [0.5, 10.0], 2000),
    "outside_start_on_bound": (loop_outside, [0.0, 200.0], 2000),
    "valley": (loop_valley, [0.1, 150.0], 2000),
    "valley_max_nfev_1": (loop_valley, [0.1, 150.0], 1),
    "valley_max_nfev_3": (loop_valley, [0.1, 150.0], 3),
    "not_finite": (loop_not_finite, [0.1, 4.0], 2000),
    "not_finite_at_start": (loop_not_finite, [0.7, 4.0], 2000),
    "one_parameter_has_no_effect": (loop_one_parameter, [0.9, 5.0], 2000),
    "start_outside_bounds": (loop_valley, [1.5, 5.0], 2000),
}
committed_rows, committed_hashes = rows, hashes
permute: np.random.Generator | None = None
recording_svd = trf.svd


def loop_svd(a: np.ndarray, full_matrices: bool = True) -> Any:
    if permute is None:
        return scipy.linalg.svd(a, full_matrices=full_matrices)
    r, c = permute.permutation(a.shape[0]), permute.permutation(a.shape[1])
    u, s, vt = scipy.linalg.svd(a[r][:, c], full_matrices=full_matrices)
    u2, v2 = np.empty_like(u), np.empty_like(vt)
    u2[r], v2[:, c] = u, vt
    return u2, s, v2


def run_loop(name: str) -> dict[str, Any]:
    fun, x0, max_nfev = LOOPS[name]
    now.update(case=-2, jac=-1, svd=-1, step=-1, svd_args=None, values=None, x=[], f=[], h=None, first_step=False)
    visited: list[list[float]] = []

    def traced(x: np.ndarray) -> np.ndarray:
        value = fun(x)
        now["x"].append(x.copy())
        now["f"].append(value.copy())
        visited.append([bool(np.all(np.isfinite(value)))])
        return value

    try:
        r = real_least_squares(traced, np.array(x0), bounds=(LB, UB), method="trf", max_nfev=max_nfev)
    except Exception as exc:  # noqa: BLE001
        return {"error": [type(exc).__name__, str(exc)], "evaluations": len(visited)}
    return {
        "x": r.x.tolist(), "cost": float(r.cost), "optimality": float(r.optimality), "nfev": int(r.nfev),
        "njev": int(r.njev), "status": int(r.status), "message": r.message, "success": bool(r.success),
        "active_mask": [int(v) for v in r.active_mask], "evaluations": len(visited),
        "not_finite": sum(not finite for (finite,) in visited),
    }


def agrees(base: dict[str, Any], other: dict[str, Any]) -> bool:
    """The rules of the stability check, without the stored values."""
    if "error" in base or "error" in other:
        return base.get("error") == other.get("error")
    difference = np.abs(np.array(other["x"]) - np.array(base["x"]))
    if np.any((difference > 1e-10) & (difference > 1e-8 * np.abs(base["x"]))):
        return False
    if other["cost"] != base["cost"] and abs(other["cost"] - base["cost"]) > 1e-6 * abs(base["cost"]):
        return False
    return all(base[key] == other[key] for key in ("status", "nfev", "njev", "active_mask"))


# These runs are not recorded step by step.
rows, hashes = {name: [] for name in COLUMNS}, {"jacobian": [], "svd": []}
trf.svd = loop_svd
loops = []
for index, name in enumerate(LOOPS):
    permute = None
    base = run_loop(name)
    different = 0
    for number in range(LOOP_RUNS):
        permute = np.random.default_rng([SEED, 1000 + index, number])
        different += not agrees(base, run_loop(name))
    loops.append({"name": name, "x0": LOOPS[name][1], "max_nfev": LOOPS[name][2], "stable": different == 0,
                  "changed_runs": different, "result": base})
trf.svd = recording_svd
rows, hashes = committed_rows, committed_hashes

for name, columns in COLUMNS.items():
    arrays[name] = np.array(rows[name], dtype=np.float64).reshape(-1, WIDTHS[name])
for name, values in hashes.items():
    arrays[name + ".sha256"] = np.array(values, dtype=np.uint64)
assert len(hashes["jacobian"]) == len(rows["jacobian"]) and len(hashes["svd"]) == len(rows["svd"])

out = DATA / "least_squares" if CHECK else OUT
save_npz(out / "steps.npz", **arrays)
save_json(out / "steps.json", {
    "columns": {name: columns.split() for name, columns in COLUMNS.items()},
    "permutations": PERMUTATIONS, "loop_runs": LOOP_RUNS, "seed": SEED, "cases": cases, "loops": loops,
})
print({name: len(values) for name, values in rows.items()})
if CHECK:
    for file in ("steps.npz", "steps.json"):
        same = sha256_file(out / file) == sha256_file(OUT / file)
        print(file, "same" if same else "DIFFERENT")
else:
    write_manifest(OUT, source="Synthetic data; results from SciPy 1.18.1 and NumPy 2.5.5 (macOS arm64 wheels)",
                   license="AGPL-3.0-only")
