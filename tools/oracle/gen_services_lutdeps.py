# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for the LUT part of `core.resource_contribution.prepare_contribution`.

    tools/oracle/run.sh python tools/oracle/gen_services_lutdeps.py

Runs the original `prepare_contribution("luts", key)` with the real `LutParser`, `filament_display` and
`lut_board_preview` on the shared LUT samples and on keyed JSON files made here, whose metadata exercises the
display projection (filament slots, links, attribution, nested dicts with integer-like keys, page fields, block
size, source kind, an integral layer height). Only `LUTManager.get_lut_path` is replaced, so that the keys point
at these files. Nothing uses the network.

Comparison rules (written before any web result existed): everything is exact. For each case the web result must
have the same error type and message, or the same fingerprint, file names and bytes, resource ID, byte count, and
the same `display` and `compatibility` as JSON text with sorted keys (keeping the difference between 1 and 1.0).
"""
from __future__ import annotations

import base64
import json
import shutil
from pathlib import Path
from typing import Any

from oracle_common import DATA, FIXTURES, deterministic, save_json, write_manifest

deterministic()

import numpy as np

from config import LUTMetadata, PaletteEntry
from core import resource_contribution as core
from core.resource_contribution import PreparedContribution
from utils.lut_manager import LUTManager

ROOT = DATA / "lutdeps"
shutil.rmtree(ROOT, ignore_errors=True)
FOLDER = ROOT / "luts"
FOLDER.mkdir(parents=True)
OUT = FIXTURES / "services" / "lutdeps"
shutil.rmtree(OUT, ignore_errors=True)


def b64(data: bytes) -> str:
    return base64.b64encode(data).decode("ascii")


def describe(prepared: PreparedContribution) -> dict[str, Any]:
    return {
        "kind": prepared.kind, "key": prepared.key, "fingerprint": prepared.fingerprint,
        "display": json.dumps(prepared.display, sort_keys=True),
        "compatibility": json.dumps(prepared.compatibility, sort_keys=True),
        "files": [[name, b64(data)] for name, data in prepared.files.items()], "resource_id": prepared.resource_id,
        "bytes": prepared.summary()["bytes"],
    }


def outcome(fn: Any) -> dict[str, Any]:
    try:
        return {"value": fn()}
    except Exception as exc:
        return {"error": type(exc).__name__, "message": str(exc)}


SHARED = ("bw.npy", "cmyw4.npy", "cmyw6.npy", "ext5.npy", "max8.npy", "merged.npz", "merged_plain.npz",
          "model_package.msgpack", "rybw4.npy", "rybw4_flat.json", "rybw4_keyed.json", "rybw4_keyed.msgpack",
          "rybw6.npy", "bad_syntax.json")
for name in SHARED:
    shutil.copy(FIXTURES / "common" / "luts" / name, FOLDER / name)

COLORS = np.arange(96, dtype=np.uint8).reshape(32, 3)
STACKS = np.array([[index >> bit & 1 for bit in range(5)] for index in range(32)], dtype=np.int32)


def keyed(name: str, extra: dict[str, Any], palette: list[PaletteEntry] | None = None,
          color_mode: str = "BW (Black & White)") -> None:
    metadata = LUTMetadata(color_mode=color_mode, palette=palette or [
        PaletteEntry(color="White"), PaletteEntry(color="Black")])
    path = FOLDER / name
    LUTManager.save_keyed_json(str(path), COLORS, STACKS, metadata)
    document = json.loads(path.read_text())
    document.update(extra)
    path.write_text(json.dumps(document, ensure_ascii=False))


LINKS = [
    {"url": " https://shop.example/white ", "label": " Shop ", "market": "EU", "ignored": 1},
    {"url": "javascript:alert(1)", "label": "bad"},
    {"url": "https://user:pw@shop.example/x"},
    {"url": "http://[bad"},
    {"label": "no url"},
]
keyed("rich.json", {
    "manufacturer": "Acme", "type": "PETG", "layer_height_mm": 1,
    "brand": "Acme", "vendor": "Acme Inc", "series": "Pro", "description": "/home/someone/luts/rich.json",
    "localized_names": {"2": "zwei", "1": "eins", "zh": "名"}, "brand_identity": {"10": "x", "9": "y"},
    "aliases": ["A", "B"], "purchase_links": LINKS, "license": "CC-BY-4.0",
    "attribution": {"relationship": "adapted", "original_author": " Someone ", "source_url": "https://example.org/a",
                    "rights_basis": "CC BY 4.0"},
    "filaments": [
        {"slot": 1, "brand": "Black Brand", "color_code": "B1", "purchase_links": LINKS, "secret": "x"},
        {"slot": 0, "brand": "White Brand", "color_code": "W1", "color_name": "Snow", "rgb": [250, 250, 250]},
    ],
    "block_size_mm": 4, "gap_mm": 1.0, "source_path": "/Users/someone/scan.png",
}, palette=[PaletteEntry(color="White", hex_color="#FAFAFA", color_name="Pure White"),
            PaletteEntry(color="Black", hex_color="#101010")])
keyed("slot_float.json", {"filaments": [{"slot": 0, "brand": "W"}, {"slot": 1.0, "brand": "B"}]})
keyed("slot_extra.json", {"filaments": [{"slot": 0}, {"slot": 1}, {"slot": 2}]})
keyed("slot_bool.json", {"filaments": [{"slot": 0}, {"slot": True}]})
keyed("bad_attribution.json", {"attribution": {"relationship": "stolen"}, "filaments": "x"})
keyed("previews.json", {
    "preview_swatches": {"source": "measured", "black": ["#000000", "#111111", [1, 2, 3]],
                         "white": [{"hex": "ffffff"}, {"rgb": [9, 9, 9]}, {"bgr": [1, 2, 3]}], "board_thickness_mm": 2},
    "palette_rgb": [[1, 2, 3], [4, 5, 6]],
    "lut_board_preview": {"family": "board", "set_size": 1, "pages": []},
})
keyed("predictive.json", {"source_kind": "predictive_model", "page_index": 1, "total_pages": 2})
keyed("pages.json", {"page_index": 1, "total_pages": 2, "block_size": 3.5, "gap": 200})
keyed("no_manufacturer.json", {"manufacturer": None, "type": 5, "display": {"brand": "Inner"}})

LUTS = {path.name: path for path in sorted(FOLDER.iterdir())}
LUTManager.get_lut_path = staticmethod(lambda key: str(LUTS[key]) if key in LUTS else None)


def main() -> None:
    cases = []
    for key in [*LUTS, "missing"]:
        result = outcome(lambda: describe(core.prepare_contribution("luts", key)))
        files = {LUTS[key].name: b64(LUTS[key].read_bytes())} if key in LUTS else {}
        cases.append({"key": key, "files": files, **result})
    save_json(OUT / "prepare.json", cases)
    write_manifest(OUT, source="Made by this script with the original Lumina Studio code @ ec3df716",
                   license="AGPL-3.0-only")


main()
