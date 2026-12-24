# SPDX-License-Identifier: AGPL-3.0-only
"""Generate references for ``web/src/core/zip_budget.ts``.

Run with ``tools/oracle/run.sh python tools/oracle/gen_zip_budget.py``.
"""
from __future__ import annotations

import base64
import io
import struct
import zipfile
from typing import Any
from unittest import mock

from oracle_common import FIXTURES, deterministic, save_json

deterministic()

from core.errors import CoreError
from core.zip_budget import ZipBudget, check_zip_archive_size, preflight_zip_directory


def archive(members: dict[str, bytes], method: int = zipfile.ZIP_DEFLATED, comment: bytes = b"") -> bytearray:
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", method) as target:
        for name, data in members.items():
            target.writestr(zipfile.ZipInfo(name), data, method)
        target.comment = comment
    return bytearray(out.getvalue())


def patched(data: bytearray, offset: int, fmt: str, *values: int) -> bytearray:
    result = bytearray(data)
    struct.pack_into(fmt, result, offset, *values)
    return result


def outcome(run: Any) -> Any:
    try:
        return {"result": run()}
    except (CoreError, zipfile.BadZipFile) as exc:
        return {"error": type(exc).__name__, "message": str(exc), "code": getattr(exc, "error_type", None)}


def entries(data: bytes) -> Any:
    with zipfile.ZipFile(io.BytesIO(data)) as source:
        return source.infolist()


def extract(data: bytes, limits: tuple[int, int, int], selected: list[str] | None) -> Any:
    """The way upstream uses it: preflight, then read the selected members."""
    budget = ZipBudget(*limits)
    with zipfile.ZipFile(io.BytesIO(data)) as source:
        budget.preflight(source.infolist(), selected_parts=None if selected is None else set(selected))
        sizes = [sum(map(len, budget.chunks(source, member))) for member in source.infolist()
                 if selected is None or member.filename in selected]
    return {"sizes": sizes, "expanded_bytes": budget.expanded_bytes}


plain = archive({"a.txt": b"a" * 100, "b.txt": bytes(range(256)) * 4, "empty": b""})
stored = archive({"a.txt": b"a" * 100, "b.txt": b"b" * 50}, zipfile.ZIP_STORED)
eocd = len(plain) - 22
directory = struct.unpack_from("<L", plain, eocd + 16)[0]
second = directory + 46 + len("a.txt")
with mock.patch.object(zipfile, "ZIP64_LIMIT", 10):
    zip64 = archive({"a.txt": b"a" * 100, "b.txt": b"b" * 50})

ARCHIVES: dict[str, bytes] = {
    "plain": plain,
    "stored": stored,
    "comment": archive({"a.txt": b"a" * 100}, comment=b"PK comment" * 20),
    "prefixed": bytes(1000) + plain,
    "zip64": zip64,
    "zip64_prefixed": bytes(1000) + zip64,
    "bzip2": archive({"a.txt": b"a" * 100}, zipfile.ZIP_BZIP2),
    "no_end": plain[:-22],
    "empty_file": b"",
    "text": b"not a zip" * 20,
    "count_too_small": patched(plain, eocd + 8, "<HH", 1, 1),
    "directory_too_large": patched(plain, eocd + 12, "<L", 8 * 1024**2 + 1),
    "directory_before_file": patched(plain, eocd + 12, "<L", len(plain)),
    "bad_signature": patched(plain, second, "<L", 0),
    "long_comment_field": patched(plain, directory + 32, "<H", 5000),
    # The declared size of a.txt is wrong in the directory.
    "declared_smaller": patched(plain, directory + 24, "<L", 10),
    "declared_larger": patched(plain, directory + 24, "<L", 200),
    "stored_declared_smaller": patched(stored, struct.unpack_from("<L", stored, len(stored) - 6)[0] + 24, "<L", 10),
    "bad_crc": patched(plain, directory + 16, "<L", 1),
    "encrypted_flag": patched(plain, directory + 8, "<H", 1),
    "broken_data": patched(plain, 30 + len("a.txt"), "<B", 0xFF),
}
LIMITS: list[tuple[tuple[int, int, int], list[str] | None]] = [
    ((3, 1024, 1124), None), ((2, 1024, 5000), None), ((3, 1023, 5000), None), ((3, 1024, 1123), None),
    ((3, 100, 5000), ["a.txt"]), ((3, 50, 5000), ["a.txt"]), ((3, 100, 1124), ["a.txt"]), ((3, 100, 1123), ["a.txt"]),
]

cases = []
for name, data in ARCHIVES.items():
    data = bytes(data)
    item: dict[str, Any] = {"name": name, "data": base64.b64encode(data).decode(), "preflight": {}, "extract": []}
    for limit in (1, 2, 3):
        item["preflight"][str(limit)] = outcome(lambda: preflight_zip_directory(io.BytesIO(data), limit))
    try:
        entries(data)
    except zipfile.BadZipFile:
        pass
    else:
        item["extract"] = [
            {"limits": limits, "selected": selected, **outcome(lambda: extract(data, limits, selected))}
            for limits, selected in LIMITS
        ]
    cases.append(item)

save_json(FIXTURES / "engine" / "zip_budget.json", {
    "archive_size": [outcome(lambda: check_zip_archive_size(size, 10)) for size in (10, 11)],
    "cases": cases,
})
