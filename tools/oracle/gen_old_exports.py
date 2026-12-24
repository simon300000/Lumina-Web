# SPDX-License-Identifier: AGPL-3.0-only
"""How the current upstream treats 3MF files and templates of the previous one (ec3df716).

tests/fixtures/old_exports/ holds inputs that must not be regenerated: ``*.3mf`` were exported by
upstream ec3df716 (Bambu Studio project version 02.09.01.70), and ``documents.json.gz`` holds the
templates that Lumina-Web 2.0.1 saved when it imported such files. This script writes
``cases.json.gz`` there: the imported and listed templates, exports with them, and what reading
and merging the old files gives.

Run: ORACLE_DATA=old-exports tools/oracle/run.sh python tools/oracle/gen_old_exports.py
"""
from __future__ import annotations

import gzip
import json
import shutil
import uuid
from typing import Any, Callable

from oracle_common import DATA, FIXTURES, UPSTREAM, deterministic

deterministic()

from threemf_common import build_scene, describe, fix_metadata_date, fixed_uuids  # noqa: E402

fix_metadata_date()

from core import custom_3mf_templates as templates  # noqa: E402
from utils.fatcat_metadata import read_source_metadata, select_metadata_target  # noqa: E402
from utils.slicer_3mf_writer import (  # noqa: E402
    MaterialSlot, MergedItem, MergedSlicer3MFWriter, export_scene_with_slicer_metadata,
)

OUT = FIXTURES / "old_exports"
WORK = DATA / "old_exports"
shutil.rmtree(WORK, ignore_errors=True)
(WORK / "templates").mkdir(parents=True)
templates._root = lambda: WORK / "templates"

DEVICES = {
    case["options"]["slicer"]: {key: case["options"][key] for key in ("slicer", "printer_id", "nozzle_size", "device_profile_id")}
    for case in json.loads(gzip.decompress((FIXTURES / "threemf" / "cases.json.gz").read_bytes()))["cases"]
    if case["name"].startswith("template source ")
}
SCENE = [
    {"name": "White", "boxes": [[0, 0, 0, 40, 30, 1.2]]},
    {"name": "Blue", "boxes": [[0, 0, 1.2, 20, 30, 1.6]]},
    {"name": "Red", "boxes": [[20, 0, 1.2, 40, 30, 1.6]]},
]


def outcome(call: Callable[[], Any]) -> dict[str, Any]:
    with fixed_uuids():
        try:
            return {"result": call()}
        except Exception as error:  # the type and text are part of the reference
            layout = {"layout": error.layout} if hasattr(error, "layout") else {}
            return {"error": {"type": type(error).__name__, "message": str(error), **layout}}


def exported(write: Callable[[Any], Any]) -> Callable[[], Any]:
    path = WORK / "output.3mf"

    def call() -> Any:
        path.unlink(missing_ok=True)
        write(path)
        return describe(path.read_bytes())

    return call


documents = json.loads(gzip.decompress((OUT / "documents.json.gz").read_bytes()))
saved = []
for entry in documents:
    (WORK / "templates" / f"{entry['id']}.json").write_text(entry["document"], encoding="utf-8")
listed = {item["id"]: item for item in templates.list_templates()}
for entry in documents:
    slicer = json.loads(entry["document"])["metadata"]["slicer"]
    for count in (1, 2, 3):
        options = {**DEVICES[slicer], "slot_names": [item["name"] for item in SCENE[:count]],
                   "preview_colors": {index: [200 - 20 * index, 30, 10, 255] for index in range(count)},
                   "base_height_mm": 1.2, "color_height_mm": 0.4, "face_orientation": "up"}
        saved.append({"file": entry["file"], "id": entry["id"], "metadata": listed[entry["id"]],
                      "scene": SCENE[:count], "options": options, **outcome(exported(lambda path: export_scene_with_slicer_metadata(
                          build_scene(SCENE[:count]), str(path), custom_3mf_template_id=entry["id"],
                          **{**options, "preview_colors": {key: tuple(value) for key, value in options["preview_colors"].items()}})))})

files = []
for path in sorted(OUT.glob("*.3mf")):
    slicer = {"x1c": "BambuStudio"}.get(path.stem.split("-")[0], path.stem.split("-")[0])
    device = {**DEVICES[slicer], **({"printer_id": "bambu-x1c", "device_profile_id": None} if path.stem == "x1c-two" else {})}
    target = select_metadata_target(**device, build_plate_id=None)
    templates.uuid4 = lambda: uuid.UUID(int=99)
    slots = read_source_metadata(path, target=target)["slots"]
    items = [MergedItem(source_filename=path.name, source_3mf_path=path, slots=tuple(MaterialSlot(**slot) for slot in slots), tx_mm=10.0, ty_mm=10.0)]
    files.append({
        "file": path.name, "device": device, "slots": slots,
        "import": outcome(lambda: templates.import_template(path.read_bytes(), "Old", slicer_hint=None)),
        "read": outcome(lambda: read_source_metadata(path)["slots"]),
        "read_target": outcome(lambda: read_source_metadata(path, target=target)["slots"]),
        "merge": outcome(exported(lambda output: MergedSlicer3MFWriter().write(
            items, output, plate_width_mm=200.0, plate_depth_mm=200.0, metadata_target=target,
            **{key: device[key] for key in ("printer_id", "nozzle_size", "device_profile_id")}))),
    })

text = json.dumps({"saved": saved, "files": files}, ensure_ascii=False)
text = text.replace(str(WORK), "<work>").replace(str(UPSTREAM), "<upstream>").replace(str(OUT), "<fixtures>")
(OUT / "cases.json.gz").write_bytes(gzip.compress(text.encode(), 9, mtime=0))
for entry in saved:
    print(entry["file"], len(entry["scene"]), entry.get("error", "ok"), entry["metadata"].get("print_process"))
for entry in files:
    print(entry["file"], *(f"{key}: {entry[key].get('error', 'ok')}" for key in ("import", "read", "read_target", "merge")), sep="\n  ")
