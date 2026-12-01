# SPDX-License-Identifier: AGPL-3.0-only
"""Runs inside the sandbox for test_temp_dir.sh. argv[1]: an empty directory outside build/oracle.

Whether /tmp is writable is asked with sandbox_check(), which does not try to write. It answers
"denied" for every path that does not exist, so only existing directories are asked about, and
each must be reported as readable. Two controls compare its answers with real writes in the
test's own directories.
"""
import ctypes
import os
import sys
import threading
import time
from pathlib import Path

import cv2
import numpy as np

outside = Path(sys.argv[1])
build = Path(os.environ["ORACLE_ROOT"]) / "build" / "oracle"
names = ("TMPDIR", "TEMP", "TMP", "OPENCV_TEMP_PATH")
temp = Path(os.environ["TMPDIR"])
assert {os.environ[n] for n in names} == {str(temp)}, {n: os.environ[n] for n in names}
assert temp == temp.resolve() and temp.parent == Path(os.environ["ORACLE_DATA_DIR"]) / "tmp"
assert build in temp.parents
assert not list(temp.iterdir()), "the directory of a new run must be empty"
assert not list(outside.iterdir())

lib = ctypes.CDLL("/usr/lib/libSystem.B.dylib")
lib.sandbox_check.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int]  # then variadic
NO_REPORT_PATH = 1 | 0x40000000


def query(operation: bytes, path: object) -> bool:
    result = lib.sandbox_check(os.getpid(), operation, NO_REPORT_PATH, ctypes.c_char_p(os.fsencode(path)))
    assert result in (0, 1), f"sandbox_check failed for {path}: {result}"
    return result == 0


def writable(directory: object) -> bool:
    assert query(b"file-read-data", directory), f"{directory} does not exist or cannot be read"
    return query(b"file-write-create", directory)


# Controls: the answer must agree with a real write.
assert writable(temp)
(temp / "allowed").touch()
(temp / "allowed").unlink()
assert not writable(outside)
try:
    (outside / "blocked").touch()
except PermissionError:
    pass
else:
    raise AssertionError("the sandbox allowed a write outside build/oracle")
# /tmp and /var/tmp are links to the first two.
for path in ("/private/tmp", "/private/var/tmp", os.environ["ORACLE_ROOT"]):
    assert not writable(path), path
print("sandbox: own temp directory writable; /tmp, /var/tmp and other places not")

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

os.environ["OPENCV_TEMP_PATH"] = str(outside)
try:
    failed = not cv2.imencode(".hdr", image[:8, :8])[0]
except cv2.error:
    failed = True
assert failed, "HDR encoding worked with a temporary directory outside build/oracle"
assert not list(outside.iterdir()) and not list(temp.iterdir())
print("HDR: fails without writing anything when its directory is outside build/oracle")

time.sleep(2)  # keeps the two parallel runs of the test overlapping
print("TEMP", temp)
