# SPDX-License-Identifier: AGPL-3.0-only
"""Finds out what cv2.setNumThreads does in this macOS wheel (GCD) and whether results change.

Run with ``tools/oracle/run.sh python tools/oracle/probe_cv_threads.py``. It writes its raw
results to build/oracle/data (path printed at the end); it changes no reference data. One run
is stored in tests/fixtures/oracle/cv_threads.json.

Every setting runs in its own process: "default" never calls setNumThreads, "1" and "0" call it
once at the start. The proof of serial execution is CPU time, not getNumThreads(): if
process CPU time equals the calling thread's CPU time, no other thread did any work.
getNumThreads() only becomes 1 for 0; OpenCV and KleidiCV use it to choose some algorithms.
"other_cpu_ratio" is the share of the CPU time used by other threads.
Times were taken on a busy machine. They show how threads are used and are not budgets.
"""
from __future__ import annotations

import hashlib
import json
import os
import random
import subprocess
import sys
import threading
import time

from oracle_common import DATA, FIXTURES, LOCAL, array_digest, save_json

import cv2
import numpy as np

SETTINGS = ("default", "1", "0", "6")  # 6 was used by an earlier stability check
RUNS = 3


def measure(call) -> dict:
    runs, digests = [], set()
    for _ in range(RUNS):
        wall, proc, own = time.perf_counter(), time.process_time(), time.thread_time()
        result = call()
        own, proc, wall = time.thread_time() - own, time.process_time() - proc, time.perf_counter() - wall
        runs.append({"wall_s": wall, "process_cpu_s": proc, "calling_thread_cpu_s": own})
        digests.add(digest(result))
    best = min(runs, key=lambda r: r["wall_s"])
    return {
        "runs": runs, "peak_threads": peak_threads(call), "digests": sorted(digests),
        "cpu_per_wall": best["process_cpu_s"] / best["wall_s"],
        "other_cpu_ratio": 1 - sum(r["calling_thread_cpu_s"] for r in runs) / sum(r["process_cpu_s"] for r in runs),
    }


def digest(value) -> str:
    h = hashlib.sha256()
    for item in value if isinstance(value, tuple) else (value,):
        h.update((array_digest(item) if isinstance(item, np.ndarray) else float(item).hex()).encode())
    return h.hexdigest()[:16]


def peak_threads(call) -> dict:
    """Samples the number of OS threads during a separate, untimed call."""
    import psutil
    me, peak, stop = psutil.Process(), [0], threading.Event()
    before = me.num_threads()

    def sample() -> None:
        while not stop.is_set():
            peak[0] = max(peak[0], me.num_threads() - 1)  # without this sampler
            time.sleep(0.001)
    sampler = threading.Thread(target=sample)
    sampler.start()
    call()
    stop.set()
    sampler.join()
    return {"before": before, "peak": peak[0]}


def apply(setting: str) -> None:
    if setting != "default":
        cv2.setNumThreads(int(setting))


def ops(setting: str) -> dict:
    apply(setting)
    noise = np.random.default_rng(1).integers(0, 256, (2250, 2250, 3), np.uint8)
    smooth = cv2.GaussianBlur(noise, (0, 0), 6)
    picture = cv2.normalize(smooth, None, 0, 255, cv2.NORM_MINMAX)
    points = picture.reshape(-1, 3)[::11][:400_000].astype(np.float32)

    def kmeans(criteria, attempts, seed):
        def call():
            cv2.setRNGSeed(seed)
            compactness, labels, centers = cv2.kmeans(points, 48, None, criteria, attempts, cv2.KMEANS_PP_CENTERS)
            return compactness, labels, centers
        return call

    both = cv2.TERM_CRITERIA_EPS + cv2.TERM_CRITERIA_MAX_ITER
    calls = {
        # eps = 0: an attempt only stops early if no center moves at all.
        "kmeans_max_8_iterations_seed_0": kmeans((cv2.TERM_CRITERIA_MAX_ITER, 8, 0.0), 2, 0),
        "bilateral_d9": lambda: cv2.bilateralFilter(picture, 9, 10, 10),
        "median_5": lambda: cv2.medianBlur(picture, 5),
        "resize_linear_3ch": lambda: cv2.resize(picture, (3000, 3000), interpolation=cv2.INTER_LINEAR),
        "resize_linear_1ch": lambda: cv2.resize(picture[..., 0].copy(), (3000, 3000), interpolation=cv2.INTER_LINEAR),
        "resize_area": lambda: cv2.resize(picture, (1500, 1500), interpolation=cv2.INTER_AREA),
        "cvtColor_lab": lambda: cv2.cvtColor(picture, cv2.COLOR_BGR2Lab),
    }
    for seed in (0, 1, 42):
        calls[f"kmeans_upstream_criteria_seed_{seed}"] = kmeans((both, 50, 0.5), 2, seed)
    return {name: measure(call) for name, call in calls.items()}


def resize_cases(setting: str) -> dict:
    """Repeats every resize case of tests/fixtures/numerics/opencv and compares the stored result."""
    apply(setting)
    base = FIXTURES / "numerics" / "opencv"
    data = json.loads((base / "cases.json").read_text(encoding="utf-8"))
    inputs, outputs = np.load(base / "inputs.npz"), np.load(base / "outputs.npz")
    changed, checked = [], 0
    for index, case in enumerate(data["cases"]):
        if case["fn"] != "resize" or not isinstance(case["results"][0], dict):
            continue  # the remaining cases are expected cv2.error texts
        ref, size, interpolation = case["args"]
        if "tile" in ref:
            b = inputs[ref["tile"]]
            y, x = np.mgrid[0:ref["h"], 0:ref["w"]]
            bh, bw = b.shape[:2]
            src = np.ascontiguousarray(b[(y + x // bw * 13) % bh, (x + y // bh * 29) % bw])
        else:
            src = inputs[ref["a"]]
        result, want = cv2.resize(src, tuple(size), interpolation=interpolation), case["results"][0]
        checked += 1
        same = (hashlib.sha256(result.tobytes()).hexdigest() == want["sha"] if "sha" in want
                else result.tobytes() == outputs[want["a"]].tobytes())
        if not same:
            changed.append(index)
    listed = [int(v.split()[0]) for v in data["variants"]["not_parallel"]]
    return {"checked": checked, "changed": changed, "changed_count": len(changed),
            "same_set_as_numerics_not_parallel_list": changed == listed}


def preview(setting: str, seeded: bool) -> dict:
    """The preview of bench_raster's hifi_60mm case, with seeding and threads set independently."""
    import raster_capture
    from config import ModelingMode
    from core.pipeline.processing_ops import kmeans_quantizer

    def replacement() -> None:  # instead of deterministic(), which sets both together
        if seeded:
            random.seed(0)
            np.random.seed(0)
            cv2.setRNGSeed(0)

    raster_capture.deterministic = replacement
    raster_capture.Recorder.add_ctx = lambda self, label, ctx: kept.update(ctx) if label == "P03" else None
    kept: dict = {}
    apply(setting)
    os.chdir(FIXTURES)

    def call():
        kmeans_quantizer._kmeans_cache.clear()
        raster_capture.capture_preview(
            image_path=str(LOCAL / "common/photo_large.png"), lut_path="common/luts/rybw4.npy",
            target_width_mm=60.0, color_mode="4-Color (RYBW)", modeling_mode=ModelingMode.HIGH_FIDELITY,
            quantize_colors=48)
        return kept["quantized_image"], kept["matched_rgb"], kept["material_matrix"], kept["mask_solid"]
    call()  # warm up
    return measure(call)


GENERATE = {"hifi_60mm": ("high-fidelity", 60.0), "hifi_100mm": ("high-fidelity", 102.4),
            "hifi_200mm": ("high-fidelity", 200.0), "pixel_100mm": ("pixel", 100.0)}


def generate(setting: str, name: str) -> dict:
    """S01-S08 of a bench_raster case. S07 has its own Python thread pool, which setNumThreads
    does not control, so its worker count and CPU time per thread are recorded separately."""
    import raster_capture
    from config import ModelingMode
    from core.pipeline import s07_mesh_generation
    from core.pipeline.processing_ops import kmeans_quantizer

    mode, width = GENERATE[name]
    raster_capture.deterministic = lambda: None
    raster_capture.Recorder.add_ctx = lambda self, label, ctx: None
    raster_capture.Recorder.add = lambda self, label, values: None
    apply(setting)
    os.chdir(FIXTURES)
    original, s07 = s07_mesh_generation.run, []

    def timed(ctx):
        proc, own, wall = time.process_time(), time.thread_time(), time.perf_counter()
        ctx = original(ctx)
        s07.append({
            "wall_s": time.perf_counter() - wall, "process_cpu_s": time.process_time() - proc,
            "calling_thread_cpu_s": time.thread_time() - own,
            **{k: v for k, v in ctx["_hifi_timings"].items() if k.startswith("mesh_parallelism_")},
        })
        return ctx
    s07_mesh_generation.run = timed
    base = dict(lut_path="common/luts/rybw4.npy", color_mode="4-Color (RYBW)", spacer_thick=1.2,
                modeling_mode=ModelingMode(mode), quantize_colors=48, structure_mode="双面",
                add_loop=False, loop_width=4.0, loop_length=8.0, loop_hole=2.5, loop_pos=None)
    raster_capture.capture_generate(
        hooks=False, image_path="common/images/photo.png", target_width_mm=8.0, **base)  # warm up
    s07.clear()
    kmeans_quantizer._kmeans_cache.clear()
    wall, proc, own = time.perf_counter(), time.process_time(), time.thread_time()
    raster_capture.capture_generate(
        hooks=False, image_path=str(LOCAL / "common/photo_large.png"), target_width_mm=width, **base)
    return {"total": {"wall_s": time.perf_counter() - wall, "process_cpu_s": time.process_time() - proc,
                      "calling_thread_cpu_s": time.thread_time() - own}, "S07": s07}


def child(kind: str, setting: str, extra: str) -> None:
    result = {"ops": lambda: ops(setting), "resize": lambda: resize_cases(setting),
              "generate": lambda: generate(setting, extra),
              "preview": lambda: preview(setting, extra == "seeded")}[kind]()
    result = {"getNumThreads": cv2.getNumThreads(), "result": result}
    print("RESULT " + json.dumps(result))


def main() -> None:
    jobs = [("ops", s, "") for s in SETTINGS] + [("resize", s, "") for s in SETTINGS]
    jobs += [("preview", s, seed) for s in SETTINGS for seed in ("unseeded", "seeded")]
    jobs += [("generate", s, name) for s in ("default", "1") for name in GENERATE]
    report: dict = {"load_average_start": os.getloadavg(), "cpu_count": os.cpu_count(), "runs_per_call": RUNS}
    codes = {}
    for job in jobs:
        name = "|".join(filter(None, job))
        done = subprocess.run([sys.executable, __file__, *job], capture_output=True, text=True)
        codes[name] = done.returncode
        if done.returncode == 0:
            report[name] = json.loads(done.stdout.split("RESULT ", 1)[1])
        else:
            report[name] = {"stderr": done.stderr[-2000:]}
        print(name, "exit", done.returncode, file=sys.stderr, flush=True)
    report.update(exit_codes=codes, load_average_end=os.getloadavg())
    save_json(DATA / "cv_threads.json", report)
    print(DATA / "cv_threads.json")
    sys.exit(1 if any(codes.values()) else 0)


if __name__ == "__main__":
    child(*(sys.argv[1:] + [""])[:3]) if len(sys.argv) > 1 else main()
