"""How the thread count changes the wheel's results. This does not change the existing references.

The references in tests/fixtures/vectorizer, vectorizer-files and vectorizer-large never set a thread count, so
the wheel used its default, and nothing recorded how many threads really ran. api.json does not run the
wheel. This script runs the cases in CORE, FILES and LARGE below with the default, 1, 2, 8 and 18
OpenCV threads, each time in a new process. Nothing follows from this for other cases. Every run
records the reported setting, and the native threads of its own process (never of others).

* 3 runs in "time" mode: other_cpu_s is the CPU time of all threads except the calling one. If it is
  clearly above 0, other threads did work. Also the native threads directly before and after. Threads
  that ended before the second count are missed.
* 1 run in "count" mode: the highest number of native threads, sampled every 2 ms. The sampler is one of them.
  Threads that live for less than 2 ms can be missed.
The thread count is set in the wheel's own OpenCV (gen_vectorizer.wheel_opencv). The reported count is
only a setting, and the same SVG does not prove which threads worked. confirmed() decides for each run
whether the setting had an effect. Runs that are not confirmed are kept, but they are no evidence for
their thread count.

Every result is one line in DATA/results/runs.jsonl (below build/), and every different SVG is kept in
DATA/results/svg/<sha256>.svg. If it is stopped, the next start continues with the missing runs.

The times are no performance results: other programs use this computer too.

Usage: ORACLE_DATA=threads run.sh python gen_vectorizer_threads.py
"""
from __future__ import annotations

import gzip
import hashlib
import json
import os
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path


def worker() -> None:
    import shutil
    import numpy as np
    import neroued_vectorizer as nv
    from gen_vectorizer import set_threads
    from gen_vectorizer_large import native_threads

    job = json.loads(sys.stdin.read())
    out = {"threads_reported": set_threads(job["threads"]), "load": round(os.getloadavg()[0], 2)}
    if job["group"] == "files":
        import config as app_config
        from api.workers.vectorizer_workers import worker_vectorize

        folder = Path(app_config.TEMP_DIR)
        folder.mkdir(parents=True, exist_ok=True)
        upload = str(folder / f"upload-{os.getpid()}{Path(job['input']).suffix}")
        shutil.copyfile(job["input"], upload)

        def convert() -> dict:
            try:
                result = worker_vectorize(upload, job["params"])
            except Exception as exc:  # noqa: BLE001 - an expected result of some files
                return {"error": type(exc).__name__, "message": str(exc)}
            svg = Path(result.pop("svg_path")).read_text(encoding="utf-8")
            return {"svg": svg, **{k: result[k] for k in ("width", "height", "num_shapes", "num_colors", "palette")}}
    else:
        image = np.load(job["input"])
        config = nv.VectorizerConfig()
        for key, value in job["params"].items():
            assert hasattr(config, key), key
            setattr(config, key, value)

        def convert() -> dict:
            r = nv.vectorize(image, config)
            return {"svg": r.svg_content, "width": r.width, "height": r.height, "num_shapes": r.num_shapes,
                    "num_colors": r.resolved_num_colors,
                    "palette": ["#%02x%02x%02x" % tuple(c.to_rgb255()) for c in r.palette]}

    if job["mode"] == "count":
        done, highest = threading.Event(), [0]

        def sample() -> None:
            while not done.wait(0.002):
                highest[0] = max(highest[0], native_threads())

        sampler = threading.Thread(target=sample)
        sampler.start()
        out["os_threads_before"] = native_threads()
        result = convert()
        highest[0] = max(highest[0], native_threads())
        done.set()
        sampler.join()
        out["os_threads_highest"] = highest[0]
    else:
        out["os_threads_before"] = native_threads()
        process, own = time.process_time(), time.thread_time()
        result = convert()
        own, process = time.thread_time() - own, time.process_time() - process
        out["os_threads_after"] = native_threads()
        out.update(cpu_s=round(process, 4), other_cpu_s=round(process - own, 4))
    assert not any(name.split(".")[0] == "neroued_3mf" for name in sys.modules)
    Path(job["out"]).write_text(json.dumps({**out, "result": result}), encoding="utf-8")


if __name__ == "__main__" and "--worker" in sys.argv:
    worker()
    raise SystemExit

import numpy as np

import gen_vectorizer as base
import gen_vectorizer_large as large
from oracle_common import DATA, FIXTURES

OUT = DATA / "results"
THREADS = (None, 1, 2, 8, 18)
# Every core image with its default parameters, and the parameters that use other code or other image sizes.
CORE_EXTRA = {
    "alpha-num_colors=2", "alpha-num_colors=256", "alpha-smoothing_spatial=0.0", "alpha-smoothing_spatial=50.0",
    "alpha-slic_region_size=5", "alpha-slic_region_size=100", "alpha-edge_sensitivity=0.0",
    "alpha-edge_sensitivity=1.0", "alpha-refine_passes=0", "alpha-enable_antialias_detect=True",
    "speckles-enable_coverage_fix=False", "voronoi-num_colors=3", "voronoi-num_colors=8",
    "logo-pixel-kmeans", "large-full-size", "large-max_working_pixels=100000",
}
LARGE = {
    "checker1-512", "holes-512", "noise-512", "checker2-512", "checker1-1024", "holes-1024", "checker2-1024",
    "plain-1000-default", "plain-2000-default", "large-60-default", "noise-200-default", "plain-1400-256-pixel-kmeans",
}


def confirmed(line: dict) -> bool:
    """Whether the recorded numbers of this run prove that the thread setting had an effect."""
    wanted = line["threads"]
    if wanted is not None and line["threads_reported"] != wanted:
        return False
    new = line.get("os_threads_after", line.get("os_threads_highest", 0)) - line["os_threads_before"]
    cpu = line.get("other_cpu_s")
    if wanted == 1:
        return new <= 0 and (cpu is None or cpu < 0.002)
    limit = line["threads_reported"] - 1  # the calling thread works too
    return 1 <= new <= limit and (cpu is None or cpu > 0.005)


def jobs(group: str) -> list[dict]:
    """Every case with its input and the SVG hash of the existing reference (or the recorded error)."""
    sha = lambda text: hashlib.sha256(text.encode()).hexdigest()
    if group == "core":
        saved = json.loads(gzip.decompress((FIXTURES / "vectorizer" / "cases.json.gz").read_bytes()))
        pictures = np.load(FIXTURES / "vectorizer" / "images.npz")
        (DATA / "core").mkdir(exist_ok=True)
        for name in pictures.files:
            np.save(DATA / "core" / f"{name}.npy", pictures[name])
        return [{"group": group, "name": c["name"], "input": str(DATA / "core" / f"{c['image']}.npy"),
                 "params": c["params"], "reference": sha(saved["svgs"][c["expected"]["svg"]])} for c in saved["cases"]
                if c["name"] == c["image"] or c["name"] in CORE_EXTRA]
    if group == "files":
        folder = FIXTURES / "vectorizer-files"
        saved = json.loads(gzip.decompress((folder / "expected.json.gz").read_bytes()))
        return [{"group": group, "name": name, "input": str(folder / "files" / name),
                 "params": {"num_colors": 5, "svg_enable_stroke": False},
                 "reference": sha(e["svg"]) if "svg" in e else f"{e['error']}: {e['message']}"} for name, e in saved.items()]
    saved = {c["name"]: c for c in json.loads(large.CASES.read_text(encoding="utf-8"))}
    return [{"group": group, "name": c["name"], "input": str(large.image_path(c["image"])), "params": c["params"],
             "reference": saved[c["name"]]["svg_sha256"]} for c in large.cases() if c["name"] in LARGE]


def main() -> None:
    (OUT / "svg").mkdir(parents=True, exist_ok=True)
    log = OUT / "runs.jsonl"
    key = lambda r: (r["group"], r["name"], r["threads"], r["mode"], r["run"])
    done = {key(json.loads(line)) for line in log.read_text(encoding="utf-8").splitlines()} if log.exists() else set()
    lock = threading.Lock()

    def run(job: dict) -> None:
        if key(job) in done:
            return
        out = DATA / f"result-{threading.get_ident()}.json"
        out.unlink(missing_ok=True)
        p = subprocess.run([sys.executable, __file__, "--worker"], capture_output=True, text=True,
                           input=json.dumps({**job, "out": str(out)}))
        if p.returncode:
            raise RuntimeError(f"{key(job)}: exit {p.returncode}\n{p.stderr[-1500:]}")
        record = json.loads(out.read_text(encoding="utf-8"))
        result = record["result"]
        if "svg" in result:
            data = result.pop("svg").encode()
            result["svg_sha256"], result["svg_bytes"] = hashlib.sha256(data).hexdigest(), len(data)
            actual = result["svg_sha256"]
        else:
            data, actual = None, f"{result['error']}: {result['message']}"
        line = {**{k: job[k] for k in ("group", "name", "threads", "mode", "run", "params", "reference")},
                **record, "same_as_reference": actual == job["reference"]}
        line["confirmed"] = confirmed(line)
        with lock:
            if data is not None:
                path = OUT / "svg" / f"{result['svg_sha256']}.svg"
                if not path.exists():
                    path.write_bytes(data)
            with log.open("a", encoding="utf-8") as f:
                f.write(json.dumps(line) + "\n")

    for group in ("core", "files", "large"):
        work = [{**job, "threads": t, "mode": mode, "run": i} for job in jobs(group) for t in THREADS
                for mode, runs in (("time", 3), ("count", 1)) for i in range(runs)]
        with ThreadPoolExecutor(3) as pool:
            for _ in pool.map(run, work):
                pass
        print("DONE", group, len(work), "runs", flush=True)


if __name__ == "__main__":
    main()
