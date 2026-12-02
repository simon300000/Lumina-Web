# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for the material-archive backing slots of core/converter.py:
_resolve_material_archive_backing_color_id and _resolve_converter_backing_color_ids.

    tools/oracle/run.sh python tools/oracle/gen_rasterpipe_archive_backing.py

Runs upstream ec3df716. Writes tests/fixtures/rasterpipe/archive_backing/cases.json: for each call the arguments
and the result, or the error class and message.
"""
from __future__ import annotations

from typing import Any

from oracle_common import FIXTURES, deterministic, save_json, write_manifest

deterministic()

from core import converter

OUT = FIXTURES / "rasterpipe" / "archive_backing"

selections: list[Any] = [
    None, [], ["Bambu_PLA_Basic_Black", "Bambu_PLA_Basic_White", "Bambu_PLA_Red"], ["Red", "Blue"],
    ["Jade White", "Black"], ["a", "b", "c", "d"], ("x", "snow"),
]
indexes: list[Any] = [None, 0, 1, 2, 3, -1, "1", "x", 1.7, True]


def call(fn, *args: Any) -> dict[str, Any]:
    try:
        return {"args": list(args), "result": fn(*args)}
    except Exception as e:  # noqa: BLE001 - recorded
        return {"args": list(args), "error": {"type": type(e).__name__, "message": str(e)}}


single = [call(converter._resolve_material_archive_backing_color_id, s, i) for s in selections for i in indexes]
pairs = [
    call(converter._resolve_converter_backing_color_ids, source, s, i, backing, separate)
    for source in ["material_archive", "lut"]
    for s in [None, ["Black", "White", "Red"], ["a", "b"]]
    for i in [None, 0, 2, 5]
    for backing in [0, 3]
    for separate in [None, 1]
]
save_json(OUT / "cases.json", {"single": single, "pairs": pairs})
write_manifest(OUT, source="Upstream ec3df716 results", license="AGPL-3.0-only")
