# SPDX-License-Identifier: AGPL-3.0-only
"""References for core/export_material_selection.py and core/recipe_virtual_materials.py.

Writes tests/fixtures/material_selection/cases.json.gz. Material archives and LUT files are not read:
their loaders return small values made here. These and the other modules that are not ported yet are
recorded with their arguments and results, and the Web test replays them in the same order. Results
are JSON texts, so they also compare the order of the fields and 1 with 1.0.

Run: ORACLE_DATA=material-selection tools/oracle/run.sh python tools/oracle/gen_material_selection.py
"""
from __future__ import annotations

import copy
import gzip
import hashlib
import json
import uuid
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Callable

import numpy as np

from oracle_common import DATA, FIXTURES, deterministic

deterministic()

import config  # noqa: E402
from api.errors import to_http_exception  # noqa: E402
from config import ColorSystem, LUTMetadata, PaletteEntry  # noqa: E402
from core import converter  # noqa: E402
from core import custom_3mf_templates as templates  # noqa: E402
from core import export_material_selection as module  # noqa: E402
from core.errors import CoreError, NativeMaterialSelectionError  # noqa: E402
from core.machine_registry import _registry_printer_slug as registry_printer_slug  # noqa: E402
from core.machine_registry import load_machine_registry, resolve_machine_registry_root  # noqa: E402
from core.recipe_virtual_materials import build_virtual_material_registry  # noqa: E402
from utils import fatcat_metadata  # noqa: E402
from utils.fatcat_metadata import (  # noqa: E402
    build_builtin_project_settings_request,
    resolve_project_materials,
    select_metadata_target,
)

OUT = FIXTURES / "material_selection"
OUT.mkdir(parents=True, exist_ok=True)
WORK = DATA / "material_selection"
TEMPLATE_ROOT, TEMP, LIBRARY = WORK / "templates", WORK / "temp", WORK / "library"
for folder in (TEMPLATE_ROOT, TEMP, LIBRARY):
    folder.mkdir(parents=True, exist_ok=True)
templates._root = lambda: TEMPLATE_ROOT
config.TEMP_DIR = str(TEMP)


def dumps(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def normalize(text: str) -> str:
    return text.replace(f"{TEMP}/", "<temp>/").replace(f"{LIBRARY}/", "<library>/").replace(f"{WORK}/", "")


def describe_error(error: Exception) -> dict[str, Any]:
    result: dict[str, Any] = {"type": type(error).__name__, "message": normalize(str(error))}
    for name in ("error_type", "layout", "required_slots", "available_slots"):
        if hasattr(error, name):
            result[name] = getattr(error, name)
    if isinstance(error, NativeMaterialSelectionError):
        result["material_selection"] = dumps(error.material_selection)
    return result


# --------------------------------------------------------------- recorded dependencies
calls: list[dict[str, Any]] = []
scenario: dict[str, Any] = {}


def colours_json(colours: Any) -> Any:
    return [[key, list(value) if isinstance(value, (list, tuple)) else value] for key, value in colours.items()]


def metadata_json(metadata: Any) -> Any:
    if metadata is None:
        return None
    return {"palette": [{"color": entry.color, "material": entry.material, "hex_color": entry.hex_color}
                        for entry in metadata.palette or []], "extensions": metadata.extensions}


def metadata_from(value: Any) -> Any:
    if value is None:
        return None
    return LUTMetadata(palette=[PaletteEntry(**entry) for entry in value["palette"]], extensions=value.get("extensions", {}))


def record(name: str, arguments: list[Any], call: Callable[[], Any], show: Callable[[Any], Any]) -> Any:
    entry: dict[str, Any] = {"name": name, "arguments": [normalize(item) if isinstance(item, str) else item for item in arguments]}
    calls.append(entry)
    try:
        result = call()
    except Exception as error:
        entry["error"] = {"type": type(error).__name__, "message": normalize(str(error))}
        raise
    shown = show(result)
    entry["result"] = normalize(shown) if isinstance(shown, str) else copy.deepcopy(shown)
    return result


def raise_or_return(name: str, value: Any) -> Any:
    if scenario.get("fail") == name:
        raise ValueError(f"{name} failed")
    return value


def load_materials(names: list[str], **options: Any) -> list[Any]:
    rows = [] if scenario.get("no_materials") else [
        {"name": name, "material_type": kind, "estimated_rgb": colour}
        for name, kind, colour in scenario.get("materials", [["White", "PLA", [240, 241, 242]], ["Blue", "PETG", [10, 20, 30]]])]
    return record("loadMaterials", [names, options], lambda: raise_or_return("loadMaterials", [
        SimpleNamespace(**{**row, "estimated_rgb": np.asarray(row["estimated_rgb"])}) for row in rows]), lambda _: rows)


class FakeLUTManager:
    @staticmethod
    def resolve_source_selection(**options: Any) -> tuple[str, str]:
        path = scenario.get("resolved", "<library>/file.npy")
        path = path.replace("<temp>", str(TEMP)).replace("<library>", str(LIBRARY))
        Path(path).write_bytes(b"lut")
        return record("resolveSourceSelection", [options],
                      lambda: raise_or_return("resolveSourceSelection", (path, "name")), lambda value: value[0])

    @staticmethod
    def load_lut_with_metadata(path: str) -> tuple[Any, Any, Any]:
        metadata = metadata_from(scenario.get("loaded"))
        return record("loadLutMetadata", [path],
                      lambda: raise_or_return("loadLutMetadata", (None, None, metadata)), lambda value: metadata_json(value[2]))


real_palette, real_types = module.build_palette_preview_colors, module.build_lut_material_types
real_backing = converter._resolve_material_archive_backing_color_id


class RecordedColorSystem:
    @staticmethod
    def get(mode: str) -> dict[str, Any]:
        def get() -> dict[str, Any]:
            value = ColorSystem.get(mode)
            if scenario.get("no_white"):
                value = {**value, "map": {key: index for key, index in value["map"].items() if key != "White"}}
            return value

        return record("getColorSystem", [mode], get, lambda value: {
            "slots": value["slots"], "preview": colours_json(value["preview"]), "map": value["map"]})


# The requests for FatCat. Template requests are only validated, so they do not change the result.
requests: list[str] = []
real_compose, real_resolve = fatcat_metadata.compose_project_settings, module.resolve_project_materials


def recorded_compose(project: Any, request: Any) -> Any:
    requests.append(dumps(request))
    return real_compose(project, request)


def recorded_resolve(request: Any) -> Any:
    requests.append(dumps(request))
    return real_resolve(request)


fatcat_metadata.compose_project_settings = recorded_compose
module.resolve_project_materials = recorded_resolve
module.load_materials = load_materials
module.LUTManager = FakeLUTManager
module.ColorSystem = RecordedColorSystem
module.build_palette_preview_colors = lambda palette, colour_config: record(
    "buildPalettePreviewColors", [[entry.color for entry in palette], colour_config["slots"]],
    lambda: real_palette(palette, colour_config), lambda value: [value[0], colours_json(value[1])])
module.build_lut_material_types = lambda metadata, names: record(
    "buildLutMaterialTypes", [metadata_json(metadata), list(names)], lambda: real_types(metadata, names), dict)
converter._resolve_material_archive_backing_color_id = lambda selected, index: record(
    "resolveMaterialArchiveBackingColorId", [selected, index], lambda: real_backing(selected, index), int)


def make_source(value: Any) -> Any:
    """``lut_metadata`` and ``preview_colors`` (pairs) become Python values."""
    if value is None:
        return None
    source = dict(value)
    if source.get("lut_metadata") is not None:
        source["lut_metadata"] = metadata_from(source["lut_metadata"])
    if isinstance(source.get("preview_colors"), list):
        source["preview_colors"] = {key: colour for key, colour in source["preview_colors"]}
    if isinstance(source.get("lut_path"), str):
        source["lut_path"] = source["lut_path"].replace("<library>", str(LIBRARY)).replace("<temp>", str(TEMP))
    return source


def execute(call: Callable[[Any, Any], Any], params: dict[str, Any], source: Any, options: dict[str, Any]) -> dict[str, Any]:
    scenario.clear()
    scenario.update(options)
    calls.clear()
    requests.clear()
    result: dict[str, Any] = {}
    frozen = dumps([params, source])
    try:
        output = call(make_source(params), make_source(source))
        result["output"] = dumps(output)
    except Exception as error:  # the type and text are part of the reference
        result["error"] = describe_error(error)
        if isinstance(error, CoreError):
            response = to_http_exception(error, "Native material selection")
            result["http"] = [response.status_code, dumps(response.detail)]
    assert dumps([params, source]) == frozen
    result["calls"] = copy.deepcopy(calls)
    result["requests"] = list(requests)
    if "resolved" in options:
        name = options["resolved"]
        result["kept"] = Path(name.replace("<temp>", str(TEMP)).replace("<library>", str(LIBRARY))).exists()
    return result


sources: list[dict[str, Any]] = []


def source_case(params: dict[str, Any], source: Any = None, **options: Any) -> None:
    sources.append({"params": params, "source": source, "options": options, **execute(module._source_materials, params, source, options)})


# ------------------------------------------------------------------- source materials
PALETTE = {"palette": [
    {"color": "White", "material": "PETG"}, {"color": "Blue", "material": " PETG ", "hex_color": "#0102ff"},
    {"color": "白", "material": ""}, {"color": "Custom", "material": "PLA Matte"}]}
EMPTY = {"palette": [], "extensions": {"native_material_type": " ABS "}}
NATIVE = {"palette": [], "extensions": {"source_kind": "native_package", "native_material_type": None}}
CHOICES = {"native_filament_profiles": {"White": "Profile W", "Silver": "Profile S", "Coating": "Profile C", "Red": ""}}
VIRTUAL = [
    {"region_id": "a", "virtual_materials": [{"name": " Silver ", "hex": " #8899AA "}, {"name": "silver", "hex": "#8899aa"},
                                             {"name": "Gold", "hex": "#FFD700"}, {"name": "", "hex": "#1"}, {"name": "x"}, "bad", None]},
    "bad", {"region_id": " ", "virtual_materials": None}, {"virtual_materials": [{"name": "WHITE", "hex": "#ffffff"}, {"name": 5, "hex": 7}]},
    {"region_id": 3, "virtual_materials": [{"name": "Gold", "hex": "#FFD700"}, {"name": "White", "hex": "#123456"}]},
]
for mode in (None, "", "4-Color (RYBW)", "4-Color (CMYW)", "6-Color", "BW (Black & White)", "8-Color Max", "unknown", 5):
    source_case({"color_mode": mode, "lut_path": "<library>/a.npy"})
    source_case({"color_mode": mode, "lut_metadata": PALETTE, **CHOICES})
for metadata in (PALETTE, EMPTY, NATIVE, None):
    for enabled in (False, True, "yes"):
        source_case({"lut_metadata": metadata, "enable_coating": enabled, "lut_path": "<library>/a.npy", **CHOICES}, loaded=PALETTE)
        source_case({"enable_coating": enabled, "recipe_overrides": VIRTUAL, **CHOICES}, {"lut_path": "<library>/b.npy"}, loaded=metadata)
        source_case({"enable_coating": enabled, "recipe_overrides": [{}]}, {"lut_metadata": metadata, "recipe_overrides": VIRTUAL,
                    "slot_names": ["Blue", "White", "Red", "Yellow"]})
for recipes in (None, [], VIRTUAL, [None, 1, {}], [{"virtual_materials": [{"name": "Coating", "hex": "#000000"}]}]):
    source_case({"lut_metadata": EMPTY, "recipe_overrides": recipes, "enable_coating": True, **CHOICES})
for kind in (None, "", "legacy_single", "legacy_multi", "native_bundle", "other"):
    for path in ("<temp>/merged.npy", "<library>/file.npy"):
        for fail in (None, "loadLutMetadata", "resolveSourceSelection"):
            source_case({"source_kind": kind, "lut_name": "a", "lut_names": ["a", "b"], "material_type": "PLA", "vendor": "v",
                         "db_names": ["d"]}, resolved=path, fail=fail, loaded=EMPTY)
source_case({"lut_path": "<temp>/session.npy", "source_kind": "legacy_multi"}, loaded=EMPTY)
source_case({"source_kind": "legacy_multi", "lut_path": "<library>/ignored.npy"}, {}, resolved="<temp>/other.npy", loaded=PALETTE)
source_case({}, {"lut_path": "", "lut_metadata": None}, loaded=PALETTE)
STANDARD = {"lut_path": "<library>/a.npy"}
for names in ([], None, "White", ["Only"], ["a", "b", "c", "d"], ["a", "b", "c", "d", "White"], {"a": 1}):
    for colours in (None, [], [[0, [1, 2, 3, 4]], ["1", [5, 6, 7]], ["c", [8, 9, 10]], ["3", [0, 0, 0]], [3, [255, 254, 253]]]):
        for metadata in ("missing", None, PALETTE, EMPTY):
            source = {**STANDARD, "slot_names": names, "preview_colors": colours}
            if metadata != "missing":
                source["lut_metadata"] = metadata
            source_case({"enable_coating": True}, source, loaded=EMPTY)
source_case({**STANDARD, "slot_names": ["a", "b", "c", "d", "e"], "preview_colors": [["a", [1, 2, 3]]]}, loaded=EMPTY)
source_case({}, {**STANDARD, "slot_names": ["a"] * 4, "preview_colors": {"a": [1, 2, 3]}}, loaded=EMPTY)
for colour in ([1, 2], [], None, 5, "abc", [1.5, 2, 3], ["1", 2, 3], [-1, 300, 16, 4], [True, False, 3], [None, 1, 2], [10**20, -20, 0]):
    source_case({}, {**STANDARD, "slot_names": ["x", "b", "c", "d"], "preview_colors": [["x", colour]]}, loaded=EMPTY)
ARCHIVE = {"material_source": "material_archive", "selected_materials": ["w", "b"]}
for extra in ({}, {"materials_dir": "dir"}, {"project_materials_dir": "project"}, {"materials_dir": "", "project_materials_dir": "project"},
              {"materials_dir": "dir", "project_materials_dir": "project"}):
    source_case({**ARCHIVE, **extra, "enable_coating": True, **CHOICES})
    source_case({"selected_materials": ["ignored"], **CHOICES}, {**ARCHIVE, **extra})
for selected in (None, [], ["a", "b", "c"]):
    source_case({**ARCHIVE, "selected_materials": selected}, no_materials=not selected)
source_case(ARCHIVE, fail="loadMaterials")
source_case({"enable_coating": True}, {**ARCHIVE, "slot_names": ["Blue", "White"], "lut_metadata": PALETTE,
            "preview_colors": [[0, [10, 20, 30, 255]], [1, [240, 241, 242, 255]]]})
source_case({"enable_coating": True}, {**ARCHIVE, "slot_names": ["Blue", "White", "Extra"]})
source_case({**ARCHIVE, "enable_coating": True}, materials=[
    ["Same", "PLA", [1.9, 2.5, 254.99]], ["Same", None, [4, 5, 6]], ["PETG x", None, [7, 8, 9]]])
source_case({**ARCHIVE, "enable_coating": True, **CHOICES}, materials=[["Coating", "PETG", [1, 2, 3]], ["Blue", "ASA", [4, 5, 6]]])
source_case({"material_source": "material_archive"}, {"material_source": "lut", **STANDARD}, loaded=EMPTY)

registries = [{"overrides": overrides, "length": length, "output": dumps([
    registry, {key: list(value.items()) for key, value in regions.items()}])}
    for overrides in ([], VIRTUAL, [{"region_id": " a ", "virtual_materials": []}, {"region_id": "a", "virtual_materials": [{"name": "İ", "hex": "#Aa"}]}])
    for length in (0, 4) for registry, regions in [build_virtual_material_registry(overrides, length)]]


# ------------------------------------------------------------------- complete selections
selections: list[dict[str, Any]] = []


def selection_case(name: str, call: str, params: dict[str, Any], source: Any = None, **options: Any) -> dict[str, Any]:
    function = module.resolve_export_material_selection if call == "resolve" else module.require_export_material_selection
    result = execute(lambda p, s: function(p, source_context=s), params, source, options)
    selections.append({"name": name, "call": call, "params": params, "source": source, "options": options, **result})
    return selections[-1]


registry = load_machine_registry(resolve_machine_registry_root() / "registry.json")
DEVICES: dict[str, dict[str, Any]] = {}
devices = []
for device in registry.devices_by_id.values():
    options = {"slicer": device.slicer_id, "nozzle_size": device.nozzle_size, "device_profile_id": device.device_profile_id,
               "printer_id": registry_printer_slug(device.display_name)}
    if device.supported and device.slicer_id not in DEVICES and device.nozzle_size == "0.4":
        DEVICES[device.slicer_id] = options
    if device.supported and device.slicer_id not in DEVICES and all(
            item.nozzle_size != "0.4" for item in registry.devices_by_id.values() if item.supported and item.slicer_id == device.slicer_id):
        DEVICES[device.slicer_id] = options
    # The presenter for every device. The hash is enough here; complete texts are below.
    entry: dict[str, Any] = {"options": options}
    for plate in (None, device.build_plates[-1].id if device.build_plates else ""):
        key = "default" if plate is None else "plate"
        try:
            target = select_metadata_target(**options, build_plate_id=plate)
            selection = resolve_project_materials(build_builtin_project_settings_request(
                {}, [{"name": "A", "colour": "#102030", "material_type": "PLA"}], target=target))
            results = [dumps(module.present_material_selection(selection, device_profile_id=identifier, target=given))
                       for identifier in (device.device_profile_id, None) for given in (target, None)]
            entry[key] = {"plate": plate, "sha256": hashlib.sha256("\n".join(results).encode()).hexdigest()}
        except Exception as error:
            entry[key] = {"plate": plate, "error": describe_error(error)}
    devices.append(entry)
assert len(DEVICES) == 8, DEVICES

CONTEXT = {"lut_metadata": None, "slot_names": ["White", "Red", "Yellow", "Blue"],
           "preview_colors": [[0, [255, 255, 255, 255]], [1, [220, 20, 60, 255]], [2, [255, 230, 0, 255]], [3, [0, 100, 240, 255]]],
           "lut_path": "<library>/a.npy"}
ONE = {"lut_metadata": {"palette": [{"color": "White", "material": "PLA"}]}}
for slicer, device in DEVICES.items():
    plates = registry.get_device_profile(device["device_profile_id"]).build_plates
    for call in ("resolve", "require"):
        selection_case(f"{slicer} one", call, {**device, **ONE})
    selection_case(f"{slicer} four", "require", device, CONTEXT, loaded=EMPTY)
    selection_case(f"{slicer} unknown type", "require", {**device, "lut_metadata": {"palette": [{"color": "A", "material": ""}]}})
    for plate in plates[:2]:
        selection_case(f"{slicer} plate {plate.id}", "require", {**device, **ONE, "build_plate_id": plate.id})
    selection_case(f"{slicer} profile", "require", {**device, **ONE, "native_filament_profiles": {"White": "No such profile"}})
X1C = {"printer_id": "bambu-x1c", "slicer": "BambuStudio", "nozzle_size": "0.4"}
selection_case("defaults", "require", {}, CONTEXT, loaded=EMPTY)
selection_case("X1C", "require", X1C, CONTEXT, loaded=EMPTY)
selection_case("X1C numeric nozzle", "require", {**X1C, "nozzle_size": 0.4}, CONTEXT, loaded=EMPTY)
for label, values in {
    "nozzle": {"nozzle_size": "9"}, "nozzle None": {"nozzle_size": None}, "printer": {"printer_id": "unknown"},
    "device": {"device_profile_id": "unknown"}, "plate": {"build_plate_id": "unknown"}, "slicer": {"slicer": "unknown"},
    "no values": {"printer_id": "", "slicer": None, "nozzle_size": ""},
}.items():
    selection_case(f"wrong {label}", "resolve", {**X1C, **values}, CONTEXT, loaded=EMPTY)
for types in (["PLA", "PETG"], ["ASA", "ABS"], ["NOPE", "PLA"], ["PLA Matte", "PLA Silk"], ["TPU", ""]):
    source = {"lut_metadata": {"palette": [{"color": f"C{index}", "material": kind} for index, kind in enumerate(types)]}}
    selection_case(f"types {types}", "require", {**X1C, "enable_coating": True}, source)
    selection_case(f"types {types}, two virtual", "require", {**X1C, "recipe_overrides": []}, {**source, "recipe_overrides": VIRTUAL})
selection_case("native profiles", "require", {**X1C, "native_filament_profiles": {"White": "Bambu PLA Matte @BBL X1C"}, **ONE})
selection_case("archive", "require", {**X1C, **ARCHIVE})
selection_case("no materials", "require", {**X1C, **ARCHIVE}, no_materials=True)
selection_case("loader error", "require", {**X1C, **ARCHIVE}, fail="loadMaterials")
X2D = {"printer_id": "bambu-lab-x2d", "nozzle_size": "0.4", "device_profile_id": "BambuStudio:bbl:bambu-lab-x2d:0.4"}
for label, device, material in (("ok", X2D, "White"), ("missing", X2D, "none"), ("empty", X2D, ""), ("X1C", X1C, "White"), ("None", X2D, None)):
    selection_case(f"external spool {label}", "require", {**device, "external_spool_material": material}, CONTEXT, loaded=EMPTY)
selection_case("external spool twice", "require", {**X2D, "external_spool_material": "A"},
               {"lut_metadata": {"palette": [{"color": "A", "material": "PLA"}, {"color": "A", "material": "PLA"}]}})
selection_case("external spool, not ready", "require", {**X2D, "external_spool_material": "A"},
               {"lut_metadata": {"palette": [{"color": "A", "material": ""}]}})
selection_case("external spool missing, not ready", "require", {**X2D, "external_spool_material": "B"},
               {"lut_metadata": {"palette": [{"color": "A", "material": ""}]}})

# User templates
imported = []
for number, slicer in enumerate(DEVICES):
    identifier = uuid.UUID(int=number + 1)
    templates.uuid4 = lambda: identifier
    templates.import_template((FIXTURES / "threemf" / "templates" / f"{slicer}.3mf").read_bytes(), f"T{number}", slicer_hint=slicer)
    imported.append({"file": f"{slicer}.3mf", "slicer": slicer, "id": identifier.hex})
    template = {**DEVICES[slicer], "custom_3mf_template_id": identifier.hex, "machine_profile_id": "ignored"}
    plates = registry.get_device_profile(DEVICES[slicer]["device_profile_id"]).build_plates
    for label, params, source, options in (
        ("one", {**template, **ONE}, None, {}), ("four", template, CONTEXT, {"loaded": EMPTY}),
        ("archive", {**template, **ARCHIVE}, None, {}), ("no slicer", {**template, **ONE, "slicer": None, "device_profile_id": None}, None, {}),
        ("other slicer", {**template, **ONE, "slicer": "OrcaSlicer"}, None, {}),
        ("plate", {**template, **ONE, "build_plate_id": plates[0].id if plates else "x"}, None, {}),
        ("spool", {**template, **ONE, "external_spool_material": "White"}, None, {}),
        *((f"separate {label}", {**template, "backing_output": "separate_project", **values}, source, options)
          for label, values, source, options in (
              ("one", ONE, None, {}), ("palette", {"lut_metadata": {"palette": PALETTE["palette"][:2]}}, None, {}),
              ("four", {}, CONTEXT, {"loaded": EMPTY}), ("archive", ARCHIVE, None, {}),
              ("no white", {"color_mode": "BW"}, {"lut_metadata": {"palette": PALETTE["palette"][1:2]}}, {}),
              ("map without white", CONTEXT, None, {"loaded": EMPTY, "no_white": True}),
              ("two, map without white", {}, {"lut_metadata": {"palette": PALETTE["palette"][:2]}}, {"no_white": True}),
              *((f"index {index!r}", {**ARCHIVE, "material_backing_material_index": index}, None, {})
                for index in (0, 1, 2, -1, "1", "x", None)),
              ("short archive", {**ARCHIVE, "material_backing_material_index": 1}, None, {"materials": [["A", "PLA", [1, 2, 3]]]}),
          )),
    ):
        selection_case(f"template {slicer} {label}", "require" if label in ("one", "spool") else "resolve", params, source, **options)
# Facts of the preview session, the backing colour and the process settings of the export
BAMBU, BAMBU_ID = DEVICES["BambuStudio"], imported[[item["slicer"] for item in imported].index("BambuStudio")]["id"]
BAMBU_TEMPLATE = {**BAMBU, "custom_3mf_template_id": BAMBU_ID}
SESSION_ARCHIVE = {**ARCHIVE, "material_backing_material_dir_name": "g", "material_backing_material_index": 2}
THREE = {"materials": [["White", "PLA", [240, 241, 242]], ["Blue", "PETG", [10, 20, 30]], ["Gray", "PLA", [9, 9, 9]]]}
SPLIT = {"backing_output": "separate_project"}
for label, base in (("facts template", BAMBU_TEMPLATE), ("facts builtin", BAMBU)):
    for case, params, source, options in (
        ("independent backing", {}, SESSION_ARCHIVE, THREE),
        ("independent backing, split", {**SPLIT, "material_backing_material_index": 0}, SESSION_ARCHIVE, THREE),
        ("backing index of the session is None", {**SPLIT, "material_backing_material_index": 1},
         {**SESSION_ARCHIVE, "material_backing_material_index": None}, THREE),
        ("backing already selected", {}, {**ARCHIVE, "material_backing_material_dir_name": "b"}, {}),
        ("params archive, session LUT", {**ARCHIVE}, CONTEXT, {"loaded": EMPTY}),
        ("backing colour", {**SPLIT, "backing_color_name": "Yellow"}, CONTEXT, {"loaded": EMPTY}),
        ("unknown backing colour", {**SPLIT, "backing_color_name": "Pink"}, CONTEXT, {"loaded": EMPTY}),
        ("empty backing colour", {**SPLIT, "backing_color_name": ""}, CONTEXT, {"loaded": EMPTY}),
        ("surface of the session", {**SPLIT, "surface_overlay_enabled": False, "spacer_thick": 1.2},
         {"lut_metadata": ONE["lut_metadata"], "surface_overlay_enabled": True}, {}),
        ("vector", {**ONE, "modeling_mode": "vector", "image_path": "missing.svg", "spacer_thick": 1.2, "color_layers": 5}, None, {}),
        ("vector, image of the session", {"modeling_mode": "vector"}, {"lut_metadata": ONE["lut_metadata"], "image_path": "missing.svg"}, {}),
        ("raster", {**ONE, "modeling_mode": "high-fidelity", "spacer_thick": 1.2, "color_layers": 5}, None, {}),
        ("face up", {**ONE, "structure_mode": "Single-sided", "face_orientation": "up", "spacer_thick": 1.2, "color_layers": 5}, None, {}),
        ("coating", {**ONE, "enable_coating": True, "coating_height_mm": 0.16, "spacer_thick": 0.8, "color_layers": 5}, None, {}),
        ("sparse backing", {**ONE, "backing_infill_density_percent": 15, "spacer_thick": 2.0}, None, {}),
        ("relief with sparse backing", {**ONE, "backing_infill_density_percent": 15, "enable_relief": True}, None, {}),
        ("wrong layer height", {**ONE, "layer_height_mm": "x"}, None, {}),
        ("wrong nozzle", {**ONE, "nozzle_size": "0.2"}, None, {}),
        ("wrong device", {**ONE, "device_profile_id": "unknown"}, None, {}),
        ("no device", {**ONE, "device_profile_id": None}, None, {}),
        ("loader error", ARCHIVE, None, {"fail": "loadMaterials"}),
    ):
        selection_case(f"{label} {case}", "resolve", {**base, **params}, source, **options)

# A saved routing map that cannot be used is reported before other problems.
for mode in ("Manual", "Auto For Flush"):
    identifier = uuid.UUID(int=100 + len(mode)).hex
    document = json.loads((TEMPLATE_ROOT / f"{BAMBU_ID}.json").read_text(encoding="utf-8"))
    document["settings"].update({"filament_map_mode": mode, "filament_nozzle_map": ["0"] * 7})
    text = json.dumps(document)
    (TEMPLATE_ROOT / f"{identifier}.json").write_text(text, encoding="utf-8")
    imported.append({"id": identifier, "document": text})
    for label, params, options in (("one", ONE, {}), ("loader error", ARCHIVE, {"fail": "loadMaterials"}),
                                   ("split", {**ONE, **SPLIT}, {})):
        selection_case(f"map {mode} {label}", "resolve", {**BAMBU, "custom_3mf_template_id": identifier, **params}, None, **options)
(TEMPLATE_ROOT / f"{99:032x}.json").write_text("{", encoding="utf-8")
imported.append({"id": f"{99:032x}", "document": "{"})
selection_case("map damaged document", "resolve", {**BAMBU, "custom_3mf_template_id": f"{99:032x}", **ONE})
selection_case("template missing", "resolve", {**X1C, "custom_3mf_template_id": "0" * 32, **ONE})
selection_case("template ID", "resolve", {**X1C, "custom_3mf_template_id": "../x", **ONE})

# The presenter with changed selections, and the HTTP error of a raw FatCat selection
presented = []
target = select_metadata_target(**X1C, device_profile_id=None, build_plate_id=None)
raw = resolve_project_materials(build_builtin_project_settings_request(
    {}, [{"name": "A", "colour": "#102030", "material_type": "NOPE"}], target=target))


def present_case(name: str, selection: dict[str, Any], identifier: str | None = None, devices: str = "all") -> None:
    case: dict[str, Any] = {"name": name, "selection": dumps(selection), "device_profile_id": identifier, "devices": devices}
    # Every native target has exactly one device, so the other branches need a changed registry.
    by_id = dict(registry.devices_by_id)
    if devices == "none":
        by_id = {}
    elif devices == "copy":
        for item in registry.devices_by_id.values():
            by_id[f"copy:{item.device_profile_id}"] = replace(
                item, device_profile_id=f"copy:{item.device_profile_id}", machine_profile_id="copy")
    module.load_machine_registry = lambda _: SimpleNamespace(devices_by_id=by_id)
    frozen = dumps(selection)
    try:
        case["output"] = dumps(module.present_material_selection(selection, device_profile_id=identifier))
    except Exception as error:
        case["error"] = describe_error(error)
    assert dumps(selection) == frozen
    try:
        response = to_http_exception(NativeMaterialSelectionError(selection), "context")
        case["http"] = [response.status_code, dumps(response.detail)]
    except Exception as error:
        case["http_error"] = describe_error(error)
    presented.append(case)


present_case("raw", raw)
present_case("number types", {**raw, "one": 1, "float": 1.0, "nested": {"z": [1.0, 2], "a": -0.0}})
present_case("already presented", {**raw, "device_profile_id": "mine", "machine_profile_id": "", "build_plates": []})
present_case("empty device", {"device_profile_id": "", **raw})
present_case("other device", raw, "BambuStudio:bbl:bambu-lab-x2d:0.4")
present_case("unknown device", raw, "unknown")
present_case("same device", raw, "BambuStudio:bbl:bambu-lab-x1-carbon:0.4")
present_case("no device", raw, devices="none")
for identifier in (None, "unknown", "copy:BambuStudio:bbl:bambu-lab-x1-carbon:0.4", "BambuStudio:bbl:bambu-lab-x1-carbon:0.4"):
    present_case(f"two devices {identifier}", raw, identifier, devices="copy")
present_case("reversed plates", {**raw, "build_plates": [{**plate, "id": "native", "extra": 1.0} for plate in reversed(raw["build_plates"])]})
present_case("no plates", {**raw, "build_plates": []})
present_case("unknown plate", {**raw, "build_plates": [{"build_plate_uid": "plate:other"}]})
present_case("issues", {**raw, "issues": [{"message": "First"}, {"message": "Second"}]})
present_case("no issues", {**raw, "issues": []})
for key in ("slicer_id", "machine_uid", "nozzle_uid", "build_plate_uid", "build_plates"):
    present_case(f"missing {key}", {name: value for name, value in raw.items() if name != key})
for key, value in (("slicer_id", "Unknown"), ("machine_uid", "unknown"), ("nozzle_uid", "nozzle:9mm"), ("nozzle_uid", ""),
                   ("build_plate_uid", "unknown"), ("slicer_id", "OrcaSlicer"), ("build_plates", [{}])):
    present_case(f"{key} {value!r}", {**raw, key: value})

text = json.dumps({"sources": sources, "registries": registries, "devices": devices, "selections": selections,
                   "presented": presented, "templates": imported}, ensure_ascii=False)
text = normalize(text)
assert str(DATA) not in text
(OUT / "cases.json.gz").write_bytes(gzip.compress(text.encode(), 9, mtime=0))
print(len(sources), "sources,", len(devices), "devices,", len(selections), "selections,", len(presented), "presented,",
      (OUT / "cases.json.gz").stat().st_size, "bytes")
for group in (sources, selections, presented):
    summary: dict[Any, int] = {}
    for case in group:
        error = case.get("error")
        key = (error["type"], error["message"][:110]) if error else ("ok" if "http" not in case else "ok+http", json.loads(case["output"]).get("ready") if group is selections else "")
        summary[key] = summary.get(key, 0) + 1
    print(*(f"{count} {key}" for key, count in summary.items()), sep="\n", end="\n\n")
print({key: sum("error" in entry[key] for entry in devices) for key in ("default", "plate")})
