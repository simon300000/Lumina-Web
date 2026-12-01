# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for the size limits of web/src/lib/label.ts, from SciPy 1.18.1 and NumPy 2.5.5.

    tools/oracle/run.sh python tools/oracle/gen_numerics_label64.py

Nothing here allocates a large array. Writes tests/fixtures/numerics/label64/:
  inputs.npz     small masks and labels
  expected.npz   complete labels and bounds of those inputs
  cases.json     counts, the type that label() chooses for each size, and NumPy's memory errors

The type is the one SciPy's own code passes to np.empty(). The input is a broadcast view of one value
and np.empty() is replaced by a function that only records its arguments, so label() stops there.
Large arrays have never been labeled, neither by SciPy nor by the port.
"""
from __future__ import annotations

from typing import Any

import numpy as np
from numpy._core._exceptions import _ArrayMemoryError
from oracle_common import FIXTURES, deterministic, save_json, save_npz, write_manifest
from scipy import ndimage
from scipy.ndimage import _measurements

OUT = FIXTURES / "numerics" / "label64"
SIX = ndimage.generate_binary_structure(3, 1)

deterministic()
rng = np.random.default_rng(20261204)
inputs: dict[str, np.ndarray] = {}
expected: dict[str, np.ndarray] = {}


# ---------------------------------------------------------------- chosen type

class Captured(Exception):
    pass


class RecordingNumpy:
    """numpy, but empty() only records its arguments."""

    def __getattr__(self, name: str) -> Any:
        return getattr(np, name)

    def empty(self, shape: Any, dtype: Any) -> None:
        raise Captured(list(shape), np.dtype(dtype).name)


def chosen_type(shape: tuple[int, int, int]) -> dict[str, Any]:
    _measurements.np = RecordingNumpy()
    try:
        _measurements.label(np.broadcast_to(np.False_, shape), structure=SIX)
    except Captured as captured:
        recorded, name = captured.args
        assert recorded == list(shape)
        return {"shape": recorded, "dtype": name}
    finally:
        _measurements.np = np
    raise AssertionError("label() did not call np.empty()")


limit = 2**31 - 2  # = 2 * 3**2 * 7 * 11 * 31 * 151 * 331
types = [chosen_type(shape) for shape in (
    (0, 3, 3), (1, 1, 1), (4, 5, 6),
    (1, 1, limit - 1), (1, 1, limit), (1, 1, limit + 1), (1, limit, 1), (limit, 1, 1),
    (62, 151 * 331, 693), (313, 2560, 2560), (313, 2620, 2620),
    (1, 1, 2**32 - 2), (1, 1, 2**32 - 1), (1, 99990, 99990),
)]

# ----------------------------------------------------------- memory messages

messages = []
for shape in (
    (0, 3, 3), (1, 1, 1), (1, 1, 255), (1, 1, 256), (1, 1, 257), (1, 1, 2559), (1, 1, 2561),
    (1, 255, 1024), (1, 1, 255873), (1, 1, 262015), (1, 1, 262016), (1, 1, 262144), (1, 13, 160), (1, 65, 32768),
    (313, 2560, 2560), (313, 2620, 2620), (62, 49981, 693), (1, 99990, 99990), (65, 2**15, 2**10), (2**15, 2**15, 2**15),
):
    for dtype in (np.int32, np.int64):
        error = _ArrayMemoryError(shape, np.dtype(dtype))
        messages.append({"shape": list(shape), "dtype": np.dtype(dtype).name, "message": str(error)})

# The error of label() itself. The input is a view of one value, and the output would need 16 PiB. No
# process can have that much address space, so malloc() refuses it at once and allocates nothing.
impossible = (2**17, 2**17, 2**17)
try:
    ndimage.label(np.broadcast_to(np.False_, impossible), structure=SIX)
except MemoryError as exc:
    real_error = {
        "shape": list(impossible), "module": type(exc).__module__, "name": type(exc).__name__,
        "bases": [base.__name__ for base in type(exc).__mro__[1:]], "message": str(exc),
    }
else:
    raise AssertionError("label() did not fail")

# ------------------------------------------------------------ small labelings

labelings: list[dict[str, Any]] = []


def bounds(slices: list[Any]) -> np.ndarray:
    """(start z, y, x, stop z, y, x) per label; -1 where SciPy returns None."""
    rows = [[-1] * 6 if s is None else [a.start for a in s] + [a.stop for a in s] for s in slices]
    return np.array(rows, dtype=np.int32).reshape(-1, 6)


def provisional_count(mask: np.ndarray) -> int:
    """Voxels without a selected neighbor before them. The port gives each of them a working label."""
    before = np.zeros_like(mask)
    before[1:] |= mask[:-1]
    before[:, 1:] |= mask[:, :-1]
    before[:, :, 1:] |= mask[:, :, :-1]
    return int(np.count_nonzero(mask & ~before))


def add(name: str, mask: np.ndarray) -> None:
    mask = np.asarray(mask, dtype=bool)
    inputs[name] = mask
    labels, count = ndimage.label(mask, structure=SIX)
    assert labels.dtype == np.int32
    expected[name + ".labels"] = labels
    if mask.size:  # find_objects() of an empty array raises an error; upstream never calls it
        expected[name + ".bounds"] = bounds(ndimage.find_objects(labels))
    labelings.append({
        "name": name, "shape": list(mask.shape), "count": int(count), "provisional": provisional_count(mask),
    })


def checkerboard(*shape: int) -> np.ndarray:
    return np.indices(shape).sum(axis=0) % 2 == 0


# A checkerboard has ceil(size / 2) components, the most possible. Sizes next to 2 * 127: label_wide.test.ts
# uses Int8Array in place of Int32Array.
for shape in ((1, 11, 23), (1, 2, 127), (3, 5, 17), (4, 8, 8), (1, 1, 257), (9, 13, 15), (1, 1, 5000)):
    add("checkerboard_" + "_".join(map(str, shape)), checkerboard(*shape))

# Many working labels that are joined at the end: in one step, in two layers and in a chain
teeth = np.zeros((1, 6, 601))
teeth[0, :, ::2] = 1
teeth[0, 5] = 1
add("joined_last_row", teeth)
layers = np.zeros((3, 5, 401))
layers[0, 2, ::2] = layers[1, 2, ::2] = 1
layers[2, 2] = 1
add("joined_last_layer", layers)
stairs = np.zeros((1, 170, 340))
for step in range(170):
    stairs[0, step:, 339 - 2 * step] = 1  # each column starts one row lower and further to the left
stairs[0, 169] = 1
add("joined_chain", stairs)
pairs = np.zeros((1, 9, 601))
pairs[0, :, ::2] = 1
for row, spacing in ((2, 4), (4, 8), (6, 16)):  # joins neighbors, then pairs, then groups of four
    for x in range(0, 601 - spacing // 2, spacing):
        pairs[0, row, x:x + spacing // 2 + 1] = 1
add("joined_tree", pairs)
for number, (shape, density) in enumerate((((10, 20, 20), 0.31), ((6, 30, 30), 0.5), ((30, 60, 60), 0.25))):
    add(f"random_{number}", rng.random(shape) < density)

# Coordinates up to and above 127
for length in (126, 127, 128, 129, 300):
    for axis in range(3):
        shape = [1, 1, 1]
        shape[axis] = length
        line = np.ones(length)
        line[[5, 100, length - 2]] = 0
        add(f"line_{axis}_{length}", line.reshape(shape))
add("one_far_voxel", np.arange(300).reshape(1, 1, 300) == 299)

add("none", np.zeros((3, 4, 5)))
add("full", np.ones((7, 8, 9)))
for shape in ((0, 3, 3), (3, 0, 3), (3, 3, 0)):
    add("empty_" + "_".join(map(str, shape)), np.zeros(shape))

# find_objects() of labels that were not made by label(): missing, zero and negative labels
objects: list[dict[str, Any]] = []
sparse = np.zeros((2, 3, 150), dtype=np.int32)
sparse[0, 1, 140] = sparse[1, 2, 3] = 2
sparse[1, 0, 149] = 200
sparse[0, 0, 0] = -1
sparse[1, 1, 1] = -300
for name, labels in (("sparse", sparse), ("negative", -np.ones((2, 2, 2), np.int32)), ("zero", np.zeros((2, 2, 2), np.int32))):
    inputs["objects." + name] = labels
    expected["objects." + name] = bounds(ndimage.find_objects(labels))
    objects.append({"name": name, "shape": list(labels.shape)})

save_npz(OUT / "inputs.npz", **inputs)
save_npz(OUT / "expected.npz", **expected)
save_json(OUT / "cases.json", {"types": types, "messages": messages, "real_error": real_error,
                               "labelings": labelings, "objects": objects})
write_manifest(OUT, source="Synthetic data; results from SciPy 1.18.1 and NumPy 2.5.5 (macOS arm64 wheels)",
               license="AGPL-3.0-only")
