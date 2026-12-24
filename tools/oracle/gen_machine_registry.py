# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for config (slicer/nozzle/printer), machine_process_overlay, machine_registry,
slicer_3mf_support and template_material_mapping, from upstream at e31d78c8.

Run: tools/oracle/run.sh python tools/oracle/gen_machine_registry.py
Writes tests/fixtures/machine_registry/*.json.
"""
from __future__ import annotations

import dataclasses
import json
import logging
import re
import shutil
import sys
import tempfile
from pathlib import Path

from oracle_common import FIXTURES, UPSTREAM, deterministic, save_json, write_manifest

deterministic()
OUT = FIXTURES / "machine_registry"

import config  # noqa: E402
from core import machine_process_overlay as overlay  # noqa: E402
from core import machine_registry as registry_module  # noqa: E402
from core.errors import TemplateMaterialMappingError  # noqa: E402
from core.errors import TemplateLayoutError  # noqa: E402
from core.template_material_mapping import p3c_manual_filament_maps, prepare_template_for_export  # noqa: E402
from core.wipe_tower_placement import (  # noqa: E402
    Rect, WipeTowerPlacementResult,
)
from utils import fatcat_metadata  # noqa: E402
from utils import slicer_3mf_support as support  # noqa: E402


def camel(name: str) -> str:
    head, *tail = name.split("_")
    return head + "".join(part.title() for part in tail)


def plain(value):
    """Dataclasses and tuples as JSON values with camelCase keys."""
    if dataclasses.is_dataclass(value) and not isinstance(value, type):
        if isinstance(value, Rect):
            return [value.left, value.bottom, value.right, value.top]
        return {camel(f.name): plain(getattr(value, f.name)) for f in dataclasses.fields(value)}
    if isinstance(value, dict):
        return {k: plain(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [plain(v) for v in value]
    return value


def call(function, *args, **kwargs):
    try:
        return {"output": plain(function(*args, **kwargs))}
    except BaseException as error:  # the reference records every failure
        return {"error": {"type": type(error).__name__, "message": str(error)}}


# ---------------------------------------------------------------- config
SLICER_INPUTS = []
for key in config.LEGACY_SLICER_ID_ALIASES:
    SLICER_INPUTS += [key, key.upper(), key.title(), f"  {key}\t", key.replace(" ", "_")]
SLICER_INPUTS += [item["id"] for item in config.SUPPORTED_SLICERS]
SLICER_INPUTS += ["", "   ", "　", "Unknown", " unknown ", "BAMBU", "Bambu Studio", "İstanbul", "ß", "\x1cbambu\x1d"]

PRINTER_INPUTS = list(config.PRINTER_PROFILES) + [
    "", "  ", "BAMBU_H2D", " Bambu_H2D ", "bambu_a1_mini", "Bambu-A1", "unknown-printer", "x" * 5,
    "prusa", "prusa-mk4s", "prusa-core-one", "PRUSA_MK4S", "bambu h2d", "__proto__", "constructor", "toString",
]
catalog = fatcat_metadata.native_project_source_catalog("PrusaSlicer")
for row in catalog["sources"]:
    PRINTER_INPUTS.append(registry_module._registry_printer_slug(row["display_name"]))
    PRINTER_INPUTS.append(str(row["machine_uid"]).replace(":", "-"))

NOZZLE_INPUTS = [
    None, "", " ", "0.4", "0.40", "0.4mm", " 0.4 MM ", "0.4mmmm", "0.25", "0.250", ".4", "4e-1", "+0.4", "-0.4",
    "0.2", "0.6", "0.8", "1", "1.0", "1.", "2e0", "0.45", "0.05", "0.15", "0.35", "0.55", "0.125", "0.375",
    "0.0", "-0.0", "0", "1e3", "1E+3", "123456789.125", "1_0.5", "1__0", "_1", "0.4_", "nan", "NaN", "-nan", "inf",
    "-Infinity", "infinity", "snan", "abc", "0,4", "0.4.0", "0x10", "1e400", "1e-400", "0.1234567890123456789012345678901",
    "12345678901234567890123456789012", "5e-324", "0.30000000000000004", "00.40", "  0.4\n", "0.4　",
    0.4, 0.25, 0.45, 0.35, 0.125, 0.0, 1, 1.0, 2.5, 0, 12345678901234567890, 1e-05, 1e22, 1e16, 123456789012345678.0,
    True, False, [], {}, "True", "0.4 mm", "mm", "m", "\u0660.\u0664", "\uff10.\uff14mm", "\u0664e\u0661", "\u00b2", "\u2460",
]
config_cases = {
    "slicers": config.SUPPORTED_SLICERS,
    "defaultSlicerId": config.DEFAULT_SLICER_ID,
    "defaultPrinterId": config.DEFAULT_PRINTER_ID,
    "aliases": config.LEGACY_SLICER_ID_ALIASES,
    "printerProfiles": [plain(p) for p in config.PRINTER_PROFILES.values()],
    "normalizeSlicer": [{"input": v, **call(config.normalize_slicer_software_id, v)} for v in SLICER_INPUTS],
    "normalizePrinter": [{"input": v, **call(config.normalize_printer_profile_id, v)} for v in PRINTER_INPUTS],
    "getPrinterProfile": [{"input": v, **call(config.get_printer_profile, v)} for v in PRINTER_INPUTS],
    "normalizeNozzle": [{"input": v, **call(config.normalize_nozzle_size, v)} for v in NOZZLE_INPUTS],
    "formatNozzle": [{"input": v, **call(config.format_native_nozzle_size, v)} for v in NOZZLE_INPUTS],
    "listPrinterProfiles": [p.id for p in config.list_printer_profiles()],
}
# float inputs that JSON cannot express
config_cases["specialFloats"] = {
    name: {
        "normalize": call(config.normalize_nozzle_size, value),
        "format": call(config.format_native_nozzle_size, value),
    }
    for name, value in {"nan": float("nan"), "inf": float("inf"), "-inf": float("-inf"), "-0.0": -0.0}.items()
}

# ---------------------------------------------------------------- process overlay
ALIAS_SETS = [None, {}, {"initial_layer_height": "initial_layer_print_height"}, {"a": "b", "b": "b", "layer_height": "x"}]
OVERLAY_SETTINGS = [
    None, {}, {"layer_height": "0.12"}, {"initial_layer_print_height": "0.2"}, {"initial_layer_height": "0.3", "initial_layer_print_height": "0.4"},
    {"layer_height": None}, {"layer_height": 0.12}, {"layer_height": 1.0}, {"wall_loops": 2, "enable_support": True},
    {"brim_type": "no_brim", "custom": ["a"], "dict": {"a": 1}, "flag": False, "none": None, "float": 1e-05, "big": 12345678901234567890},
    {"line_width": "0.5", "initial_layer_line_width": 0.6}, {"x": "y", "layer_height": "0.16", "initial_layer_height": "0.1"},
]
NOZZLES = [None, "0.4", "0.2", "0.25", "0.6", 0.8, "0.05", "abc", "", "0.4mm", 0.3, 1, "1.5", "0.125"]
overlay_cases = {
    "protected": overlay.PROTECTED_LUMINA_PROCESS_SETTINGS,
    "presetName": overlay.LUMINA_PROJECT_PRESET_NAME,
    "build": [], "merge": [],
}
for slicer_id in ("", "BambuStudio", "PrusaSlicer", "OrcaSlicer"):
    for nozzle in NOZZLES:
        overlay_cases["build"].append({
            "args": {"settings": None, "nozzleSize": nozzle, "slicerId": slicer_id, "aliases": None},
            **call(overlay.build_lumina_process_settings, None, nozzle_size=nozzle, slicer_id=slicer_id),
        })
for settings in OVERLAY_SETTINGS:
    for aliases in ALIAS_SETS:
        overlay_cases["build"].append({
            "args": {"settings": settings, "nozzleSize": "0.4", "slicerId": "PrusaSlicer", "aliases": aliases},
            **call(overlay.build_lumina_process_settings, settings, nozzle_size="0.4", slicer_id="PrusaSlicer", aliases=aliases),
        })
for settings in OVERLAY_SETTINGS:
    for aliases in ALIAS_SETS:
        overlay_cases["merge"].append({
            "args": {"defaults": dict(overlay.PROTECTED_LUMINA_PROCESS_SETTINGS), "requested": settings, "aliases": aliases},
            **call(overlay.merge_lumina_process_settings, dict(overlay.PROTECTED_LUMINA_PROCESS_SETTINGS), settings, aliases=aliases),
        })


def edited(function, project, *args):
    """The project after a function that changes it in place."""
    project = json.loads(json.dumps(project))
    outcome = call(function, project, *args)
    return {"output": project} if "output" in outcome else outcome


SLICER_IDS = [item["id"] for item in config.SUPPORTED_SLICERS]
POST_SETTINGS = [
    {}, None, {"layer_height": "0.08", "infill_direction": "0"},
    {"infill_direction": 0, "internal_solid_infill_pattern": "monotonic", "bottom_shell_thickness": 0.0, "top_shell_thickness": None},
    {"infill_direction": "45.7", "internal_solid_infill_pattern": "monotonic", "bottom_shell_thickness": "0", "top_shell_thickness": "0"},
    {"top_shell_thickness": "0.6"},
]
POST_PROJECTS = [
    {}, {"infill_direction": "45", "different_settings_to_system": ["", "", ""]},
    {"infill_direction": "45", "different_settings_to_system": ["layer_height;wall_loops", "x"], "bottom_shell_thickness": "0"},
    {"config_containers": [{"configuration": {"print_settings": {"fill_angle": 45, "bottom_solid_min_thickness": 0.7}}}]},
    {"config_containers": []},
]
overlay_cases["strip"] = [
    {"settings": settings, **call(overlay.strip_native_post_compose_settings, settings)} for settings in POST_SETTINGS
]
overlay_cases["apply"] = [
    {"project": project, "settings": settings, "slicer": slicer,
     **edited(overlay.apply_native_post_compose_settings, project, settings, slicer)}
    for project in POST_PROJECTS for slicer in SLICER_IDS
    for settings in ({}, {"infill_direction": "0", "internal_solid_infill_pattern": "monotonic", "bottom_shell_thickness": "0", "top_shell_thickness": "0"}, {"infill_direction": "45.7"}, {"top_shell_thickness": "0.6"})
]
overlay_cases["alignInfillWidth"] = [
    {"project": project, "nozzle": nozzle, "slicer": slicer,
     **edited(overlay.align_native_initial_layer_infill_width, project, nozzle, slicer)}
    for project in ({}, {"initial_layer_infill_line_width": "0.5"}, {"initial_layer_infill_line_width": "0.42", "different_settings_to_system": ["", "", ""]})
    for nozzle in ("0.2", "0.4", "0.6", "0.8") for slicer in ("BambuStudio", "OrcaSlicer")
]
overlay_cases["mixedSublayer"] = [
    {"project": {**base, **value}, "slicer": slicer, **edited(overlay.disable_bambu_mixed_color_sublayer, {**base, **value}, slicer)}
    for base in (
        {}, {"printer_model": "Bambu Lab H2D", "nozzle_diameter": ["0.4", "0.4"]},
        {"printer_model": "Bambu Lab P3C", "nozzle_diameter": ["0.4"], "different_settings_to_system": ["", "", ""]},
        {"printer_model": "Bambu Lab P3C", "nozzle_diameter": ["0.2"]},
        {"printer_model": "Bambu Lab H3C", "nozzle_diameter": [], "printer_variant": "0.4"},
        {"printer_model": "Bambu Lab H3C", "nozzle_diameter": "0.4"},
    )
    for value in ({}, *({"enable_mixed_color_sublayer": v} for v in ("0", "1", 0, 1, False, True, None, "")))
    for slicer in ("BambuStudio", "OrcaSlicer")
]

# ---------------------------------------------------------------- registry
REGISTRY_PATH = UPSTREAM / "machine_registry" / "registry.json"
asset_dir = UPSTREAM / "machine_registry" / "slicers" / "PrusaSlicer" / catalog["application_version"]
registry = registry_module.load_machine_registry(REGISTRY_PATH)


def device_dump(device):
    return plain(device)


devices = [device_dump(d) for d in registry.devices_by_id.values()]
plates_index = {
    device_id: [p for p in plates] for device_id, plates in
    ((k, list(v.keys())) for k, v in registry.build_plates_by_device_id.items())
}


def load_text(text: str, assets: dict[str, str] | None = None):
    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory)
        (root / "registry.json").write_text(text, encoding="utf-8")
        for rel, body in (assets or {}).items():
            target = root / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(body, encoding="utf-8")
        loaded = registry_module.load_machine_registry(root / "registry.json")
        return {
            "schemaVersion": loaded.schema_version, "generatedAt": loaded.generated_at,
            "devices": [plain(d) for d in loaded.devices_by_id.values()],
            "plates": {k: list(v.keys()) for k, v in loaded.build_plates_by_device_id.items()},
        }


def mini(**overrides):
    plate = {"id": "p1", "display_name": "Plate 1", "display_name_zh": "", "image": "i.png", "source_path": "s", "source_version": "1", "revision": "r"}
    machine = {
        "machine_profile_id": "M:1", "display_name": "Machine 1", "brand": "Brand", "vendor_key": "V", "bed_width": 100,
        "bed_depth": 90.9, "bed_height": "80", "thumbnail": "t.png", "bed_model": "m.stl",
        "supported_build_plate_ids": ["p1"], "default_build_plate_id": "p1",
        "nozzles": [{"device_profile_id": "M:1:0.4", "nozzle_size": "0.4", "source_profile_name": "n", "revision": "r"}],
    }
    document = {
        "schema_version": 1, "generated_at": "now",
        "slicers": [{"slicer_id": "BambuStudio", "display_name": "B", "source_version": "1", "build_plates": [plate], "machines": [machine]}],
    }
    for path, value in overrides.items():
        target = document
        parts = path.split(".")
        for part in parts[:-1]:
            target = target[int(part)] if part.isdigit() else target[part]
        last = parts[-1]
        if value is ...:
            del target[int(last) if last.isdigit() and isinstance(target, list) else last]
        elif last.isdigit() and isinstance(target, list):
            target[int(last)] = value
        else:
            target[last] = value
    return document


def raw_cases():
    yield "valid-mini", json.dumps(mini()), None
    yield "valid-floats", json.dumps(mini(**{"slicers.0.machines.0.bed_width": 100.9, "slicers.0.machines.0.bed_depth": "90"})), None
    yield "unicode-names", json.dumps(mini(**{"slicers.0.machines.0.display_name": "机器 é\U0001f600"}), ensure_ascii=False), None
    yield "root-list", "[]", None
    yield "root-null", "null", None
    yield "bad-json", "{", None
    yield "bom", "﻿{}", None
    yield "empty-object", "{}", None
    yield "slicers-null", json.dumps({"schema_version": 1, "generated_at": "g", "slicers": None}), None
    yield "slicers-number", json.dumps({"schema_version": 1, "generated_at": "g", "slicers": 5}), None
    yield "slicers-string", json.dumps({"schema_version": 1, "generated_at": "g", "slicers": "ab"}), None
    yield "slicers-dict", json.dumps({"schema_version": 1, "generated_at": "g", "slicers": {"a": 1}}), None
    yield "slicer-not-object", json.dumps({"schema_version": 1, "generated_at": "g", "slicers": [1]}), None
    yield "no-schema", json.dumps({"generated_at": "g", "slicers": []}), None
    yield "no-generated", json.dumps({"schema_version": 1, "slicers": []}), None
    yield "schema-string", json.dumps({"schema_version": "2", "generated_at": 5, "slicers": []}), None
    yield "schema-float", json.dumps({"schema_version": 2.9, "generated_at": None, "slicers": []}), None
    yield "schema-bad", json.dumps({"schema_version": "x", "generated_at": "g", "slicers": []}), None
    yield "schema-null", json.dumps({"schema_version": None, "generated_at": "g", "slicers": []}), None
    yield "duplicate-plate", json.dumps(mini(**{"slicers.0.build_plates": [mini()["slicers"][0]["build_plates"][0]] * 2})), None
    yield "unknown-plate", json.dumps(mini(**{"slicers.0.machines.0.supported_build_plate_ids": ["zz"]})), None
    yield "default-not-supported", json.dumps(mini(**{"slicers.0.machines.0.default_build_plate_id": "zz"})), None
    yield "default-empty", json.dumps(mini(**{"slicers.0.machines.0.default_build_plate_id": ""})), None
    yield "default-null", json.dumps(mini(**{"slicers.0.machines.0.default_build_plate_id": None})), None
    yield "no-default", json.dumps(mini(**{"slicers.0.machines.0.default_build_plate_id": ...})), None
    yield "duplicate-device", json.dumps(mini(**{"slicers.0.machines.0.nozzles": mini()["slicers"][0]["machines"][0]["nozzles"] * 2})), None
    yield "machine-not-object", json.dumps(mini(**{"slicers.0.machines": ["x"]})), None
    yield "nozzle-not-object", json.dumps(mini(**{"slicers.0.machines.0.nozzles": [[]]})), None
    yield "plate-not-object", json.dumps(mini(**{"slicers.0.build_plates": [None]})), None
    yield "missing-vendor", json.dumps(mini(**{"slicers.0.machines.0.vendor_key": ...})), None
    yield "missing-nozzle-size", json.dumps(mini(**{"slicers.0.machines.0.nozzles.0.nozzle_size": ...})), None
    yield "missing-plate-image", json.dumps(mini(**{"slicers.0.build_plates.0.image": ...})), None
    yield "missing-slicer-id", json.dumps(mini(**{"slicers.0.slicer_id": ...})), None
    yield "bed-null", json.dumps(mini(**{"slicers.0.machines.0.bed_width": None})), None
    yield "bed-bad-string", json.dumps(mini(**{"slicers.0.machines.0.bed_width": "1.5"})), None
    yield "bed-nan", '{"schema_version":1,"generated_at":"g","slicers":[{"slicer_id":"S","display_name":"d","source_version":"1","machines":[{"machine_profile_id":"m","display_name":"d","brand":"b","vendor_key":"v","bed_width":NaN,"bed_depth":1,"bed_height":1,"nozzles":[{"device_profile_id":"x","nozzle_size":"0.4","source_profile_name":"n","revision":"r"}]}]}]}', None
    yield "bed-inf", '{"schema_version":1,"generated_at":"g","slicers":[{"slicer_id":"S","display_name":"d","source_version":"1","machines":[{"machine_profile_id":"m","display_name":"d","brand":"b","vendor_key":"v","bed_width":Infinity,"bed_depth":1,"bed_height":1,"nozzles":[{"device_profile_id":"x","nozzle_size":"0.4","source_profile_name":"n","revision":"r"}]}]}]}', None
    yield "supported-falsy", json.dumps(mini(**{"slicers.0.machines.0.nozzles.0.supported": 0})), None
    yield "supported-string", json.dumps(mini(**{"slicers.0.machines.0.nozzles.0.supported": "no"})), None
    yield "plate-zh-set", json.dumps(mini(**{"slicers.0.build_plates.0.display_name_zh": "中文"})), None
    yield "id-types", json.dumps(mini(**{"slicers.0.slicer_id": 5, "slicers.0.build_plates.0.id": 7, "slicers.0.machines.0.supported_build_plate_ids": [7], "slicers.0.machines.0.default_build_plate_id": 7})), None
    yield "no-optional", json.dumps(mini(**{"slicers.0.machines.0.thumbnail": ..., "slicers.0.machines.0.bed_model": ..., "slicers.0.build_plates": [], "slicers.0.machines.0.supported_build_plate_ids": ..., "slicers.0.machines.0.default_build_plate_id": ...})), None


raw_results = []
for name, text, assets in raw_cases():
    raw_results.append({"name": name, "text": text, **call(load_text, text, assets)})

# Prusa asset index handling
version = catalog["application_version"]
asset_path = f"slicers/PrusaSlicer/{version}/picker-assets.json"
real_assets = (asset_dir / "picker-assets.json").read_text(encoding="utf-8")
asset_cases = []
for name, assets in {
    "none": {},
    "real": {asset_path: real_assets},
    "other-version": {"slicers/PrusaSlicer/0/picker-assets.json": real_assets},
    "no-thumbnails": {asset_path: "{}"},
    "bad-json": {asset_path: "["},
    "empty-thumbnails": {asset_path: '{"thumbnails": {}}'},
}.items():
    text = json.dumps(mini())
    result = call(load_text, text, assets)
    if "output" in result:
        result["output"] = [d for d in result["output"]["devices"] if d["slicerId"] == "PrusaSlicer"]
    asset_cases.append({"name": name, "assets": assets if name != "real" else {asset_path: "<real>"}, **result})


def selection_cases():
    reg = registry
    ids = list(reg.devices_by_id)
    sample = ids[::max(1, len(ids) // 40)][:40]
    printers = {
        "bambu-h2d": "Bambu Lab H2D", "bambu-a1-mini": "Bambu Lab A1 mini", "elegoo-cc2": "Elegoo Centauri Carbon 2",
        "flashforge-ad5x": "Flashforge AD5X", "qidi-q2": "Q2", "snapmaker-u1": "Snapmaker U1",
    }
    cases = []
    for device_id in sample:
        d = reg.devices_by_id[device_id]
        base = dict(device_profile_id=device_id, printer_id=d.display_name, slicer=d.slicer_id, nozzle_size=d.nozzle_size, build_plate_id=None)
        variants = [
            base,
            {**base, "printer_id": registry_module._registry_printer_slug(d.display_name)},
            {**base, "printer_id": registry_module._registry_printer_slug(f"{d.brand}-{d.display_name}")},
            {**base, "printer_id": d.machine_profile_id.upper()},
            {**base, "printer_id": d.machine_profile_id.lower()},
            {**base, "slicer": d.slicer_id.lower()},
            {**base, "slicer": "Other"},
            {**base, "slicer": ""},
            {**base, "slicer": None},
            {**base, "nozzle_size": "9.9"},
            {**base, "nozzle_size": float(d.nozzle_size)},
            {**base, "nozzle_size": f"{d.nozzle_size}mm"},
            {**base, "nozzle_size": None},
            {**base, "nozzle_size": ""},
            {**base, "printer_id": "unknown"},
            {**base, "printer_id": ""},
            {**base, "printer_id": None},
            {**base, "build_plate_id": d.default_build_plate_id or None},
            {**base, "build_plate_id": "  " + (d.default_build_plate_id or "x") + " "},
            {**base, "build_plate_id": "no-such-plate"},
            {**base, "build_plate_id": "it's"},
            {**base, "build_plate_id": 'a"b\'c'},
            {**base, "build_plate_id": ""},
            {**base, "build_plate_id": "   "},
            {**base, "device_profile_id": device_id + "x"},
        ]
        cases.extend(variants)
    for key, display in printers.items():
        for device_id in ids:
            d = reg.devices_by_id[device_id]
            if d.display_name.casefold() == display.casefold():
                cases.append(dict(device_profile_id=device_id, printer_id=key, slicer=d.slicer_id, nozzle_size=d.nozzle_size, build_plate_id=None))
                cases.append(dict(device_profile_id=device_id, printer_id=key.upper().replace("-", "_"), slicer=d.slicer_id, nozzle_size=d.nozzle_size, build_plate_id=None))
                break
    # supported False path: synthetic registry
    return cases


def run_selection(kwargs):
    profile, plate = registry_module.validate_device_profile_selection(registry, **kwargs)
    return {"profile": profile.device_profile_id, "plate": plate.id if plate else None}


selections = [{"args": kw, **call(run_selection, kw)} for kw in selection_cases()]
# unsupported device
unsupported_text = json.dumps(mini(**{"slicers.0.machines.0.nozzles.0.supported": False}))
with tempfile.TemporaryDirectory() as directory:
    (Path(directory) / "registry.json").write_text(unsupported_text, encoding="utf-8")
    unsupported_registry = registry_module.load_machine_registry(Path(directory) / "registry.json")
selections.append({
    "registryText": unsupported_text,
    "args": {"device_profile_id": "M:1:0.4", "printer_id": "x", "slicer": "BambuStudio", "nozzle_size": "0.4", "build_plate_id": None},
    **call(lambda: registry_module.validate_device_profile_selection(unsupported_registry, device_profile_id="M:1:0.4", printer_id="x", slicer="BambuStudio", nozzle_size="0.4")[0].device_profile_id),
})

resolve_plate_cases = []
for device_id in list(registry.devices_by_id)[:: max(1, len(registry.devices_by_id) // 25)]:
    for plate_id in (None, "", "  ", "no-such", "it's", registry.devices_by_id[device_id].default_build_plate_id, "x" * 3):
        resolve_plate_cases.append({
            "device": device_id, "plate": plate_id,
            **call(lambda d=device_id, p=plate_id: plain(registry.resolve_build_plate(d, p))),
        })
resolve_plate_cases.append({"device": "nope", "plate": None, **call(lambda: registry.resolve_build_plate("nope", None))})
resolve_plate_cases.append({"device": "nope'", "plate": None, **call(lambda: registry.get_device_profile("nope'"))})

registry_cases = {
    "schemaVersion": registry.schema_version,
    "generatedAt": registry.generated_at,
    "deviceCount": len(devices),
    "deviceOrder": [d["deviceProfileId"] for d in devices],
    "plates": plates_index,
    "load": raw_results,
    "assets": asset_cases,
    "selections": selections,
    "resolvePlate": resolve_plate_cases,
    "slugs": [
        {"input": v, "output": registry_module._registry_printer_slug(v)}
        for v in ["", " A b ", "Bambu Lab H2D", "--x--", "Ünï cödé", "a_b/c", "X-Max 4", "  ", "İ", "ß", "KELVINK"]
    ],
    "installedBedModel": plain(registry_module.resolve_installed_bed_model(registry.devices_by_id[next(iter(registry.devices_by_id))], detected_slicers=[])),
}
# device dump is large; keep it as a digest plus the full list in a separate file
import hashlib  # noqa: E402

registry_devices_text = json.dumps(devices, ensure_ascii=False, sort_keys=False)
registry_cases["devicesSha256"] = hashlib.sha256(registry_devices_text.encode()).hexdigest()
save_json(OUT / "registry_devices.json", devices)

# ---------------------------------------------------------------- slicer_3mf_support
def export_device_cases():
    cases = []
    printers = ["bambu-h2d", "bambu-a1-mini", "flashforge-ad5x", "flashforge-guider-3-ultra", "unknown", "", "BAMBU_H2D", "qidi-x-plus-5"]
    nozzles = [None, "0.4", "0.2", 0.25, "0.25", "0.6", "abc", "0.4mm", 0.4, "0.05", "", "1.5"]
    for printer in printers:
        for nozzle in nozzles:
            cases.append(dict(printer_id=printer, slicer="BambuStudio", nozzle_size=nozzle, device_profile_id=None, build_plate_id=None))
    ids = list(registry.devices_by_id)
    for device_id in ids[:: max(1, len(ids) // 30)]:
        d = registry.devices_by_id[device_id]
        for printer in (d.display_name, "bambu-h2d"):
            for plate in (None, d.default_build_plate_id or None, "nope"):
                for nozzle in (d.nozzle_size, "9", None):
                    cases.append(dict(printer_id=printer, slicer=d.slicer_id, nozzle_size=nozzle, device_profile_id=device_id, build_plate_id=plate))
    cases.append(dict(printer_id="bambu-h2d", slicer="BambuStudio", nozzle_size="0.4", device_profile_id=None, build_plate_id="x"))
    cases.append(dict(printer_id="bambu-h2d", slicer="BambuStudio", nozzle_size="0.4", device_profile_id="", build_plate_id="x"))
    return cases


def run_export_device(kwargs):
    nozzle, device, plate = support.resolve_export_device(**kwargs)
    return {"nozzle": nozzle, "device": device.device_profile_id if device else None, "plate": plate.id if plate else None}


export_cases = [{"args": kw, **call(run_export_device, kw)} for kw in export_device_cases()]

BASE_LAYOUT = {
    "printable_area": [[0, 0], [350, 0], [350, 320], [0, 320]],
    "bed_exclusions": [[[0, 0], [10, 0], [10, 10], [0, 10]]],
    "extruder_printable_areas": [[[0, 0], [350, 0], [350, 320], [0, 320]], [[5.5, 0], [350, 0], [350, 320], [5.5, 320]]],
    "uses_rib_wall": True, "tower_brim_auto": False, "tower_brim_width": 3.0, "layer_height": 0.2,
    "initial_layer_height": 0.3, "model_brim": 5.0, "purge_volume": 35.0, "tower_x": 20.5, "tower_y": 30, "tower_width": 60.0,
    "tower_rotation": 0.0, "tower_infill_spacing_ratio": 1.0, "tower_extra_rib_length": 0.0, "tower_rib_width": 8.0,
    "extruder_count": 2, "filament_change_volume": 12.5,
}


def layout_cases():
    cases = []
    def add(layout, **kw):
        base = dict(model_height=50.0, material_count=4, printer_id="bambu-h2d", slicer="BambuStudio", nozzle_size="0.4", process_layout=None, coating_layer_height_mm=None)
        cases.append((layout, {**base, **kw}))
    add(dict(BASE_LAYOUT))
    for slicer in ("BambuStudio", "OrcaSlicer", "AnycubicSlicerNext", "PrusaSlicer", "ElegooSlicer", ""):
        for printer in ("bambu-h2d", "bambu-a1-mini", "elegoo-cc2", "anycubic-kobra-s1", "flashforge-ad5x"):
            add(dict(BASE_LAYOUT), slicer=slicer, printer_id=printer)
    for auto in (True, False, 0, 1, None):
        for height in (0.0, -5.0, 50.5, 400.0, 100):
            add({**BASE_LAYOUT, "tower_brim_auto": auto}, model_height=height)
    for rib in (True, False, None, 0, 1):
        for square in (None, True, False, 0):
            for slicer, printer in (("BambuStudio", "bambu-p1s"), ("PrusaSlicer", "bambu-p1s"), ("OrcaSlicer", "elegoo-cc2")):
                add({**BASE_LAYOUT, "uses_rib_wall": rib, "tower_square_rib_body": square}, slicer=slicer, printer_id=printer)
    for initial in (None, 0, 0.0, -1, 0.1, 0.5, "absent"):
        layout = dict(BASE_LAYOUT)
        if initial == "absent":
            del layout["initial_layer_height"]
        else:
            layout["initial_layer_height"] = initial
        for coating in (None, 0.05, 0.3, 0):
            add(layout, coating_layer_height_mm=coating)
    process = {"layer_height": 0.12, "initial_layer_height": 0.08, "model_brim": 2.5}
    add(dict(BASE_LAYOUT), process_layout=process)
    add(dict(BASE_LAYOUT), process_layout={"layer_height": 0.12, "model_brim": 0.0})
    for guard in (None, 0, -3, 2.5, "1.5", False, True):
        add({**BASE_LAYOUT, "tower_preview_x_guard_margin": guard, "tower_preview_x_guard_enabled": guard})
    add({**BASE_LAYOUT, "tower_tool_purge_volumes": [1, 2.5, 3], "tower_cyclic_toolchanges": 1, "tower_wall_types": ["rib", "cone"], "nozzle_change_volume": 7})
    add({**BASE_LAYOUT, "tower_tool_purge_volumes": [], "tower_cyclic_toolchanges": None, "tower_wall_types": [], "nozzle_change_volume": None})
    for nozzle in ("0.4", "0.05", "0.6", "0.2", " 0.4 ", "1_0", "4e-1"):
        for material_count in (0, 1, 7, -3, "5", 4.9, True):
            add(dict(BASE_LAYOUT), nozzle_size=nozzle, material_count=material_count)
    add({**BASE_LAYOUT, "printable_area": []})
    add({**BASE_LAYOUT, "printable_area": [[0, 0], [1, 1]]})
    add({**BASE_LAYOUT, "printable_area": [[0, 0, 5], [1, 1, 5], [2, 2, 5]]})
    add({**BASE_LAYOUT, "printable_area": [[0, 0], [1, 1], [2, 2]], "bed_exclusions": [], "extruder_printable_areas": []})
    for height in (0, 1e-3, 3, 1e6):
        add(dict(BASE_LAYOUT), model_height=height)
    return cases


def run_request(layout, kw):
    kw = dict(kw)
    bounds = kw.pop("model_bounds")
    request = support.build_wipe_tower_placement_request(layout, model_bounds=Rect(*bounds), **kw)
    return None if request is None else plain(request)


request_cases = []
for layout, kw in layout_cases():
    bounds = [10.0, 20.0, 60.5, 80.25]
    request_cases.append({
        "layout": layout, "args": {**kw, "model_bounds": bounds},
        **call(run_request, layout, {**kw, "model_bounds": bounds}),
    })
# invalid layouts
for broken in ({}, {"printable_area": None}, {k: v for k, v in BASE_LAYOUT.items() if k != "tower_x"}):
    bounds = [0.0, 0.0, 10.0, 10.0]
    kw = dict(model_height=10.0, material_count=1, printer_id="bambu-h2d", slicer="BambuStudio", nozzle_size="0.4", process_layout=None, coating_layer_height_mm=None)
    request_cases.append({"layout": broken, "args": {**kw, "model_bounds": bounds}, **call(run_request, broken, {**kw, "model_bounds": bounds})})

RESULT_BASE = dict(
    model_translation=[1.5, -2.0], model_bounds=[10.0, 20.0, 60.5, 80.25], model_outer_bounds=[5.0, 15.0, 65.5, 85.25],
    tower_x=200.0, tower_y=30.5, tower_width=60.0, tower_depth=42.25, tower_rotation=0.0,
    tower_bounds=[170.0, 9.0, 230.0, 51.0], tower_outer_bounds=[168.0, 7.0, 232.0, 53.0],
    adapted=False, requires_manual_adjustment=False, warning_code=None, reason="placed",
    tower_wall_type=None, bed_bounds=None, model_brim_requires_review=False,
)
RECT_FIELDS = ("model_bounds", "model_outer_bounds", "tower_bounds", "tower_outer_bounds", "bed_bounds")


def build_result(fields):
    kw = dict(fields)
    for name in RECT_FIELDS:
        if kw.get(name) is not None:
            kw[name] = Rect(*kw[name])
    kw["model_translation"] = tuple(kw["model_translation"])
    return WipeTowerPlacementResult(**kw)


RESULT_VARIANTS = [
    None,
    dict(RESULT_BASE),
    {**RESULT_BASE, "adapted": True, "tower_wall_type": "rib", "bed_bounds": [0.0, 0.0, 350.0, 320.0]},
    {**RESULT_BASE, "requires_manual_adjustment": True, "warning_code": "wipe_tower_manual_adjustment_required", "reason": "no_safe_candidate"},
    {**RESULT_BASE, "requires_manual_adjustment": True, "warning_code": "wipe_tower_manual_adjustment_required", "reason": "no_safe_candidate", "bed_bounds": [0.0, 0.0, 350.0, 320.0]},
    {**RESULT_BASE, "requires_manual_adjustment": True, "model_brim_requires_review": True, "warning_code": "wipe_tower_manual_adjustment_required", "reason": "brim_review", "tower_wall_type": "cone"},
    {**RESULT_BASE, "model_translation": [0.0, 0.0], "tower_rotation": 90.0, "adapted": True},
]


class Capture(logging.Handler):
    def __init__(self):
        super().__init__()
        self.records = []

    def emit(self, record):
        keys = ("event", "error_type", "error_message", "path", "printer_id", "slicer")
        self.records.append({"name": record.name, "level": record.levelname, "message": record.getMessage(), **{k: getattr(record, k, None) for k in keys}})


capture = Capture()
logging.getLogger("lumina.utils.bambu_3mf_writer").addHandler(capture)
logging.getLogger("lumina.utils.bambu_3mf_writer").setLevel(logging.DEBUG)
patch_cases, payload_cases = [], []
for fields in RESULT_VARIANTS:
    result = None if fields is None else build_result(fields)
    patch_cases.append({"result": fields, **call(support.build_wipe_tower_patch_settings, result)})
    for enabled in (True, False):
        capture.records.clear()
        payload = call(support.build_wipe_tower_placement_metadata_payload, result, enabled=enabled, output_path="/out/a.3mf", printer_id="bambu-h2d", slicer="BambuStudio")
        payload_cases.append({"result": fields, "enabled": enabled, "logs": list(capture.records), **payload})

process_cases = []
for slicer in SLICER_IDS:
    for overrides in (
        None, {}, {"top_shell_layers": "0"}, {"top_shell_layers": 3}, {"top_solid_layers": "2"}, {"top_solid_layers": "2", "top_shell_layers": "4"},
        {"sparse_infill_density": "10%"}, {"brim_type": "no_brim"}, {"top_shell_layers": "x"}, {"top_shell_layers": None},
    ):
        for density in (100, 99, 15):
            process_cases.append({"slicer": slicer, "overrides": overrides, "density": density, **call(
                support.export_process_settings, slicer, support.DEFAULT_EXPORT_SETTINGS, overrides, density)})
purge_cases = []
for slicer in ("AnycubicSlicerNext", "OrcaSlicer"):
    for project in ({}, *({"filament_settings_id": ["a"] * n} for n in (1, 4, 5, 8)),
                    {"filament_settings_id": ["a"] * 5, "flush_volumes_vector": ["1"]},
                    {"filament_settings_id": ["a"] * 5, "flush_volumes_matrix": ["1"]}, {"filament_settings_id": "abcdef"}):
        purge_cases.append({"slicer": slicer, "project": project, **edited(support.complete_anycubic_purge_volumes, project, slicer)})

support_cases = {
    "processSettings": process_cases,
    "anycubicPurge": purge_cases,
    "defaultExportSettings": support.DEFAULT_EXPORT_SETTINGS,
    "exportDevice": export_cases,
    "request": request_cases,
    "patch": patch_cases,
    "payload": payload_cases,
}

# ---------------------------------------------------------------- template_material_mapping
Target = type("Target", (), {})


def make_target(slicer_id):
    target = Target()
    target.slicer_id = slicer_id
    return target


def prepare_cases():
    cases = []
    base = {"filament_settings_id": ["a", "b", "c"], "filament_map_mode": "Auto For Flush", "filament_nozzle_map": ["0", "1"], "filament_volume_map": ["0", "0", "0"], "x": 1.0, "nested": {"k": [1, 2.0]}}
    variants = [
        base,
        {**base, "filament_map_mode": "Auto For Match"},
        {**base, "filament_map_mode": "Manual"},
        {**base, "filament_map_mode": "Nozzle Manual"},
        {**base, "filament_map_mode": "weird"},
        {**base, "filament_map_mode": None},
        {**base, "filament_map_mode": 5},
        {k: v for k, v in base.items() if k != "filament_map_mode"},
        {**base, "filament_volume_map": ["0", "0"]},
        {**base, "filament_volume_map": "text", "filament_nozzle_map": None},
        {**base, "filament_nozzle_map": ["0", "1", "2"], "filament_volume_map": ["1"]},
        {**base, "filament_settings_id": []},
        {**base, "filament_settings_id": "abc"},
        {k: v for k, v in base.items() if k != "filament_settings_id"},
        {**base, "_lumina_template_source_slicer": "OrcaSlicer"},
        {**base, "_lumina_template_source_slicer": "BambuStudio"},
        {**base, "_lumina_template_source_slicer": ""},
        {**base, "_lumina_template_source_slicer": None},
        {**base, "filament_settings_id": ["a"], "filament_nozzle_map": ["0", "1", "2", "3"], "filament_volume_map": []},
    ]
    for variant in variants:
        for slicer in ("BambuStudio", "OrcaSlicer", "PrusaSlicer"):
            cases.append({"template": variant, "slicer": slicer})
    return cases


def run_prepare(template, slicer):
    try:
        return prepare_template_for_export(template, target=make_target(slicer))
    except TemplateMaterialMappingError as error:
        return {"__error__": {"type": type(error).__name__, "message": str(error), "errorType": error.error_type, "field": error.field, "materialCount": error.material_count, "valueCount": error.value_count, "mappingMode": error.mapping_mode}}


mapping_cases = []
for case in prepare_cases():
    mapping_cases.append({**case, **call(run_prepare, case["template"], case["slicer"])})

P3C = {"printer_model": "Bambu Lab P3C", "filament_map_mode": "Nozzle Manual", "filament_nozzle_map": ["0", "3", "1"], "version": "02.09.02.62"}


def run_p3c(project, slicer, source):
    try:
        return p3c_manual_filament_maps(project, slicer, source)
    except TemplateLayoutError as error:
        return {"__error__": {"message": str(error), "layout": error.layout}}


p3c_cases = [
    {"project": {**P3C, **change}, "slicer": slicer, "source": source, "output": run_p3c({**P3C, **change}, slicer, source)}
    for slicer, source in (("BambuStudio", {}), ("BambuStudio", {"source_slicer": "OrcaSlicer", "source_version": "2.4.2"}), ("OrcaSlicer", {}))
    for change in (
        {}, {"filament_map_mode": "Manual"}, {"printer_model": "Bambu Lab H2D"}, {"filament_nozzle_map": None}, {"filament_nozzle_map": []},
        {"filament_nozzle_map": [0, 2, 1]}, {"filament_nozzle_map": ["00", "٢"]}, {"filament_nozzle_map": [True]}, {"filament_nozzle_map": [1.0]},
        {"filament_nozzle_map": ["99"]}, {"filament_nozzle_map": ["-1"]}, {"filament_nozzle_map": [""]},
        {"extruder_nozzle_count": ["2"]}, {"extruder_nozzle_count": ["2"], "extruder_nozzle_slot": ["1", "3"]},
        {"extruder_nozzle_count": ["4"], "extruder_nozzle_slot": ["0", "3", "1", "x"]}, {"extruder_max_nozzle_count": ["2"]},
        {"extruder_max_nozzle_count": ["0"]}, {"extruder_nozzle_count": ["0"]}, {"extruder_nozzle_count": ["9"]}, {"extruder_nozzle_count": "2"},
    )
]

# ---------------------------------------------------------------- write
save_json(OUT / "p3c_filament_map_cases.json", p3c_cases)
save_json(OUT / "config_cases.json", config_cases)
save_json(OUT / "process_overlay_cases.json", overlay_cases)
save_json(OUT / "registry_cases.json", registry_cases)
save_json(OUT / "slicer_3mf_support_cases.json", support_cases)
save_json(OUT / "template_material_mapping_cases.json", mapping_cases)
save_json(OUT / "prusa_catalog.json", catalog)
shutil.copy(asset_dir / "picker-assets.json", OUT / "prusa_picker_assets.json")
write_manifest(OUT, source="upstream @ e31d78c8 (Lumina-Layers), machine_registry/*, config.py, utils/slicer_3mf_support.py", license="AGPL-3.0-only (reference output)")
print("ok", {p.name: p.stat().st_size for p in OUT.iterdir()})
