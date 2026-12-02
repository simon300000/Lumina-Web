# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for core/naming.py and core/preview_sizing.py.

    tools/oracle/run.sh python tools/oracle/gen_rasterpipe_names.py

Runs upstream ec3df716 with synthetic names, a fixed local time and a fixed UUID. Writes
tests/fixtures/rasterpipe/names/cases.json: one entry per call.
"""
from __future__ import annotations

import uuid
from datetime import datetime
from typing import Any
from unittest import mock

from oracle_common import FIXTURES, deterministic, save_json, write_manifest

deterministic()

from config import ModelingMode
from core import naming, preview_sizing

OUT = FIXTURES / "rasterpipe" / "names"
TIME = (2026, 3, 5, 7, 8, 9)
UUID = "0f1e2d3c-4b5a-4678-9abc-def012345678"
cases: list[dict[str, Any]] = []


class FixedDatetime(datetime):
    @classmethod
    def now(cls, tz=None):
        return cls(*TIME)


def call(module: Any, fn: str, *args: Any, **kwargs: Any) -> None:
    values = [a.value if isinstance(a, ModelingMode) else a for a in args]
    result = getattr(module, fn)(*args, **kwargs)
    cases.append({"fn": fn, "args": values + list(kwargs.values()),
                  "result": list(result) if isinstance(result, tuple) else result})


def main() -> None:
    names = [
        "photo", "", "   ", " \t　photo \x1c ", 'a<b>c:d"e/f\\g|h?i*j', "tmpq7esd8mm_photo", "tmp123_x",
        "tmp1234_x", "tmpabcdefghijkl_x", "tmpabcdefghijklm_x", "TMPabcd_x", "tmpabcd_tmpefgh_x", " tmpabcd_x",
        "tmpabcd_", "中文 名称", "a\nb", "😀.png", ".hidden.", "con",
    ]
    colors = [*naming.COLOR_MODE_TAGS, "unknown", "", "constructor", "toString"]
    with mock.patch.object(naming, "datetime", FixedDatetime), \
         mock.patch.object(naming.uuid, "uuid4", lambda: uuid.UUID(UUID)):
        for name in names:
            call(naming, "generate_model_filename", name, ModelingMode.PIXEL, "BW")
            call(naming, "generate_preview_filename", name)
        for color in colors:
            call(naming, "generate_model_filename", "x", ModelingMode.HIGH_FIDELITY, color)
            call(naming, "generate_calibration_filename", color)
        for mode in [*ModelingMode, "pixel", "unknown", "constructor"]:
            call(naming, "generate_model_filename", "x", mode, "RYBW", extension=".zip")
        call(naming, "generate_preview_filename", "x", extension=".png")
        call(naming, "generate_calibration_filename", "8-Color", "Full/Kit", ".zip")
        for session in [None, "", "abc", "0123456789", "a/b:c*d?e", "😀😀😀😀😀😀😀😀😀"]:
            call(naming, "generate_segmented_glb_filename", session)
        call(naming, "generate_segmented_glb_filename", "abc", extension=".x")

        reserved = ["con", "CON", "Con.txt", "con .txt", "con  ", "console", "con_", "PRN", "aux.", "nul.a.b", "COM1",
                    "com0", "com¹", "LPT³.x", "lpt9", "lpt10", "tmpabcd_con", "con\x00", "cın"]
        long = ["a" * 250, "a" * 251, "a" * 252, "中" * 83, "中" * 84, "a" + "中" * 84, "ab" + "中" * 84, "é" * 126,
                "😀" * 62 + "abc", "😀" * 63, "a" * 250 + ". .", "a" * 249 + " .b", "con." + "a" * 247,
                "con." + "a" * 246, "con." + "中" * 90, " ." * 200]
        for name in [None, *names, *reserved, *long, "...", " . . ", "\x00\x1f\x7f", "\x00a\x7f", "a\u0080b",
                     "<>", "tmpabcd_...", "name.3mf", "..a..", "﻿a", "​a "]:
            call(naming, "generate_preserved_upload_3mf_filename", name)

    for width, height in [(1600, 1600), (1601, 1600), (1600, 1601), (3200, 1), (1, 3200), (3201, 1001), (4000, 3000),
                          (0, 0), (1, 1), (6400, 2), (6400, 6), (6400, 10), (12345, 6789), (100000, 1)]:
        call(preview_sizing, "preview_dimensions", width, height)
        for limit in (0, -1, 1, 2, 5, 800, 1600, 100.9):
            call(preview_sizing, "preview_dimensions", width, height, max_edge=limit)

    save_json(OUT / "cases.json", {"time": list(TIME), "uuid": UUID, "cases": cases})
    write_manifest(OUT, source="Upstream ec3df716 results for synthetic input", license="AGPL-3.0-only")
    print(len(cases), "cases,", (OUT / "cases.json").stat().st_size, "bytes")


if __name__ == "__main__":
    main()
