# SPDX-License-Identifier: AGPL-3.0-only
"""References for the editor checkpoint in a .lum project (api/editor_project.py).

1. ``old``: the older upstream (ec3df716) writes version 1 checkpoints. The result is committed and must not be
   generated again, because users have such files:
     ORACLE_REV=ec3df7165375732f968dbab79165ea6fe76992be ORACLE_DATA=editor-project-old \\
       tools/oracle/run.sh python tools/oracle/gen_editor_project.py old
   -> tests/fixtures/editor_project_old/cases.json (the sessions) and upstream/<case>.gz.
   tests/fixtures/editor_project_old/web/<case>.gz are the same sessions, saved by the older Web.
2. ``new`` (e31d78c8) restores those files, its own version 2 files, and the version 2 files of the Web:
     ORACLE_DATA=editor-project tools/oracle/run.sh python tools/oracle/gen_editor_project.py new
   -> tests/fixtures/editor_project/{reference.json, upstream/<case>.zip}. The Web writes its files, web/<case>.zip,
   with ``LUMINA_WRITE_EDITOR_PROJECT=1 npx vitest run test/editor_project.test.ts``.

Values are written as JSON: {"$nd": [dtype, shape, values]}, {"$set": [...]}, {"$tuple": [...]},
{"$map": [[key, value], ...]} for dicts with other keys than text, {"$lut": LUTMetadata.to_dict()} and
{"$float": "inf"}.
"""
from __future__ import annotations

import copy
import json
import math
import sys
from typing import Any

import numpy as np
from PIL import Image

from oracle_common import DATA, FIXTURES, deterministic, write_manifest

deterministic()

from api import editor_project  # noqa: E402
from api.selection_state import pack_applied_region_mask  # noqa: E402
from config import LUTMetadata, PaletteEntry  # noqa: E402

OLD, NEW = FIXTURES / "editor_project_old", FIXTURES / "editor_project"
LICENSE = "AGPL-3.0-only (all images and values are made by the generator)"
H, W = 4, 6


def save_cases(path: Any, items: list[Any]) -> None:
    lines = (json.dumps(item, ensure_ascii=False, separators=(",", ":"), allow_nan=False) for item in items)
    path.write_text("[\n" + ",\n".join(lines) + "\n]\n", encoding="utf-8")


def to_spec(value: Any) -> Any:
    if isinstance(value, np.ndarray):
        return {"$nd": [value.dtype.name, list(value.shape), value.ravel().tolist()]}
    if isinstance(value, np.generic):
        return value.item()
    if isinstance(value, bytes):
        return {"$bytes": list(value)}
    if isinstance(value, LUTMetadata):
        return {"$lut": value.to_dict()}
    if isinstance(value, set):
        return {"$set": sorted(to_spec(v) for v in value)}
    if isinstance(value, tuple):
        return {"$tuple": [to_spec(v) for v in value]}
    if isinstance(value, list):
        return [to_spec(v) for v in value]
    if isinstance(value, dict):
        if all(isinstance(k, str) for k in value):
            return {k: to_spec(v) for k, v in value.items()}
        return {"$map": [[k, to_spec(v)] for k, v in value.items()]}
    if isinstance(value, float) and not math.isfinite(value):
        return {"$float": str(value)}
    return value


def from_spec(value: Any) -> Any:
    if isinstance(value, list):
        return [from_spec(v) for v in value]
    if not isinstance(value, dict):
        return value
    if "$nd" in value:
        dtype, shape, items = value["$nd"]
        return np.array(items, dtype=dtype).reshape(shape)
    if "$float" in value:
        return float(value["$float"])
    if "$set" in value:
        return set(value["$set"])
    if "$tuple" in value:
        return tuple(from_spec(v) for v in value["$tuple"])
    if "$map" in value:
        return {k: from_spec(v) for k, v in value["$map"]}
    if "$lut" in value:
        return LUTMetadata.from_dict(value["$lut"])
    return {k: from_spec(v) for k, v in value.items()}


# ---------------------------------------------------------------- sessions

def selection() -> np.ndarray:
    mask = np.zeros((H, W), dtype=bool)
    mask[1, 1] = mask[2, 4] = True
    return mask


def session(source: str = "png", *, matrix_dtype: str = "int16") -> dict[str, Any]:
    rgb = np.full((H, W, 3), [210, 20, 30], dtype=np.uint8)
    rgb[0, :3] = [250, 250, 250]
    matrix = np.zeros((H, W, 3), dtype=matrix_dtype)
    matrix[0, :3] = [1, 1, 1]
    solid = np.ones((H, W), dtype=bool)
    solid[3, 5] = False
    matrix[~solid] = -1
    return {
        "image_path": source,
        "material_source": "lut", "lut_source_kind": "legacy_single", "lut_path": None,
        "preview_cache": {
            "matched_rgb": rgb, "material_matrix": matrix, "original_matched_rgb": rgb.copy(),
            "original_material_matrix": matrix.copy(), "mask_solid": solid, "quantized_image": rgb.copy(),
            "original_quantized_image": rgb.copy(), "height_identity_rgb": rgb.copy(),
            "target_w": W, "target_h": H, "target_width_mm": 0.6, "pixel_scale": 0.1,
            "modeling_mode": "high-fidelity",
            "lut_metadata": LUTMetadata(palette=[PaletteEntry("Red", "PETG"), PaletteEntry("White", "PETG")]),
            "color_layers": 3, "layer_height_mm": 0.08,
        },
        "editor_selection_mask": None, "editor_selection_revision": 0, "editor_selection_content_generation": 0,
        "replacement_regions": [], "recipe_overrides": [], "free_color_set": set(), "region_replacement_count": 0,
    }


def edit(value: dict[str, Any]) -> dict[str, Any]:
    """Colour replacement, a recipe on a region, free colours and a selection."""
    mask, cache = selection(), value["preview_cache"]
    value["global_replacement_base_matched_rgb"] = cache["matched_rgb"].copy()
    value["global_replacement_base_material_matrix"] = cache["material_matrix"].copy()
    cache["matched_rgb"][mask] = [20, 210, 40]
    cache["quantized_image"][mask] = [10, 200, 30]
    cache["material_matrix"][mask] = [1, 0, 1]
    cache["color_palette"] = [
        {"color": (20, 210, 40), "hex": "#14d228", "count": 2, "percentage": 8.7},
        {"color": (210, 20, 30), "hex": "#d2141e", "count": 18, "percentage": 78.26},
    ]
    region_ids = np.zeros((H, W), dtype=np.uint32)
    region_ids[mask] = 10001
    value.update({
        "editor_selection_mask": mask, "editor_selection_revision": 8, "editor_selection_content_generation": 3,
        "replacement_regions": [{"region_id": "saved-region", "source": "#d2141e", "replacement": "#14d228",
                                 "matched": "#14d228", "mask": mask.copy()}],
        "recipe_overrides": [{"region_id": "saved-region", "recipe": [1, 0, 1], "layer_order": "Top2Bottom"}],
        "recipe_override_applied_masks": {"saved-region": pack_applied_region_mask(mask)},
        "recipe_override_count": 1, "region_replacement_count": 1, "free_color_set": {"#14d228", "#d2141e"},
        "merge_map": {"#d3141e": "#d2141e"}, "gradient_region_id_map": region_ids,
        "gradient_groups": [{"group_id": 1, "score": float("inf"), "bounds": [1, 1, 4, 2]}],
    })
    return value


def enlarge(value: dict[str, Any]) -> dict[str, Any]:
    cache = value["preview_cache"]
    for key, array in list(cache.items()):
        if isinstance(array, np.ndarray):
            cache[key] = array.repeat(2, axis=0).repeat(2, axis=1)
    cache.update(target_w=2 * W, target_h=2 * H, target_width_mm=1.2)
    return value


def vector(value: dict[str, Any]) -> dict[str, Any]:
    value["preview_cache"]["modeling_mode"] = "vector"
    value["preview_cache"].pop("lut_metadata")
    return value


def material(source: str = "png", *, independent: bool = False) -> dict[str, Any]:
    value = session(source)
    value.update(material_source="material_archive", selected_materials=["Brand/Red", "Blue"],
                 material_backing_material_index=2 if independent else 0)
    if independent:
        value["material_backing_material_dir_name"] = "Backing/White"
    cache = value["preview_cache"]
    cache.pop("lut_metadata")
    cache["slot_names"] = ["Red", "Blue", "White"] if independent else ["Red", "Blue"]
    cache["color_conf"] = {"slots": list(cache["slot_names"]),
                           "preview": {i: [40 * i, 10, 20, 255] for i in range(len(cache["slot_names"]))}}
    cache["preview_colors"] = {i: [40 * i, 10, 20, 255] for i in range(len(cache["slot_names"]))}
    return value


def recipe(value: dict[str, Any], channels: list[int], pixels: list[int], *, order: str = "Top2Bottom",
           virtual: list[dict] | None = None) -> dict[str, Any]:
    mask = selection()
    item: dict[str, Any] = {"region_id": "r", "recipe": channels, "layer_order": order}
    if virtual:
        item["virtual_materials"] = virtual
    value["recipe_overrides"] = [item]
    value["recipe_override_applied_masks"] = {"r": pack_applied_region_mask(mask)}
    value["preview_cache"]["material_matrix"][mask] = pixels
    value["editor_selection_mask"] = mask
    return value


def dynamic(value: dict[str, Any]) -> dict[str, Any]:
    """The dynamic layer count: each target colour records its own optical depth."""
    def option(actual: list[int]) -> dict[str, Any]:
        return {"actual_recipe_top_to_bottom": actual, "print_recipe_top_to_bottom": (actual + [0, 0, 0])[:3]}

    cache = value["preview_cache"]
    colors = [
        {**option([0, 0]), "target_srgb": [210, 20, 30], "layer_cap_options": [option([0]), option([0, 0])]},
        {**option([1]), "target_srgb": [250, 250, 250], "layer_cap_options": [option([1])]},
    ]
    for layers in (cache["material_matrix"], cache["original_material_matrix"]):
        layers[0, :3] = [1, 0, 0]
    cache["material_dynamic_layer_info"] = {"enabled": True, "colors": colors}
    cache["original_material_dynamic_layer_info"] = copy.deepcopy(cache["material_dynamic_layer_info"])
    cache["material_solver_info"] = {"mean_delta_e": 1.0, "worst": float("nan")}
    return value


BLACK = [{"name": "Black", "hex": "#111111"}]
SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="6" height="4"><path d="M0 0H6V4H0Z" fill="#d2141e"/></svg>'


def cases() -> list[dict[str, Any]]:
    no_scale = edit(session())
    no_scale["preview_cache"].pop("pixel_scale")
    fresh_no_scale = session()
    fresh_no_scale["preview_cache"].pop("pixel_scale")
    wide = edit(session(matrix_dtype="int32"))
    wide["preview_cache"]["material_matrix"][0, 0] = [-1, 127, 300]
    density = edit(session("svg"))
    density["preview_cache"]["svg_pixels_per_mm"] = 18.1
    fresh_density = session("svg")
    fresh_density["preview_cache"]["svg_pixels_per_mm"] = 18.1
    other_material = session()
    other_material["preview_cache"]["lut_metadata"].palette[0].material = "PLA"
    missing_backing = material()
    missing_backing["material_backing_material_index"] = 1
    items = [
        ("raster", edit(session()), session()),
        ("raster_resized", edit(session()), enlarge(session())),
        ("raster_int32", wide, session(matrix_dtype="int32")),
        ("raster_without_scale", no_scale, fresh_no_scale),
        ("raster_other_material", edit(session()), other_material),
        ("raster_other_source", edit(session()), session("svg")),
        ("vector", vector(edit(session("svg"))), vector(session("svg"))),
        ("svg_density", density, fresh_density),
        ("material", recipe(material(), [0, 1], [1, 0, 0], order="Bottom2Top"), material()),
        ("material_other_backing", recipe(material(), [0, 1], [0, 1, 0]), missing_backing),
        ("material_virtual", recipe(material(), [2, 0, 1], [2, 0, 1], virtual=BLACK), material()),
        ("material_dynamic", dynamic(material()), material()),
        # The material backing of these older projects is one of the colour materials. Now it has its own slot.
        ("backing_plain", material(), material(independent=True)),
        ("backing_recipe", recipe(material(), [0, 1], [1, 0, 0], order="Bottom2Top"), material(independent=True)),
        ("backing_virtual", recipe(material(), [2, 0], [2, 0, 0], virtual=BLACK), material(independent=True)),
        ("backing_dynamic", dynamic(material()), material(independent=True)),
        ("backing_resized", material(), enlarge(material(independent=True))),
    ]
    return [{"name": name, "saved": saved, "fresh": fresh} for name, saved, fresh in items]


def bind(value: dict[str, Any], sources: dict[str, str]) -> dict[str, Any]:
    return {**value, "image_path": sources[value["image_path"]]}


def source_files() -> dict[str, str]:
    directory = DATA / "editor_project"
    directory.mkdir(parents=True, exist_ok=True)
    image = Image.new("RGB", (W, H), (210, 20, 30))
    image.save(directory / "source.png")
    (directory / "source.svg").write_text(SVG, encoding="utf-8")
    return {name: str(directory / f"source.{name}") for name in ("png", "svg")}


def write_old() -> None:
    if hasattr(editor_project, "write_editor_project"):
        raise SystemExit("run this with ORACLE_REV=ec3df7165375732f968dbab79165ea6fe76992be")
    sources = source_files()
    (OLD / "upstream").mkdir(parents=True, exist_ok=True)
    specs = []
    for item in cases():
        specs.append({"name": item["name"], "saved": to_spec(item["saved"]), "fresh": to_spec(item["fresh"])})
        payload = editor_project.build_editor_project(bind(item["saved"], sources))
        (OLD / "upstream" / f"{item['name']}.gz").write_bytes(payload)
    for name, path in sources.items():
        (OLD / f"source.{name}").write_bytes(open(path, "rb").read())
    save_cases(OLD / "cases.json", specs)
    write_manifest(OLD, source="Lumina-Layers ec3df716 api/editor_project.py", license=LICENSE,
                   extra={"note": "Version 1 files of older releases. Do not generate them again. web/ was written "
                                  "by web/src/api/editor_project.ts of Lumina-Web 768a468b."})


def restore(payload: bytes, item: dict[str, Any]) -> dict[str, Any]:
    fresh = from_spec(item["fresh"])
    fresh["image_path"] = str(OLD / f"source.{fresh['image_path']}")
    try:
        result = editor_project.decode_editor_project(payload, fresh, allow_resize=True)
    except ValueError as error:
        return {"error": str(error)}
    return {"session_fields": to_spec(result["session_fields"]),
            "preview_cache_arrays": to_spec(result["preview_cache_arrays"])}


def collisions(sources: dict[str, str]) -> list[tuple[str, dict, dict]]:
    """Files of the builds that gave the first virtual material the name of the backing slot."""
    matching = recipe(material(independent=True), [2, 2, 2], [2, 2, 2], virtual=BLACK)
    other_pixels = recipe(material(independent=True), [2, 2, 2], [0, 0, 0], virtual=BLACK)
    for value in (matching, other_pixels):
        value["preview_cache"]["slot_names"][-1] = "Black"
    other_name = copy.deepcopy(matching)
    other_name["preview_cache"]["slot_names"][-1] = "Grey"
    fresh = material(independent=True)
    return [("collision", matching, fresh), ("collision_pixels", other_pixels, fresh),
            ("collision_name", other_name, fresh)]


def write_new() -> None:
    items = json.loads((OLD / "cases.json").read_text(encoding="utf-8"))
    (NEW / "upstream").mkdir(parents=True, exist_ok=True)
    sources = {name: str(OLD / f"source.{name}") for name in ("png", "svg")}
    for name, saved, fresh in collisions(sources):
        items.append({"name": name, "saved": to_spec(saved), "fresh": to_spec(fresh), "new": True})
    reference = []
    for item in items:
        name = item["name"]
        payload = editor_project.build_editor_project(bind(from_spec(item["saved"]), sources))
        (NEW / "upstream" / f"{name}.zip").write_bytes(payload)
        files = {"upstream_v2": payload}
        if not item.get("new"):
            files["upstream_v1"] = (OLD / "upstream" / f"{name}.gz").read_bytes()
            files["web_v1"] = (OLD / "web" / f"{name}.gz").read_bytes()
        web = NEW / "web" / f"{name}.zip"
        if web.exists():
            files["web_v2"] = web.read_bytes()
        results = {key: restore(data, item) for key, data in files.items()}
        expected = results.pop("upstream_v2")
        # Python's == ignores that JavaScript writes 1.0 as 1, and the order of dicts.
        same = {key: value == expected for key, value in results.items()}
        entry = {"name": name, "expected": expected, "same": same}
        if item.get("new"):
            entry.update(saved=item["saved"], fresh=item["fresh"])
        entry["different"] = {key: value for key, value in results.items() if not same[key]}
        reference.append(entry)
    save_cases(NEW / "reference.json", reference)
    write_manifest(NEW, source="Lumina-Layers e31d78c8 api/editor_project.py, api/editor_snapshot_archive.py",
                   license=LICENSE)
    for entry in reference:
        print(entry["name"], entry["expected"].get("error", "ok"), entry["same"])


if __name__ == "__main__":
    {"old": write_old, "new": write_new}[sys.argv[1]]()
