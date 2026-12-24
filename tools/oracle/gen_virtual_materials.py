# SPDX-License-Identifier: AGPL-3.0-only
"""Generates tests/fixtures/virtual_materials/cases.json from core/recipe_virtual_materials.py: the registry with an
independent backing slot, physical_palette_length and extend_virtual_palette.

Run: tools/oracle/run.sh python tools/oracle/gen_virtual_materials.py
"""
from __future__ import annotations

import copy
from typing import Any

from oracle_common import FIXTURES, deterministic, save_json, write_manifest

from core.recipe_virtual_materials import build_virtual_material_registry, extend_virtual_palette, physical_palette_length

OUT = FIXTURES / "virtual_materials"
deterministic()

SILVER = {"name": "Silver", "hex": "#8899AA"}
GOLD = {"name": "Gold", "hex": "FFD700"}
OVERRIDES = [{"region_id": "a", "virtual_materials": [SILVER, GOLD]}, {"region_id": "b", "virtual_materials": [GOLD]}]


def pairs(value: Any) -> Any:
    """JSON has no int keys: a dict of colours becomes a list of [index, colour]."""
    return [[key, color] for key, color in value.items()]


def cache_json(cache: dict[str, Any]) -> dict[str, Any]:
    result = copy.deepcopy(cache)
    if result.get("preview_colors") is not None:
        result["preview_colors"] = pairs(result["preview_colors"])
    if result.get("color_conf") and "preview" in result["color_conf"]:
        result["color_conf"]["preview"] = pairs(result["color_conf"]["preview"])
    return result


registries = []
for physical, recipe in [(4, None), (4, 4), (5, 4), (3, 2)]:
    registry, regions = build_virtual_material_registry(OVERRIDES, physical, recipe_channels=recipe)
    registries.append({"physical": physical, "recipe": recipe, "registry": registry,
                       "regions": {region: list(channels.items()) for region, channels in regions.items()}})

lengths = [[source, channels, physical_palette_length(source, channels)] for source, channels in [
    ({}, 4),
    ({"selected_materials": ["a", "b"], "material_source": "lut"}, 4),
    ({"selected_materials": [], "material_source": "material_archive"}, 4),
    ({"selected_materials": ["a", "b"], "material_source": "material_archive"}, 4),
    ({"selected_materials": ["a", "b"], "material_source": "material_archive", "material_backing_material_dir_name": "c"}, 2),
    ({"selected_materials": ["a", "b"], "material_source": "material_archive", "material_backing_material_dir_name": "b"}, 2),
]]

WHITE, RED = [255, 255, 255, 255], [220, 0, 0, 255]
caches = [
    ({}, 2, [SILVER]),
    ({"color_conf": {"name": "x", "slots": ["White", "Red"], "preview": {0: WHITE, 1: RED}}}, 2, [SILVER, GOLD]),
    ({"color_conf": {"slots": ["White", "Red"], "preview": {0: WHITE, 1: RED}}, "slot_names": ["Jade", "Rot", "Base"],
      "preview_colors": {0: RED, 1: WHITE, 2: WHITE}}, 3, [GOLD]),
    ({"slot_names": ["Jade", "Rot", "Old virtual"], "preview_colors": {0: WHITE, 1: RED, 2: RED}, "color_conf": None}, 2, [GOLD]),
    ({"slot_names": ["Jade"]}, 1, []),
    ({"slot_names": ["Jade"]}, 1, [{"name": "bad", "hex": "#fff"}]),
]
extended = []
for cache, physical, registry in caches:
    case = {"cache": cache_json(cache), "physical": physical, "registry": registry}
    original = copy.deepcopy(cache)
    work = dict(cache)
    try:
        extend_virtual_palette(work, physical, registry)
        case["expected"] = cache_json(work)
    except ValueError as exc:
        case["error"] = [type(exc).__name__, str(exc)]
    assert cache == original, "the shared input changed"
    extended.append(case)

save_json(OUT / "cases.json", {"overrides": OVERRIDES, "registries": registries, "lengths": lengths, "extended": extended})
write_manifest(OUT, source="Synthetic palettes; expected values from Lumina-Layers e31d78c8", license="AGPL-3.0-only")
