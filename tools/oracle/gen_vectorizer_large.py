"""Large vectorizer cases for tests/local-data/vectorizer-large (not in Git).

* ``earlier``: every case that was removed from, or made smaller in, gen_vectorizer.py to keep the
  committed data small: the sizes and parameters of cb4de66e, d11e44f1, 3bb754d7 and the versions
  between them.
* ``bench``: smooth images for the time budget in tests/fixtures/tolerances.json. 1400x1400 with 256
  colors is the slowest known case (k-means on every pixel).
* ``complex``: noise, checkerboards and many holes, for the memory that depends on the contours.

The wheel runs in a new process every time, like the macOS desktop worker. ``bench`` cases run
3 times each with the default, 18 and 1 OpenCV threads, and the fastest is kept. A setting is not
proof: cpu_s counts every thread of the process, and os_threads_* are the native threads before the
call and their highest number during it. ``one_thread_confirmed`` is only true if the wheel started no
threads and cpu_s is not above wall_s. ``stages`` has the times of the wheel's own log lines, from
one more run with debug logging. Times measured while the computer is busy are only a first result.

Usage: run.sh python gen_vectorizer_large.py [earlier|bench|complex]... [--case=<name>]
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
    import resource
    import threading
    import numpy as np
    import neroued_vectorizer as nv

    from gen_vectorizer import set_threads

    job = json.loads(sys.stdin.read())
    threads = set_threads(job["threads"])
    if job["debug"]:
        nv.set_log_level("debug")
    image = np.load(job["image"])
    config = nv.VectorizerConfig()
    for key, value in job["params"].items():
        assert hasattr(config, key), key
        setattr(config, key, value)
    usage = lambda: resource.getrusage(resource.RUSAGE_SELF)
    # The wheel releases the GIL while it works. The sampling thread itself is counted in both numbers.
    done, highest = threading.Event(), [0]

    def sample() -> None:
        while not done.wait(0.02):
            highest[0] = max(highest[0], native_threads())

    sampler = threading.Thread(target=sample)
    sampler.start()
    threads_before = native_threads()
    before, wall = usage(), time.perf_counter()
    r = nv.vectorize(image, config)
    wall, after = time.perf_counter() - wall, usage()
    highest[0] = max(highest[0], native_threads())
    done.set()
    sampler.join()
    Path(job["out"] + ".svg").write_text(r.svg_content, encoding="utf-8")
    Path(job["out"] + ".json").write_text(json.dumps({
        "width": r.width, "height": r.height, "num_shapes": r.num_shapes,
        "num_colors": r.resolved_num_colors,
        "palette": ["#%02x%02x%02x" % tuple(c.to_rgb255()) for c in r.palette],
        "threads": threads, "wall_s": wall,
        "os_threads_before": threads_before, "os_threads_highest": highest[0],
        "cpu_s": after.ru_utime + after.ru_stime - before.ru_utime - before.ru_stime,
        # Bytes on macOS. The peak since the process started, minus the peak before the call.
        "peak_rss_increase": after.ru_maxrss - before.ru_maxrss,
    }), encoding="utf-8")


if "--worker" in sys.argv:
    worker()
    raise SystemExit

import numpy as np

import gen_vectorizer as base
from oracle_common import DATA, LOCAL

OUT = LOCAL / "vectorizer-large"
RESULT_FIELDS = ("width", "height", "num_shapes", "num_colors", "palette")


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
    """The time of each log line, in seconds after the first one. Lines for each label or mask are left out."""
    out: list[dict] = []
    first = None
    for h, m, s, text in re.findall(r"\[[\d-]+ (\d+):(\d+):([\d.]+)\] \[\w+\] (.*)", log):
        now = int(h) * 3600 + int(m) * 60 + float(s)
        first = now if first is None else first
        if text.startswith(("TraceMask", "AssembleContoursFromGraph label", "MergeSmall", "RefineLabelsBoundary")):
            continue
        out.append({"t": round((now - first) % 86400, 3), "text": text[:110]})
    return out


def run(image: Path, params: dict, threads: int | None, debug: bool = False) -> tuple[dict, str, str]:
    """One run in a new process: result, SVG and log."""
    out = DATA / "large-result"
    done = subprocess.run(
        [sys.executable, __file__, "--worker"], check=True, capture_output=True, text=True,
        input=json.dumps({"image": str(image), "params": params, "out": str(out), "threads": threads,
                          "debug": debug}),
    )
    result = json.loads(Path(f"{out}.json").read_text(encoding="utf-8"))
    return result, Path(f"{out}.svg").read_text(encoding="utf-8"), done.stdout


def main() -> None:
    groups = [a for a in sys.argv[1:] if not a.startswith("--")] or ["earlier", "bench", "complex"]
    only = next((a.split("=", 1)[1] for a in sys.argv[1:] if a.startswith("--case=")), None)
    OUT.mkdir(parents=True, exist_ok=True)
    for case in cases():
        if case["group"] not in groups or (only and case["name"] != only):
            continue
        image = OUT / f"{case['image']}.npy"
        if not image.exists():
            np.save(image, IMAGES[case["image"]]())
        timing = {}
        svgs = set()
        for label, threads in (("one_thread", 1), ("18_threads", 18), ("default_threads", None)):
            if case["group"] == "bench":
                runs = [run(image, case["params"], threads) for _ in range(3)]
            elif threads is None:
                runs = [run(image, case["params"], None)]
            else:
                continue
            svgs |= {svg for _, svg, _ in runs}
            result, svg, _ = min(runs, key=lambda r: r[0]["wall_s"])
            if case["group"] == "bench":
                log = run(image, case["params"], threads, debug=True)[2]
            timing[label] = {
                "threads_setting": threads, "threads_reported": result["threads"],
                "os_threads_before": result["os_threads_before"],
                "os_threads_highest": max(r["os_threads_highest"] for r, _, _ in runs), "wall_s": round(result["wall_s"], 3), "cpu_s": round(result["cpu_s"], 3),
                "all_wall_s": [round(r["wall_s"], 3) for r, _, _ in runs],
                "peak_rss_increase_mib": round(max(r["peak_rss_increase"] for r, _, _ in runs) / 2**20),
                **({"stages": stages(log)} if case["group"] == "bench" else {}),
            }
            if threads == 1:
                timing[label]["one_thread_confirmed"] = all(
                    r["os_threads_highest"] == r["os_threads_before"] and r["cpu_s"] <= r["wall_s"] * 1.03
                    for r, _, _ in runs)
        assert len(svgs) == 1, f"{case['name']}: the wheel's results differ"
        (OUT / f"{case['name']}.svg").write_text(svg, encoding="utf-8")
        (OUT / f"{case['name']}.json").write_text(json.dumps({
            **case, "expected": {k: result[k] for k in RESULT_FIELDS},
            "svg_sha256": hashlib.sha256(svg.encode()).hexdigest(), "upstream": timing,
        }, indent=1), encoding="utf-8")
        print(case["name"], result["num_shapes"], len(svg),
              {k: (v["wall_s"], v["cpu_s"], f'{v["os_threads_before"]}->{v["os_threads_highest"]}',
                   v["peak_rss_increase_mib"], v.get("one_thread_confirmed")) for k, v in timing.items()}, flush=True)


if __name__ == "__main__":
    main()
