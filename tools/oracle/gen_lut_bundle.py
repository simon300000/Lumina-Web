# SPDX-License-Identifier: AGPL-3.0-only
"""Reference results of select_native_db_paths_for_mode() and LUTManager.load_native_bundle_exact_lookup().

    tools/oracle/run.sh python tools/oracle/gen_lut_bundle.py

They read the bundled ColorDBs of upstream (assets/native_sources/ChromaPrint3D), which are never copied: only
digests of the results are stored. The comparison rules are in web/test/lut_bundle.test.ts.
"""
from __future__ import annotations

import json
from pathlib import Path
from typing import Any, Callable

import msgpack

from oracle_common import FIXTURES, UPSTREAM, array_digest, deterministic, save_json

deterministic()

from config import LUTMetadata
from core.native_reference import select_native_db_paths_for_mode
from utils.lut_manager import LUTManager

LIBRARY = FIXTURES / "lut" / "library"
DBS = "assets/native_sources/ChromaPrint3D/data/dbs/PLA/BambuLab"
DB_FILES = [f"{DBS}/{name}" for name in ("CMYW_008_5L.json", "RYBWCMKG_004_10L_001.json", "RYBWCMKG_008_5L_001.json", "RYBW_008_5L.json")]
ALL = DB_FILES + ["lut-preset/Custom/keyed_count.json", "lut-preset/Custom/none.json", "lut-preset/Custom/keyed.json"]
KEYS = msgpack.unpackb((UPSTREAM / "assets/native_sources/ChromaPrint3D/data/model_packs/bambulab_pla.msgpack").read_bytes(), raw=False)["channel_keys"]


def absolute(path: str) -> str:
    return str((LIBRARY if path.startswith("lut-preset/") else UPSTREAM) / path)


def local(value: Any) -> Any:
    if isinstance(value, dict):
        return {key: local(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [local(item) for item in value]
    if isinstance(value, str):
        for root in (LIBRARY, UPSTREAM.resolve()):
            value = value.replace(str(root) + "/", "")
        assert "/Users/" not in value and "/private/" not in value, "a local path is left"
    return value


def attempt(function: Callable[[], Any]) -> Any:
    try:
        return {"value": function()}
    except Exception as exc:
        return {"error": [type(exc).__name__, local(str(exc))]}


LUTManager.LUT_PRESET_DIR = str(LIBRARY / "lut-preset")
MODES = [(5, 0.08, "Top2Bottom"), (5, 0.08, "Bottom2Top"), (10, 0.04, "Top2Bottom"), (5, 0.04, None), (6, 0.08, None),
         (3, 0.16, "Top2Bottom"), (2, 0.24, "Top2Bottom"), (5, 0.0805, None)]
KEY_SETS = {"all": KEYS, "four": KEYS[:4], "none": None, "other": ["White|PLA Basic", "Cyan|x"]}

select = []
for name, keys in KEY_SETS.items():
    for layers, height, order in MODES:
        result = attempt(lambda: list(select_native_db_paths_for_mode(
            [absolute(path) for path in ALL], color_layers=layers, layer_height_mm=height, expected_channel_keys=keys,
            layer_order=order)))
        select.append([name, [layers, height, order], local(result)])

lookups = []
for keys_name in ("all", "four", "none"):
    for explicit in (False, True):
        for paths in (DB_FILES, DB_FILES[::-1] + ["lut-preset/Custom/keyed_count.json"]):
            extensions: dict[str, Any] = {"native_db_paths": [absolute(path) for path in paths], "native_db_subset_explicit": explicit}
            if KEY_SETS[keys_name] is not None:
                extensions["native_channel_keys"] = KEY_SETS[keys_name]
            metadata = LUTMetadata(extensions=extensions, base_channel_idx=2, layer_order="Bottom2Top")
            for layers, height, order in MODES:
                def run() -> Any:
                    found = LUTManager.load_native_bundle_exact_lookup(metadata, color_layers=layers, layer_height_mm=height, layer_order=order)
                    return None if found is None else [array_digest(found[0]), array_digest(found[1]), list(found[1].shape)]
                lookups.append([keys_name, explicit, local(paths), [layers, height, order], attempt(run)])
lookups.append(["empty", False, [], [5, 0.08, None], attempt(lambda: LUTManager.load_native_bundle_exact_lookup(
    LUTMetadata(), color_layers=5, layer_height_mm=0.08))])

result = {"keys": KEYS, "select": select, "lookups": lookups}
# Checked before anything is written.
text = json.dumps(result, ensure_ascii=False)
assert "/Users/" not in text and "/private/" not in text, "a local path is left"
save_json(FIXTURES / "lut" / "bundle.json", result)
print(len(select), "selections,", len(lookups), "lookups")
