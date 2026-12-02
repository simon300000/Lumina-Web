# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for two error texts of web/src/lib/npy.ts that the registry tests need, from NumPy 2.5.5 (macOS arm64).

    ORACLE_DATA=npy_errors1 tools/oracle/run.sh python tools/oracle/gen_numerics_npy_errors.py
    ORACLE_DATA=npy_errors2 tools/oracle/run.sh python tools/oracle/gen_numerics_npy_errors.py
    (compare the files of the two runs, then copy them to tests/fixtures/numerics/npy_errors/)

Where the two items come from: tests/fixtures/registry_lut/payloads.json of the branch `registry` (commit
f6deb10a): "npy bad shape" (header shape `(2,3.)`) and "npy negative shape" (header shape `(2,-3)`). The registry port
shows the text of the NumPy error in its answer to the user, after "unable to parse NPY data: " (upstream
api/services/lut_registry_sync.py:992-994 `np.load(path, allow_pickle=False)`, and api/routers/lut.py:466 with the
same prefix and HTTP 422). The text is made by NumPy: numpy/lib/_format_impl.py `_read_array_header` ("shape is not
valid: {d['shape']!r}") and `read_array` ("Failed to read all data for array. Expected {shape} = {count} elements,
could only read {array.size} elements. (file seems not fully written?)", count = the product of the shape as int64,
array.size = what numpy.fromfile reads: a negative count means "everything that is left"). The product adds nothing
but the prefix. Pickle is never read: an object header only gives NumPy's own error.

The result of np.load(path) of a file on disk is what the product does; `bytes` (a BytesIO, as lut_seed.py uses for
members of an npz) is written where it differs. Cases: the two items, the neighbours that a fix could move (float
shapes, negative shapes of several forms, floats in other header values), and controls that must not change.
Writes $ORACLE_DATA_DIR/out/{files.npz, cases.json, manifest.json}. Every file is made here from a few bytes.
"""
from __future__ import annotations

import io
import json
import struct
import warnings
from typing import Any

import numpy as np
from oracle_common import DATA, deterministic, save_npz, write_manifest

OUT = DATA / "out"
files: dict[str, bytes] = {}
cases: list[dict[str, Any]] = []


def raw_npy(header: str, body: bytes = b"") -> bytes:
    """A version 1.0 file with this header text, padded with spaces and a newline to a multiple of 64 bytes."""
    text = header + " " * (-(10 + len(header) + 1) % 64) + "\n"
    return b"\x93NUMPY\x01\x00" + struct.pack("<H", len(text)) + text.encode("latin1") + body


def head(descr: str, shape: str, fortran: str = "False") -> str:
    return "{'descr': '%s', 'fortran_order': %s, 'shape': %s, }" % (descr, fortran, shape)


def error(ex: BaseException) -> list[str]:
    module = type(ex).__module__
    return [type(ex).__name__ if module == "builtins" else f"{module}.{type(ex).__name__}", str(ex)]


def describe(array: np.ndarray) -> dict[str, Any]:
    flat = np.ascontiguousarray(array).ravel()
    return {"dtype": str(array.dtype), "shape": list(array.shape), "values": [str(v) for v in flat[:12]]}


def result(source: Any) -> dict[str, Any]:
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            return {"ok": describe(np.load(source, allow_pickle=False))}
    except BaseException as ex:  # noqa: BLE001 - the oracle records every error
        return {"err": error(ex)}


def add(label: str, data: bytes, group: str) -> None:
    fid = f"f{len(files):03d}"
    files[fid] = data
    path = DATA / "tmp" / f"{fid}.npy"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    path_result = result(str(path))
    bytes_result = result(io.BytesIO(data))
    case: dict[str, Any] = {"file": fid, "label": label, "group": group, "path": path_result}
    if bytes_result != path_result:
        case["bytes"] = bytes_result
    cases.append(case)


def main() -> None:
    deterministic()
    six = bytes(range(1, 7))
    # the two items of the registry (the same headers as in payloads.json; data of 6 bytes)
    add("registry: npy bad shape", raw_npy(head("|u1", "(2,3.)"), six), "registry")
    add("registry: npy negative shape", raw_npy(head("|u1", "(2,-3)"), six), "registry")
    # a float in the shape: the text of NumPy's repr of the float
    for text in ("(3.0,)", "(2, 3.5)", "(1e2,)", "(.5,)", "(2.,)", "(3., 0)", "(-0.0,)", "(1e16,)", "(1e15,)", "(0.1,)", "(1e-5,)", "(0.0001,)",
                 "(123456789012345678.0,)", "(1.5e300,)", "(1e999,)", "(2.5, 3)", "(0.30000000000000004,)", "(100.0,)", "(1e22,)", "(-1.5,)",
                 "(+2.0, 1)", "(1E3,)"):
        add(f"float in the shape {text}", raw_npy(head("|u1", text), six), "float shape")
    add("float fortran_order", raw_npy(head("|u1", "(3,)", "1.5"), six), "float header")
    add("float descr", raw_npy("{'descr': 1.5, 'fortran_order': False, 'shape': (3,), }", six), "float header")
    add("float in a list shape", raw_npy(head("|u1", "[3.0]"), six), "float header")
    # negative shapes: the count is the int64 product of the shape
    for descr, shape, size, fortran in (
        ("|u1", "(-3,)", 3, "False"), ("|u1", "(-3,)", 0, "False"), ("|u1", "(2,-3)", 5, "False"), ("|u1", "(2,-3)", 12, "False"),
        ("<i8", "(-1,)", 20, "False"), ("<i8", "(-1,)", 24, "False"), ("<f8", "(-1,)", 0, "False"), ("<i2", "(3,-1,2)", 11, "False"),
        ("|u1", "(-5,)", 5, "True"), ("<u2", "(-4,)", 7, "False"), ("|u1", "(-1,)", 0, "False"),
        ("|b1", "(-2,)", 2, "False"), ("<i4", "(-2, 1)", 9, "False"),
    ):
        add(f"negative shape {shape} {descr} with {size} bytes", raw_npy(head(descr, shape, fortran), bytes(i % 251 for i in range(size))),
            "negative shape")
    # a negative dimension with a product that is not negative: NumPy fails later, in reshape(), with texts such as
    # "can only specify one unknown dimension" or "cannot reshape array of size 0 into shape (0,newaxis)". Recorded, group
    # "reshape not ported": no product input has this shape and the port keeps its own text for it.
    for descr, shape, size in (("|u1", "(-1,-1)", 4), ("|u1", "(-2,-2)", 4), ("|u1", "(0,-2)", 4), ("|u1", "(-2,0)", 4), ("|u1", "(0,-1)", 0)):
        add(f"negative shape {shape} {descr} with {size} bytes", raw_npy(head(descr, shape), bytes(size)), "reshape not ported")
    # controls: these must not change
    add("control: valid (2, 3)", raw_npy(head("|u1", "(2, 3)"), six), "control")
    add("control: valid shape with a plus sign", raw_npy(head("|u1", "(+3,)"), six[:3]), "control")
    add("control: valid shape with an L suffix", raw_npy(head("|u1", "(3L,)"), six[:3]), "control")
    add("control: valid () ", raw_npy(head("|u1", "()"), b"\x05"), "control")
    add("control: Fortran order (2, 3)", raw_npy(head("|u1", "(2, 3)", "True"), six), "control")
    add("control: zero length", raw_npy(head("<f8", "(0, 3)")), "control")
    add("control: short data (2, 3)", raw_npy(head("|u1", "(2, 3)"), six[:5]), "control")
    add("control: short data (2, 3) of int16", raw_npy(head("<i2", "(2, 3)"), six[:9]), "control")
    add("control: short data (3,) of int64", raw_npy(head("<i8", "(3,)"), bytes(23)), "control")
    add("control: empty data (4,)", raw_npy(head("|u1", "(4,)")), "control")
    add("control: shape is an integer", raw_npy(head("|u1", "3"), six), "control")
    add("control: shape with a string", raw_npy(head("|u1", "('3',)"), six), "control")
    add("control: shape with None", raw_npy(head("|u1", "(None,)"), six), "control")
    add("control: shape with True", raw_npy(head("|u1", "(True, 2)"), six), "control")
    add("control: fortran_order 0", raw_npy(head("|u1", "(3,)", "0"), six), "control")
    add("control: missing key", raw_npy("{'descr': '|u1', 'fortran_order': False}", six), "control")
    add("control: unterminated tuple", raw_npy("{'descr': '|u1', 'fortran_order': False, 'shape': (2,3, }", six), "control")
    add("control: object array header", raw_npy(head("|O", "(1, 3)"), b"\x80\x04N."), "control")
    add("control: pickle only", b"\x80\x04K\x01.", "control")
    add("control: empty file", b"", "control")
    add("control: bad version", b"\x93NUMPY\x09\x00\x76\x00" + b"x" * 10, "control")
    OUT.mkdir(parents=True, exist_ok=True)
    save_npz(OUT / "files.npz", **{k: np.frombuffer(v, dtype=np.uint8) for k, v in files.items()})
    (OUT / "cases.json").write_text(json.dumps({"cases": cases}, separators=(",", ":"), ensure_ascii=False) + "\n", encoding="utf-8")
    write_manifest(OUT, source="Synthetic files made by this script from a few bytes", license="AGPL-3.0-only", extra={"numpy": np.__version__})
    print(len(cases), "cases,", sum("bytes" in c for c in cases), "where BytesIO differs from a path")


if __name__ == "__main__":
    main()
