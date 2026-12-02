# SPDX-License-Identifier: AGPL-3.0-only
"""Generate the inheritance and messages of the Python errors in ``web/src/engine/errors.ts``.

Run with ``tools/oracle/run.sh python tools/oracle/gen_errors.py``.
"""

from __future__ import annotations

import binascii
import decimal
import gzip
import json
import lzma
import struct
import xml.etree.ElementTree as ET
import zipfile
import zlib
from pathlib import Path
from typing import Any

import numpy as np
import PIL
from PIL import Image

OUT = Path(__file__).resolve().parents[2] / "tests" / "fixtures" / "engine" / "errors.json"

CLASSES: dict[str, type[BaseException]] = {
    item.__name__: item
    for item in (
        ValueError, TypeError, SyntaxError, AttributeError, LookupError, KeyError, IndexError, ArithmeticError,
        OverflowError, RuntimeError, NotImplementedError, RecursionError, MemoryError, EOFError, ImportError,
        ModuleNotFoundError, OSError, FileNotFoundError, FileExistsError, NotADirectoryError, IsADirectoryError, PermissionError,
        TimeoutError, UnicodeError, UnicodeDecodeError, UnicodeEncodeError, json.JSONDecodeError,
        decimal.InvalidOperation, zipfile.BadZipFile, zipfile.LargeZipFile, ZeroDivisionError, NameError,
        UnboundLocalError, SystemError, UserWarning, ET.ParseError, np.linalg.LinAlgError,
        PIL.UnidentifiedImageError, Image.DecompressionBombError, Image.DecompressionBombWarning,
    )
} | {
    "binascii.Error": binascii.Error, "struct.error": struct.error, "zlib.error": zlib.error,
    "_lzma.LZMAError": lzma.LZMAError, "gzip.BadGzipFile": gzip.BadGzipFile,
}


def message_cases() -> list[dict[str, Any]]:
    cases: list[dict[str, Any]] = []
    keys: list[list[Any]] = [
        [], ["a"], ["a", 1], ["it's"], ['say "x"'], ["it's \"x\""], ["中\n\r\t\\\x00\x7f\x85 　​😀"],
        [5], [-1.5], [True], [None], [["a", 1]], [["a"]], [""],
    ]
    for args in keys:
        # JSON has no tuples. A list inside `args` stands for a tuple key.
        error = KeyError(*(tuple(item) if isinstance(item, list) else item for item in args))
        cases.append({"type": "KeyError", "args": args, "message": str(error)})
    os_args: list[list[Any]] = [
        ["plain"], [28, "No space left on device"], [2, "No such file or directory", "dir/it's.txt"],
    ]
    for args in os_args:
        for error_type in (OSError, PermissionError):
            error: Any = error_type(*args)
            if type(error) is not error_type:
                continue  # OSError(errno) selects a subclass. TypeScript code creates that subclass directly.
            cases.append({
                "type": error_type.__name__, "args": args, "message": str(error),
                "fields": {"errno": error.errno, "strerror": error.strerror, "filename": error.filename},
            })
    cases.append({
        "type": "FileNotFoundError", "args": os_args[2], "message": str(FileNotFoundError(*os_args[2])),
        "fields": {"errno": 2, "strerror": os_args[2][1], "filename": os_args[2][2]},
    })
    for doc, position in (("", 0), ('{"a":\n x}', 7), ("😀\n\n😀x", 4), ("a\n", 1), ("a\n", 2)):
        json_error = json.JSONDecodeError("Expecting value", doc, position)
        cases.append({
            "type": "JSONDecodeError", "args": ["Expecting value", doc, position], "message": str(json_error),
            "fields": {
                "msg": json_error.msg, "doc": doc, "pos": position,
                "lineno": json_error.lineno, "colno": json_error.colno,
            },
        })
    for start, end in ((2, 3), (0, 2)):
        decode_args = ["utf-8", [97, 98, 255], start, end, "invalid start byte"]
        decode_error = UnicodeDecodeError("utf-8", bytes(decode_args[1]), start, end, "invalid start byte")
        cases.append({"type": "UnicodeDecodeError", "args": decode_args, "message": str(decode_error)})
    for text, start, end in (("aé", 1, 2), ("中", 0, 1), ("a😀", 1, 2), ("é中", 0, 2)):
        encode_args: list[Any] = ["ascii", text, start, end, "ordinal not in range(128)"]
        cases.append({
            "type": "UnicodeEncodeError", "args": encode_args, "message": str(UnicodeEncodeError(*encode_args)),
        })
    return cases


def main() -> None:
    classes = {
        name: {
            "name": error_class.__name__,
            "bases": sorted(
                other for other, other_class in CLASSES.items()
                if other != name and issubclass(error_class, other_class)
            ),
        }
        for name, error_class in CLASSES.items()
    }
    OUT.write_text(
        json.dumps({"classes": classes, "messages": message_cases()}, ensure_ascii=False, indent=1) + "\n",
        encoding="utf-8",
    )
    print(f"{len(classes)} classes")


if __name__ == "__main__":
    main()
