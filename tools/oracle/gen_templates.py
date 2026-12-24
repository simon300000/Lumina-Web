# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for core/custom_3mf_templates.py (and its use of template_material_mapping), from upstream at e31d78c8.

The FatCat SDK functions the module calls are replaced by small deterministic fakes (the same fakes are
written in web/test/custom_3mf_templates.test.ts), so this reference isolates the module's own logic:
ID validation, ZIP handling, error mapping, metadata, stored JSON text, listing order, corrupt files,
ZIP limits, capacity checks, project requests and the print-process summary. Real FatCat behavior is covered by the FatCat tests.

Run: tools/oracle/run.sh python tools/oracle/gen_templates.py
Writes tests/fixtures/templates/.
"""
from __future__ import annotations

import io
import json
import os
import struct
import zipfile
from pathlib import Path
from types import SimpleNamespace

from oracle_common import DATA, FIXTURES, ROOT, deterministic, save_json, write_manifest

deterministic()
OUT = FIXTURES / "templates"
(OUT / "zips").mkdir(parents=True, exist_ok=True)

import config  # noqa: E402
from core import custom_3mf_templates as templates  # noqa: E402
from utils import fatcat_metadata as fatcat  # noqa: E402

USER_ROOT = DATA / "templates-user"
PROJECT_ROOT = DATA / "templates-project"
for root in (USER_ROOT, PROJECT_ROOT):
    if root.exists():
        for child in root.rglob("*"):
            if child.is_file():
                child.unlink()
    root.mkdir(parents=True, exist_ok=True)
templates._root = lambda: USER_ROOT  # noqa: E731
config.TEMP_DIR = str(PROJECT_ROOT.parent / "temp-for-project-templates")
PROJECT_DIR = Path(config.TEMP_DIR) / "project_3mf_templates"
PROJECT_DIR.mkdir(parents=True, exist_ok=True)
for child in PROJECT_DIR.glob("*"):
    child.unlink()


# ---------------------------------------------------------------- fakes for the FatCat-bound functions
def fake_template_import_parts(slicer_id):
    if slicer_id == "BambuStudio":
        return {"source_model": "3D/3dmodel.model", "slice_info": "Metadata/slice_info.config",
                "project_settings": "Metadata/project_settings.config", "model_settings": "Metadata/model_settings.config",
                "plate_sidecar": "Metadata/plate_1.json"}
    return {"source_model": "3D/3dmodel.model", "slice_info": "Metadata/slice_info.config",
            "project_settings": f"Metadata/{slicer_id}_project.config", "model_settings": f"Metadata/{slicer_id}_model.config",
            "plate_sidecar": f"Metadata/{slicer_id}_plate.json"}


def fake_detect_template_source(source_model_xml, slice_info_xml):
    text = (source_model_xml or "") + (slice_info_xml or "")
    if "invalid-source" in text:
        raise ValueError("Invalid template source")
    if "OrcaSlicer" in text:
        return {"source_slicer": "OrcaSlicer"}
    if "Bambu" in text:
        return {"source_slicer": "BambuStudio"}
    return {"source_slicer": None}


def fake_import_template_metadata(project_settings_json, source_model_xml, slice_info_xml, model_settings_xml,
                                  plate_sidecar_json, *, slicer_id, explicit_slicer_hint):
    settings = json.loads(project_settings_json)
    if settings.get("invalid"):
        raise ValueError("Invalid project input")
    sidecar = json.loads(plate_sidecar_json) if plate_sidecar_json else None
    return {
        "settings": settings, "plate_value": settings.get("plate"),
        "sidecar_bed": sidecar.get("bed") if isinstance(sidecar, dict) else None,
        "printer_model": settings.get("printer_model", "P1S"), "selected_slicer": slicer_id,
        "nozzle_diameter": settings.get("nozzle", "0.4"), "filament_count": len(settings.get("filament_settings_id", [])),
        "source_slicer": "BambuStudio" if source_model_xml and "Bambu" in source_model_xml else None,
        "source_version": "1.0" if explicit_slicer_hint else None,
        "calls": [model_settings_xml, slice_info_xml is None],
    }


Target = type("Target", (), {})


def fake_select_user_template_metadata_target(*, slicer, build_plate_id):
    target = Target()
    target.slicer_id = slicer
    target.application_version = "app-1"
    target.build_plate_uid = f"plate:{build_plate_id}"
    return target


def fake_read_project_material_slots(project, *, target):
    return [{"slot": index} for index, _ in enumerate(project["filament_settings_id"])]


def fake_native_project_source_catalog(slicer_id):
    return {"filament_slot_policy": "preserve_native_capacity"} if slicer_id == "PrusaSlicer" else {}


def fake_process_setting_aliases(slicer_id):
    return {} if slicer_id == "PrusaSlicer" else {"initial_layer_height": "initial_layer_print_height", "wall": "wall_loops"}


for name, fake in {
    "template_import_parts": fake_template_import_parts, "detect_template_source": fake_detect_template_source,
    "import_template_metadata": fake_import_template_metadata,
    "select_user_template_metadata_target": fake_select_user_template_metadata_target,
    "read_project_material_slots": fake_read_project_material_slots,
    "native_project_source_catalog": fake_native_project_source_catalog, "process_setting_aliases": fake_process_setting_aliases,
}.items():
    setattr(fatcat, name, fake)

# ---------------------------------------------------------------- ZIP fixtures
BASE_SETTINGS = {"printer_model": "P1S", "nozzle": "0.4", "filament_settings_id": ["PLA A", "PLA B"], "plate": "textured",
                 "layer_height": 0.2, "wipe": 1.0, "big": 12345678901234567890, "text": "é中\U0001f600", "nested": {"x": [1, 2.0, None, True]}}


def make_zip(name, members, *, compression=zipfile.ZIP_DEFLATED, extra=None):
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", compression) as package:
        for member, data in members:
            info = zipfile.ZipInfo(member, date_time=(2026, 1, 1, 0, 0, 0))
            info.compress_type = compression
            package.writestr(info, data)
    (OUT / "zips" / name).write_bytes(buffer.getvalue())
    return name


def project_members(model="Bambu model", settings=None, *, slicer="BambuStudio", slice_info="<config/>", sidecar='{"bed": "bed-1"}', model_settings="<cfg/>"):
    parts = fake_template_import_parts(slicer)
    text = settings if isinstance(settings, (str, bytes)) else json.dumps(BASE_SETTINGS if settings is None else settings)
    members = [("3D/3dmodel.model", model), ("Metadata/slice_info.config", slice_info), (parts["project_settings"], text)]
    if model_settings is not None:
        members.append((parts["model_settings"], model_settings))
    if sidecar is not None:
        members.append((parts["plate_sidecar"], sidecar))
    return members


ZIPS = {
    "project.3mf": make_zip("project.3mf", project_members()),
    "stored.3mf": make_zip("stored.3mf", project_members(), compression=zipfile.ZIP_STORED),
    "no-optional.3mf": make_zip("no-optional.3mf", project_members(sidecar=None, model_settings=None)),
    "orca.3mf": make_zip("orca.3mf", project_members(model="OrcaSlicer model", slicer="OrcaSlicer")),
    "orca-as-bambu-paths.3mf": make_zip("orca-as-bambu-paths.3mf", project_members(model="OrcaSlicer model")),
    "geometry-only.3mf": make_zip("geometry-only.3mf", [("3D/3dmodel.model", "Bambu model")]),
    "not-a-zip.bin": None,
    "bad-json.3mf": make_zip("bad-json.3mf", project_members(settings="{")),
    "bom-json.3mf": make_zip("bom-json.3mf", project_members(settings=b"\xef\xbb\xbf{}")),
    "bad-utf8.3mf": make_zip("bad-utf8.3mf", project_members(settings=b"\xff\xfe{")),
    "bad-utf8-sidecar.3mf": make_zip("bad-utf8-sidecar.3mf", project_members(sidecar=b"\xff")),
    "unknown-source.3mf": make_zip("unknown-source.3mf", project_members(model="Something else")),
    "invalid-source.3mf": make_zip("invalid-source.3mf", project_members(model="invalid-source Bambu")),
    "invalid-project.3mf": make_zip("invalid-project.3mf", project_members(settings={"invalid": True})),
    "no-filaments.3mf": make_zip("no-filaments.3mf", project_members(settings={"printer_model": "X"})),
    "bambu-map.3mf": make_zip("bambu-map.3mf", project_members(settings={
        "filament_settings_id": ["a", "b", "c"], "filament_map_mode": "Auto For Flush", "filament_nozzle_map": ["0", "1"]})),
    "bambu-map-manual.3mf": make_zip("bambu-map-manual.3mf", project_members(settings={
        "filament_settings_id": ["a", "b", "c"], "filament_map_mode": "Manual", "filament_nozzle_map": ["0", "1"]})),
    "dir-entries.3mf": make_zip("dir-entries.3mf", [("3D/", ""), ("Metadata/", "")] + project_members()),
    "duplicate-members.3mf": None,
    "empty.3mf": make_zip("empty.3mf", []),
}


def patched(name, source, member=None, *, directory=None, local=None, end=None, compression=None):
    """A copy with other declarations. Each patch is (offset in the record, struct format, value)."""
    data = bytearray((OUT / "zips" / source).read_bytes())
    end_record = data.rfind(b"PK\x05\x06")
    if member is not None:
        with zipfile.ZipFile(io.BytesIO(data)) as package:
            header = package.getinfo(member).header_offset
        position = struct.unpack_from("<I", data, end_record + 16)[0]
        while data[position + 46:position + 46 + struct.unpack_from("<H", data, position + 28)[0]] != member.encode():
            position += 46 + sum(struct.unpack_from("<HHH", data, position + 28))
        for offset, layout, value in directory or ():
            struct.pack_into(layout, data, position + offset, value)
        for offset, layout, value in local or ():
            struct.pack_into(layout, data, header + offset, value)
    for offset, layout, value in end or ():
        struct.pack_into(layout, data, end_record + offset, value)
    (OUT / "zips" / name).write_bytes(bytes(data))
    ZIPS[name] = name


# Declarations of an untrusted upload: too large, too many, wrong, or not readable.
MODEL, PROJECT, SIZE = "3D/3dmodel.model", "Metadata/project_settings.config", 24
make_zip("extra-parts.3mf", project_members() + [("3D/Objects/a.model", "a"), ("3D/Objects/b.model", "b")])
MIB = 1024**2
patched("part-at-limit.3mf", "extra-parts.3mf", MODEL, directory=[(SIZE, "<I", 128 * MIB)])
patched("part-too-large.3mf", "extra-parts.3mf", MODEL, directory=[(SIZE, "<I", 128 * MIB + 1)])
patched("other-part-large.3mf", "extra-parts.3mf", "3D/Objects/a.model", directory=[(SIZE, "<I", 1024 * MIB)])
patched("expanded-too-large.3mf", "extra-parts.3mf", "3D/Objects/a.model", directory=[(SIZE, "<I", 2048 * MIB + 1)])
patched("too-many-entries.3mf", "project.3mf", end=[(10, "<H", 4097)])
patched("directory-too-large.3mf", "project.3mf", end=[(12, "<I", 8 * MIB + 1)])
patched("declared-smaller.3mf", "project.3mf", PROJECT, directory=[(SIZE, "<I", 10)])
patched("bad-crc.3mf", "project.3mf", PROJECT, directory=[(16, "<I", 1)])
patched("encrypted.3mf", "project.3mf", PROJECT, directory=[(8, "<H", 1)], local=[(6, "<H", 1)])
make_zip("bzip2.3mf", project_members(), compression=zipfile.ZIP_BZIP2)
ZIPS["bzip2.3mf"] = "bzip2.3mf"
(OUT / "zips" / "not-a-zip.bin").write_bytes(b"this is not a zip file at all")
buffer = io.BytesIO()
import warnings  # noqa: E402
with warnings.catch_warnings():
    warnings.simplefilter("ignore")
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as package:
        for member, data in project_members(settings={"printer_model": "first", "filament_settings_id": ["x"]}):
            package.writestr(member, data)
        package.writestr("Metadata/project_settings.config", json.dumps({"printer_model": "second", "filament_settings_id": ["x", "y"]}))
(OUT / "zips" / "duplicate-members.3mf").write_bytes(buffer.getvalue())
(OUT / "zips" / "truncated.3mf").write_bytes((OUT / "zips" / "project.3mf").read_bytes()[:-30])
ZIPS["truncated.3mf"] = "truncated.3mf"
ZIPS["not-a-zip.bin"] = "not-a-zip.bin"
ZIPS["duplicate-members.3mf"] = "duplicate-members.3mf"
# a real upstream project, with the real (unfaked) metadata only through its zip structure
real_dir = Path(os.environ["ORACLE_UPSTREAM"]) / "tests" / "fixtures" / "fatcat"


def outcome(function, *args, **kwargs):
    try:
        return {"output": function(*args, **kwargs)}
    except BaseException as error:
        entry = {"type": type(error).__name__, "message": str(error)}
        for attribute in ("error_type", "layout", "required_slots", "available_slots", "field", "material_count", "value_count", "mapping_mode"):
            if hasattr(error, attribute):
                entry[attribute] = getattr(error, attribute)
        return {"error": entry}


# ---------------------------------------------------------------- scenario
ids = iter(f"{index:032x}" for index in range(1, 200))
templates.uuid4 = lambda: SimpleNamespace(hex=next(ids))


def stored_files():
    result = {}
    for scope, directory in (("user", USER_ROOT), ("project", PROJECT_DIR)):
        for path in sorted(directory.glob("*")):
            if path.is_file():
                result[f"{scope}/{path.name}"] = path.read_text(encoding="utf-8", errors="replace")
    return result


operations = []
previous: dict[str, str] = {}


def run(op):
    kind = op[0]
    if kind == "import":
        _, zip_name, name, hint = op
        payload = (OUT / "zips" / zip_name).read_bytes()
        result = outcome(templates.import_template, payload, name, slicer_hint=hint)
    elif kind == "list":
        result = outcome(templates.list_templates)
    elif kind == "load":
        result = outcome(templates.load_template, op[1])
    elif kind == "delete":
        result = outcome(templates.delete_template, op[1])
    elif kind == "write":
        _, scope, file_name, text = op
        directory = USER_ROOT if scope == "user" else PROJECT_DIR
        (directory / file_name).write_text(text, encoding="utf-8")
        result = {"output": None}
    elif kind == "write-bytes":
        _, scope, file_name, hex_text = op
        directory = USER_ROOT if scope == "user" else PROJECT_DIR
        (directory / file_name).write_bytes(bytes.fromhex(hex_text))
        result = {"output": None}
    elif kind == "mkdir":
        (USER_ROOT / op[1]).mkdir(exist_ok=True)
        result = {"output": None}
    elif kind == "process":
        _, settings, nozzle = op
        result = outcome(templates.extract_print_process, settings, nozzle_diameter=nozzle)
    elif kind == "capacity":
        _, template, required, slicer = op
        target = fake_select_user_template_metadata_target(slicer=slicer, build_plate_id=None)
        result = outcome(templates.require_template_slot_capacity, template, required, target=target)
    elif kind == "request":
        _, template, materials, slicer, options = op
        target = fake_select_user_template_metadata_target(slicer=slicer, build_plate_id="p1")
        result = outcome(templates.build_template_project_request, template, materials, target=target, **options)
    else:
        raise ValueError(kind)
    files = stored_files()
    changed = {name: text for name, text in files.items() if previous.get(name) != text}
    removed = [name for name in previous if name not in files]
    previous.clear()
    previous.update(files)
    operations.append({"op": op, **result, "filesChanged": changed, "filesRemoved": removed})


GOOD = "00000000000000000000000000000001"
for zip_name in ZIPS:
    for name, hint in (("  My template  ", None), ("", "orca"), ("Name", "Bambu")):
        run(["import", zip_name, name, hint])
for hint in ("unknown-slicer", "OrcaSlicer", "elegoo", " bambu_studio ", "PrusaSlicer", "snapmaker", "x" * 10):
    run(["import", "project.3mf", "hinted", hint])
run(["list"])
# corrupt / foreign files in the user directory
run(["write", "user", "zz-broken.json", "{"])
run(["write", "user", "zz-nometadata.json", "{\"settings\": {}}"])
run(["write", "user", "zz-metadata-number.json", "{\"metadata\": 5, \"settings\": {}}"])
run(["write", "user", "zz-list.json", "[]"])
run(["write", "user", "zz-string.json", "\"text\""])
run(["write", "user", "zz-null.json", "null"])
run(["write", "user", "zz-bom.json", "﻿{\"metadata\": {\"id\": \"bom\"}}"])
run(["write-bytes", "user", "zz-invalid-utf8.json", "ff fe".replace(" ", "")])
run(["write", "user", "AA-upper.json", "{\"metadata\": {\"id\": \"upper\"}, \"settings\": {}}"])
run(["write", "user", "00-first.json", "{\"metadata\": {\"id\": \"first\"}, \"settings\": {}}"])
run(["write", "user", "not-json.txt", "{\"metadata\": {\"id\": \"ignored\"}}"])
run(["write", "user", ".hidden.json", "{\"metadata\": {\"id\": \"hidden\"}, \"settings\": {}}"])
run(["write", "user", "é.json", "{\"metadata\": {\"id\": \"unicode\"}, \"settings\": {}}"])
run(["mkdir", "dir.json"])
run(["list"])
# loading / deleting with many ID spellings
good_hex = "00000000000000000000000000000001"
spellings = [
    good_hex, good_hex.upper(), "{" + good_hex + "}", "urn:uuid:" + good_hex, "00000000-0000-0000-0000-000000000001",
    "0x" + good_hex[2:], " " + good_hex, good_hex + " ", good_hex[:-1], good_hex + "0", "", "abc", "g" * 32, "-" * 3, "project:" + good_hex,
    "project:", "project:project:" + good_hex, "PROJECT:" + good_hex, "00000000_0000_0000_0000_000000000001", "+" + good_hex[1:],
    "-" + good_hex[1:], "{" + good_hex, good_hex + "}", "uuid:" + good_hex, "urn:" + good_hex, "١" * 32,
]
for spelling in spellings:
    run(["load", spelling])
run(["write", "project", good_hex + ".json", json.dumps({"metadata": {"id": good_hex, "slicer": "BambuStudio", "source_slicer": "OrcaSlicer", "source_version": ""},
                                                          "settings": {"filament_settings_id": ["p"], "a": 1.0}})])
run(["load", "project:" + good_hex])
run(["load", "project:" + good_hex.upper()])
run(["write", "user", "11111111111111111111111111111111.json", json.dumps({"metadata": {"id": "x", "slicer": "OrcaSlicer"}, "settings": {}})])
run(["load", "11111111111111111111111111111111"])
run(["write", "user", "22222222222222222222222222222222.json", json.dumps({"metadata": {"id": "x"}, "settings": {}})])
run(["load", "22222222222222222222222222222222"])
run(["write", "user", "33333333333333333333333333333333.json", json.dumps({"settings": {}})])
run(["load", "33333333333333333333333333333333"])
run(["write", "user", "44444444444444444444444444444444.json", json.dumps({"metadata": {"slicer": "S", "source_slicer": 5, "source_version": "v"}})])
run(["load", "44444444444444444444444444444444"])
run(["write", "user", "55555555555555555555555555555555.json", "[1]"])
run(["load", "55555555555555555555555555555555"])
run(["write", "user", "66666666666666666666666666666666.json", "{"])
run(["load", "66666666666666666666666666666666"])
run(["load", "77777777777777777777777777777777"])
for spelling in ("project:" + good_hex, good_hex.upper(), "77777777777777777777777777777777", "bad", "project:77777777777777777777777777777777"):
    run(["delete", spelling])
run(["delete", good_hex])
run(["list"])

# templates saved before print_process existed, and damaged ones
OLD = {"metadata": {"id": "8" * 32, "name": "Old", "printer_model": "P1S", "slicer": "BambuStudio", "nozzle_diameter": "0.6",
                    "filament_count": 1, "source_slicer": "BambuStudio", "source_version": "02.09.01.70"},
       "settings": {"filament_settings_id": ["p"], "wall_generator": "classic", "initial_layer_line_width": "110%",
                    "min_feature_size": "0.25", "min_bead_width": ["85%"]}}
run(["write", "user", "8" * 32 + ".json", json.dumps(OLD)])
run(["load", "8" * 32])
for number, document in enumerate((
        {**OLD, "settings": []}, {**OLD, "settings": None}, {**OLD, "metadata": []}, {**OLD, "metadata": ""},
        {**OLD, "metadata": {**OLD["metadata"], "print_process": "old value"}},
        {"metadata": {"id": "no settings", "nozzle_diameter": [0.2]}})):
    run(["write", "user", "9" * 31 + f"{number}.json", json.dumps(document)])
    run(["load", "9" * 31 + str(number)])
run(["write-bytes", "user", "9" * 31 + "a.json", "fffe"])
run(["load", "9" * 31 + "a"])
run(["list"])

# the print-process summary
WIDTHS = ["105%", " 0.42 mm ", "0.42MM", 0.45, 1, 0, -1, "", " ", "%", "x", "nan", "inf", "1e400", "1_0", None, [], ["110%", "1"], [None],
          [["a"]], {"a": 1}, True, False, "105 %", "33.33333%", 0.123456]
for width in WIDTHS:
    run(["process", {"initial_layer_line_width": width, "line_width": "0.5", "nozzle_diameter": ["0.6"]}, None])
    run(["process", {"line_width": width, "min_feature_size": width, "min_bead_width": width}, "0.2"])
for nozzle in ("0.4", ["0.6", "0.4"], "0.2mm", " 0.8 MM ", 0.25, 1, "", [], None, "x", 0, "-1", "nan", True):
    run(["process", {"line_width": "50%", "nozzle_diameter": nozzle}, "0.8"])
    run(["process", {"line_width": "50%"}, nozzle])
for wall in ("classic", " Classic ", "CLASSICWALL", "classic_wall", "classic wall", "arachne", "", None, [], ["classic"], [""], 0, 5, True):
    run(["process", {"wall_generator": wall}, None])
for value in ("1%", "1", 1, 1.0, "1.0", 0.25, "0.12345678", "100", "12.3456%", "1.0001"):
    run(["process", {"min_feature_size": value, "min_bead_width": [value]}, None])
for settings in (None, [], "text", 5, {}):
    run(["process", settings, None])

# capacity and project requests
TEMPLATE = {"filament_settings_id": ["a", "b", "c"], "_lumina_template_source_slicer": "OrcaSlicer", "_lumina_template_source_version": "2.0", "x": 1.0}
MATERIALS = [{"name": "White", "colour": "#ffffff", "material_type": "PLA"}, {"name": "Black", "colour": "#000000"}, {"name": "Red", "colour": "#ff0000", "material_type": "PETG", "extra": 1}]
for required in (0, 1, 3, 4):
    for slicer in ("BambuStudio", "PrusaSlicer"):
        run(["capacity", TEMPLATE, required, slicer])
OPTIONS = [
    {}, {"filament_slot_mode": "manual"}, {"source_slot_indices": {"White": 2, "Black": 0}}, {"source_slot_indices": {"White": 5}},
    {"source_slot_indices": {"White": -1}}, {"source_slot_indices": {"White": True}}, {"source_slot_indices": {"White": 1.0}},
    {"source_slot_indices": {"White": "1"}}, {"source_slot_indices": {"White": None}}, {"source_slot_indices": {}},
    {"process_settings": {"layer_height": "0.1", "initial_layer_height": "0.2", "wall": 2, "other": 3, "wall_loops": 4, "x": None}},
    {"process_settings": {}}, {"process_settings": None}, {"source_profile": {"registry": True, "brand": "B"}}, {"source_profile": {}},
    {"source_profile": None}, {"override_build_plate": True}, {"override_build_plate": False, "filament_slot_mode": "x"},
]
for slicer in ("BambuStudio", "PrusaSlicer", "OrcaSlicer"):
    for options in OPTIONS:
        run(["request", TEMPLATE, MATERIALS, slicer, options])
run(["request", {"filament_settings_id": ["a"]}, MATERIALS, "BambuStudio", {}])
run(["request", {"filament_settings_id": ["a", "b", "c"]}, [{"name": "n"}], "BambuStudio", {}])
run(["request", {"filament_settings_id": ["a", "b", "c"]}, [{"colour": "c"}], "BambuStudio", {}])
run(["request", {"filament_settings_id": ["a", "b", "c"]}, [{"name": 5, "colour": "c"}], "BambuStudio", {"source_slot_indices": {"5": 1}}])
run(["request", {"filament_settings_id": []}, [], "BambuStudio", {}])

for source in (real_dir / "bambu-p1s-02-user-tuned-native-template.3mf", real_dir / "bambu-a1mini-02-smooth-native-sliced.3mf"):
    (OUT / "zips" / source.name).write_bytes(source.read_bytes())

save_json(OUT / "template_cases.json", {"zips": sorted(ZIPS), "operations": operations})
cases_file = OUT / "template_cases.json"  # no local paths in the error texts
cases_file.write_text(cases_file.read_text(encoding="utf-8").replace(str(ROOT), "<worktree>"), encoding="utf-8")
write_manifest(OUT, source="upstream core/custom_3mf_templates.py @ e31d78c8 with faked FatCat bindings; two real projects copied from upstream tests/fixtures/fatcat",
               license="AGPL-3.0-only (upstream test fixtures and generated reference data)")
total = sum(p.stat().st_size for p in OUT.rglob("*") if p.is_file())
print("ok", len(operations), "operations", total, "bytes")
