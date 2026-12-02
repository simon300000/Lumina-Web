# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for the header-only reader of web/src/lib/npy.ts, from NumPy 2.5.5 (macOS arm64).

    tools/oracle/run.sh python tools/oracle/gen_numerics_npy_header.py

Product use: core/projects/dependencies.py `_validate_npy_header` (project import, for the .npy members of a project's
.npz and for .npy files of a project) calls, on a stream and without reading data:
    version = np.lib.format.read_magic(source)
    if version not in {(1, 0), (2, 0)}: raise ValueError("Unsupported project NPY version")     # the product's text
    shape, _, dtype = (read_array_header_1_0 if version == (1, 0) else read_array_header_2_0)(source)
    if dtype.hasobject or any(size < 0 for size in shape) or math.prod(shape) * dtype.itemsize > byte_size - source.tell(): ...
so it needs the version, shape, dtype (itemsize, hasobject) and the offset of the data (`source.tell()`). Object
arrays are only reported (hasobject), never read or unpickled.

Writes $ORACLE_DATA_DIR/out/{files.npz, cases.json}; one run. A case is {"file", "label", "magic": [major, minor] | {"err"},
"header": {"shape", "fortran", "descr", "itemsize", "hasobject", "tell"} | {"err"} | null}, "header" only for versions
(1, 0) and (2, 0) as the product does. All files are made here from a few bytes.
"""
from __future__ import annotations

import io
import json
import struct
from typing import Any

import numpy as np
from oracle_common import DATA, deterministic, save_npz, write_manifest

OUT = DATA / "out"
files: dict[str, bytes] = {}
cases: list[dict[str, Any]] = []


def raw_npy(header: str, body: bytes = b"", version: tuple[int, int] = (1, 0), align: int = 64) -> bytes:
    prefix = 10 if version == (1, 0) else 12
    text = header + " " * (-(prefix + len(header) + 1) % align) + "\n"
    length = struct.pack("<H", len(text)) if version == (1, 0) else struct.pack("<I", len(text))
    return b"\x93NUMPY" + bytes(version) + length + text.encode("latin1") + body


def head(descr: str, shape: str, fortran: str = "False") -> str:
    return "{'descr': '%s', 'fortran_order': %s, 'shape': %s, }" % (descr, fortran, shape)


def error(ex: BaseException) -> list[str]:
    module = type(ex).__module__
    return [type(ex).__name__ if module == "builtins" else f"{module}.{type(ex).__name__}", str(ex)]


def add(label: str, data: bytes) -> None:
    fid = f"f{len(files):03d}"
    files[fid] = data
    stream = io.BytesIO(data)
    case: dict[str, Any] = {"file": fid, "label": label, "header": None}
    try:
        version = np.lib.format.read_magic(stream)
        case["magic"] = list(version)
    except BaseException as ex:  # noqa: BLE001 - the oracle records every error
        case["magic"] = {"err": error(ex)}
        cases.append(case)
        return
    if version in {(1, 0), (2, 0)}:
        reader = np.lib.format.read_array_header_1_0 if version == (1, 0) else np.lib.format.read_array_header_2_0
        try:
            shape, fortran, dtype = reader(stream)
            case["header"] = {"shape": list(shape), "fortran": fortran, "descr": dtype.str if dtype.fields is None else str(dtype),
                              "itemsize": dtype.itemsize, "hasobject": dtype.hasobject, "tell": stream.tell()}
        except BaseException as ex:  # noqa: BLE001
            case["header"] = {"err": error(ex)}
    cases.append(case)


def npy_bytes(array: np.ndarray, version: tuple[int, int] | None = None) -> bytes:
    buffer = io.BytesIO()
    np.lib.format.write_array(buffer, array, version=version, allow_pickle=False)
    return buffer.getvalue()


def main() -> None:
    deterministic()
    rgb = np.arange(18, dtype=np.uint8).reshape(6, 3)
    add("uint8 (6, 3) version 1.0", npy_bytes(rgb))
    add("uint8 (6, 3) version 2.0", npy_bytes(rgb, (2, 0)))
    add("uint8 (6, 3) version 3.0", npy_bytes(rgb, (3, 0)))
    for descr in ("<f8", ">f8", "<i4", "|b1", "<u8", "<f4", "<f2", "<i2", ">u2"):
        add(f"dtype {descr}", npy_bytes(np.zeros((2, 3), dtype=np.dtype(descr))))
    add("unicode <U7", npy_bytes(np.array(["abc", "é😀"], dtype="<U7")))
    add("unicode big endian", npy_bytes(np.array(["ab"], dtype=">U3")))
    add("bytes S5", npy_bytes(np.array([b"ab"], dtype="S5")))
    add("0-d unicode", npy_bytes(np.array("hello")))
    add("0-d", npy_bytes(np.array(5, dtype=np.int64)))
    add("empty (0, 3)", npy_bytes(np.zeros((0, 3))))
    add("Fortran order", npy_bytes(np.asfortranarray(np.arange(6.0).reshape(2, 3))))
    add("header not aligned to 64", raw_npy(head("|u1", "(3,)"), b"\x01\x02\x03", align=16))
    add("version 2.0 not aligned", raw_npy(head("<i2", "(2,)"), b"\x00" * 4, (2, 0), 16))
    add("object dtype", raw_npy(head("|O", "(1, 3)"), b"\x80\x04N."))
    add("object field", raw_npy("{'descr': [('a', '|O')], 'fortran_order': False, 'shape': (1,), }", b"\x80\x04N."))
    add("negative shape", raw_npy(head("|u1", "(2,-3)"), b"\x00" * 6))
    add("huge shape", raw_npy(head("<u8", "(4294967296, 4294967296)"), b""))
    add("shape beyond int64", raw_npy(head("|u1", "(9223372036854775808,)"), b""))
    add("header of 10001 characters", raw_npy("{'descr': '|u1', 'fortran_order': False, 'shape': (3,), 'p': '" + "x" * 10000 + "'}", b"", (2, 0)))
    add("float in the shape", raw_npy(head("|u1", "(2,3.)"), b"\x00" * 6))
    add("unknown dtype", raw_npy(head("<q9", "(3,)"), b""))
    add("shape missing", raw_npy("{'descr': '|u1', 'fortran_order': False}", b""))
    add("version 4.0", b"\x93NUMPY\x04\x00\x10\x00" + b" " * 16)
    add("version 1.1", b"\x93NUMPY\x01\x01\x10\x00" + b" " * 16)
    add("bad magic", b"\x92NUMPY\x01\x00\x10\x00" + b" " * 16)
    add("zip magic", b"PK\x03\x04\x14\x00\x00\x00\x08\x00")
    add("text file", b"hello world, this is text")
    add("empty", b"")
    add("seven bytes", b"\x93NUMPY\x01")
    add("magic only", b"\x93NUMPY\x01\x00")
    add("header length cut", b"\x93NUMPY\x01\x00\x76")
    add("header cut", b"\x93NUMPY\x01\x00\x76\x00{'descr'")
    add("quote in the magic bytes", b"\x93'NUMP\x01\x00\x10\x00" + b" " * 16)
    OUT.mkdir(parents=True, exist_ok=True)
    save_npz(OUT / "files.npz", **{k: np.frombuffer(v, dtype=np.uint8) for k, v in files.items()})
    (OUT / "cases.json").write_text(json.dumps({"cases": cases}, separators=(",", ":"), ensure_ascii=False) + "\n", encoding="utf-8")
    write_manifest(OUT, source="Synthetic files made by this script from a few bytes", license="AGPL-3.0-only", extra={"numpy": np.__version__})
    print(len(cases), "cases")


if __name__ == "__main__":
    main()
