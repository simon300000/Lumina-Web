"""Large vectorizer cases.

The images go to tests/local-data/vectorizer-large (not in Git). Their hashes, the parameters and the
wheel's results go to tests/fixtures/vectorizer-large/cases.json, so that vectorizer_large.test.ts
notices missing or different data.

* ``earlier``: every case that was removed from, or made smaller in, gen_vectorizer.py to keep the
  committed data small: the sizes and parameters of cb4de66e, d11e44f1, 3bb754d7 and the versions
  between them.
* ``bench``: images for time measurements. 1400x1400 with 256 colors is the slowest known case for its
  size (k-means on every pixel).
* ``complex``: noise, checkerboards and many holes, for the memory that depends on the contours.

Usage:
  run.sh python gen_vectorizer_large.py
      Writes everything. The wheel runs in a new process for each case, like the macOS desktop worker.
  run.sh python gen_vectorizer_large.py --measure=<case> --threads=<number or default> --mode=<mode>
      One run in a new process. Prints one line: MEASURE {json}. tools/bench/vectorizer.mjs uses it to
      run the wheel and the Web version in turns. Setting a thread count does not prove that it
      works, and a busy computer can hide parallel work in the total times, so there are three modes:
      time   wall_s; cpu_s of the whole process; and other_cpu_s, which is cpu_s minus the CPU time of
             the calling thread. other_cpu_s is clearly above 0 when other threads did work. Nothing
             else runs during this time. Compare it with the default thread count.
      count  the highest number of native threads, sampled every 2 ms. The sampler uses CPU time, so
             its times do not count. Threads that live for less than 2 ms can be missed.
      debug  the times of the wheel's own log lines.
"""
from __future__ import annotations

import hashlib
import json
import re
import subprocess
import sys
import time
from pathlib import Path


def native_threads() -> int:
    """The number of threads of this process, from Mach task_threads()."""
    import ctypes

    libc = ctypes.CDLL(None)
    task = ctypes.c_uint.in_dll(libc, "mach_task_self_")
    threads, count = ctypes.c_void_p(), ctypes.c_uint()
    assert libc.task_threads(task, ctypes.byref(threads), ctypes.byref(count)) == 0
    ports = ctypes.cast(threads, ctypes.POINTER(ctypes.c_uint))
    for i in range(count.value):
        libc.mach_port_deallocate(task, ports[i])
    libc.vm_deallocate(task, threads, ctypes.c_size_t(count.value * ctypes.sizeof(ctypes.c_uint)))
    return count.value


def worker() -> None:
    import os
    import resource
    import threading
    import numpy as np
    import neroued_vectorizer as nv
    from gen_vectorizer import set_threads

    job = json.loads(sys.stdin.read())
    reported = set_threads(job["threads"])
    if job["mode"] == "debug":
        nv.set_log_level("debug")
    image = np.load(job["image"])
    config = nv.VectorizerConfig()
    for key, value in job["params"].items():
        assert hasattr(config, key), key
        setattr(config, key, value)

    out = {"mode": job["mode"], "threads_setting": job["threads"], "threads_reported": reported,
           "load": [round(v, 2) for v in os.getloadavg()]}
    if job["mode"] == "count":
        done, highest = threading.Event(), [0]

        def sample() -> None:
            while not done.wait(0.002):
                highest[0] = max(highest[0], native_threads())

        sampler = threading.Thread(target=sample)
        sampler.start()
        out["os_threads_before"] = native_threads()  # includes the sampler
        r = nv.vectorize(image, config)  # releases the GIL
        highest[0] = max(highest[0], native_threads())
        done.set()
        sampler.join()
        out["os_threads_highest"] = highest[0]
    else:
        rss = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss  # bytes on macOS
        process, thread, wall = time.process_time(), time.thread_time(), time.perf_counter()
        r = nv.vectorize(image, config)
        wall = time.perf_counter() - wall
        thread, process = time.thread_time() - thread, time.process_time() - process
        out.update(wall_s=round(wall, 4), cpu_s=round(process, 4), other_cpu_s=round(process - thread, 4),
                   # The peak since the process started, minus the peak before the call.
                   peak_rss_increase_mib=round((resource.getrusage(resource.RUSAGE_SELF).ru_maxrss - rss) / 2**20, 1))
    out["expected"] = {
        "width": r.width, "height": r.height, "num_shapes": r.num_shapes,
        "num_colors": r.resolved_num_colors,
        "palette": ["#%02x%02x%02x" % tuple(c.to_rgb255()) for c in r.palette],
    }
    out["svg_sha256"] = hashlib.sha256(r.svg_content.encode()).hexdigest()
    out["svg_bytes"] = len(r.svg_content.encode())
    Path(job["out"]).write_text(json.dumps(out), encoding="utf-8")


if __name__ == "__main__" and "--worker" in sys.argv:
    worker()
    raise SystemExit

import numpy as np

import gen_vectorizer as base
from oracle_common import DATA, FIXTURES, LOCAL, sha256_file

OUT = LOCAL / "vectorizer-large"
CASES = FIXTURES / "vectorizer-large" / "cases.json"


def plain(w: int, h: int, channels: int = 3) -> np.ndarray:
    """Smooth flat areas with few contours."""
    y, x = np.mgrid[0:h, 0:w]
    u, v = x / w, y / h
    area = np.trunc((np.sin(u * 9) + np.cos(v * 7) + np.sin((u + v) * 5)) * 2 + 6).astype(np.int64)
    out = np.full((h, w, channels), 255, np.uint8)
    for c in range(3):
        out[..., c] = (area * (37 + c * 29) + 20 * c) & 255
    if channels == 4:
        out[..., 3] = np.where(np.hypot(u - 0.5, v - 0.5) < 0.49, 255, 0)
    return out


def checkerboard(size: int, cell: int, colors: int = 3) -> np.ndarray:
    palette = np.array([(20, 20, 230), (240, 240, 240), (200, 60, 20), (30, 180, 40)], np.uint8)
    y, x = np.mgrid[0:size, 0:size] // cell
    return palette[(x + y * (colors - 1)) % colors]


def holes(size: int, period: int = 8, radius: float = 2.4) -> np.ndarray:
    """One large shape with a small hole, in one of two colors, in every period."""
    y, x = np.mgrid[0:size, 0:size]
    inside = np.hypot(x % period - period / 2 + 0.5, y % period - period / 2 + 0.5) < radius
    out = np.full((size, size, 3), (60, 140, 220), np.uint8)
    other = (x // period + y // period) % 2 == 1
    out[inside & other], out[inside & ~other] = (30, 30, 30), (245, 245, 245)
    return out


KEEP_ALL = {"smoothing_spatial": 0.0, "min_region_area": 0, "max_merge_color_dist": 0.0,
            "max_working_pixels": 100000000}
PIXEL_KMEANS = {"num_colors": 24, "slic_region_size": 100, "smoothing_spatial": 0.0}
KEEP_SMALL = {"num_colors": 6, "min_region_area": 0, "max_merge_color_dist": 0.0, "smoothing_spatial": 0.0}

# Image name -> function. Images are made when they are needed.
IMAGES = {
    "gradient-320": lambda: base.gradient(320, 240),
    "voronoi-420": lambda: base.voronoi(420, 320, 90),
    "voronoi-300": base.voronoi,
    "noise-200-cell1": lambda: base.noise(200, 150, 1),
    "noise-144-cell1": lambda: base.noise(144, 132, 1),
    "noise-144-cell2": lambda: base.noise(72, 66, 2),
    "noise-144-cell4": base.noise,
    "line_art": base.line_art,
    "speckles": base.speckles,
    "large-60": lambda: base.voronoi(2300, 1500, 60, 7),
    "plain-1000": lambda: plain(1000, 750),
    "plain-1400": lambda: plain(1400, 1400),
    "plain-2000": lambda: plain(2000, 1500),
    "plain-3000": lambda: plain(3000, 2000, 4),
    "plain-6000": lambda: plain(6000, 4000, 4),
}
for size in (512, 1024, 2048):
    IMAGES[f"noise-{size}"] = lambda size=size: base.noise(size, size, 1)
    IMAGES[f"checker1-{size}"] = lambda size=size: checkerboard(size, 1)
    IMAGES[f"checker2-{size}"] = lambda size=size: checkerboard(size, 2)
    IMAGES[f"holes-{size}"] = lambda size=size: holes(size)


def cases() -> list[dict]:
    out: list[dict] = []

    def add(group: str, name: str, image: str, **params) -> None:
        out.append({"group": group, "name": name, "image": image, "params": params})

    for image in ("gradient-320", "voronoi-420", "large-60"):
        add("earlier", image, image)
    for colors in (1, 3, 8, 24):
        add("earlier", f"voronoi-420-num_colors={colors}", "voronoi-420", num_colors=colors)
    add("earlier", "voronoi-300-num_colors=24", "voronoi-300", num_colors=24)
    for image in ("voronoi-420", "voronoi-300"):
        add("earlier", f"{image}-max_working_pixels=100000", image, max_working_pixels=100000)
    add("earlier", "line_art-8-colors", "line_art", num_colors=8)
    add("earlier", "large-60-full-size", "large-60", max_working_pixels=100000000)
    for image in ("noise-200-cell1", "noise-144-cell1", "noise-144-cell2", "noise-144-cell4"):
        add("earlier", image, image)
        add("earlier", f"{image}-pixel-kmeans", image, **PIXEL_KMEANS)
        add("earlier", f"{image}-keep-small", image, **KEEP_SMALL)
    # Before max_merge_color_dist=2000 was added to these
    for key in sorted(base.SPECKLE_FIELDS):
        for value in base.LIMITS[key]:
            params = {"num_colors": 8, "smoothing_spatial": 0.0, "min_region_area": 4, key: value}
            add("earlier", f"speckles-{key}={value}", "speckles", **params)

    add("bench", "plain-1400-256-pixel-kmeans", "plain-1400",
        num_colors=256, slic_region_size=100, smoothing_spatial=0.0)
    add("bench", "plain-1000-default", "plain-1000")
    add("bench", "plain-2000-default", "plain-2000")
    add("bench", "large-60-default", "large-60")
    add("bench", "noise-200-default", "noise-200-cell1")
    add("bench", "plain-3000-256", "plain-3000", num_colors=256, max_working_pixels=100000000)
    add("bench", "plain-6000-256", "plain-6000", num_colors=256, max_working_pixels=100000000)

    for size in (512, 1024, 2048):
        add("complex", f"noise-{size}", f"noise-{size}", num_colors=6, **KEEP_ALL)
        add("complex", f"checker1-{size}", f"checker1-{size}", num_colors=3, **KEEP_ALL)
        add("complex", f"checker2-{size}", f"checker2-{size}", num_colors=3, **KEEP_ALL)
        add("complex", f"holes-{size}", f"holes-{size}", num_colors=3, **KEEP_ALL)
    return out


def stages(log: str) -> list[dict]:
    """The time of each log line, in seconds after the first one, without lines for each label or mask."""
    out: list[dict] = []
    first = None
    for h, m, s, text in re.findall(r"\[[\d-]+ (\d+):(\d+):([\d.]+)\] \[\w+\] (.*)", log):
        now = int(h) * 3600 + int(m) * 60 + float(s)
        first = now if first is None else first
        if text.startswith(("TraceMask", "AssembleContoursFromGraph label", "MergeSmall", "RefineLabelsBoundary")):
            continue
        out.append({"t": round((now - first) % 86400, 3), "text": text[:110]})
    return out


def image_path(name: str) -> Path:
    path = OUT / f"{name}.npy"
    if not path.exists():
        OUT.mkdir(parents=True, exist_ok=True)
        np.save(path, IMAGES[name]())
    return path


def run(case: dict, threads: int | None = None, mode: str = "time") -> dict:
    """One run in a new process."""
    out = DATA / "large-result.json"
    out.unlink(missing_ok=True)
    done = subprocess.run(
        [sys.executable, __file__, "--worker"], check=True, capture_output=True, text=True,
        input=json.dumps({"image": str(image_path(case["image"])), "params": case["params"],
                          "out": str(out), "threads": threads, "mode": mode}),
    )
    result = json.loads(out.read_text(encoding="utf-8"))
    if mode == "debug":
        result["stages"] = stages(done.stdout)
    return result


def main() -> None:
    options = dict(a[2:].split("=", 1) for a in sys.argv[1:] if a.startswith("--"))
    if "measure" in options:
        case = next(c for c in cases() if c["name"] == options["measure"])
        threads = None if options["threads"] == "default" else int(options["threads"])
        print("MEASURE", json.dumps({"name": case["name"], **run(case, threads, options["mode"])}))
        return

    out = []
    for case in cases():
        result = run(case)
        out.append({**case, "image_sha256": sha256_file(image_path(case["image"])),
                    "expected": result["expected"], "svg_bytes": result["svg_bytes"],
                    "svg_sha256": result["svg_sha256"],
                    "upstream_peak_rss_increase_mib": result["peak_rss_increase_mib"]})
        print(case["name"], result["expected"]["num_shapes"], result["svg_bytes"], result["wall_s"],
              result["peak_rss_increase_mib"], flush=True)
    CASES.parent.mkdir(parents=True, exist_ok=True)
    CASES.write_text("[\n" + ",\n".join(json.dumps(c) for c in out) + "\n]\n", encoding="utf-8")


if __name__ == "__main__":
    main()
