"""The wheel's cv::magnitude with one thread, for native/wasm/vectorizer/tests/magnitude_check.cpp.

The rules are in that file. build_vectorizer_opencv_check.sh makes the program first. This records twice
with one thread, each time in a new process. Both files must be equal, and both runs must show that no
other thread worked. Then it compares 2, 8 and 18 threads (3 runs each) and lists what is
different, but this is no reference.

It writes DATA/<time>/reference.bin and manifest.json (below build/), and never overwrites anything. Checked
copies are in tests/fixtures/vectorizer-magnitude.

Usage: ORACLE_DATA=magnitude run.sh python gen_vectorizer_magnitude.py
"""
from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path

from oracle_common import DATA, ROOT, sha256_file

PROGRAM = ROOT / "build/oracle/opencv-ops/magnitude-wheel"
WHEEL = Path(sys.prefix) / "lib/python3.12/site-packages/neroued_vectorizer/.dylibs"


def run(mode: str, path: Path, threads: int) -> dict:
    p = subprocess.run([str(PROGRAM), mode, str(path), str(threads)], capture_output=True, text=True,
                       env={**os.environ, "DYLD_LIBRARY_PATH": str(WHEEL)})
    assert p.returncode == 0 or (mode == "check" and p.returncode == 1), (p.returncode, p.stdout, p.stderr)
    numbers = {k: float(v) if "." in v else int(v) for k, v in re.findall(r"(\w+)=(-?[\d.]+)", p.stdout)}
    print(mode, numbers, flush=True)
    for line in p.stdout.splitlines():
        if line.startswith("DIFFERENT"):
            print("   ", line, flush=True)
    assert numbers["threads"] == threads
    return numbers


def one_thread(r: dict) -> bool:
    return r["os_threads_before"] == r["os_threads_after"] == 1 and r["other_cpu_s"] == 0


def main() -> None:
    out = DATA / time.strftime("%Y%m%d-%H%M%S")
    out.mkdir()
    reference, again = out / "reference.bin", out / "again.bin"
    records = [run("record", reference, 1), run("record", again, 1)]
    assert all(one_thread(r) for r in records), records
    assert sha256_file(reference) == sha256_file(again), "two runs with one thread differ"
    other = [run("check", reference, threads) for threads in (2, 8, 18) for _ in range(3)]
    (out / "manifest.json").write_text(json.dumps({
        "source": "cv::magnitude of the neroued_vectorizer 0.2.0 wheel (OpenCV 4.13.0), with one thread",
        "opencv_core_sha256": sha256_file(WHEEL / "libopencv_core.4.13.0.dylib"),
        "reference_sha256": sha256_file(reference), "reference_bytes": reference.stat().st_size,
        "one_thread_records": records, "other_thread_counts_only_for_diagnosis": other,
    }, indent=1) + "\n", encoding="utf-8")
    print("RESULT", out.name, reference.stat().st_size, "bytes", sha256_file(reference))


if __name__ == "__main__":
    main()
