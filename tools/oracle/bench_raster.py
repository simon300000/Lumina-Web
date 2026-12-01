# SPDX-License-Identifier: AGPL-3.0-only
"""Measures upstream's raster pipeline on this machine (basis of the budgets in tolerances.json).

Each case runs in a fresh process, RUNS times; the fastest run of each step is kept because
other work on the machine can only slow a run down. Prints JSON.

"1" and "default" only set OpenCV's threads. S07 uses 1 worker in both: without the server's
demand data, upstream assumes 4 tasks. See probe_cv_threads.py.
"""
from __future__ import annotations

import json
import os
import resource
import subprocess
import sys
import time

from oracle_common import DATA, FIXTURES, LOCAL

RUNS = 3
CASES = {
    "hifi_60mm_600x450": ("high-fidelity", 60.0),
    "hifi_100mm_1024x768": ("high-fidelity", 102.4),
    "hifi_200mm_2000x1500": ("high-fidelity", 200.0),
    "pixel_100mm_238x178": ("pixel", 100.0),
}


def child(name: str, threads: str) -> None:
    from config import ModelingMode
    import raster_capture

    mode, width = CASES[name]
    # Warm up: imports, the numba cache and lazy library initialisation are not part of the budget.
    os.chdir(FIXTURES)
    shared = dict(lut_path="common/luts/rybw4.npy", color_mode="4-Color (RYBW)",
                  modeling_mode=ModelingMode(mode), quantize_colors=48)
    base = dict(spacer_thick=1.2, structure_mode="双面", add_loop=False, loop_width=4.0,
                loop_length=8.0, loop_hole=2.5, loop_pos=None)
    # Timing only: do not copy or hash arrays between the steps.
    raster_capture.Recorder.add_ctx = lambda self, label, ctx: None
    raster_capture.Recorder.add = lambda self, label, values: None
    if threads == "default":
        raster_capture.deterministic = lambda: None
    # Same modelling mode as the case, because each mode has its own mesher.
    warm = dict(shared, image_path="common/images/photo.png", target_width_mm=8.0)
    raster_capture.capture_preview(**warm)
    raster_capture.capture_generate(**warm, **base)

    rss_before = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    case = dict(shared, image_path=str(LOCAL / "common/photo_large.png"), target_width_mm=width)
    result: dict = {}  # getNumThreads() stays at 18 even when setNumThreads(1) makes OpenCV serial
    for label, run, extra in (("preview", raster_capture.capture_preview, {}),
                              ("generate", raster_capture.capture_generate, base)):
        # A separate generate does not reuse the preview's K-Means cache.
        from core.pipeline.processing_ops import kmeans_quantizer
        for cache in [v for k, v in vars(kmeans_quantizer).items() if k.lower().endswith("cache") and hasattr(v, "clear")]:
            cache.clear()
        wall, cpu = time.perf_counter(), time.process_time()
        _, _, steps = run(hooks=False, **case, **extra)
        result[label] = {
            "wall_s": time.perf_counter() - wall, "cpu_s": time.process_time() - cpu,
            "steps_s": steps,
        }
        result[f"peak_rss_after_{label}_mib"] = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 2**20
    result["baseline_rss_mib"] = rss_before / 2**20
    print("RESULT " + json.dumps(result))


def main() -> None:
    report = {}
    for threads in ("1", "default"):
        for name in CASES:
            runs = []
            for _ in range(RUNS):
                out = subprocess.run([sys.executable, __file__, name, threads], check=True,
                                     capture_output=True, text=True).stdout
                runs.append(json.loads(out.split("RESULT ", 1)[1]))
            best = runs[0]
            for part in ("preview", "generate"):
                best[part] = {
                    "wall_s": min(r[part]["wall_s"] for r in runs),
                    "cpu_s": min(r[part]["cpu_s"] for r in runs),
                    "steps_s": {k: round(min(r[part]["steps_s"][k] for r in runs), 4) for k in best[part]["steps_s"]},
                }
            report[f"{name}|opencv_threads={threads}"] = best
            print(name, threads, file=sys.stderr, flush=True)
    print(json.dumps({"load_average": os.getloadavg(), "results": report}, indent=1))


if __name__ == "__main__":
    child(sys.argv[1], sys.argv[2]) if len(sys.argv) > 1 else main()
