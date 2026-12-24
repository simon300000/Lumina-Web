# SPDX-License-Identifier: AGPL-3.0-only
"""Reference results of ``api.export_device_validation.validate_export_device_selection``.

Run: ``tools/oracle/run.sh python tools/oracle/gen_services_export_validation.py``.
Output: ``tests/fixtures/services/export_validation/cases.json``. Nothing uses the network.

Each case calls the function directly with keyword arguments and one registry setting:

- ``"bundled"``: the real ``upstream/machine_registry/registry.json`` (plus FatCat's Prusa devices);
- ``"missing"``: ``LUMINA_MACHINE_REGISTRY_DIR`` points to a directory without ``registry.json``;
- any other key: the text in ``registries[key]`` written to a fresh registry directory.

For the custom template branch ``utils.bambu_3mf_writer.load_export_project_settings`` is replaced by a stub
that records its arguments and then returns or raises the listed error (``template_stub``). The real template
loader belongs to threemf and is covered by its own references.

``result`` is ``{"ok": true}``, ``{"http": [status_code, detail]}`` for ``HTTPException`` or
``{"error": [type name, str(error)]}`` for anything else. ``template_calls`` lists the stub's arguments.

Comparison rules (written before any web result existed): everything is compared exactly: ok/http/error,
status codes, details (strings and objects), error type names and messages, and the template stub's arguments.
The web test maps the registry setting to ``setMachineRegistrySource`` (``"missing"`` = no source) and uses
FatCat's Prusa catalog from ``tests/fixtures/machine_registry/prusa_catalog.json``.
"""
from __future__ import annotations

import json
import os
import shutil

from oracle_common import DATA, FIXTURES, UPSTREAM, deterministic, save_json, write_manifest

deterministic()
OUT = FIXTURES / "services" / "export_validation"
WORK = DATA / "services_export_validation"
shutil.rmtree(WORK, ignore_errors=True)
WORK.mkdir(parents=True)
shutil.rmtree(OUT, ignore_errors=True)
OUT.mkdir(parents=True)

from fastapi import HTTPException  # noqa: E402

from api.export_device_validation import validate_export_device_selection  # noqa: E402
from core import errors as core_errors  # noqa: E402
from core import machine_registry as mr  # noqa: E402
from utils import bambu_3mf_writer  # noqa: E402
from utils import fatcat_metadata  # noqa: E402

BUNDLED_DIR = UPSTREAM / "machine_registry"

PLATE = {
    "id": "plate-a", "display_name": "Plate A", "image": "a.png", "source_path": "p", "source_version": "1",
    "revision": "r",
}


def synthetic(nozzles, *, plates=(PLATE,), supported_ids=("plate-a",), default="plate-a", extra=None):
    machine = {
        "machine_profile_id": "bambu-lab-h2d", "display_name": "Bambu Lab H2D", "brand": "Bambu Lab",
        "vendor_key": "bbl", "bed_width": 350, "bed_depth": 320, "bed_height": 325,
        "supported_build_plate_ids": list(supported_ids), "default_build_plate_id": default, "nozzles": nozzles,
    }
    data = {
        "schema_version": 1, "generated_at": "test",
        "slicers": [{"slicer_id": "BambuStudio", "display_name": "Bambu Studio", "source_version": "1",
                     "build_plates": list(plates), "machines": [machine]}],
    }
    if extra:
        data.update(extra)
    return json.dumps(data)


def nozzle(device_id, size="0.4", **more):
    return {"device_profile_id": device_id, "nozzle_size": size, "source_profile_name": "src", "revision": "r", **more}


REGISTRIES = {
    "slicers_empty_dict": '{"schema_version": 1, "generated_at": "test", "slicers": [{}]}',
    "slicers_null": '{"schema_version": 1, "generated_at": "test", "slicers": null}',
    "invalid_json": '{"schema_version": 1,',
    "root_list": "[]",
    "no_schema_version": '{"generated_at": "test", "slicers": []}',
    "unsupported_device": synthetic([nozzle("X:h2d:0.4", supported=False), nozzle("X:h2d:0.2", "0.2")]),
    "duplicate_device": synthetic([nozzle("X:h2d:0.4"), nozzle("X:h2d:0.4")]),
    "unknown_plate_ref": synthetic([nozzle("X:h2d:0.4")], supported_ids=("plate-b",), default=""),
    "no_default_plate": synthetic([nozzle("X:h2d:0.4")], default=""),
}

prusa = fatcat_metadata.native_project_source_catalog("PrusaSlicer")["sources"][0]
prusa_nozzle = str(prusa["nozzle_uid"]).removeprefix("nozzle:").removesuffix("mm")
PRUSA_DEVICE = f"PrusaSlicer:{str(prusa['machine_uid']).replace(':', '-')}:{prusa_nozzle}"
PRUSA_PRINTER = mr._registry_printer_slug(prusa["display_name"])
PRUSA_PLATE = f"prusa-sheet:{prusa['hardware_settings']['sheet']['type']}"

H2D = {
    "printer_id": "bambu-h2d", "slicer": "BambuStudio", "nozzle_size": "0.4",
    "device_profile_id": "BambuStudio:bbl:bambu-lab-h2d:0.4", "build_plate_id": "textured-pei-plate",
}
X = {"printer_id": "bambu-h2d", "slicer": "BambuStudio", "nozzle_size": "0.4", "device_profile_id": "X:h2d:0.4",
     "build_plate_id": None}

CASES = []


def case(name, registry, args, template_stub=None):
    CASES.append({"name": name, "registry": registry, "args": args, "template_stub": template_stub})


# no registry identity: legacy requests pass without reading the registry
for device in (None, "", "   ", "\t\n"):
    for plate in (None, "", "  "):
        case(f"legacy device={device!r} plate={plate!r}", "missing", {**H2D, "device_profile_id": device,
                                                                         "build_plate_id": plate})
for plate in ("textured-pei-plate", " x ", "missing-plate"):
    case(f"plate without device {plate!r}", "missing", {**H2D, "device_profile_id": None, "build_plate_id": plate})
    case(f"plate with blank device {plate!r}", "bundled", {**H2D, "device_profile_id": "  ", "build_plate_id": plate})

# bundled registry
case("h2d with plate", "bundled", H2D)
case("h2d default plate", "bundled", {**H2D, "build_plate_id": None})
case("h2d blank plate", "bundled", {**H2D, "build_plate_id": "   "})
case("h2d padded device and plate", "bundled", {**H2D, "device_profile_id": "  " + H2D["device_profile_id"] + "\n",
                                                   "build_plate_id": " textured-pei-plate "})
case("unknown device", "bundled", {**H2D, "device_profile_id": "missing-device"})
case("printer mismatch", "bundled", {**H2D, "printer_id": "bambu-p1s"})
case("printer uppercase alias", "bundled", {**H2D, "printer_id": "BAMBU_H2D"})
case("printer empty", "bundled", {**H2D, "printer_id": ""})
case("printer registry slug", "bundled", {**H2D, "printer_id": "bambu-lab-h2d"})
case("printer machine profile id", "bundled", {**H2D, "printer_id": "BAMBU-LAB-H2D"})
case("slicer mismatch", "bundled", {**H2D, "slicer": "OrcaSlicer"})
case("slicer alias", "bundled", {**H2D, "slicer": "bambu studio"})
case("slicer empty", "bundled", {**H2D, "slicer": ""})
case("nozzle mismatch", "bundled", {**H2D, "nozzle_size": "0.2"})
case("nozzle 0.40", "bundled", {**H2D, "nozzle_size": "0.40"})
case("nozzle 0.4mm", "bundled", {**H2D, "nozzle_size": " 0.4mm "})
case("nozzle garbage", "bundled", {**H2D, "nozzle_size": "abc"})
case("nozzle empty", "bundled", {**H2D, "nozzle_size": ""})
case("unsupported plate", "bundled", {**H2D, "build_plate_id": "cool-plate"})
case("unsupported plate quoted", "bundled", {**H2D, "build_plate_id": "it's"})
case("h2d 0.2 device", "bundled", {**H2D, "nozzle_size": "0.2", "device_profile_id": "BambuStudio:bbl:bambu-lab-h2d:0.2"})
case("prusa device", "bundled", {"printer_id": PRUSA_PRINTER, "slicer": "PrusaSlicer", "nozzle_size": prusa_nozzle,
                                 "device_profile_id": PRUSA_DEVICE, "build_plate_id": PRUSA_PLATE})
case("prusa device default plate", "bundled", {"printer_id": PRUSA_PRINTER, "slicer": "PrusaSlicer",
                                               "nozzle_size": prusa_nozzle, "device_profile_id": PRUSA_DEVICE,
                                               "build_plate_id": None})
case("prusa device wrong plate", "bundled", {"printer_id": PRUSA_PRINTER, "slicer": "PrusaSlicer",
                                             "nozzle_size": prusa_nozzle, "device_profile_id": PRUSA_DEVICE,
                                             "build_plate_id": "textured-pei-plate"})

# registry unavailable or malformed
case("missing registry", "missing", H2D)
for key in REGISTRIES:
    case(f"registry {key}", key, X)
case("unsupported device plate", "unsupported_device", {**X, "build_plate_id": "plate-a"})
case("supported synthetic 0.2", "unsupported_device", {**X, "nozzle_size": "0.2", "device_profile_id": "X:h2d:0.2",
                                                         "build_plate_id": "plate-a"})
case("no default plate, none requested", "no_default_plate", X)
case("no default plate, plate requested", "no_default_plate", {**X, "build_plate_id": "plate-a"})

# custom 3MF templates
T = {**H2D, "custom_3mf_template_id": "tpl-1"}
case("template unsupported", "bundled", T)
case("template unsupported, explicit false", "bundled", {**T, "supports_custom_template": False})
case("template empty id ignored", "bundled", {**H2D, "custom_3mf_template_id": "", "supports_custom_template": False})
case("template none id ignored", "bundled", {**H2D, "custom_3mf_template_id": None})
TS = {**T, "supports_custom_template": True}
case("template ok", "bundled", TS, {"return": True})
case("template ok then unknown device", "bundled", {**TS, "device_profile_id": "missing-device"}, {"return": True})
case("template ok, legacy", "missing", {**TS, "device_profile_id": None, "build_plate_id": None}, {"return": True})
case("template ok, padded device passed raw", "bundled", {**TS, "device_profile_id": " " + H2D["device_profile_id"]},
     {"return": True})
for stub in (
    ["CoreValidationError", "template is invalid"],
    ["MaterialRegistryPackageError", None],
    ["TemplateLayoutError", {"field": "filament_colour", "reason": "x", "ignored": 1}],
    ["FileNotFoundError", "gone"],
    ["ValueError", "Fat Cat source has no hardware facts for template validation"],
    ["ValueError", ""],
    ["MachineRegistrySelectionError", "Unknown machine registry device profile: x"],
    ["KeyError", "_lumina_template_slicer"],
    ["CoreError", "core failure"],
    ["RuntimeError", "boom"],
):
    case(f"template raises {stub[0]} {stub[1]!r}", "bundled", TS, {"raise": stub})


EXCEPTIONS = {
    "CoreValidationError": core_errors.CoreValidationError,
    "MaterialRegistryPackageError": core_errors.MaterialRegistryPackageError,
    "TemplateLayoutError": core_errors.TemplateLayoutError,
    "CoreError": core_errors.CoreError,
    "FileNotFoundError": FileNotFoundError,
    "ValueError": ValueError,
    "MachineRegistrySelectionError": mr.MachineRegistrySelectionError,
    "KeyError": KeyError,
    "RuntimeError": RuntimeError,
}


def run(entry):
    registry = entry["registry"]
    if registry == "bundled":
        os.environ.pop("LUMINA_MACHINE_REGISTRY_DIR", None)
    else:
        directory = WORK / f"case{len(results)}"
        directory.mkdir()
        if registry != "missing":
            (directory / "registry.json").write_text(REGISTRIES[registry], encoding="utf-8")
        os.environ["LUMINA_MACHINE_REGISTRY_DIR"] = str(directory)
    calls = []
    stub = entry["template_stub"]

    def fake(printer_id, slicer="BambuStudio", nozzle_size=None, device_profile_id=None, *,
             custom_3mf_template_id=None, prepare_materials=True):
        calls.append([printer_id, slicer, nozzle_size, device_profile_id, custom_3mf_template_id, prepare_materials])
        if stub and "raise" in stub:
            kind, arg = stub["raise"]
            raise EXCEPTIONS[kind]() if arg is None else EXCEPTIONS[kind](arg)
        return {}

    original = bambu_3mf_writer.load_export_project_settings
    bambu_3mf_writer.load_export_project_settings = fake
    try:
        validate_export_device_selection(**entry["args"])
        result = {"ok": True}
    except HTTPException as exc:
        result = {"http": [exc.status_code, exc.detail]}
    except Exception as exc:  # noqa: BLE001 - every failure is part of the reference
        result = {"error": [type(exc).__name__, str(exc)]}
    finally:
        bambu_3mf_writer.load_export_project_settings = original
    return {**entry, "result": result, "template_calls": calls}


results = []
for entry in CASES:
    results.append(run(entry))
os.environ.pop("LUMINA_MACHINE_REGISTRY_DIR", None)

save_json(OUT / "cases.json", {"registries": REGISTRIES, "cases": results})
write_manifest(OUT, source="Lumina-Layers e31d78c8 api/export_device_validation.py run in the oracle sandbox",
               license="AGPL-3.0-only")
print("done", len(results), {p.name: p.stat().st_size for p in OUT.iterdir()})
