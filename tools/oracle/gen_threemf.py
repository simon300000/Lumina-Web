# SPDX-License-Identifier: AGPL-3.0-only
"""Reference 3MF files written by the original single-model exporter.

Writes tests/fixtures/threemf/: ``cases.json.gz`` holds the inputs (plain values that both
sides turn into meshes) and, for each case, a normalized description of the 3MF or the
error. ``templates/*.3mf`` are small exports that are imported as user templates. The
original files go to tests/local-data/threemf/ for debugging and for slicing tests.

``uuid.uuid4`` returns a fixed sequence that starts again in each case.

Run: tools/oracle/run.sh python tools/oracle/gen_threemf.py
"""
from __future__ import annotations

import base64
import gzip
import hashlib
import io
import json
import shutil
import uuid
import zipfile
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import numpy as np
import trimesh
from PIL import Image

from oracle_common import DATA, FIXTURES, LOCAL, UPSTREAM, deterministic

deterministic()

import neroued_3mf as n3mf  # noqa: E402

from threemf_common import fix_metadata_date  # noqa: E402

from core import custom_3mf_templates as templates  # noqa: E402
from core.machine_registry import load_machine_registry, resolve_machine_registry_root  # noqa: E402
from core.mesh_export_parts import set_mesh_export_part_ranges  # noqa: E402
from utils.slicer_3mf_writer import (  # noqa: E402
    export_scene_with_slicer_metadata,
    read_export_warnings,
    read_wipe_tower_placement_warnings,
)

fix_metadata_date()

OUT = FIXTURES / "threemf"
RAW = LOCAL / "threemf"
WORK = DATA / "threemf"
for path in (OUT / "templates", RAW):
    path.mkdir(parents=True, exist_ok=True)
shutil.rmtree(WORK, ignore_errors=True)
WORK.mkdir(parents=True)
TEMPLATE_ROOT = WORK / "templates"
TEMPLATE_ROOT.mkdir()
templates._root = lambda: TEMPLATE_ROOT

counter = 0


def fixed_uuid4() -> uuid.UUID:
    global counter
    counter += 1
    return uuid.UUID(int=(0x1234 << 64) + (0x4 << 76) + (0x8 << 60) + counter)


# --------------------------------------------------------------------------- meshes
BOX_FACES = np.array([
    [0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4],
    [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7]])


def box(x0: float, y0: float, z0: float, x1: float, y1: float, z1: float) -> tuple[np.ndarray, np.ndarray]:
    return np.array([
        [x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0],
        [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]], dtype=np.float64), BOX_FACES


def build_scene(spec: list[dict[str, Any]]) -> trimesh.Scene:
    """Each item: name, boxes, metadata, parts (one range per box), conditional."""
    scene = trimesh.Scene()
    for item in spec:
        vertices, faces, ranges = [], [], []
        vertex_count = face_count = 0
        for values in item["boxes"]:
            v, f = box(*values)
            vertices.append(v)
            faces.append(f + vertex_count)
            ranges.append((vertex_count, vertex_count + len(v), face_count, face_count + len(f)))
            vertex_count += len(v)
            face_count += len(f)
        if item.get("unused"):  # vertices that no face uses
            vertices.append(np.array(item["unused"], dtype=np.float64))
        mesh = trimesh.Trimesh(np.concatenate(vertices), np.concatenate(faces), process=False)
        mesh.metadata.update(item.get("metadata", {}))
        if item.get("parts"):
            set_mesh_export_part_ranges(mesh, ranges, only_when_combined_unsafe=item.get("conditional", False))
        scene.geometry[item["name"]] = mesh
        scene.graph.update(item["name"], geometry=item["name"])
    return scene


# --------------------------------------------------------------------------- normalizing
def describe(payload: bytes) -> dict[str, Any]:
    """Entry order, compression, CRC, extra fields and the exact content.

    Only PNG content (compared as decoded pixels) and the compressed bytes may differ.
    """
    entries = []
    with zipfile.ZipFile(io.BytesIO(payload)) as package:
        assert package.testzip() is None
        for info in package.infolist():
            data = package.read(info)
            entry: dict[str, Any] = {
                "name": info.filename, "method": info.compress_type,
                "time": list(info.date_time), "flags": info.flag_bits,
            }
            if data.startswith(b"\x89PNG"):
                with Image.open(io.BytesIO(data)) as image:
                    image.load()
                    entry["png"] = [image.mode, *image.size, hashlib.sha256(image.tobytes()).hexdigest()]
                # A PNG is stored or deflated depending on its compressed size.
                del entry["method"]
            elif info.filename.lower().endswith(".3mf"):
                # The outer ZIP has the current time, which the tests do not compare.
                entry["time"] = [1980, 1, 1, 0, 0, 0]
                entry["package"] = describe(data)
            else:
                entry["size"] = len(data)
                entry["sha256"] = hashlib.sha256(data).hexdigest()
            entries.append(entry)
    result: dict[str, Any] = {"entries": entries}
    watermark = n3mf.detect_watermark(payload)
    result["l1"] = base64.b64encode(watermark.payload).decode()
    result["l2"] = bool(n3mf.has_l2_signature(payload))
    return result


# --------------------------------------------------------------------------- cases
cases: list[dict[str, Any]] = []


def png(width: int, height: int, mode: str = "RGB") -> bytes:
    rows = np.zeros((height, width, len(mode)), dtype=np.uint8)
    rows[..., 0] = np.arange(width) * 255 // max(1, width - 1)
    rows[..., 1] = (np.arange(height) * 255 // max(1, height - 1))[:, None]
    if len(mode) == 4:
        rows[..., 3] = 128
    buffer = io.BytesIO()
    Image.fromarray(rows, mode).save(buffer, format="PNG")
    return buffer.getvalue()


def run(name: str, scene: list[dict[str, Any]], keep: bool = True, **options: Any) -> bytes | None:
    """``options`` are the keyword arguments of export_scene_with_slicer_metadata."""
    global counter
    counter = 0
    options.setdefault("slot_names", [item["name"] for item in scene])
    options.setdefault("preview_colors", [[i, [200 - i * 20, 30 * i, 10, 255]] for i in range(len(scene))])
    arguments = dict(options)
    arguments["preview_colors"] = {key: tuple(value) for key, value in options["preview_colors"]}
    if options.get("cover_source"):
        arguments["cover_source"] = base64.b64decode(options["cover_source"])
    if options.get("selected_materials"):
        arguments["selected_materials"] = [SimpleNamespace(**item) for item in options["selected_materials"]]
    if options.get("backing_planes_mm"):
        arguments["backing_planes_mm"] = tuple(options["backing_planes_mm"])
    output = WORK / f"{name}.3mf"
    case: dict[str, Any] = {"name": name, "scene": scene, "options": options}
    payload = None
    try:
        arguments["output_path"] = str(WORK / options.pop("file_name", f"{name}.3mf"))
        arguments.pop("file_name", None)
        case["file_name"] = Path(arguments["output_path"]).name
        original, uuid.uuid4 = uuid.uuid4, fixed_uuid4
        try:
            output = Path(export_scene_with_slicer_metadata(build_scene(scene), **arguments))
        finally:
            uuid.uuid4 = original
        payload = output.read_bytes()
        case["expected"] = describe(payload)
        case["warnings"] = read_wipe_tower_placement_warnings(output)
        case["export_warnings"] = read_export_warnings(output)
        case["uuid_count"] = counter
        if keep:
            (RAW / f"{name}{output.suffix}").write_bytes(payload)
    except Exception as error:  # the type and text are part of the reference
        case["error"] = {"type": type(error).__name__, "message": str(error)}
        for key in ("error_type", "layout", "material_selection", "required_slots", "available_slots"):
            if hasattr(error, key):
                case["error"][key] = getattr(error, key)
    cases.append(case)
    return payload


TWO = [
    {"name": "白色 White", "boxes": [[-20.1, -15.25, 0.0, 20.3, 15.75, 1.2]]},
    {"name": "Cyan & <Blue>", "boxes": [[-20.1, -15.25, 1.2, 0.1, 15.75, 1.6]]},
]
BASE = {"base_height_mm": 1.2, "color_height_mm": 0.4, "face_orientation": "up"}

registry = load_machine_registry(resolve_machine_registry_root() / "registry.json")
from core.machine_registry import _registry_printer_slug as registry_printer_slug  # noqa: E402

plates_done: dict[str, int] = {}
for device in registry.devices_by_id.values():
    if not device.supported:
        continue
    common = {
        **BASE, "slicer": device.slicer_id, "nozzle_size": device.nozzle_size,
        "device_profile_id": device.device_profile_id,
        "printer_id": registry_printer_slug(device.display_name),
        "material_types": {"白色 White": "PLA", "Cyan & <Blue>": "PLA"},
    }
    single = device.slicer_id == "PrusaSlicer"
    scene = TWO
    run(f"device {device.device_profile_id}", scene, keep=False, **common)
    if "error" in cases[-1] and single:
        # One native material slot: export the same geometry as one material.
        run(f"device {device.device_profile_id} single", TWO[:1], keep=False,
            **{**common, "material_types": {"白色 White": "PLA"}})
    # Every plate of the first machines of each slicer.
    plates_done.setdefault(device.slicer_id, 0)
    if plates_done[device.slicer_id] < 4:
        plates_done[device.slicer_id] += 1
        for plate in device.build_plates:
            run(f"plate {device.device_profile_id} {plate.id}", scene, keep=False,
                **{**common, "build_plate_id": plate.id})

X1C = {"printer_id": "bambu-x1c", "slicer": "BambuStudio", "nozzle_size": "0.4"}
run("bambu_x1c", TWO, **X1C, **BASE)
for slicer, printer in [("OrcaSlicer", "bambu-x1c"), ("BambuStudio", "bambu-a1-mini"), ("BambuStudio", "bambu-h2d"),
                        ("ElegooSlicer", "elegoo-cc2"), ("unknown-slicer", "bambu-x1c"),
                        ("BambuStudio", "unknown-printer"), ("SnapmakerOrca", "snapmaker-u1")]:
    run(f"legacy {slicer} {printer}", TWO, keep=False, printer_id=printer, slicer=slicer, **BASE)
for nozzle in ("0.2", "0.6", 0.8, "0.40", "9"):
    run(f"nozzle {nozzle}", TWO, keep=False, **{**X1C, "nozzle_size": nozzle}, **BASE)
for face in ("up", "down", "double", " UP ", "sideways"):
    for density in (100, 15):
        for height in (0.4, 1.2, 3.0):
            run(f"layers {face} {density} {height}", [
                {"name": "a", "boxes": [[0, 0, 0, 30, 30, height]]},
                {"name": "b", "boxes": [[0, 0, height, 30, 30, height + 0.4]]},
            ], keep=False, **X1C, base_height_mm=height, color_height_mm=0.4, face_orientation=face,
                backing_infill_density_percent=density)
run("no_modifier", TWO, **X1C, **BASE, enable_base_layer_height_modifier=False)
run("no_auto_placement", TWO, **X1C, **BASE, enable_wipe_tower_auto_placement=False)
run("relief", TWO, **X1C, **BASE, enable_relief=True)
run("relief_sparse", TWO, **X1C, **BASE, enable_relief=True, backing_infill_density_percent=20)
for value in (0, 101, 20.5):
    run(f"density {value}", TWO, keep=False, **X1C, **BASE, backing_infill_density_percent=value)
run("settings", TWO, **X1C, **BASE, backing_infill_density_percent=15, settings={
    "layer_height": "0.1", "initial_layer_print_height": 0.2, "wall_loops": 3, "top_shell_layers": 0,
    "unknown_setting": "x", "brim_type": None, "enable_support": True})
run("settings_ok", TWO, **X1C, **BASE, settings={
    "layer_height": "0.1", "initial_layer_print_height": 0.2, "wall_loops": 3, "brim_type": None})
run("settings_top", TWO, **X1C, **{**BASE, "base_height_mm": 3.0}, backing_infill_density_percent=15,
    settings={"top_shell_layers": 4})
run("no_watermark", TWO, **X1C, **BASE, watermark="")
MANY = [{"name": f"Slot {i}", "boxes": [[i * 12.5, j * 12.5, k / 10, i * 12.5 + 11, j * 12.5 + 11, k / 10 + 1 / 3]
                                         for j in range(4) for k in range(3)]} for i in range(8)]
run("watermark_unicode", MANY, **X1C, **BASE, watermark="水印 test 123")
run("eight_materials", MANY, **X1C, **BASE)
run("eight_h2d", MANY, printer_id="bambu-h2d", **BASE)
run("parts", [
    {"name": "a", "boxes": [[0, 0, 0, 10, 10, 1], [20, 0, 0, 30.0000001, 10, 1]], "parts": True},
    {"name": "b", "boxes": [[0, 20, 0, 10, 30, 1]], "parts": True},
    {"name": "c", "boxes": [[0, 40, 0, 10, 50, 1], [10, 50, 0, 20, 60, 1]], "parts": True, "conditional": True},
], **X1C, **BASE)
run("material_names", [
    {"name": "top", "boxes": [[0, 0, 1, 10, 10, 2]], "metadata": {"bambu_material_name": "PLA Red"}},
    {"name": "bottom", "boxes": [[0, 0, 0, 10, 10, 1]], "metadata": {"bambu_material_name": "PLA Red"}},
    {"name": "other", "boxes": [[20, 0, 0, 30, 10, 1]]},
], **X1C, **BASE, project_slot_names=["PLA White", "PLA Red", "", "PLA Red", "other"],
    preview_colors=[["PLA Red", [255, 1, 2, 255]], [0, [250, 250, 250, 255]], [4, [1, 2, 3, 4]]])
run("missing_mesh", TWO, **X1C, **BASE, slot_names=["白色 White", "missing 1", "missing 2"])
run("no_slots", TWO, **X1C, **BASE, slot_names=[])
run("palette_preserve", TWO, **X1C, **BASE, project_slot_names=["A", "白色 White", "B", "Cyan & <Blue>", "C"],
    preserve_template_filament_slots=True)
run("palette_compact", TWO, **X1C, **BASE, project_slot_names=["A", "白色 White", "B", "Cyan & <Blue>", "C"],
    preserve_template_filament_slots=False)
for kinds in (["PETG", "PETG"], ["PLA", "PETG"], ["PLA", None], ["PLA", "TPU"], ["NOPE", "PLA"]):
    run(f"types {kinds[0]} {kinds[1]}", TWO, keep=False, **X1C, **BASE,
        material_types=dict(zip(["白色 White", "Cyan & <Blue>"], kinds)))
run("native_profiles", TWO, **X1C, **BASE, native_filament_profiles={
    "白色 White": "Bambu PLA Matte @BBL X1C", "Cyan & <Blue>": "Bambu PLA Basic @BBL X1C"})
run("native_profile_missing", TWO, **X1C, **BASE, native_filament_profiles={"白色 White": "No such profile"})
# "bambu-x2d" alone resolves to the default printer; only the registry device selects the X2D.
X2D = {"printer_id": "bambu-lab-x2d", "nozzle_size": "0.4",
       "device_profile_id": "BambuStudio:bbl:bambu-lab-x2d:0.4"}
run("external_spool", TWO, **X2D, **BASE, external_spool_material="白色 White")
run("external_spool_missing", TWO, **X2D, **BASE, external_spool_material="none")
run("external_spool_palette", TWO, **X2D, **BASE, external_spool_material="Spool",
    project_slot_names=["白色 White", "Spool", "Cyan & <Blue>"])
run("external_spool_duplicate", TWO, **X2D, **BASE, external_spool_material="Spool",
    project_slot_names=["白色 White", "Spool", "Spool"])
run("external_spool_fallback_printer", TWO, printer_id="bambu-x2d", **BASE,
    external_spool_material="白色 White")
run("external_spool_x1c", TWO, **X1C, **BASE, external_spool_material="白色 White")
for width, depth in ((200, 200), (250, 250), (400, 100), (1, 1), (230, 120)):
    run(f"size {width}x{depth}", [
        {"name": "a", "boxes": [[0, 0, 0, width, depth, 1]]}, {"name": "b", "boxes": [[0, 0, 1, width, depth, 1.4]]},
    ], keep=False, **X1C, **BASE)
run("tall", [{"name": "a", "boxes": [[0, 0, 0, 40, 40, 150]]}, {"name": "b", "boxes": [[0, 0, 150, 40, 40, 151]]}],
    **X1C, **BASE)
FILM = [
    {"name": "body", "boxes": [[0, 0, 0, 30, 30, 1.2]]},
    {"name": "step", "boxes": [[0, 0, 1.2, 10, 30, 1.52], [10, 0, 1.2, 20, 30, 1.44]]},
]
for thickness in (0.04, 0.08, 0.1, 0.24, 0.3, 0.01):
    for face in ("up", "down", "double"):
        z = 0.0 if face == "down" else 1.2
        film = [[0, 0, 1.52, 10, 30, 1.52 + thickness], [10, 0, 1.44, 20, 30, 1.44 + thickness],
                [20, 0, 1.2, 30, 30, 1.2 + thickness]]
        if face != "up":
            film = [[0, 0, -thickness, 30, 30, 0.0], *(film if face == "double" else [])]
        run(f"coating {thickness} {face}", [*FILM, {"name": "Coating", "boxes": film}], keep=False,
            **X1C, **{**BASE, "face_orientation": face}, coating_height_mm=thickness)
# Scene.bounds uses every vertex, also those that no face uses; Trimesh.bounds does not.
for height in (-0.1, -0.5, 5.0):
    for face in ("up", "down", "double"):
        film = [[0, 0, 1.2, 30, 30, 1.3]] if face == "up" else [[0, 0, -0.1, 30, 30, 0.0]]
        run(f"coating unused {height} {face}", [
            {"name": "body", "boxes": [[0, 0, 0, 30, 30, 1.2]], "unused": [[1, 1, height]]},
            {"name": "Coating", "boxes": film},
        ], keep=False, **X1C, **{**BASE, "face_orientation": face}, coating_height_mm=0.1)
for slicer_device in [next((d for d in registry.devices_by_id.values()
                            if d.slicer_id == slicer and d.supported and d.nozzle_size == "0.4"), None)
                      for slicer in ("OrcaSlicer", "PrusaSlicer", "QIDIStudio", "SnapmakerOrca")]:
    if slicer_device is not None:
        run(f"coating {slicer_device.slicer_id}", [{"name": "Coating", "boxes": [[0, 0, 0, 30, 30, 0.06]]}],
            keep=False, **{**BASE, "face_orientation": "down"}, coating_height_mm=0.06,
            slicer=slicer_device.slicer_id, nozzle_size="0.4", device_profile_id=slicer_device.device_profile_id,
            printer_id=registry_printer_slug(slicer_device.display_name))
for label, cover in [("rgb", png(300, 120)), ("rgba", png(64, 200, "RGBA")), ("broken", b"not an image"),
                     ("truncated", png(300, 120)[:200])]:
    run(f"cover_{label}", TWO, **X1C, **BASE, cover_source=base64.b64encode(cover).decode())
run("file_name", TWO, **X1C, **BASE, file_name="模型 & <v1.2>.final.3mf")
SEPARATE = [
    *TWO, {"name": "Backing", "boxes": [[-20.1, -15.25, -1.0, 20.3, 15.75, 0.0]],
           "metadata": {"lumina_print_role": "backing", "bambu_material_name": "Gray"}},
]
run("separate", SEPARATE, **X1C, **BASE, backing_output="separate_project")
run("separate_palette", SEPARATE, **X1C, **BASE, backing_output="separate_project",
    project_slot_names=["Gray", "Cyan & <Blue>", "白色 White"], cover_source=base64.b64encode(png(50, 50)).decode())
run("separate_missing", TWO, **X1C, **BASE, backing_output="separate_project")
run("backing_unknown", TWO, **X1C, **BASE, backing_output="elsewhere")

# Planar shells (ExportPlan.layer_settings), the first layer of a flat face-up print, and the first-layer
# infill width, in every slicer.
from core.print_layers import resolve_export_plan  # noqa: E402

FLAT = {
    "down": [{"name": "White", "boxes": [[0, 0, 0.4, 40, 30, 1.6], [0, 0, 0, 20, 30, 0.4]]},
             {"name": "Cyan", "boxes": [[20, 0, 0, 40, 30, 0.4]]}],
    "up": [{"name": "White", "boxes": [[0, 0, 0, 40, 30, 1.2], [0, 0, 1.2, 20, 30, 1.6]]},
           {"name": "Cyan", "boxes": [[20, 0, 1.2, 40, 30, 1.6]]}],
    "double": [{"name": "White", "boxes": [[0, 0, 0.4, 40, 30, 1.6], [0, 0, 0, 20, 30, 0.4], [0, 0, 1.6, 20, 30, 2.0]]},
               {"name": "Cyan", "boxes": [[20, 0, 0, 40, 30, 0.4], [20, 0, 1.6, 40, 30, 2.0]]}],
}


def planar(face: str, **values: Any) -> dict[str, Any]:
    """The writer arguments that S09 derives from the export plan."""
    plan = resolve_export_plan({
        "structure_mode": "双面" if face == "double" else "单面", "face_orientation": face, "color_mode": "4-Color",
        "layer_height_mm": 0.08, "bambu_base_height_mm": 1.2, "bambu_color_height_mm": 0.4, **values})
    return {
        "settings": plan.layer_settings(vector_line_width=values.get("line_width")),
        "enable_base_layer_height_modifier": plan.backing.layer_modifier, "enable_relief": plan.relief,
        "base_height_mm": plan.base_height_mm, "color_height_mm": plan.color_height_mm,
        "face_orientation": plan.structure.face, "backing_planes_mm": list(plan.backing_planes_mm),
        "backing_infill_density_percent": plan.backing.requested_density, "coating_height_mm": plan.coating_height_mm,
    }


SLICER_DEVICES = {}
for device in registry.devices_by_id.values():
    current = SLICER_DEVICES.get(device.slicer_id)
    if device.supported and (current is None or (device.nozzle_size == "0.4") > (current.nozzle_size == "0.4")):
        SLICER_DEVICES[device.slicer_id] = device


def on(device: Any) -> dict[str, Any]:
    return {"slicer": device.slicer_id, "nozzle_size": device.nozzle_size, "device_profile_id": device.device_profile_id,
            "printer_id": registry_printer_slug(device.display_name)}


for slicer, device in SLICER_DEVICES.items():
    for face, scene in FLAT.items():
        run(f"planar {slicer} {face}", scene[:1] if slicer == "PrusaSlicer" else scene, **on(device), **planar(face))
    run(f"planar_sparse {slicer}", FLAT["down"][:1] if slicer == "PrusaSlicer" else FLAT["down"], keep=False, **on(device),
        **planar("down", backing_infill_density_percent=15))
for nozzle in ("0.2", "0.6", "0.8"):
    for face, scene in FLAT.items():
        run(f"planar_nozzle {nozzle} {face}", scene, keep=False, **{**X1C, "nozzle_size": nozzle},
            **planar(face, nozzle_size=nozzle, line_width="0.22" if nozzle == "0.2" else "0.42"))
for density in (100, 15, 40):
    for base in (1.2, 1.28, 2.0, 3.04):
        for face in FLAT:
            for coarse in (True, False):
                run(f"planar_layers {density} {base} {face} {coarse}", [
                    {"name": "a", "boxes": [[0, 0, 0, 30, 30, base]]}, {"name": "b", "boxes": [[0, 0, base, 30, 30, base + 0.4]]},
                ], keep=False, **X1C, **planar(face, bambu_base_height_mm=base, backing_infill_density_percent=density,
                                               enable_base_layer_height_modifier=coarse))
for face in ("down", "up"):
    for thickness in (0.6, 1.0, 2.0):
        run(f"magnet {face} {thickness}", FLAT[face], keep=False, **X1C, **planar(
            face, bambu_base_height_mm=3.2, enable_fridge_magnet=True, spacer_thick=3.2, backing_infill_density_percent=20,
            fridge_magnets=[{"thickness_mm": thickness}]))

# Layer height limits: over the nozzle limit, a first layer over it, and below the machine minimum.
for nozzle in ("0.2", "0.4"):
    for fine in ("0.04", "0.06", "0.14", "0.16", "0.28", "0.3"):
        for first in (fine, "0.2", "0.32"):
            run(f"limits {nozzle} {fine} {first}", TWO, keep=False, **{**X1C, "nozzle_size": nozzle}, **BASE,
                settings={"layer_height": fine, "initial_layer_height": first})
for slicer, device in SLICER_DEVICES.items():
    scene = TWO[:1] if slicer == "PrusaSlicer" else TWO
    run(f"limits_slicer {slicer} low", scene, keep=False, **on(device), **BASE,
        settings={"layer_height": "0.04", "initial_layer_height": "0.04"})
    run(f"limits_slicer {slicer} first", scene, keep=False, **on(device), **BASE,
        settings={"layer_height": "0.08", "initial_layer_height": "0.5"})

# Coatings from 0.04 to 0.20 mm on flat and stepped tops. Roofs that miss a layer boundary are reported.
STEPS = {
    "flat": [[0, 0, 1.6, 40, 30, 0]],
    "stepped": [[0, 0, 1.6, 10, 30, 0], [10, 0, 1.68, 20, 30, 0], [20, 0, 1.76, 40, 30, 0]],
    "wide": [[0, 0, 1.6, 10, 30, 0], [10, 0, 2.4, 40, 30, 0]],
}


def coated(steps: str, face: str, thickness: float) -> list[dict[str, Any]]:
    tops = STEPS[steps]
    film = [[x0, y0, z, x1, y1, round(z + thickness, 6)] for x0, y0, z, x1, y1, _ in tops]
    if face != "up":
        film = [[0, 0, -thickness, 40, 30, 0], *(film if face == "double" else [])]
    return [
        {"name": "White", "boxes": [[x0, y0, 0, x1, y1, 1.2] for x0, y0, _, x1, y1, _ in tops]},
        {"name": "Cyan", "boxes": [[x0, y0, 1.2, x1, y1, z] for x0, y0, z, x1, y1, _ in tops]},
        {"name": "Coating", "boxes": film},
    ]


for thickness in (0.04, 0.06, 0.08, 0.1, 0.12, 0.14, 0.16, 0.18, 0.2):
    for nozzle in ("0.2", "0.4"):
        for face, steps in (("down", "flat"), ("double", "flat"), ("double", "stepped"), ("up", "flat"), ("up", "stepped"),
                            ("up", "wide")):
            run(f"film {thickness} {nozzle} {face} {steps}", coated(steps, face, thickness), keep=False,
                **{**X1C, "nozzle_size": nozzle}, **planar(
                    face, nozzle_size=nozzle, bambu_color_height_mm=round(0.4 + thickness, 6), enable_coating=True,
                    coating_height_mm=thickness, enable_relief=steps != "flat"))
for slicer, device in SLICER_DEVICES.items():
    if slicer == "PrusaSlicer":
        continue
    for face, steps in (("down", "flat"), ("up", "stepped"), ("double", "flat")):
        for thickness in (0.06, 0.2):
            run(f"film_slicer {slicer} {face} {thickness}", coated(steps, face, thickness), keep=False, **on(device), **planar(
                face, bambu_color_height_mm=round(0.4 + thickness, 6), enable_coating=True, coating_height_mm=thickness,
                enable_relief=steps != "flat"))

# The Lumina material list
FULL = {"material_id": "mat-1", "revision_id": "rev-1", "content_hash": "ab" * 32}
EMPTY = {"material_id": None, "revision_id": None, "content_hash": None}
for label, materials in {
    "full": [{"name": "白色 White", **FULL}, {"name": "Cyan & <Blue>", **FULL, "material_id": "mat-2"}],
    "partial": [{"name": "白色 White", **EMPTY}, {"name": "Cyan & <Blue>", **EMPTY, "content_hash": "cd" * 32}],
    "one": [{"name": "Cyan & <Blue>", **FULL}, {"name": "Cyan & <Blue>", **EMPTY}],
    "none": [{"name": "other", **FULL}],
}.items():
    run(f"materials {label}", TWO, keep=False, **X1C, **BASE, selected_materials=materials)
run("materials relief", TWO, keep=False, **X1C, **BASE, enable_relief=True, selected_materials=[{"name": "白色 White", **FULL}])
run("materials orca", TWO, keep=False, **on(SLICER_DEVICES["OrcaSlicer"]), **BASE,
    selected_materials=[{"name": "白色 White", **FULL}])

# Cloisonné roles in the mesh metadata
for slicer in ("BambuStudio", "OrcaSlicer"):
    for role in ("empty_lineart_wire", "custom_empty_wire", "custom_flat_wire", "wire", "optical_enamel", "flat_enamel"):
        run(f"cloisonne {slicer} {role}", [
            {"name": "White", "boxes": [[0, 0, 0, 30, 30, 1.2]]},
            {"name": "Enamel", "boxes": [[0, 0, 1.2, 14, 30, 1.6], [15, 0, 1.2, 30, 30, 1.6]], "parts": True, "metadata": {
                "lumina_print_role": role, "optical_slice_closing_radius_mm": 0.0001, "optical_slice_resolution_mm": 0.0005}},
        ], keep=False, **on(SLICER_DEVICES[slicer]), **BASE)

# Anycubic's purge table starts at the fifth material.
for count in (4, 5, 6):
    run(f"anycubic {count}", MANY[:count], keep=False, **on(SLICER_DEVICES["AnycubicSlicerNext"]), **BASE)

# User templates: import a 3MF of each slicer and export with it.
for old in (OUT / "templates").glob("*.3mf"):
    old.unlink()
template_sources: list[tuple[str, str, str, dict[str, Any]]] = []
for slicer in ("BambuStudio", "OrcaSlicer", "QIDIStudio", "ElegooSlicer", "AnycubicSlicerNext", "FlashStudio",
               "SnapmakerOrca", "PrusaSlicer"):
    candidates = [case for case in cases if case["name"].startswith("device ") and "expected" in case
                  and case["options"]["slicer"] == slicer]
    chosen = next((case for case in candidates if case["options"]["nozzle_size"] == "0.4"), candidates[0])
    options = {key: value for key, value in chosen["options"].items() if key not in ("slot_names", "preview_colors")}
    payload = run(f"template source {slicer}", chosen["scene"], keep=False, **options)
    file_name = f"{slicer}.3mf"
    (OUT / "templates" / file_name).write_bytes(payload)
    template_sources.append((file_name, slicer, slicer, options))
for path, printer in (("bambu-a1mini-02-smooth-native-sliced.3mf", "bambu-a1-mini"),
                      ("bambu-p1s-02-user-tuned-native-template.3mf", "bambu-p1s")):
    template_sources.append((f"../../templates/zips/{path}", "BambuStudio", "BambuStudio",
                             {**BASE, "printer_id": printer, "slicer": "BambuStudio", "nozzle_size": "0.2"}))

imports = []
for number, (file_name, hint, slicer, options) in enumerate(template_sources):
    payload = (OUT / "templates" / file_name).read_bytes()
    identifier = uuid.UUID(int=number + 1)
    for hinted in (None, hint, "OrcaSlicer"):
        entry: dict[str, Any] = {"file": file_name, "hint": hinted, "id": identifier.hex}
        original, templates.uuid4 = templates.uuid4, lambda: identifier
        try:
            entry["metadata"] = templates.import_template(payload, f"Template {number}", slicer_hint=hinted)
            entry["document"] = (TEMPLATE_ROOT / f"{identifier.hex}.json").read_text(encoding="utf-8")
        except Exception as error:
            entry["error"] = {"type": type(error).__name__, "message": str(error)}
        finally:
            templates.uuid4 = original
        imports.append(entry)
    if not (TEMPLATE_ROOT / f"{identifier.hex}.json").exists():
        continue
    for material_count in (1, 2, 5):
        scene = MANY[:material_count]
        arguments = {key: value for key, value in options.items() if key != "material_types"}
        run(f"template {slicer} {number} {material_count}", scene, keep=False, **arguments,
            custom_3mf_template_id=identifier.hex)
    if options.get("device_profile_id"):
        for plate in registry.get_device_profile(options["device_profile_id"]).build_plates[:2]:
            run(f"template {slicer} {number} plate {plate.id}", MANY[:1], keep=False, **{
                **{key: value for key, value in options.items() if key != "material_types"},
                "build_plate_id": plate.id}, custom_3mf_template_id=identifier.hex)
    run(f"template {slicer} {number} other printer", MANY[:1], keep=False, **X1C, **BASE,
        custom_3mf_template_id=identifier.hex)
run("template missing", TWO, keep=False, **X1C, **BASE, custom_3mf_template_id="0" * 32)
run("template invalid id", TWO, keep=False, **X1C, **BASE, custom_3mf_template_id="../x")

payload = {"cases": cases, "imports": imports}
text = json.dumps(payload, ensure_ascii=False).replace(str(WORK), "<work>").replace(str(UPSTREAM), "<upstream>")
(OUT / "cases.json.gz").write_bytes(gzip.compress(text.encode(), 9, mtime=0))
failed = [case for case in cases if "error" in case]
print(len(cases), "cases,", len(failed), "errors,", len(imports), "imports")
summary: dict[tuple[str, str], int] = {}
for case in failed:
    key = (case["error"]["type"], case["error"]["message"][:130])
    summary[key] = summary.get(key, 0) + 1
for key, count in sorted(summary.items(), key=lambda item: -item[1]):
    print(count, *key)
