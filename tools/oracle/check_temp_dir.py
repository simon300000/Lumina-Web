# SPDX-License-Identifier: AGPL-3.0-only
"""Runs inside the sandbox for test_temp_dir.sh, in normal use only."""
import os
import threading
import time
from pathlib import Path

import cv2
import numpy as np

build = Path(os.environ["ORACLE_ROOT"]) / "build" / "oracle"
names = ("TMPDIR", "TEMP", "TMP", "OPENCV_TEMP_PATH")
temp = Path(os.environ["TMPDIR"])
assert {os.environ[n] for n in names} == {str(temp)}, {n: os.environ[n] for n in names}
assert temp == temp.resolve() and temp.parent == Path(os.environ["ORACLE_DATA_DIR"]) / "tmp"
assert build in temp.parents
assert not list(temp.iterdir()), "the directory of a new run must be empty"

# The encoder's file is only there while it runs, so watch the directory from another thread.
image = np.random.default_rng(0).random((3000, 3000, 3), np.float32)
seen, stop = set(), threading.Event()


def watch() -> None:
    while not stop.is_set():
        seen.update(os.listdir(temp))
        time.sleep(0.0005)


watcher = threading.Thread(target=watch)
watcher.start()
ok, data = cv2.imencode(".hdr", image)
stop.set()
watcher.join()
assert ok and cv2.imdecode(data, cv2.IMREAD_UNCHANGED).shape == image.shape
assert any(n.startswith("__opencv_temp.") for n in seen), f"no temporary file seen: {seen}"
assert not list(temp.iterdir()), "the encoder left a file behind"
print("HDR: temporary file seen in", temp.relative_to(build), "and removed")

time.sleep(2)  # keeps the two parallel runs of the test overlapping
print("TEMP", temp)
