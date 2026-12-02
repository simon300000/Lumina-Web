# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for web/src/lib/npy.ts (and zip.ts as npy.ts uses it), from NumPy 2.5.5 (macOS arm64).

    tools/oracle/run.sh python tools/oracle/gen_numerics_npy.py

PRODUCT USE (upstream @ ec3df716, tests and scripts excluded; the inventory is in handoff-numerics-npy.md):
  * LUT files that users import or that come from the registry: `np.load(path, allow_pickle=False)` of .npy (an
    (N, 3) or (H, W, 3) or flat RGB array of any numeric dtype, then `reshape(-1, 3)`) and of .npz (members rgb,
    stacks, metadata_json: `npz.get("rgb", ...)`, `"stacks" in npz`, `npz["stacks"]` whose ValueError text
    "Object arrays cannot be loaded" is tested by the caller, `str(npz["metadata_json"])` of a 0-d unicode array).
    api/routers/lut.py:466,512 shows the text of the error to the user: "unable to parse NPY data: {exc}" for
    OSError, ValueError, TypeError and EOFError; other classes (zipfile.BadZipFile, zlib.error, KeyError)
    are not caught there.
  * Project import: core/projects/dependencies.py: npz entries that are .npy, headers read with
    `np.lib.format.read_magic` and `read_array_header_1_0/2_0` (only versions 1.0 and 2.0 are accepted).
  * Files the product writes: `np.savez` / `np.savez_compressed` (rgb, stacks, metadata_json) in lut_manager.py:2973,
    projects/dependencies.py:71, lut_merger.py:1144; `np.save(path, rgb, allow_pickle=False)`.
  * Calibration and stack files: `np.load(path)` of integer .npy files (calibration.py, extractor.py, lut_manager.py).
  Internal caches (material_cache and the like, converter temp .npy files) are not user files; their format is the
  porting module's decision.

Writes files below $ORACLE_DATA_DIR/out (= build/oracle/data/<ORACLE_DATA>/out); after two runs with different ORACLE_DATA
that give identical files, the files are copied to tests/fixtures/numerics/npy/ (a new folder):
  files.npz    one uint8 array per input file, named f000, f001, ... (the bytes of the file)
  inputs.npz   arrays for the np.save / np.savez checks
  cases.json   {"load": [...], "save": [...]}
A load case: {"file": name, "mode": "npy" | "npz", "keys": [...], "label": text, "path": result, "bytes": result}.
  The result of np.load is made once from a file on disk (np.load(path), what the product does with uploads) and once
  from a BytesIO (what lut_seed.py does); "bytes" is only written when it differs from "path".
  A result is {"ok": array} for a .npy, {"files": [...], "members": {key: array | {"err": ...}}} for a .npz, or
  {"err": [class, message]}. An array is {"dtype", "shape", "sha256", "values"}: sha256 of the C-order little-endian
  bytes (float16 widened to float32, as npy.ts does), `values` up to 8 numbers/strings in the same order.
A save case: np.save / np.savez / np.savez_compressed of arrays of inputs.npz: the exact bytes of every .npy and, for
  npz files, the member names and compression (the zip header carries a time stamp, and the deflate output is not
  something the product depends on, so only what is inside is compared).
All files are made by this script from small synthetic data; nothing is read from the user's files.
"""
from __future__ import annotations

import hashlib
import io
import json
import struct
import warnings
import zipfile
from typing import Any

import numpy as np
from oracle_common import DATA, deterministic, save_npz, write_manifest

OUT = DATA / "out"  # run twice with different ORACLE_DATA, compare, then copy to tests/fixtures/numerics/npy/
rng = np.random.default_rng(20261206)
files: dict[str, bytes] = {}
labels: dict[str, str] = {}
cases: list[dict[str, Any]] = []
saves: list[dict[str, Any]] = []
inputs: dict[str, np.ndarray] = {}

NAMES = {"?": "bool", "u1": "uint8", "i1": "int8", "u2": "uint16", "i2": "int16", "u4": "uint32", "i4": "int32", "u8": "uint64",
         "i8": "int64", "f2": "float32", "f4": "float32", "f8": "float64", "U": "str", "S": "bytes"}


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()[:24]


def describe(array: np.ndarray) -> dict[str, Any]:
    dt = array.dtype
    key = "U" if dt.kind == "U" else "S" if dt.kind == "S" else ("?" if dt.kind == "b" else f"{dt.kind}{dt.itemsize}")
    out: dict[str, Any] = {"dtype": NAMES[key], "shape": list(array.shape)}
    if dt.kind == "U":
        out["values"] = [str(v) for v in array.ravel()]
    elif dt.kind == "S":
        out["values"] = [bytes(v).hex() for v in array.ravel()]
    else:
        native = array.astype("float32") if dt.kind == "f" and dt.itemsize == 2 else array.astype(dt.newbyteorder("<"))
        flat = np.ascontiguousarray(native).ravel()
        out["sha256"] = sha(flat.tobytes())
        out["values"] = [v.item() if dt.kind != "f" else float(v) for v in flat[:8]]
        out["values"] = [repr(v) if isinstance(v, float) else v for v in out["values"]]
        out["values"] = [str(v) for v in out["values"]]
    return out


def error(ex: BaseException) -> list[str]:
    module = type(ex).__module__
    return [f"{module}.{type(ex).__name__}" if module != "builtins" else type(ex).__name__, str(ex)]


def load_result(open_file: Any, mode: str, keys: list[str]) -> dict[str, Any]:
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            loaded = np.load(open_file, allow_pickle=False)
        if mode == "npy":
            return {"ok": describe(loaded)}
        members: dict[str, Any] = {}
        with loaded:
            files_list = list(loaded.files)
            for key in keys:
                try:
                    members[key] = describe(loaded[key]) if not isinstance(loaded[key], bytes) else {"raw": len(loaded[key])}
                except BaseException as ex:  # noqa: BLE001 - the oracle records every error
                    members[key] = {"err": error(ex)}
            contains = {key: key in loaded for key in keys}
        return {"files": files_list, "members": members, "contains": contains}
    except BaseException as ex:  # noqa: BLE001
        return {"err": error(ex)}


def add_file(name: str, data: bytes, mode: str = "npy", keys: list[str] | None = None, label: str = "") -> None:
    fid = f"f{len(files):03d}"
    files[fid] = data
    keys = keys or []
    path = DATA / "tmp" / f"{fid}.{'npz' if mode == 'npz' else 'npy'}"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    from_path = load_result(str(path), mode, keys)
    from_bytes = load_result(io.BytesIO(data), mode, keys)
    case: dict[str, Any] = {"file": fid, "mode": mode, "keys": keys, "label": label or name, "path": from_path}
    if from_bytes != from_path:
        case["bytes"] = from_bytes
    cases.append(case)


# ------------------------------------------------------------------ files

def npy_bytes(array: np.ndarray, version: tuple[int, int] | None = None) -> bytes:
    buffer = io.BytesIO()
    np.lib.format.write_array(buffer, array, version=version, allow_pickle=False)
    return buffer.getvalue()


def raw_npy(header: str, body: bytes = b"", version: tuple[int, int] = (1, 0), align: int | None = 64, encoding: str = "latin1") -> bytes:
    """A file with the given header text; padded with spaces and a newline to a multiple of `align`."""
    prefix = 10 if version == (1, 0) else 12
    text = header
    if align:
        total = prefix + len(text.encode(encoding)) + 1
        text += " " * (-total % align)
    text += "\n"
    data = text.encode(encoding)
    length = struct.pack("<H", len(data)) if version == (1, 0) else struct.pack("<I", len(data))
    return b"\x93NUMPY" + bytes(version) + length + data + body


def header_for(descr: str, shape: str, fortran: bool = False) -> str:
    return "{'descr': '%s', 'fortran_order': %s, 'shape': %s, }" % (descr, fortran, shape)


def special(dtype: str) -> np.ndarray:
    dt = np.dtype(dtype)
    if dt.kind == "b":
        return np.array([[True, False, True], [False, False, True]])
    if dt.kind in "iu":
        info = np.iinfo(dt)
        return np.array([[0, 1, info.max], [info.min, info.max - 1, 42]], dtype=dt)
    values = [0.0, -0.0, 1.5, np.inf, -np.inf, np.nan]
    if dt.itemsize >= 4:
        values[2] = np.finfo(dt).tiny / 4  # subnormal
    return np.array(values, dtype=dt).reshape(2, 3)


def make_valid() -> None:
    for dtype in ("?", "u1", "i1", "u2", "i2", "u4", "i4", "u8", "i8", "f2", "f4", "f8"):
        array = special(dtype)
        add_file(f"{dtype} little endian", npy_bytes(array))
        if np.dtype(dtype).itemsize > 1:
            add_file(f"{dtype} big endian", npy_bytes(array.astype(np.dtype(dtype).newbyteorder(">"))))
    big = np.array([2**53 - 1, 2**53, 2**53 + 1, 2**63 - 1, 2**64 - 1, 2**63], dtype=np.uint64)
    add_file("uint64 above 2**53", npy_bytes(big))
    add_file("int64 above 2**53", npy_bytes(np.array([-(2**63), -(2**53) - 1, 2**53 + 1, 2**63 - 1], dtype=np.int64)))
    for shape in ((), (0,), (0, 3), (3, 0), (1,), (7,), (2, 1, 3, 1), (2, 3, 4)):
        count = int(np.prod(shape)) if shape else 1
        array = (np.arange(count) * 7 - 5).astype(np.float32).reshape(shape)
        add_file(f"float32 shape {shape}", npy_bytes(array))
        if len(shape) > 1 and count:
            add_file(f"float32 shape {shape} Fortran order", npy_bytes(np.asfortranarray(array)))
    rgb = rng.integers(0, 256, (5, 3)).astype(np.uint8)
    add_file("LUT rgb uint8 (5, 3)", npy_bytes(rgb))
    add_file("LUT rgb uint8 (2, 2, 3)", npy_bytes(rgb[:4].reshape(2, 2, 3)))
    add_file("LUT rgb uint8 flat", npy_bytes(rgb.ravel()))
    add_file("LUT rgb float64", npy_bytes(rgb.astype(np.float64) / 3))
    add_file("LUT rgb float32 Fortran", npy_bytes(np.asfortranarray(rgb.astype(np.float32))))
    add_file("LUT rgb int64 Fortran 3-D", npy_bytes(np.asfortranarray(rng.integers(0, 255, (3, 4, 3)).astype(np.int64))))
    add_file("stacks int32 (5, 5)", npy_bytes(rng.integers(-1, 8, (5, 5)).astype(np.int32)))
    add_file("stacks int64 (5, 0)", npy_bytes(np.zeros((5, 0), dtype=np.int64)))
    add_file("non contiguous source", npy_bytes(rng.random((6, 6))[::2, ::3]))
    add_file("transposed source", npy_bytes(rng.integers(0, 9, (3, 4)).astype(np.int16).T))
    add_file("large array", npy_bytes(rng.integers(0, 256, (60, 80, 3)).astype(np.uint8)))
    # unicode and bytes strings
    meta = json.dumps({"name": "测试 😀 é", "n": 3, "nested": {"a": [1, 2, 3]}}, ensure_ascii=False)
    add_file("0-d unicode (metadata_json)", npy_bytes(np.array(meta)))
    add_file("0-d unicode ASCII", npy_bytes(np.array('{"a": 1}')))
    add_file("0-d empty unicode", npy_bytes(np.array("")))
    add_file("unicode array", npy_bytes(np.array(["", "a", "héllo", "😀x"])))
    add_file("unicode big endian", npy_bytes(np.array(["ab", "c"], dtype=">U3")))
    add_file("unicode trailing NULs", npy_bytes(np.array(["ab\x00", "\x00\x00c"], dtype="<U3")))
    add_file("bytes array", npy_bytes(np.array([b"", b"ab", b"a\x00b", b"abcd"], dtype="S4")))
    add_file("0-d bytes", npy_bytes(np.array(b"xyz")))
    # versions and alignment
    for version in ((1, 0), (2, 0), (3, 0)):
        add_file(f"version {version}", npy_bytes(rgb, version))
        add_file(f"version {version} unicode", npy_bytes(np.array(["é😀"]), version))
    add_file("version 1.0 header aligned to 16", raw_npy(header_for("|u1", "(3,)"), bytes([1, 2, 3]), align=16))
    add_file("version 1.0 header not aligned", raw_npy(header_for("|u1", "(3,)"), bytes([1, 2, 3]), align=None))
    add_file("version 2.0 header aligned to 16", raw_npy(header_for("<i2", "(2,)"), struct.pack("<2h", -1, 2), (2, 0), 16))
    add_file("version 3.0 header with UTF-8", raw_npy(header_for("<i2", "(2,)") + "", struct.pack("<2h", -1, 2), (3, 0), 16, "utf-8"))
    add_file("extra bytes after the data", npy_bytes(rgb) + b"\x00\xff trailing")
    # headers that are written by other programs
    body = struct.pack("<3h", 1, 2, 3)
    for text, label in (
        ("{'descr': '<i2', 'fortran_order': False, 'shape': (3,), }", "plain"),
        ("{'shape': (3,), 'descr': '<i2', 'fortran_order': False}", "keys in another order, no trailing comma"),
        ('{"descr": "<i2", "fortran_order": False, "shape": (3,)}', "double quotes"),
        ("{'descr': '<i2',   'fortran_order':False ,'shape':( 3 , ) , }", "spaces"),
        ("{'descr': 'i2', 'fortran_order': False, 'shape': (3,), }", "descr without byte order"),
        ("{'descr': '=i2', 'fortran_order': False, 'shape': (3,), }", "descr with ="),
        ("{'descr': '|i2', 'fortran_order': False, 'shape': (3,), }", "descr with |"),
        ("{'descr': '<i2', 'fortran_order': False, 'shape': (3, ), }", "shape with a space"),
        ("{'descr': '<i2', 'fortran_order': False, 'shape': (+3,), }", "shape with a plus sign"),
        ("{'descr': '<i2', 'fortran_order': 0, 'shape': (3,), }", "fortran_order 0"),
        ("{'descr': '<i2', 'fortran_order': False, 'shape': [3], }", "shape as a list"),
        ("{'descr': '<i2', 'fortran_order': False, 'shape': (3,), 'extra': 1}", "an extra key"),
        ("{'descr': '<i2', 'fortran_order': False}", "no shape"),
        ("{'descr': '<i2', 'fortran_order': 'False', 'shape': (3,), }", "fortran_order as a string"),
        ("{'descr': '<i2', 'fortran_order': False, 'shape': (3.0,), }", "float in the shape"),
        ("{'descr': '<i2', 'fortran_order': False, 'shape': 3, }", "shape is an integer"),
        ("{'descr': '<i2', 'fortran_order': False, 'shape': (-3,), }", "negative shape"),
        ("{'descr': '<i2', 'fortran_order': False, 'shape': (3, 1,), }", "shape (3, 1) with short data"),
        ("{'descr': '<q9', 'fortran_order': False, 'shape': (3,), }", "unknown descr"),
        ("{'descr': 5, 'fortran_order': False, 'shape': (3,), }", "descr is an integer"),
        ("{'descr': '<i2', 'fortran_order': False, 'shape': (3,), } # c", "a comment"),
        ("[1, 2]", "a list, not a dictionary"),
        ("{'descr': '<i2', 'fortran_order': False, 'shape': (3,), ", "unterminated"),
        ("{'descr': '<i2', 'fortran_order': False, 'shape': (3,), }}", "an extra brace"),
        ("not python", "not Python"),
        ("{'descr': __import__('os').getcwd(), 'fortran_order': False, 'shape': (3,)}", "an expression"),
        ("{'descr': '<i2', 'fortran_order': False, 'shape': (3,), } 'a'", "text after the dictionary"),
        ("{'descr': '<i2', 'fortran_order': True, 'shape': (3,), }", "Fortran order, one dimension"),
        ("{'descr': [('a', '<i2'), ('b', '<f4')], 'fortran_order': False, 'shape': (1,), }", "structured dtype"),
        ("{'descr': '|O', 'fortran_order': False, 'shape': (3,), }", "object dtype"),
        ("{'descr': [('', '|O')], 'fortran_order': False, 'shape': (3,), }", "object dtype as a list"),
        ("{'descr': '<c16', 'fortran_order': False, 'shape': (3,), }", "complex128"),
        ("{'descr': '<M8[s]', 'fortran_order': False, 'shape': (3,), }", "datetime64"),
        ("{'descr': '<f16', 'fortran_order': False, 'shape': (3,), }", "float128 (long double)"),
        ("{'descr': '|V4', 'fortran_order': False, 'shape': (3,), }", "void"),
        ("{'descr': '<u3', 'fortran_order': False, 'shape': (3,), }", "unsigned of 3 bytes"),
        ("{'descr': '<U0', 'fortran_order': False, 'shape': (3,), }", "unicode of length 0"),
    ):
        add_file(f"header: {label}", raw_npy(text, body), label=f"header: {label}")


def make_broken() -> None:
    array = rng.integers(0, 256, (4, 3)).astype(np.uint8)
    good = npy_bytes(array)
    add_file("empty file", b"")
    add_file("one byte", b"\x93")
    add_file("magic only", good[:6])
    add_file("magic and one byte of version", good[:7])
    add_file("magic and version", good[:8])
    add_file("header length cut", good[:9])
    add_file("header cut", good[:40])
    add_file("header complete, no data", good[:good.index(b"\n") + 1])
    add_file("one byte of data missing", good[:-1])
    add_file("half of the data", good[: len(good) - 6])
    for n in (1, 2, 3, 5):
        add_file(f"float64 data cut by {n} bytes", npy_bytes(np.arange(4.0))[:-n])
    add_file("bad magic", b"\x92NUMPY" + good[6:])
    add_file("text file", b"hello world\n")
    add_file("a JSON file", b'{"rgb": [[1, 2, 3]]}')
    add_file("a pickle file", b"\x80\x04\x95\x05\x00\x00\x00\x00\x00\x00\x00]\x94(K\x01e.")
    add_file("version 4.0", b"\x93NUMPY\x04\x00" + good[8:])
    add_file("version 1.1", b"\x93NUMPY\x01\x01" + good[8:])
    add_file("version 0.0", b"\x93NUMPY\x00\x00" + good[8:])
    add_file("header length too large for the file", b"\x93NUMPY\x01\x00\xff\xff" + good[10:])
    add_file("header length zero", b"\x93NUMPY\x01\x00\x00\x00" + good[10:])
    long_text = "{'descr': '|u1', 'fortran_order': False, 'shape': (3,), 'pad': '" + "x" * 10100 + "'}"
    add_file("header longer than 10000 characters", raw_npy(long_text, bytes([1, 2, 3]), (2, 0)))
    add_file("header of exactly 10000 characters", raw_npy("{'descr': '|u1', 'fortran_order': False, 'shape': (3,), 'p': '"
                                                     + "x" * (10000 - 1 - len("{'descr': '|u1', 'fortran_order': False, 'shape': (3,), 'p': ''")) + "'}", bytes([1, 2, 3]), (2, 0), None))
    add_file("header not UTF-8 in version 3.0", b"\x93NUMPY\x03\x00" + struct.pack("<I", 4) + b"\xff\xfe\xfd\n" + b"")
    add_file("non-ASCII header bytes in version 1.0", raw_npy("{'descr': '|u1', 'fortran_order': False, 'shape': (3,), 'é': 1}", bytes([1, 2, 3])))
    # shapes that are too big: only the header is read before NumPy gives up
    for shape in ("(9223372036854775807,)", "(4294967296, 4294967296)", "(9223372036854775808,)", "(99999999999999999999,)",
                  "(3037000500, 3037000500)"):
        add_file(f"huge shape {shape}", raw_npy(header_for("<u8", shape), b"\x00" * 16), label=f"huge shape {shape}")
    add_file("zero in a huge shape", raw_npy(header_for("<u8", "(0, 9223372036854775807)"), b""))
    add_file("shape product overflows with itemsize", raw_npy(header_for("<u8", "(2305843009213693952,)"), b"\x00" * 16))
    add_file("object array saved with pickle", object_npy())
    add_file("string array with a wrong length of data", raw_npy(header_for("<U3", "(2,)"), b"\x00" * 20))
    add_file("bool with a byte of 2", raw_npy(header_for("|b1", "(3,)"), bytes([0, 1, 2])))


def object_npy() -> bytes:
    buffer = io.BytesIO()
    np.save(buffer, np.array([{"a": 1}, None], dtype=object), allow_pickle=True)
    return buffer.getvalue()


# ------------------------------------------------------------------ npz

def zip_bytes(members: list[tuple[str, bytes]], method: int = zipfile.ZIP_STORED) -> bytes:
    buffer = io.BytesIO()
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        with zipfile.ZipFile(buffer, "w", method) as archive:
            for name, data in members:
                info = zipfile.ZipInfo(name, (1980, 1, 1, 0, 0, 0))
                info.compress_type = method
                archive.writestr(info, data)
    return buffer.getvalue()


def savez_bytes(compressed: bool, *args: Any, **kwargs: Any) -> bytes:
    buffer = io.BytesIO()
    (np.savez_compressed if compressed else np.savez)(buffer, *args, **kwargs)
    return buffer.getvalue()


def make_npz() -> None:
    rgb = rng.integers(0, 256, (6, 3)).astype(np.uint8)
    stacks = rng.integers(-1, 8, (6, 5)).astype(np.int32)
    meta = np.array(json.dumps({"color_mode": "4-Color", "name": "测试 😀", "layer_order": [0, 1, 2]}, ensure_ascii=False))
    keys = ["rgb", "stacks", "metadata_json", "arr_0", "missing", "rgb.npy", "stacks.npy"]
    for compressed in (False, True):
        tag = "compressed" if compressed else "stored"
        add_file(f"LUT npz {tag}", savez_bytes(compressed, rgb=rgb, stacks=stacks, metadata_json=meta), "npz", keys)
        add_file(f"LUT npz without stacks {tag}", savez_bytes(compressed, rgb=rgb, metadata_json=meta), "npz", keys)
        add_file(f"npz with positional arrays {tag}", savez_bytes(compressed, rgb, stacks), "npz", ["arr_0", "arr_1", "arr_2", "rgb"])
        add_file(f"npz of other dtypes {tag}", savez_bytes(compressed, a=np.arange(6, dtype=np.float32).reshape(2, 3),
                                                          b=np.asfortranarray(np.arange(6, dtype=np.int64).reshape(2, 3)),
                                                          c=np.array(["x", "yz"]), d=np.zeros((0, 3)), e=np.array(True)),
                 "npz", ["a", "b", "c", "d", "e"])
        add_file(f"npz with names with dots {tag}", savez_bytes(compressed, **{"a.b": np.arange(3), "c d": np.arange(2)}), "npz",
                 ["a.b", "c d", "a"])
        add_file(f"npz with big arrays {tag}", savez_bytes(compressed, rgb=rng.integers(0, 256, (60, 80, 3)).astype(np.uint8),
                                                         zeros=np.zeros((200, 200), dtype=np.float64)), "npz", ["rgb", "zeros"])
    add_file("empty npz", savez_bytes(False), "npz", ["rgb"])
    # zips written by other programs (no zip64 fields, deflate, directories)
    members = [("rgb.npy", npy_bytes(rgb)), ("stacks.npy", npy_bytes(stacks)), ("metadata_json.npy", npy_bytes(meta))]
    for method, label in ((zipfile.ZIP_STORED, "stored"), (zipfile.ZIP_DEFLATED, "deflate")):
        add_file(f"zip made by zipfile, {label}", zip_bytes(members, method), "npz", keys)
    add_file("zip with duplicate member names", zip_bytes(members + [("rgb.npy", npy_bytes(rgb + np.uint8(1)))]), "npz", ["rgb", "stacks"])
    add_file("zip with a member that is not .npy", zip_bytes(members + [("notes.txt", b"hello")]), "npz", ["rgb", "notes.txt", "notes"])
    add_file("zip member without .npy suffix holding a npy", zip_bytes([("rgb", npy_bytes(rgb))]), "npz", ["rgb"])
    add_file("zip with a directory entry", zip_bytes([("sub/", b""), ("sub/rgb.npy", npy_bytes(rgb))] + members[:1]), "npz", ["rgb", "sub/rgb"])
    add_file("npz with an object array", zip_bytes([("rgb.npy", npy_bytes(rgb)), ("stacks.npy", object_npy())]), "npz", ["rgb", "stacks"])
    add_file("npz with a broken member", zip_bytes([("rgb.npy", npy_bytes(rgb)[:-4]), ("stacks.npy", npy_bytes(stacks))]), "npz", ["rgb", "stacks"])
    add_file("npz with an empty member", zip_bytes([("rgb.npy", b""), ("stacks.npy", npy_bytes(stacks))]), "npz", ["rgb", "stacks"])
    add_file("npz with a text member named rgb.npy", zip_bytes([("rgb.npy", b"hello world")]), "npz", ["rgb"])
    # broken zips
    good = savez_bytes(False, rgb=rgb, stacks=stacks, metadata_json=meta)
    goodz = savez_bytes(True, rgb=rgb, stacks=stacks, metadata_json=meta)
    for label, data in (("good compressed", goodz),):
        for cut in (4, 30, len(data) // 3, len(data) - 40, len(data) - 22, len(data) - 21, len(data) - 1):
            add_file(f"{label} npz cut at {cut}", data[:cut], "npz", ["rgb", "stacks", "metadata_json"])
    for cut in (4, 30, len(good) // 2, len(good) - 30, len(good) - 22, len(good) - 1):
        add_file(f"stored npz cut at {cut}", good[:cut], "npz", ["rgb", "stacks", "metadata_json"])
    add_file("PK magic only", b"PK\x03\x04", "npz", ["rgb"])
    add_file("end of central directory only", b"PK\x05\x06" + b"\x00" * 18, "npz", ["rgb"])
    add_file("zip with random bytes after the PK magic", b"PK\x03\x04" + bytes(rng.integers(0, 256, 200).astype(np.uint8)), "npz", ["rgb"])
    start = good.index(b"rgb.npy") + 7
    bad = bytearray(good)
    bad[start + 70] ^= 0xFF
    add_file("stored npz with a changed data byte (CRC)", bytes(bad), "npz", ["rgb", "stacks", "metadata_json"])
    badz = bytearray(goodz)
    badz[goodz.index(b"rgb.npy") + 7 + 20] ^= 0x55
    add_file("compressed npz with a changed data byte", bytes(badz), "npz", ["rgb", "stacks", "metadata_json"])
    unknown = bytearray(good)
    for offset in range(len(unknown) - 4):
        if unknown[offset:offset + 4] == b"PK\x03\x04":
            unknown[offset + 8:offset + 10] = struct.pack("<H", 99)
            break
    add_file("compression method 99 in the first member", bytes(unknown), "npz", ["rgb", "stacks"])
    add_file("npz followed by extra bytes", good + b"extra bytes", "npz", ["rgb", "stacks"])
    add_file("npz preceded by extra bytes", b"\x00\x00" + good, "npz", ["rgb"])
    add_file("zip with comment", zip_bytes(members) + b"", "npz", ["rgb"])


# ------------------------------------------------------------------ saves

def add_save(name: str, kind: str, arrays: dict[str, np.ndarray]) -> None:
    for key, array in arrays.items():
        inputs[f"s{len(saves):03d}_{key}"] = array
    case: dict[str, Any] = {"label": name, "kind": kind, "keys": list(arrays), "input": f"s{len(saves):03d}"}
    if kind == "save":
        (key, array), = arrays.items()
        data = npy_bytes(array)
        case["npy"] = {"len": len(data), "sha256": sha(data), "head": data[:16].hex()}
        if len(data) <= 260:
            case["npy"]["hex"] = data.hex()
    else:
        positional = [k for k in arrays if k.startswith("arr_")]
        data = savez_bytes(kind == "savez_compressed", **arrays) if not positional else savez_bytes(kind == "savez_compressed", *arrays.values())
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            case["members"] = {
                info.filename: {"method": info.compress_type, "len": info.file_size, "sha256": sha(archive.read(info))}
                for info in archive.infolist()
            }
            case["order"] = [info.filename for info in archive.infolist()]
    saves.append(case)


def make_saves() -> None:
    for dtype in ("?", "u1", "i1", "u2", "i2", "u4", "i4", "u8", "i8", "f4", "f8"):
        add_save(f"save {dtype}", "save", {"a": special(dtype)})
    for shape in ((), (0,), (0, 3), (1,), (7,), (2, 3, 4), (3, 0), (2, 1, 3, 1)):
        count = int(np.prod(shape)) if shape else 1
        add_save(f"save shape {shape}", "save", {"a": (np.arange(count) % 251).astype(np.uint8).reshape(shape)})
    for count in (1, 9, 99, 999, 12345, 3_000_000_000 // 1_000_000):
        add_save(f"save a vector of {count}", "save", {"a": np.zeros(count, dtype=np.uint8)})
    add_save("save 2-D with 5 digits", "save", {"a": np.zeros((12345, 2), dtype=np.uint8)})
    add_save("save Fortran order array", "save", {"a": np.asfortranarray(np.arange(12, dtype=np.int32).reshape(3, 4))})
    add_save("save non contiguous array", "save", {"a": np.arange(36, dtype=np.int16).reshape(6, 6)[::2, ::3]})
    add_save("save 0-d unicode", "save", {"a": np.array(json.dumps({"n": "测试 😀 é"}, ensure_ascii=False))})
    add_save("save unicode array", "save", {"a": np.array(["", "a", "héllo", "😀x"])})
    add_save("save bytes array", "save", {"a": np.array([b"", b"ab", b"a\x00b"], dtype="S3")})
    rgb = rng.integers(0, 256, (6, 3)).astype(np.uint8)
    stacks = rng.integers(-1, 8, (6, 5)).astype(np.int32)
    meta = np.array(json.dumps({"color_mode": "4-Color", "name": "测试 😀"}, ensure_ascii=False))
    for kind in ("savez", "savez_compressed"):
        add_save(f"{kind} LUT", kind, {"rgb": rgb, "stacks": stacks, "metadata_json": meta})
        add_save(f"{kind} rgb and metadata_json", kind, {"rgb": rgb, "metadata_json": meta})
        add_save(f"{kind} positional", kind, {"arr_0": rgb, "arr_1": stacks})
        add_save(f"{kind} of other dtypes", kind, {"a": np.arange(6, dtype=np.float32).reshape(2, 3), "b": np.array(True),
                                                  "c": np.array(["x", "yz"]), "d": np.zeros((0, 3))})


def main() -> None:
    deterministic()
    make_valid()
    make_broken()
    make_npz()
    make_saves()
    OUT.mkdir(parents=True, exist_ok=True)
    save_npz(OUT / "files.npz", **{k: np.frombuffer(v, dtype=np.uint8) for k, v in files.items()})
    save_npz(OUT / "inputs.npz", **inputs)
    (OUT / "cases.json").write_text(json.dumps({"load": cases, "save": saves}, separators=(",", ":"), ensure_ascii=False) + "\n",
                                    encoding="utf-8")
    write_manifest(OUT, source="Synthetic files made by this script from formulas and seeded random numbers",
                   license="AGPL-3.0-only", extra={"numpy": np.__version__})
    total = sum(p.stat().st_size for p in OUT.iterdir())
    differing = sum("bytes" in c for c in cases)
    print(len(cases), "load cases,", differing, "where BytesIO differs from a path;", len(saves), "save cases;", total, "bytes")


if __name__ == "__main__":
    main()
