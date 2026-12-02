# SPDX-License-Identifier: AGPL-3.0-only
"""Reference results of LUTManager.get_source_catalog() and resolve_source_selection().

    tools/oracle/run.sh python tools/oracle/gen_lut_sources.py

Sources are the LUT library of tests/fixtures/lut/library and the bundled data of upstream (read, never copied).
Temporary files get random names: they are compared by what loading them gives, and their paths are written as
"<temp>". The comparison rules are in web/test/lut_sources.test.ts.
"""
from __future__ import annotations

import hashlib
import json
import re
from pathlib import Path
from typing import Any, Callable

from oracle_common import FIXTURES, UPSTREAM, array_digest, deterministic, save_json

deterministic()

import config
from utils.lut_manager import LUTManager

LIBRARY = FIXTURES / "lut" / "library"
TEMP = Path(config.TEMP_DIR).resolve()


def local(text: str) -> str:
    text = re.sub(re.escape(str(TEMP)) + r"/[^\"'\]]+", "<temp>", text)
    for root in (LIBRARY, UPSTREAM.resolve()):
        text = text.replace(str(root) + "/", "")
    assert "/Users/" not in text and "/private/" not in text, "a local path is left"
    return text


def attempt(function: Callable[[], Any]) -> Any:
    try:
        return {"value": function()}
    except Exception as exc:
        return {"error": [type(exc).__name__, local(str(exc))]}


def loaded(path: str) -> Any:
    rgb, stacks, metadata = LUTManager.load_lut_with_metadata(path)
    text = local(json.dumps(metadata.to_dict(), ensure_ascii=False, default=lambda value: {"$bytes": value.hex()}))
    return {
        "suffix": Path(path).suffix,
        "rgb": array_digest(rgb),
        "stacks": None if stacks is None else array_digest(stacks),
        "metadata": text if len(text) < 100_000 else {"sha256": hashlib.sha256(text.encode("utf-8")).hexdigest(), "length": len(text)},
    }


def resolve(**selection: Any) -> Any:
    path, name = LUTManager.resolve_source_selection(**selection)
    temporary = Path(path).resolve().is_relative_to(TEMP)
    return {"path": "<temp>" if temporary else local(path), "name": name, "temporary": temporary, "load": loaded(path)}


LUTManager.LUT_PRESET_DIR = str(LIBRARY / "lut-preset")
LUTManager.invalidate_preset_cache()

catalog = LUTManager.get_source_catalog()
CASES: list[dict[str, Any]] = [
    {"source_kind": "legacy_single", "lut_name": "Custom - keyed"},
    {"source_kind": "legacy_single", "lut_name": "missing"},
    {"source_kind": "legacy_single"},
    {"source_kind": "legacy_multi", "lut_names": ["RYBW top", "BW 黑白"]},
    {"source_kind": "legacy_multi", "lut_name": "BW 黑白", "lut_names": ["RYBW top", " BW 黑白 ", ""]},
    {"source_kind": "legacy_multi", "lut_names": ["RYBW top", "sub - dir - CMYW 6-color"]},
    {"source_kind": "legacy_multi", "lut_names": ["Custom - keyed", "Custom - keyed6"]},
    {"source_kind": "legacy_multi", "lut_names": ["Custom - keyed", "RYBW top"]},
    {"source_kind": "legacy_multi", "lut_names": ["Custom - flat", "Custom - flat_numeric"]},
    {"source_kind": "legacy_multi", "lut_names": ["RYBW top", "missing"]},
    {"source_kind": "legacy_multi", "lut_names": ["Custom - empty"]},
    {"source_kind": "legacy_multi", "lut_names": ["Custom - int64"]},
    {"source_kind": "legacy_multi", "lut_names": []},
    {"source_kind": "native_bundle", "vendor": "BambuLab", "material_type": "PLA"},
    {"source_kind": "native_bundle", "vendor": "BambuLab", "material_type": "PLA", "db_names": ["RYBW_008_5L.json", "RYBW_008_5L.json"]},
    {"source_kind": "native_bundle", "vendor": "BambuLab", "material_type": "PLA", "db_names": ["x.json"]},
    {"source_kind": "native_bundle", "vendor": "BambuLab", "material_type": "PETG"},
    {"source_kind": "native_bundle", "vendor": "BambuLab"},
    {"source_kind": "other", "lut_name": "x"},
]
results = [[case, attempt(lambda: resolve(**case))] for case in CASES]

out = {"catalog": json.loads(local(json.dumps(catalog, ensure_ascii=False))), "results": results}
text = json.dumps(out, ensure_ascii=False)
assert "/Users/" not in text and "/private/" not in text, "a local path is left"
save_json(FIXTURES / "lut" / "sources.json", out)
print(len(CASES), "selections;", sum("error" in r for _, r in results), "errors")
