"""Compares every step of the pipeline: our sources with the wheel's OpenCV, and with our own build.

build_vectorizer_opencv_check.sh makes both programs. The steps with the wheel's OpenCV only stand for the wheel's
steps if the final SVG is also the same as the wheel's with that thread count (gen_vectorizer_threads.py
made it). So this first checks every SVG against all confirmed results of the wheel with the same setting.
Our build uses one thread.

Usage: ORACLE_DATA=threads run.sh python check_vectorizer_stages.py
"""
from __future__ import annotations

import hashlib
import json
import os
import subprocess
import sys
from pathlib import Path

import numpy as np

from check_vectorizer_native import DEFAULTS
from gen_vectorizer_threads import OUT, THREADS, jobs
from oracle_common import DATA, ROOT

PROGRAMS = ROOT / "build/oracle/opencv-ops"
WHEEL = Path(sys.prefix) / "lib/python3.12/site-packages/neroued_vectorizer/.dylibs"


def run(program: str, job: dict, threads: str) -> tuple[list[str], str]:
    image = np.load(job["input"])
    assert image.dtype == np.uint8
    pixels, svg = DATA / "stages.raw", DATA / "stages.svg"
    image.tofile(pixels)
    channels = 1 if image.ndim == 2 else image.shape[2]
    params = [repr(float({**DEFAULTS, **job["params"]}[key])) for key in DEFAULTS]
    env = {**os.environ, **({"DYLD_LIBRARY_PATH": str(WHEEL)} if program == "stages-wheel" else {})}
    p = subprocess.run([str(PROGRAMS / program), str(pixels), str(image.shape[1]), str(image.shape[0]), str(channels),
                        threads, str(svg), *params], capture_output=True, text=True, env=env)
    assert p.returncode == 0, (job["name"], p.returncode, p.stderr[-500:])
    lines = p.stdout.splitlines()
    # Our native OpenCV uses GCD, which always reports the number of CPUs. With setNumThreads(1),
    # parallel_for_impl (parallel.cpp) still runs the whole range at once, without GCD.
    assert program == "stages-ours" or threads == "default" or lines[0] == f"threads={threads}", lines[0]
    return lines[1:], hashlib.sha256(svg.read_bytes()).hexdigest()


def first_difference(a: list[str], b: list[str]) -> str:
    changed = [x for x, y in zip(a, b) if x != y] + (["number of lines"] if len(a) != len(b) else [])
    names = list(dict.fromkeys(" ".join(x.split()[:2]) for x in changed))
    return ", ".join(names) or "none"


def main() -> None:
    wheel: dict[tuple, set[str]] = {}
    for line in (OUT / "runs.jsonl").read_text(encoding="utf-8").splitlines():
        r = json.loads(line)
        if r["confirmed"] and "svg_sha256" in r["result"]:
            wheel.setdefault((r["group"], r["name"], r["threads"]), set()).add(r["result"]["svg_sha256"])
    out = DATA / "results" / "stages.jsonl"
    out.unlink(missing_ok=True)  # made by this script
    for job in jobs("core") + jobs("large"):
        record = {"group": job["group"], "name": job["name"], "steps": {}}
        for threads in THREADS:
            # Repeated, because TBB can split the work differently each time.
            for i in range(1 if threads == 1 else 3):
                lines, svg = run("stages-wheel", job, "default" if threads is None else str(threads))
                known = wheel.get((job["group"], job["name"], threads))
                record["steps"][f"{threads or 'default'}-{i}"] = {
                    "svg": svg, "same_as_wheel_svg": None if known is None else known == {svg}, "lines": lines}
        lines, svg = run("stages-ours", job, "1")
        record["steps"]["ours-1"] = {"svg": svg, "lines": lines}
        one = record["steps"]["1-0"]
        record["ours_svg_same_as_one_thread"] = svg == one["svg"]
        record["differences_from_one_thread"] = {
            k: first_difference(one["lines"], v["lines"]) for k, v in record["steps"].items() if k != "1-0"}
        with out.open("a", encoding="utf-8") as f:
            f.write(json.dumps(record) + "\n")
        valid = {k: v["same_as_wheel_svg"] for k, v in record["steps"].items() if k != "ours-1"}
        print("STAGES", job["name"], "svg:", sorted({str(v) for v in valid.values()}), "different steps:",
              {k: v for k, v in record["differences_from_one_thread"].items() if v != "none"}, flush=True)


if __name__ == "__main__":
    main()
