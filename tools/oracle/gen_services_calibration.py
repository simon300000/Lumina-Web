# SPDX-License-Identifier: AGPL-3.0-only
"""References for the calibration board generators of core/calibration.py (upstream e31d78c8).

    tools/oracle/run.sh python tools/oracle/gen_services_calibration.py

Writes tests/fixtures/services/calibration/core.json and the raw outputs to
tests/local-data/services/calibration/ (for debugging, not committed).

Fixed: ``uuid.uuid4`` is the sequence of threemf_common.FixedUuids, restarted for every case
(one sequence per case, so the exports of one ZIP continue it); ``datetime.now()`` of
core/naming.py is 2026-01-02 03:04:05, so file names are repeatable; ``MODELS_DIR`` is a
work directory; ``Stats.increment`` only records its key.

Comparison rules (fixed before any Web result was seen; class E of the plan, section 4.2,
everything is exact):
- return values: the name of the output file (``os.path.basename``), the status text, and each
  preview image as (mode, width, height, SHA-256 of ``Image.tobytes()``): exact. ``None`` stays
  ``None``;
- ``Stats.increment`` calls: the same keys in the same order (calibrations count once per
  generated page, also the extra page 1 of the 5-colour kit);
- every call of ``export_scene_with_bambu_metadata``: all keyword arguments except ``scene`` and
  with ``output_path`` reduced to its name, exact (int and float are not told apart). The scene:
  geometry names in order, node names in order, and for each mesh the vertex and face counts, the
  SHA-256 of the float64 vertices and of the int64 faces (C order, little endian), the export part
  ranges (their count and the SHA-256 of their compact JSON text) and their flag, ``metadata["name"]``, and the face colour of the first face: exact;
- each written 3MF: ``threemf_common.describe`` (entry names and order, method, time, flags,
  size and SHA-256 of every non-PNG entry, decoded pixels of PNG entries, L1 and L2 watermarks):
  exact;
- each ZIP of a kit: member names and order and compression method exact; a 3MF member is
  described as above, any other member by size and SHA-256. ZIP times are not compared (the
  original uses the file times);
- the 8-colour recipe JSON files: size and SHA-256 of the text, exact;
- errors: type and text exact;
- ``_resolve_backing_layers`` and ``_build_8color_preview_rgb``: exact.
"""
from __future__ import annotations

import hashlib
import json
import os
import shutil
import zipfile
from datetime import datetime
from pathlib import Path
from typing import Any

import numpy as np

from oracle_common import DATA, FIXTURES, LOCAL, deterministic, save_json

deterministic()

from threemf_common import describe, fix_metadata_date, fixed_uuids  # noqa: E402

import core.calibration as calibration  # noqa: E402
import core.naming as naming  # noqa: E402
from config import ColorSystem  # noqa: E402
from core.mesh_export_parts import get_mesh_export_part_ranges, mesh_export_parts_are_conditional  # noqa: E402

OUT = FIXTURES / "services" / "calibration"
fix_metadata_date()
RAW = LOCAL / "services" / "calibration"
WORK = DATA / "services_calibration"
for path in (OUT, RAW):
    path.mkdir(parents=True, exist_ok=True)
shutil.rmtree(WORK, ignore_errors=True)
WORK.mkdir(parents=True)


class FixedDatetime(datetime):
    @classmethod
    def now(cls, tz=None):  # noqa: ANN001, ANN206
        return datetime(2026, 1, 2, 3, 4, 5)


naming.datetime = FixedDatetime
calibration.MODELS_DIR = str(WORK)

stats_calls: list[str] = []
calibration.Stats.increment = staticmethod(lambda key: stats_calls.append(key))  # type: ignore[method-assign]

exports: list[dict[str, Any]] = []
_original_export = calibration.export_scene_with_bambu_metadata


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def describe_scene(scene) -> dict[str, Any]:  # noqa: ANN001
    meshes = []
    for name, mesh in scene.geometry.items():
        ranges = get_mesh_export_part_ranges(mesh)
        meshes.append({
            "name": name,
            "vertex_count": int(len(mesh.vertices)),
            "face_count": int(len(mesh.faces)),
            "vertices": sha(np.ascontiguousarray(mesh.vertices, dtype="<f8").tobytes()),
            "faces": sha(np.ascontiguousarray(mesh.faces, dtype="<i8").tobytes()),
            # Count and SHA-256 of the compact JSON text "[[v0,v1,f0,f1],...]".
            "parts": [len(ranges), sha(json.dumps(
                [[r.vertex_start, r.vertex_stop, r.face_start, r.face_stop] for r in ranges],
                separators=(",", ":"),
            ).encode())],
            "conditional": bool(mesh_export_parts_are_conditional(mesh)),
            "metadata_name": mesh.metadata.get("name"),
            "face_color": [int(v) for v in mesh.visual.face_colors[0]] if len(mesh.faces) else None,
        })
    return {"nodes": list(scene.graph.nodes_geometry), "meshes": meshes}


def plain(value: Any) -> Any:
    if isinstance(value, dict):
        return [[plain(k), plain(v)] for k, v in value.items()]
    if isinstance(value, (list, tuple)):
        return [plain(v) for v in value]
    if isinstance(value, np.generic):
        return value.item()
    return value


def recording_export(*, scene, output_path, **kwargs):  # noqa: ANN001, ANN003, ANN201
    entry: dict[str, Any] = {
        "output_name": os.path.basename(output_path),
        "kwargs": {key: plain(value) for key, value in kwargs.items()},
        "scene": describe_scene(scene),
    }
    result = _original_export(scene=scene, output_path=output_path, **kwargs)
    payload = Path(output_path).read_bytes()
    entry["package"] = describe(payload)
    exports.append(entry)
    return result


calibration.export_scene_with_bambu_metadata = recording_export


def describe_image(image) -> list[Any] | None:  # noqa: ANN001
    if image is None:
        return None
    return [image.mode, image.width, image.height, sha(image.tobytes())]


def describe_zip(path: Path) -> list[dict[str, Any]]:
    members = []
    with zipfile.ZipFile(path) as archive:
        for info in archive.infolist():
            data = archive.read(info)
            member: dict[str, Any] = {"name": info.filename, "method": info.compress_type}
            if info.filename.lower().endswith(".3mf"):
                member["package"] = describe(data)
            else:
                member["size"] = len(data)
                member["sha256"] = sha(data)
            members.append(member)
    return members


cases: list[dict[str, Any]] = []


def run(name: str, function_name: str, *args: Any, **kwargs: Any) -> None:
    stats_calls.clear()
    exports.clear()
    case: dict[str, Any] = {"name": name, "function": function_name, "args": list(args), "kwargs": kwargs}
    function = getattr(calibration, function_name)
    with fixed_uuids() as uuids:
        try:
            path, previews, status = function(*args, **kwargs)
        except Exception as error:  # noqa: BLE001 - the type and text are part of the reference
            case["error"] = {"type": type(error).__name__, "message": str(error)}
        else:
            case["output_name"] = None if path is None else os.path.basename(path)
            if isinstance(previews, list):
                case["previews"] = [describe_image(image) for image in previews]
            else:
                case["previews"] = describe_image(previews)
            case["status"] = status
            if path is not None and path.endswith(".zip"):
                case["zip"] = describe_zip(Path(path))
                (RAW / f"{name}.zip").write_bytes(Path(path).read_bytes())
            elif path is not None:
                (RAW / f"{name}.3mf").write_bytes(Path(path).read_bytes())
        case["uuid_count"] = uuids.count
    case["stats"] = list(stats_calls)
    case["exports"] = list(exports)
    json_files = sorted(WORK.glob("*.json"))
    case["recipe_json"] = [
        {"name": item.name, "size": item.stat().st_size, "sha256": sha(item.read_bytes())} for item in json_files
    ]
    for item in json_files:
        (RAW / f"{name}__{item.name}").write_bytes(item.read_bytes())
    for item in WORK.iterdir():
        item.unlink()
    cases.append(case)
    print(name, case.get("error") or case.get("status"), flush=True)


DEVICE = {
    "printer_id": "bambu-lab-a1",
    "slicer": "BambuStudio",
    "nozzle_size": "0.2",
    "device_profile_id": "BambuStudio:bbl:bambu-lab-a1:0.2",
    "build_plate_id": None,
}

run("bw_default", "generate_bw_calibration_board")
run("bw_small", "generate_bw_calibration_board", 3.0, 0.4, "Black", 0.4)
run("bw_device", "generate_bw_calibration_board", 5.0, 0.84, "White", 1.2, **DEVICE)
run("rybw_route_default", "generate_calibration_board", "RYBW", 5.0, 0.84, "White", 1.2)
run("cmyw_yellow_backing", "generate_calibration_board", "CMYW", 3.0, 2.0, "Yellow", 3.5)
run("rybw_no_thickness", "generate_calibration_board", "RYBW", 4.0, 0.5, "Blue")
run("smart_cmyw_default", "generate_smart_board")
run("smart_cmyw_small", "generate_smart_board", 3.0, 0.4, backing_thickness_mm=0.4)
run("smart_rybw", "generate_smart_board_rybw", 4.2, 0.5, 2.0)
run("eight_page1", "generate_8color_board", 0, 3.0, 0.4, None)
run("eight_page2", "generate_8color_board", 1, 5.0, 0.84, 1.2)
run("eight_kit", "generate_8color_batch_zip", 3.0, 0.4, 1.2)
run("eight_full_kit", "generate_8color_full_batch_zip", 3.0, 0.4, 1.2)
run("five_page1", "generate_5color_extended_board", 5.0, 0.84, 0, 1.2)
run("five_page2", "generate_5color_extended_board", 3.0, 0.4, 1, None)
run("five_kit", "generate_5color_extended_batch_zip", 3.0, 0.4, 1.2)

backing_layers = []
for value in (None, 0.0, 0.04, 0.08, 0.0799, 0.16, 0.24, 0.4, 1.2, 2.0, 3.5, 10.0, 1e-12):
    backing_layers.append([value, calibration._resolve_backing_layers(value)])

mesh_errors = []
for shape, grid in (((2, 3, 4), (3, 5)), ((3, 4), (3, 4)), ((1, 2, 2), (2, 2))):
    try:
        mesh = calibration._generate_voxel_mesh(np.zeros(shape, dtype=int), 0, *grid)
        mesh_errors.append({"shape": list(shape), "grid": list(grid),
                            "result": None if mesh is None else [len(mesh.vertices), len(mesh.faces)]})
    except Exception as error:  # noqa: BLE001
        mesh_errors.append({"shape": list(shape), "grid": list(grid),
                            "error": {"type": type(error).__name__, "message": str(error)}})

preview_rgb_stacks = np.array([[0, 1, 2, 3, 4], [5, 6, 7, 0, 0], [1, 1, 1, 1, 2], [4, 4, 4, 4, 4]], dtype=int)
preview_rgb = calibration._build_8color_preview_rgb(preview_rgb_stacks, ColorSystem.EIGHT_COLOR["preview"])

save_json(OUT / "core.json", {
    "cases": cases,
    "backing_layers": backing_layers,
    "voxel_mesh": mesh_errors,
    "preview_rgb": {"stacks": preview_rgb_stacks.tolist(), "rgb": preview_rgb.tolist(),
                    "empty_shape": list(calibration._build_8color_preview_rgb(np.zeros((0, 5), int), {}).shape)},
})
print(json.dumps({"cases": len(cases)}))
