# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for core/pipeline/preview_color_utils.py.

    tools/oracle/run.sh python tools/oracle/gen_rasterpipe_preview_colors.py

Runs upstream ec3df716 with synthetic palettes and preview mappings. Writes
tests/fixtures/rasterpipe/preview_colors/cases.json. A Python dict is written as a list of [key, value]
pairs, so that int and str keys stay apart: {"dict": [[key, value], ...]}.
"""
from __future__ import annotations

from typing import Any

import numpy as np
from oracle_common import FIXTURES, deterministic, save_json, write_manifest

deterministic()

from config import ColorSystem, LUTMetadata, PaletteEntry
from core.pipeline import preview_color_utils as pcu

OUT = FIXTURES / "rasterpipe" / "preview_colors"


def encode(value: Any) -> Any:
    if isinstance(value, dict):
        return {"dict": [[k, encode(v)] for k, v in value.items()]}
    if isinstance(value, tuple):
        return [encode(v) for v in value]
    if isinstance(value, list):
        return [encode(v) for v in value]
    if isinstance(value, np.ndarray):
        return {"array": value.tolist(), "dtype": value.dtype.name}
    if isinstance(value, float) and not np.isfinite(value):
        return {"float": str(value)}
    return value


def entry(color: str, **fields: Any) -> PaletteEntry:
    return PaletteEntry(color=color, **fields)


def main() -> None:
    resolve: list[dict[str, Any]] = []
    six = ColorSystem.get("6-Color (RYBWGK 1296)")
    slots = ["White", "Red", "Yellow", "Deep Blue", "Green", "Black", "  ", "Mystery"]
    previews = {
        "int keys": {0: [250, 250, 250, 255], 1: "#ff0000", 2: (1, 2, 3)},
        "str keys": {"0": [250, 250, 250, 255], "1": "FF0000", "2": [1.5, 2.5, 254.5, 128]},
        "name keys": {"Red": [9, 9, 9], "Yellow": "#12345", "Deep Blue": [1, 2]},
        "bad values": {0: [256, 0, 0], 1: [-1, 0, 0], 2: ["nan", 1, 2], 3: [float("inf"), 1, 2], 4: "red",
                       5: [True, False, 3, 4, 5]},
        "both keys": {1: [1, 1, 1], "1": [2, 2, 2], "Red": [3, 3, 3]},
        "empty": {},
        "none": None,
    }
    for name, preview in previews.items():
        for material_id in (-1, 0, 1, 2, 3, 4, 5, 6, 7, 8, "2", "x", None, 1.9):
            for conf_name, conf in (("six", six), ("cmyw", ColorSystem.CMYW), ("none", None)):
                result = pcu.resolve_material_preview(
                    material_id=material_id, slot_names=slots, preview_colors=preview, color_conf=conf)
                case = {"preview": name, "material_id": material_id, "color_conf": conf_name,
                        "result": encode([result.material_id, result.material_name, result.rgba, result.source,
                                          result.attempts, result.is_resolved])}
                if not result.is_resolved:
                    case["warning"] = encode(pcu.build_material_preview_warning_extra(
                        result, slot_names=slots, preview_colors=preview, color_conf=conf,
                        material_source="material_archive"))
                resolve.append(case)
    for slot_names in (None, "abc", []):
        result = pcu.resolve_material_preview(material_id=0, slot_names=slot_names, preview_colors={}, color_conf=None)
        resolve.append({"preview": "empty", "material_id": 0, "color_conf": "none", "slot_names": slot_names,
                        "result": encode([result.material_id, result.material_name, result.rgba, result.source,
                                          result.attempts, result.is_resolved])})

    labels = ["  Slot 3: deepBlue (Navy)  ", "channel12-Red", "MATERIAL 1 : Cyan", "white", "Café", "", "a(b)(c)",
              "PLA-Matte Black", "x y z", "slot٣: Red"]
    normalized = [[label, pcu._normalize_color_label(label)] for label in labels]

    palettes = {
        "hex wins": [entry("Red", hex_color="#00ff00"), entry("Blue", hex_color="bad")],
        "canonical": [entry("Blue"), entry("Deep Blue"), entry("Black"), entry("Cyan", color_name="Sky")],
        "fuzzy": [entry("Bright yellow tone"), entry("Magentaish"), entry("Unknown", material="Green PLA"),
                  entry("Totally", color_name="Light Cyan"), entry("Nothing")],
        "empty": [],
    }
    built = []
    for name, palette in palettes.items():
        for conf_name, conf in (("six", six), ("cmyw", ColorSystem.CMYW), ("bw", ColorSystem.get("BW")),
                                ("bare", {"preview": {0: [1, 2, 3, 4]}})):
            built.append({"palette": name, "color_conf": conf_name,
                          "entries": [[e.color, e.material, e.hex_color, e.color_name] for e in palette],
                          "result": encode(pcu.build_palette_preview_colors(palette, conf))})

    materials = []
    for name, metadata, slot_names in [
        ("palette", LUTMetadata(palette=[entry("Red", material=" PETG "), entry("Blue", material="")],
                                extensions={"native_material_type": "PLA Matte"}), []),
        ("native", LUTMetadata(extensions={"source_kind": "colordb_backed", "native_material_type": " TPU "}),
         ["Red", "Blue"]),
        ("standard", LUTMetadata(), ["White", "Red"]),
        ("standard with type", LUTMetadata(extensions={"native_material_type": "PETG"}), ["White"]),
        ("package", LUTMetadata(extensions={"source_kind": "predictive_package"}), ["A"]),
    ]:
        palette = [[e.color, e.material, e.hex_color, e.color_name] for e in metadata.palette]
        materials.append({"name": name, "palette": palette, "extensions": encode(dict(metadata.extensions)),
                          "slot_names": slot_names,
                          "result": encode(pcu.build_lut_material_types(metadata, slot_names))})

    save_json(OUT / "cases.json", {
        "slots": slots, "previews": {k: encode(v) for k, v in previews.items()},
        "resolve": resolve, "normalized": normalized, "built": built, "materials": materials,
        "canonical": encode(pcu._get_canonical_color_lookup()),
    })
    write_manifest(OUT, source="Upstream ec3df716 results for synthetic palettes", license="AGPL-3.0-only")
    print(len(resolve), "resolutions,", len(built), "palettes,", len(materials), "material sets")
    print(sorted({c["result"][3] for c in resolve}))


if __name__ == "__main__":
    main()
