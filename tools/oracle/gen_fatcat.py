# SPDX-License-Identifier: AGPL-3.0-only
"""Reference results of the 20 fatcat_metadata functions used by Lumina.

Each step is ``[function, arguments, outcome]``. An argument ``{"$": step, "key": name}``
means "that member of an earlier result". Successful text results are stored as the
SHA-256 of the exact text; functions that return a dict in Python are compared as
``json.dumps(sort_keys=True, ensure_ascii=False)``. Errors are stored in full.
"""
from __future__ import annotations

import gzip
import hashlib
import json
from typing import Any

import fatcat_metadata as fc

from oracle_common import FIXTURES

DICT_RESULT = {"native_project_source", "list_native_fields", "resolve_project_materials"}
DICT_REQUEST = {"native_project_source", "resolve_project_materials"}

steps: list[list[Any]] = []
results: list[str | None] = []


def step(name: str, *args: Any) -> int:
    actual = []
    for arg in args:
        if isinstance(arg, dict):
            value = results[arg["$"]]
            if arg.get("key"):
                value = json.loads(value)[arg["key"]]
                if not isinstance(value, str):
                    value = json.dumps(value, ensure_ascii=False)
            arg = value
        actual.append(arg)
    if name in DICT_REQUEST:
        actual = [json.loads(actual[0])]
    if name == "compose_project_settings" and actual[0] is None:
        actual = actual[1:]
    text = None
    try:
        value = getattr(fc, name)(*actual)
        text = (json.dumps(value, ensure_ascii=False, sort_keys=True)
                if name in DICT_RESULT else "" if value is None else value)
        outcome: dict[str, Any] = {"sha256": hashlib.sha256(text.encode()).hexdigest(), "length": len(text)}
    except Exception as error:  # every exception type is part of the reference
        outcome = {"error": type(error).__name__, "message": str(error)}
        if hasattr(error, "detail"):
            outcome["detail"] = error.detail
    steps.append([name, list(args), outcome])
    results.append(text)
    return len(steps) - 1


def ref(index: int, key: str | None = None) -> dict[str, Any]:
    return {"$": index, "key": key}


def dumps(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False)


SLICERS = [target["slicer_id"] for target in fc.list_targets()["targets"]]
assert len(SLICERS) == 8
PLATES = ["", "plate:cool", "plate:textured-pei", "plate:engineering", "plate:smooth-pei",
          "plate:textured-cool", "plate:supertack"]
MATERIALS = [
    [("白色", "#FFFFFF", "PLA"), ("Cyan", "#0086D6", "PLA")],
    [("A", "#FFFFFF", "PLA"), ("B", "#123456", "PETG"), ("C", "#000000", "TPU")],
    [(f"Slot {i}", f"#{i * 30:02X}8040", "PLA") for i in range(8)],
]
matrix = {}

for slicer in SLICERS:
    target = json.loads(fc.metadata_target(slicer))
    version = target["application_version"]
    identity = {"slicer_id": slicer, "application_version": version}
    application = target.get("application_metadata", f"{slicer}-{version}")
    step("metadata_target", slicer)
    roles = [item["role"] for item in json.loads(fc.metadata_resource_specs(slicer))]
    step("metadata_resource_specs", slicer)
    step("native_project_source_catalog", slicer)
    step("list_native_fields", slicer, version)
    step("list_native_fields", slicer, "")
    step("template_import_parts", dumps(identity))
    step("template_import_parts", dumps({"slicer_id": slicer}))
    for values in [("plate:cool", None, None, None), ("", "Textured PEI Plate", None, "Cool Plate"),
                   ("plate:cool", None, "textured_plate", None), ("plate:cool", "nonsense", "x", "y")]:
        step("resolve_template_build_plate", dumps(identity), *values)
    sources = json.loads(fc.native_project_source_catalog(slicer))["sources"]
    matrix[slicer] = len(sources)
    valid = None
    for number, source in enumerate(sources):
        machine = {"machine_uid": source["machine_uid"], "nozzle_uid": source["nozzle_uid"]}
        step("native_project_source", dumps({**identity, **machine}))
        materials = MATERIALS[number % len(MATERIALS)]
        request = {
            **identity, **machine,
            "project_source": "fatcat_native", "project_preset_name": "Lumina",
            "hardware_mode": "preserve_source", "material_mode": "preserve_template",
            "filament_slot_mode": ("auto", "preserve", "compact")[number % 3],
            "enable_prime_tower": "1",
            "filament_colour": [colour for _, colour, _ in materials],
            "filament_multi_colour": [colour for _, colour, _ in materials],
            "process_settings": {"layer_height": "0.08", "sparse_infill_density": "100%"},
            "source_materials": [
                {"name": name, "colour": colour, "material_type": kind} for name, colour, kind in materials
            ],
        }
        plate = PLATES[number % len(PLATES)]
        if plate:
            request["build_plate_uid"] = plate
        # An unsupported plate or material is reported as a structured error; then use the default.
        step("resolve_project_materials", dumps(request))
        project = step("compose_project_settings", None, dumps(request))
        if results[project] is None:
            request.pop("build_plate_uid", None)
            slots = source.get("hardware_settings", {}).get("material_slot_count", len(materials))
            materials = [(name, colour, "PLA") for name, colour, _ in materials[:slots]]
            request["filament_colour"] = request["filament_multi_colour"] = [colour for _, colour, _ in materials]
            request["source_materials"] = [
                {"name": name, "colour": colour, "material_type": "PLA"} for name, colour, _ in materials]
            step("resolve_project_materials", dumps(request))
            project = step("compose_project_settings", None, dumps(request))
        if results[project] is None:
            continue
        valid = project
        settings = ref(project, "project_settings_json")
        step("read_project_layout", settings, dumps(identity))
        patched = step("patch_wipe_tower", settings, dumps({
            "enabled": True, "width_mm": 35.0 + number / 7, "rotation_deg": 0.0,
            "positions": [{"plate_index": 0, "x_mm": 12.5 + number, "y_mm": 1 / 3}],
        }), ref(project, "wipe_tower_dialect"))
        step("extract_source_material_slots", settings, "<config/>", dumps(identity))
        slots = len(materials)
        model_request = {
            **identity, "assembly_id": 100, "slice_uuid": "0123456789abcdef0123456789abcdef", "instance_id": "0",
            "identify_id": json.loads(results[project])["metadata_defaults"]["identify_id"],
            "source_file": "模型 a&b.3mf", "active_material_count": slots,
            "parts": [{
                "part_id": i + 2, "name": f"部件<{i}>", "material_index": i, "source_object_id": 0,
                "source_volume_id": i, "matrix": f"1 0 0 {i}.5 0 1 0 1e-07 0 0 1 2 0 0 0 1",
                "source_offset_x": "0.1", "source_offset_y": "-3", "source_offset_z": "1e+20",
            } for i in range(slots)],
            "plate": {"plater_id": "1", "plater_name": "", "locked": False,
                      "bed_type": json.loads(results[project])["metadata_defaults"]["plate_value"]},
            "resource_roles": roles,
            "component_inputs": {
                "wipe_tower_placement": {"schema_version": 1, "enabled": True, "x": 1.0, "y": -0.0},
                "layer_config_ranges": {"model_index": 1, "ranges": [
                    {"min_z": 0.0, "max_z": 1.2, "use_default_extruder": True, "layer_height_mm": 0.2},
                    {"min_z": 1.2, "max_z": 1.6000000000000001, "infill_density_percent": 100},
                ]},
            },
        }
        model = step("compose_model_metadata", ref(patched), dumps(model_request))
        # New in 0.1.13: a single assembly placement and physical heads. An uninstalled head is a
        # ProjectValidationError with details (P3C).
        placement = {"transform": [1, 0, 0, 0, 1, 0, 0, 0, 1, 12.5, 1 / 3, 0], "offset_mm": [0.5, -1e-7, 0]}
        if number % 5 == 0 or "p3c" in source["machine_uid"]:
            step("compose_model_metadata", ref(patched), dumps({**model_request, **placement}))
            step("compose_model_metadata", ref(patched), dumps({**model_request, "transform": placement["transform"]}))
            for head in (1, 2, 7, 8):
                plate = {**model_request["plate"], "filament_maps": [head] * slots}
                step("compose_model_metadata", ref(patched), dumps({**model_request, "plate": plate}))
        if "p3c" in source["machine_uid"]:
            two = json.loads(results[patched])
            diameter = two["nozzle_diameter"][0]
            two.update(extruder_nozzle_count=["2"], extruder_nozzle_slot=["0", "6"],
                       extruder_nozzle_volume_type=["Standard"] * 2, extruder_nozzle_diameter=[diameter] * 2)
            for head in (7, 2):
                plate = {**model_request["plate"], "filament_maps": [head] * slots}
                step("compose_model_metadata", dumps(two), dumps({**model_request, "plate": plate}))
        if number % 5 == 0:
            # A user's project: no bundled source, explicit plate and colours.
            user = {**identity, "hardware_mode": "preserve_source", "material_mode": "preserve_template",
                    "filament_slot_mode": "preserve", "filament_colour": ["#112233", "#445566"],
                    "filament_multi_colour": ["#112233", "#445566"], "process_settings": {},
                    "machine_uid": "", "nozzle_uid": ""}
            step("compose_project_settings", settings, dumps(user))
            step("compose_project_settings", settings, dumps({**user, "project_source": "fatcat_native"}))
            step("validate_template_hardware", settings, settings, slicer, slicer)
            step("validate_template_hardware", settings, settings, slicer, SLICERS[0])
            step("validate_template_hardware", settings, '{"nozzle_diameter":["9.9"]}', slicer, slicer)
            merge = {**identity, "hardware_mode": "preserve_source", "material_mode": "preserve_template",
                     "enable_prime_tower": "1", "project_preset_name": "Lumina", "merge_sources": [
                         {"source_id": name, "slots": [
                             {"source_slot_id": i + 1, "slot_name": materials[i][0],
                              "preview_color": materials[i][1], "material_id": materials[i][0],
                              "source_slot_index": i} for i in range(slots)],
                          **({"project_settings": json.loads(json.loads(results[project])["project_settings_json"])}
                             if name == "b" else {})}
                         for name in ("a", "b")]}
            step("compose_project_settings", settings, dumps(merge))
            model_settings = next(
                (part["content"] for part in json.loads(results[model] or "{}").get("parts", [])
                 if part["path"].endswith("model_settings.config")), "<config/>")
            step("extract_source_material_slots", settings, model_settings, dumps(identity))
            step("read_source_metadata", settings, model_settings, dumps(identity), None, None, None)
            step("read_source_metadata", settings, model_settings, dumps(identity),
                 '<model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><metadata name="Application">'
                 f'{application}</metadata><resources/></model>',
                 '<config><header><header_item key="X-BBL-Client-Type" value="slicer"/>'
                 f'<header_item key="X-BBL-Client-Version" value="{version}"/></header></config>',
                 '{"warning_code":"w","requires_manual_adjustment":true}')
    root = ('<model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">'
            f'<metadata name="Application">{application}</metadata></model>')
    step("detect_template_source", root, None)
    for settings in (*([ref(valid, "project_settings_json")] if valid is not None else []), "{}", "not json", '{"version":"1.0","printer_model":"X"}'):
        step("import_template_metadata", settings, root, None, "<config/>", None, dumps(identity), False)
        step("import_template_metadata", settings, None, None, None, None, dumps(identity), True)

print(matrix)
BAMBU = dumps({"slicer_id": "BambuStudio"})

# Errors of every conversion rule in the original binding.
step("metadata_target", "Unknown")
step("metadata_resource_specs", "")
step("native_project_source_catalog", "Unknown")
step("list_native_fields", "BambuStudio", "0.0")
step("native_project_source", "{}")
step("native_project_source", dumps({"slicer_id": "BambuStudio", "application_version": "02.09.02.62",
                                     "machine_uid": "nope", "nozzle_uid": "nozzle:0.4mm"}))
for request in ("", "{}", "[]", BAMBU, '{"slicer_id":1}', '{"project_source":"fatcat_native"}'):
    step("compose_project_settings", None, request)
    step("compose_project_settings", "{}", request)
    step("compose_model_metadata", "{}", request)
    step("read_project_layout", "{}", request)
    step("read_source_metadata", "{}", "<config/>", request, None, None, None)
    step("extract_source_material_slots", "{}", "<config/>", request)
    step("template_import_parts", request)
    step("resolve_template_build_plate", request, "", None, None, None)
    step("patch_wipe_tower", "{}", request, "{}")
    step("validate_template_hardware", request, "{}", "BambuStudio", "BambuStudio")
    step("serialize_layer_config_ranges", request, 0.08)
    if request.startswith("{"):
        step("resolve_project_materials", request)
    step("read_placement_warnings", request)
for project in ("", "[]", "{", '{"a":1.0,"b":-0.0,"c":1e400}', '{"printable_area":"x"}'):
    step("read_project_layout", project, BAMBU)
    step("extract_source_material_slots", project, "<config/>", BAMBU)
for xml in ("", "<config>", "not xml", "<config/>", '<config><object id="1"><part id="2">'
            '<metadata key="name" value="名称&amp;"/><metadata key="extruder" value="3"/></part></object></config>'):
    step("extract_source_material_slots", '{"filament_colour":["#FFFFFF"]}', xml, BAMBU)
    step("read_model_object_metadata", xml)
    step("detect_template_source", xml, None)
    step("detect_template_source", None, xml)
step("read_model_object_metadata",
     '<model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><resources>'
     '<object id="7"><metadatagroup><metadata name="n" type="xs:string">值 &lt;</metadata></metadatagroup>'
     '<mesh/></object></resources></model>')
step("detect_template_source", None, None)
step("read_placement_warnings", None)
step("read_placement_warnings", '{"warning_code":"a"}')
step("read_placement_warnings", '{"warning_code":"a","requires_manual_adjustment":true}')
RANGES = {"model_index": 1, "ranges": [{"min_z": 0.0, "max_z": 0.30000000000000004, "layer_height_mm": 0.1},
                                       {"min_z": 1, "max_z": 2.5, "use_default_extruder": True,
                                        "infill_density_percent": 100}]}
for height in (0.08, 1 / 3, 1e-9, 0.0, -1.0, float("inf"), float("nan"), 123456789.0):
    if height == height and abs(height) != float("inf"):
        step("serialize_layer_config_ranges", dumps(RANGES), height)

out = FIXTURES / "fatcat"
out.mkdir(parents=True, exist_ok=True)
payload = {"revision": fc.__source_revision__, "version": fc.__version__, "steps": steps}
(out / "calls.json.gz").write_bytes(gzip.compress(json.dumps(payload, ensure_ascii=False).encode(), 9, mtime=0))
errors = sum("error" in item[2] for item in steps)
print(len(steps), "steps,", errors, "errors")
by_name: dict[str, list[int]] = {}
for name, _, outcome in steps:
    by_name.setdefault(name, [0, 0])["error" in outcome] += 1
print(by_name)
assert any(item[0] == "compose_model_metadata" and item[2].get("error") == "ProjectValidationError" for item in steps)
