# SPDX-License-Identifier: AGPL-3.0-only
"""The generated model for the Bambu Studio slicing test, exported by the original.

Writes tests/fixtures/slicing/input.json (the model, the export options and the normalized
3MF) and tests/local-data/slicing/original.3mf (not committed). The model is a white base
with two colours next to each other on top. All values are made up for this test.

Run: tools/oracle/run.sh python tools/oracle/gen_slicing_input.py
"""
from __future__ import annotations

import hashlib
import json
from typing import Any

from oracle_common import DATA, FIXTURES, LOCAL, deterministic

deterministic()

from threemf_common import build_scene, describe, fix_metadata_date, fixed_uuids  # noqa: E402
from utils.slicer_3mf_writer import export_scene_with_slicer_metadata  # noqa: E402

# Each box is x0, y0, z0, x1, y1, z1 in millimetres.
SCENE = [
    {"name": "White", "boxes": [[0, 0, 0, 40, 30, 1.2]]},
    {"name": "Cyan", "boxes": [[0, 0, 1.2, 20, 30, 1.6]]},
    {"name": "Magenta", "boxes": [[20, 0, 1.2, 40, 30, 1.6]]},
]
OPTIONS: dict[str, Any] = {
    "slot_names": ["White", "Cyan", "Magenta"],
    "preview_colors": [["White", [255, 255, 255, 255]], ["Cyan", [0, 134, 214, 255]],
                       ["Magenta", [236, 0, 140, 255]]],
    "material_types": {"White": "PLA", "Cyan": "PLA", "Magenta": "PLA"},
    "printer_id": "bambu-x1c", "slicer": "BambuStudio", "nozzle_size": "0.4",
    "device_profile_id": "BambuStudio:bbl:bambu-lab-x1-carbon:0.4", "build_plate_id": "textured-pei-plate",
    "base_height_mm": 1.2, "color_height_mm": 0.4, "face_orientation": "up",
    "settings": {"layer_height": "0.08", "initial_layer_height": "0.08"},
}
FILE_NAME = "slicing-test.3mf"

work = DATA / "slicing"
work.mkdir(parents=True, exist_ok=True)
arguments = {**OPTIONS, "preview_colors": {key: tuple(value) for key, value in OPTIONS["preview_colors"]}}
fix_metadata_date()
with fixed_uuids() as uuids:
    export_scene_with_slicer_metadata(build_scene(SCENE), str(work / FILE_NAME), **arguments)
payload = (work / FILE_NAME).read_bytes()

local = LOCAL / "slicing"
local.mkdir(parents=True, exist_ok=True)
(local / "original.3mf").write_bytes(payload)
fixture = FIXTURES / "slicing"
fixture.mkdir(parents=True, exist_ok=True)
(fixture / "input.json").write_text(json.dumps({
    "file_name": FILE_NAME, "scene": SCENE, "options": OPTIONS, "uuid_count": uuids.count,
    "expected": describe(payload),
}, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
print("original.3mf", len(payload), hashlib.sha256(payload).hexdigest())
