# SPDX-License-Identifier: AGPL-3.0-only
"""References for S09 (core/pipeline/s09_export_3mf.py) and core/print_layers.py.

Writes tests/fixtures/s09_export/cases.json.gz. Scenes are made here. Two user templates come from
tests/fixtures/threemf/templates (gen_threemf.py). UUIDs are fixed. The keychain check and the file
names belong to other modules, so they are replaced by functions that record their arguments.

Run: ORACLE_DATA=s09-export tools/oracle/run.sh python tools/oracle/gen_s09_export.py
"""
from __future__ import annotations

import base64
import gzip
import io
import json
import re
import uuid
import zipfile
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import numpy as np
import trimesh
from PIL import Image

from oracle_common import DATA, FIXTURES, deterministic

deterministic()

from threemf_common import BOX_FACES, describe, fix_metadata_date, fixed_uuids  # noqa: E402

from config import ModelingMode  # noqa: E402
from core import custom_3mf_templates as templates  # noqa: E402
from core import errors as core_errors  # noqa: E402
from core.machine_registry import _registry_printer_slug as registry_printer_slug  # noqa: E402
from core.machine_registry import load_machine_registry, resolve_machine_registry_root  # noqa: E402
from core.mesh_export_parts import (  # noqa: E402
    get_mesh_export_part_ranges,
    mesh_export_parts_are_conditional,
    set_mesh_export_part_ranges,
)
from core.pipeline import s09_export_3mf as s09  # noqa: E402
from core.print_layers import resolve_coating_height_mm, resolve_layer_height_mm  # noqa: E402
from utils.slicer_3mf_writer import read_export_warnings  # noqa: E402

fix_metadata_date()

OUT = FIXTURES / "s09_export"
OUT.mkdir(parents=True, exist_ok=True)
WORK = DATA / "s09_export"
TEMPLATE_ROOT = WORK / "templates"
TEMPLATE_ROOT.mkdir(parents=True, exist_ok=True)
templates._root = lambda: TEMPLATE_ROOT
s09.MODELS_DIR = str(WORK)

COVER = WORK / "cover.png"
Image.fromarray(np.fromfunction(lambda y, x, c: (x * 2 + y * c) % 256, (60, 90, 3)).astype(np.uint8)).save(COVER)

calls: list[Any] = []
keychain_error: Exception | None = None


def generate_model_filename(base_name: str, modeling_mode: Any, color_mode: str) -> str:
    calls.append(["name", base_name, modeling_mode.value, color_mode])
    return f"{base_name}_Lumina.3mf"


def validate_keychain_export(scene: Any, *, separate_backing: bool = False) -> None:
    calls.append(["keychain", list(scene.geometry), separate_backing])
    if keychain_error is not None:
        raise keychain_error


def normalize(value: Any) -> Any:
    if isinstance(value, str):
        value = value.replace(str(COVER), "<cover>").replace(f"{WORK}/", "")
        return re.sub(r"^export_3mf done: \d+\.\d{3}s$", "export_3mf done: <time>", value)
    return value


class Log:
    """Records the calls on the module's logger."""

    def __init__(self) -> None:
        self.lines: list[Any] = []

    def write(self, level: str, message: str, *args: Any, extra: dict[str, Any] | None = None) -> None:
        text = normalize(message % args if args else message)
        self.lines.append([level, text, {key: normalize(value) for key, value in (extra or {}).items()}])

    def debug(self, message: str, *args: Any, **options: Any) -> None:
        self.write("debug", message, *args, **options)

    def error(self, message: str, *args: Any, **options: Any) -> None:
        self.write("error", message, *args, **options)

    exception = error


s09.generate_model_filename = generate_model_filename
s09.validate_keychain_export = validate_keychain_export
real_exporter = s09.export_scene_with_bambu_metadata


def b64(array: np.ndarray, dtype: str) -> str:
    return base64.b64encode(np.ascontiguousarray(array).astype(dtype).tobytes()).decode()


def build(spec: list[dict[str, Any]]) -> trimesh.Scene:
    """Items have boxes, or vertices (float64) and faces (int32) in base64."""
    scene = trimesh.Scene()
    for item in spec:
        ranges = []
        if "vertices" in item:
            vertices = np.frombuffer(base64.b64decode(item["vertices"]), "<f8").reshape(-1, 3).copy()
            faces = np.frombuffer(base64.b64decode(item["faces"]), "<i4").reshape(-1, 3).astype(np.int64)
        else:
            blocks = []
            for x0, y0, z0, x1, y1, z1 in item["boxes"]:
                ranges.append((8 * len(blocks), 8 * len(blocks) + 8, 12 * len(blocks), 12 * len(blocks) + 12))
                blocks.append(np.array([
                    [x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0],
                    [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]], dtype=np.float64))
            vertices = np.concatenate(blocks)
            faces = np.concatenate([BOX_FACES + 8 * index for index in range(len(blocks))])
        mesh = trimesh.Trimesh(vertices, faces, process=False)
        mesh.metadata.update(item.get("metadata", {}))
        if item.get("parts"):
            set_mesh_export_part_ranges(mesh, ranges, only_when_combined_unsafe=item.get("conditional", False))
        scene.add_geometry(mesh, node_name=item["name"], geom_name=item["name"])
    return scene


def describe_scene(scene: trimesh.Scene) -> list[Any]:
    result = []
    for name, mesh in scene.geometry.items():
        ranges = get_mesh_export_part_ranges(mesh)
        result.append({
            "name": name, "vertices": b64(np.where(np.isnan(mesh.vertices), np.nan, mesh.vertices), "<f8"), "faces": b64(mesh.faces, "<i4"),
            "metadata": {key: value for key, value in mesh.metadata.items()
                         if isinstance(value, (str, int, float, bool))},
            "parts": [[item.vertex_start, item.vertex_stop, item.face_start, item.face_stop] for item in ranges],
            "conditional": mesh_export_parts_are_conditional(mesh),
        })
    return result


def describe_output(path: Path) -> dict[str, Any]:
    payload = path.read_bytes()
    if path.suffix != ".zip":
        return describe(payload)
    with zipfile.ZipFile(io.BytesIO(payload)) as archive:
        return {"entries": [{"name": info.filename, "method": info.compress_type,
                             "package": describe(archive.read(info))} for info in archive.infolist()]}


def make_context(scene: list[dict[str, Any]], values: dict[str, Any]) -> dict[str, Any]:
    ctx: dict[str, Any] = {
        "scene": build(scene), "valid_slot_names": [item["name"] for item in scene],
        "preview_colors": {index: (200 - index * 20, 30 * index, 10, 255) for index in range(len(scene))},
        "color_mode": "4-Color", "image_path": "images/My photo.v2.png", "modeling_mode": "pixel",
        "target_w": 100, "pixel_scale": 0.42, **values,
    }
    for key in values.pop("_remove", []):
        del ctx[key]
    ctx.pop("_remove", None)
    if "preview_colors" in values:
        ctx["preview_colors"] = {key: tuple(value) for key, value in values["preview_colors"]}
    if "modeling_mode" in ctx:
        ctx["modeling_mode"] = ModelingMode(ctx["modeling_mode"])
    if ctx.get("cover_source_path") == "<cover>":
        ctx["cover_source_path"] = str(COVER)
    if size := ctx.pop("_preview", None):
        y, x = np.mgrid[:size[0], :size[1]]
        ctx["matched_rgb"] = np.stack([(x * 7 + y * 3) % 256, x * 5 % 256, y * 11 % 256], axis=2).astype(np.uint8)
        ctx["mask_solid"] = (x + y) % 5 != 0
    if ctx.get("_material_params"):
        ctx["_material_params"] = [SimpleNamespace(**item) for item in ctx["_material_params"]]
    for key in ("export_only_3mf_path",):
        if ctx.get(key):
            ctx[key] = str(WORK / ctx[key])
    return ctx


cases: list[dict[str, Any]] = []


def execute(name: str, scene: list[dict[str, Any]], values: dict[str, Any], keychain: Exception | None = None) -> Path | None:
    global keychain_error
    keychain_error = keychain
    calls.clear()
    log = s09._log = Log()
    case: dict[str, Any] = {"name": name, "scene": scene, "ctx": json.loads(json.dumps(values))}
    ctx = make_context(scene, dict(values))
    progress: list[Any] = []
    if values.get("progress"):
        ctx["progress"] = lambda value, text: progress.append([value, text])
    before = set(ctx)
    path = None
    result: dict[str, Any] = {}
    try:
        with fixed_uuids() as uuids:
            returned = s09.run(ctx)
        assert returned is ctx
        result["uuid_count"] = uuids.count
    except Exception as error:  # the type and text are part of the reference
        result["raised"] = {"type": type(error).__name__, "message": normalize(str(error))}
    result["new_keys"] = sorted(set(ctx) - before)
    result["error"] = normalize(ctx.get("error"))
    if "out_path" in ctx:
        path = Path(ctx["out_path"])
        result["file_name"] = normalize(str(path))
    for key in ("_hifi_timings",):
        result[key] = {name: "<time>" if isinstance(value, float) else value for name, value in ctx[key].items()} if key in ctx else None
    if "cloisonne_bed_to_artwork" in ctx:
        result["bed_to_artwork"] = (np.asarray(ctx["cloisonne_bed_to_artwork"]) + 0.0).ravel().tolist()
    result["export_transform_metadata"] = ctx.get("export_transform_metadata")
    result["scene"] = describe_scene(ctx["scene"]) if "scene" in ctx else None
    result["calls"] = list(calls)
    result["progress"] = progress
    result["log"] = log.lines
    case["expected"] = result
    cases.append(case)
    return path


def run(name: str, scene: list[dict[str, Any]], **values: Any) -> None:
    path = execute(name, scene, values)
    if path is not None:
        cases[-1]["expected"]["output"] = describe_output(path)
        cases[-1]["expected"]["warnings"] = read_export_warnings(path)


TWO = [
    {"name": "白色 White", "boxes": [[0.1, 0.30000000000000004, 0.0, 41.7, 29.9, 1.2]]},
    {"name": "Cyan & <Blue>", "boxes": [[0.1, 0.30000000000000004, 1.2, 20.1, 29.9, 1.6]]},
]
X1C = {"printer_id": "bambu-x1c", "slicer": "BambuStudio", "nozzle_size": "0.4"}
SIZE = {"bambu_base_height_mm": 1.2, "bambu_color_height_mm": 0.4}

# Every slicer, with all structures and face orientations.
registry = load_machine_registry(resolve_machine_registry_root() / "registry.json")
slicers: dict[str, Any] = {}
DEVICES: dict[str, dict[str, Any]] = {}
for device in registry.devices_by_id.values():
    if device.supported and (device.slicer_id not in slicers or
                             (device.nozzle_size == "0.4") > (slicers[device.slicer_id].nozzle_size == "0.4")):
        slicers[device.slicer_id] = device
for slicer, device in slicers.items():
    common = DEVICES[slicer] = {**SIZE, "slicer": slicer, "nozzle_size": device.nozzle_size, "device_profile_id": device.device_profile_id,
              "printer_id": registry_printer_slug(device.display_name)}
    scene = TWO[:1] if slicer == "PrusaSlicer" else TWO
    for structure in ("单面", "双面"):
        for face in ("down", "up"):
            run(f"slicer {slicer} {structure} {face}", scene, **common, structure_mode=structure, bambu_face_orientation=face)
    if device.build_plates:
        run(f"slicer {slicer} plate", scene, **common, build_plate_id=device.build_plates[-1].id)
assert len(slicers) == 8, slicers

for structure in ("Single-sided", "Double-sided", "单面浮雕", "single", ""):
    for face in ("down", "up", "UP", "double", "", None, 0, "Down"):
        run(f"mirror {structure!r} {face!r}", TWO, **X1C, **SIZE, structure_mode=structure,
            bambu_face_orientation=face, export_transform_metadata={"kept": 1})
run("no structure mode", TWO, **X1C, **SIZE)
run("structure mode None", TWO, **X1C, **SIZE, structure_mode=None)
run("no face orientation, not centred", TWO, **X1C, **SIZE, center_on_bed=False)
run("transform metadata is not a dictionary", TWO, **X1C, **SIZE, export_transform_metadata=[])
run("double-sided, not centred", TWO, **X1C, **SIZE, structure_mode="双面", center_on_bed=0)
run("centred on None", TWO, **X1C, **SIZE, center_on_bed=None)

# Exact transforms: awkward values, -0, parts, metadata and unused vertices.
random = np.random.RandomState(20261202)
corners = random.uniform(-60, 60, (150, 1, 3)) + random.uniform(-3, 3, (150, 4, 3))
corners[:, :, 2] = np.abs(corners[:, :, 2]) / 7
corners[40:80] = corners[40:80].astype(np.float32)
tetra = np.array([[0, 2, 1], [0, 1, 3], [1, 2, 3], [2, 0, 3]])
RANDOM = [{"name": "random", "vertices": b64(corners.reshape(-1, 3), "<f8"),
           "faces": b64(np.concatenate([tetra + 4 * index for index in range(150)]), "<i4")}]
ZERO = [{"name": "zeros", "boxes": [[-0.0, -0.0, -0.0, 12.600000000000001, 7.1, 0.1], [20, -0.0, 0.1, 30, 0.001, 0.30000000000000004]],
         "parts": True, "metadata": {"bambu_material_name": "Name", "number": 3}},
        {"name": "more", "boxes": [[42.0, 0.1, 0.2, 42.10000000000001, 33.3, 0.7], [1, 1, 1, 2, 2, 2]], "parts": True, "conditional": True}]
EXTRA = [{"name": "unused", "vertices": b64(np.array([[0, 0, 0], [10, 0, 0], [0, 10, 0], [0, 0, 1], [500, -500, 9]], float), "<f8"),
          "faces": b64(tetra, "<i4")}]
for label, scene in (("random", RANDOM), ("zeros", ZERO), ("unused vertex", EXTRA)):
    for structure in ("单面", "双面"):
        for centre in (True, False):
            for width, scale in ((100, 0.42), (238, 0.1), (1417, 0.07055555555555555)):
                run(f"transform {label} {structure} {centre} {width}", scene, **X1C, **SIZE, structure_mode=structure,
                    center_on_bed=centre, target_w=width, pixel_scale=scale)
for axis in range(3):
    for value in (np.inf, -np.inf, np.nan):
        points = np.array([[0, 0, 0], [10, 0, 0], [0, 10, 0], [0, 0, 1], [5, 5, 5]], float)
        points[4, axis] = value
        run(f"not finite {axis} {value}", [{"name": "a", "vertices": b64(points, "<f8"), "faces": b64(tetra, "<i4")}],
            **X1C, **SIZE)
for delta in (0.0, 1e-9, 1e-8, 1.0000001e-8, 2e-8, 1e-6, 5e-7, -1.5e-6):
    run(f"almost centred {delta}", [{"name": "a", "boxes": [[118 + delta, 118, 0, 138 + delta, 138, 1]]}],
        **X1C, **SIZE, structure_mode="双面")
    run(f"almost centred y {delta}", [{"name": "a", "boxes": [[118, 118 - delta, 0, 138, 138 - delta, 1]]}],
        **X1C, **SIZE, structure_mode="双面")
for printer in ("bambu-h2d", "bambu-a1-mini", "unknown", "prusa-xl", "bambu-x2d"):
    run(f"printer {printer}", TWO[:1], **{**X1C, "printer_id": printer}, **SIZE)
run("default printer", TWO, **SIZE)
run("flat scene", [{"name": "a", "boxes": [[5, 5, 0, 5, 9, 1]]}], **X1C, **SIZE)

# Output names, covers, timings and progress
run("piece", TWO, **X1C, **SIZE, export_only_3mf_path="piece-A1.3mf", cover_source_path="<cover>", progress=True)
run("cover", TWO, **X1C, **SIZE, cover_source_path="<cover>")
run("missing cover", TWO, **X1C, **SIZE, cover_source_path="missing/cover.png")
run("bad cover path", TWO, **X1C, **SIZE, cover_source_path="a/b/c/../cover.png")
run("empty cover path", TWO, **X1C, **SIZE, cover_source_path="", image_path="")
for path in (".hidden", "dir.d/name", "a.tar.gz", "模型 <1>.png", "dir/", "...png"):
    run(f"image path {path}", TWO[:1], **X1C, **SIZE, image_path=path)
run("no benchmark", TWO, **X1C, **SIZE, _bench_enabled=False, _hifi_timings={"a": 1})
run("timings", TWO, **X1C, **SIZE, _hifi_timings={"a": 1}, progress=True)
run("empty scene", [], **X1C, **SIZE, progress=True, export_only_3mf_path="piece.3mf")
run("empty scene without a piece", [], **X1C, **SIZE, modeling_mode="high-fidelity", structure_mode="双面")

# Writer options
for label, values in {
    "relief": {"enable_relief": True}, "no modifier": {"enable_base_layer_height_modifier": False},
    "no auto placement": {"enable_wipe_tower_auto_placement": False}, "sparse": {"backing_infill_density_percent": 15},
    "text density": {"backing_infill_density_percent": "20"}, "palette": {"slot_names": ["A", "白色 White", "Cyan & <Blue>"]},
    "archive palette": {"slot_names": ["A", "白色 White", "Cyan & <Blue>"], "material_source": "material_archive"},
    "layer height": {"layer_height_mm": 0.1}, "archive layer height": {"material_source": "material_archive", "material_layer_height_mm": 0.12},
    "native profiles": {"native_filament_profiles": {"白色 White": "Bambu PLA Matte @BBL X1C", "Cyan & <Blue>": "Bambu PLA Basic @BBL X1C"}},
    "material types": {"material_types": {"白色 White": "PETG", "Cyan & <Blue>": "PETG"}},
    "named colours": {"preview_colors": [["白色 White", [1, 2, 3, 4]], [1, [5, 6, 7, 8]]]},
    "keychain": {"add_loop": True}, "nozzle None": {"nozzle_size": None}, "empty template": {"custom_3mf_template_id": "", "build_plate_id": ""},
}.items():
    run(f"option {label}", TWO, **{**X1C, **SIZE, **values})
for thickness in (0.04, "0.1", None, 0.3):
    for enabled in (True, False):
        for face in ("down", "up"):
            z = [-0.04, 0.0] if face == "down" else [1.6, 1.64]
            run(f"coating {thickness} {enabled} {face}", [
                *TWO, {"name": "Coating", "boxes": [[0.1, 0.3, z[0], 20.1, 29.9, z[1]]]}], **X1C, **SIZE,
                enable_coating=enabled, coating_height_mm=thickness, bambu_face_orientation=face)
X2D = {"printer_id": "bambu-lab-x2d", "nozzle_size": "0.4", "device_profile_id": "BambuStudio:bbl:bambu-lab-x2d:0.4"}
run("external spool", TWO, **X2D, **SIZE, external_spool_material="白色 White")
SEPARATE = [
    *TWO, {"name": "Backing", "boxes": [[0.1, 0.3, -1.0, 41.7, 29.9, 0.0]],
           "metadata": {"lumina_print_role": "backing", "bambu_material_name": "Gray"}},
]
for face in ("down", "up"):
    run(f"separate {face}", SEPARATE, **X1C, **SIZE, backing_output="separate_project", bambu_face_orientation=face,
        add_loop=True, cover_source_path="<cover>")
run("separate piece", SEPARATE, **X1C, **SIZE, backing_output="separate_project", export_only_3mf_path="piece.v2.3mf")
run("separate in one project", SEPARATE, **X1C, **SIZE)
run("separate without backing", TWO, **X1C, **SIZE, backing_output="separate_project")

# What S09 takes from the export plan: planar shells, magnets, materials, preview covers, cloisonné
for structure, face in (("单面", "down"), ("单面", "up"), ("双面", "down")):
    for label, values in {
        "sparse": {"backing_infill_density_percent": 15}, "layer 0.2": {"layer_height_mm": 0.2},
        "magnet": {"enable_fridge_magnet": True, "spacer_thick": 1.2, "fridge_magnets": [{"thickness_mm": 0.4}]},
        "five colour": {"color_mode": "5-Color Extended"}, "relief": {"enable_relief": True},
        "coating 0.2": {"enable_coating": True, "coating_height_mm": 0.2},
        "nozzle 0.2": {"nozzle_size": "0.2", "layer_height_mm": 0.06},
    }.items():
        run(f"plan {label} {structure} {face}", TWO, **{**X1C, **SIZE, **values}, structure_mode=structure, bambu_face_orientation=face)
ARCHIVE = {"material_source": "material_archive", "_material_params": [
    {"name": "白色 White", "material_id": "m1", "revision_id": "r1", "content_hash": "sha256:00"},
    {"name": "Cyan & <Blue>", "material_id": None, "revision_id": None, "content_hash": None}]}
for label, values in {
    "list": {}, "off": {"embed_lumina_materials_metadata": False}, "card": {"is_color_card": True}, "relief": {"enable_relief": True},
    "lut": {"material_source": "lut"}, "piece": {"export_only_3mf_path": "piece.3mf"}, "double": {"structure_mode": "双面"},
}.items():
    run(f"materials {label}", TWO, **{**X1C, **SIZE, **ARCHIVE, **values})
for size in ([60, 90], [900, 1500]):
    run(f"preview {size}", TWO, **X1C, **SIZE, _preview=size, cover_source_path="images/My photo.v2.png")
run("preview and cover", TWO, **X1C, **SIZE, _preview=[60, 90], cover_source_path="<cover>")
run("preview and piece", TWO, **X1C, **SIZE, _preview=[60, 90], export_only_3mf_path="piece.3mf")
for structure in ("单面", "双面"):
    for centre in (True, False):
        run(f"cloisonne {structure} {centre}", TWO, **X1C, **SIZE, structure_mode=structure, center_on_bed=centre, cloisonne_parts_built=True)
run("cloisonne empty", TWO, **X1C, **SIZE, cloisonne_parts_built=True, cloisonne_fill_mode="empty")

# User templates
imported = []
for number, (file_name, slicer) in enumerate((("BambuStudio.3mf", "BambuStudio"), ("OrcaSlicer.3mf", "OrcaSlicer"),
                                              ("PrusaSlicer.3mf", "PrusaSlicer"))):
    identifier = uuid.UUID(int=number + 1)
    templates.uuid4 = lambda: identifier
    templates.import_template((FIXTURES / "threemf" / "templates" / file_name).read_bytes(), f"Template {number}", slicer_hint=slicer)
    imported.append({"file": file_name, "slicer": slicer, "id": identifier.hex})
    for source in ("lut", "material_archive", None):
        run(f"template {slicer} {source}", TWO[:1 if slicer == "PrusaSlicer" else 2], **DEVICES[slicer],
            custom_3mf_template_id=identifier.hex, material_source=source)
run("template for another printer", TWO, **X1C, **SIZE, custom_3mf_template_id=imported[0]["id"])
run("template separate", SEPARATE, **DEVICES["BambuStudio"], custom_3mf_template_id=imported[0]["id"], backing_output="separate_project")
run("template missing", TWO, **X1C, **SIZE, custom_3mf_template_id="0" * 32)

# Errors
run("missing mesh", TWO, **X1C, **SIZE, valid_slot_names=["白色 White", "missing"])
run("no slots", TWO, **X1C, **SIZE, valid_slot_names=[])
run("bad density", TWO, **X1C, **SIZE, backing_infill_density_percent=101)
run("text density error", TWO, **X1C, **SIZE, backing_infill_density_percent="x")
run("density None", TWO, **X1C, **SIZE, backing_infill_density_percent=None)
run("base height None", TWO, **X1C, **{**SIZE, "bambu_base_height_mm": None})
run("base height text", TWO, **X1C, **{**SIZE, "bambu_base_height_mm": "thick"})
run("colour height None", TWO, **X1C, **{**SIZE, "bambu_color_height_mm": None})
run("unknown backing output", TWO, **X1C, **SIZE, backing_output="elsewhere")
run("native profile error", TWO, **X1C, **SIZE, native_filament_profiles={"白色 White": "No such profile"})
for key in ("scene", "valid_slot_names", "preview_colors", "color_mode", "image_path", "modeling_mode", "target_w", "pixel_scale"):
    run(f"missing key {key}", TWO, **X1C, **SIZE, _remove=[key], add_loop=key == "scene")
execute("keychain error", TWO, {**X1C, **SIZE, "add_loop": True, "keychain_error": "detached"},
        core_errors.KeychainPlacementError.detached())
execute("keychain error, separate", TWO, {**X1C, "add_loop": 1, "backing_output": "separate_project", "keychain_error": "blocked"},
        core_errors.KeychainPlacementError.blocked())

# Arguments of the exporter. The real exporter is not called.
arguments: list[dict[str, Any]] = []
captured: dict[str, Any] = {}


def capture(**options: Any) -> str:
    captured.clear()
    captured.update({key: normalize(value) for key, value in options.items() if key not in ("scene", "preview_colors")})
    return str(Path(options["output_path"]).with_suffix(".zip"))


s09.export_scene_with_bambu_metadata = capture
for values in (
    {}, *({key: value} for key in (
        "enable_base_layer_height_modifier", "enable_relief", "enable_wipe_tower_auto_placement", "device_profile_id",
        "custom_3mf_template_id", "build_plate_id", "material_source", "slicer", "nozzle_size", "printer_id", "backing_output",
        "bambu_face_orientation", "external_spool_material", "material_types", "native_filament_profiles", "slot_names",
    ) for value in (None, "", "text")),
    *({"bambu_base_height_mm": value, "bambu_color_height_mm": value} for value in (2, "1.5", True, " 3 ")),
    *({"backing_infill_density_percent": value} for value in (15.9, "16", True, 0)),
    *({"enable_coating": enabled, "coating_height_mm": value} for enabled in (True, 0, "no") for value in (0.1, None, "x", 99)),
    {"enable_coating": True}, {"nozzle_size": 0.6}, {"enable_relief": True, "enable_base_layer_height_modifier": False},
    {"material_source": "material_archive"}, {"material_source": "material_archive", "material_layer_height_mm": 0.2},
    {"material_layer_height_mm": 0.2}, {"layer_height_mm": 0.123456789}, {"layer_height_mm": 1e-7}, {"layer_height_mm": 1234567},
    {"layer_height_mm": "0.1", "material_source": "material_archive", "material_layer_height_mm": 0.2},
    {"layer_height_mm": 0, "material_source": "material_archive", "material_layer_height_mm": 0.2},
    {"material_types": {"a": "PLA", "b": None}, "native_filament_profiles": {"a": "x"}, "slot_names": ["a", "b"]},
    {"backing_output": "separate_project"}, {"export_only_3mf_path": "piece.3mf", "cover_source_path": "cover"},
    {"cover_source_path": "cover", "image_path": "photo.png"}, {"cover_source_path": None, "image_path": "photo.png"},
):
    captured.clear()
    execute("arguments", TWO[:1], dict(values))
    case = cases.pop()
    arguments.append({"ctx": case["ctx"], "scene": case["scene"], "arguments": dict(captured),
                      "file_name": case["expected"].get("file_name"), "error": case["expected"]["error"],
                      "raised": case["expected"].get("raised")})

# Which errors of the exporter are caught
raised: list[dict[str, Any]] = []
selection = {"ready": False, "issues": []}
for error in (
    ValueError("value"), TypeError("type"), RuntimeError("runtime"), OSError("os"), OSError(28, "No space left on device", "a b"),
    FileNotFoundError(2, "No such file or directory", "x"), NotImplementedError("later"), RecursionError("deep"),
    UnicodeError("unicode"), KeyError("key"), IndexError("index"), LookupError("lookup"), AttributeError("attribute"),
    MemoryError("memory"), OverflowError("overflow"), EOFError("eof"), zipfile.BadZipFile("zip"), ValueError(""),
    core_errors.CoreError("core"), core_errors.CoreValidationError("validation"), core_errors.NativeMaterialSelectionError(selection),
    core_errors.ExternalSpoolSelectionError("spool"), core_errors.WipeTowerLayoutError("tower"),
):
    def fail(**_: Any) -> str:
        raise error

    s09.export_scene_with_bambu_metadata = fail
    execute("raised", TWO[:1], {})
    expected = cases.pop()["expected"]
    raised.append({
        "type": type(error).__name__, "message": str(error), "error": expected["error"], "raised": expected.get("raised"),
        "args": [value for value in (*error.args, getattr(error, "filename", None)) if isinstance(value, (str, int))],
        "log": [line for line in expected["log"] if line[0] == "error"], "new_keys": expected["new_keys"],
    })
s09.export_scene_with_bambu_metadata = real_exporter

# print_layers
heights = [None, 0, -0.1, 0.08, 0.1, "0.2", " 0.24 ", "x", "", "nan", "inf", "-inf", True, False, [], {}, 1e-320, 0.123456789,
           123456789.0, 1e16, 0.00001234567, 0.0001, 100000, 999999.5, 1000000]
layers = []
for source in (None, "lut", "material_archive"):
    for height in heights:
        for archive in (None, 0.12, "bad"):
            ctx = {"material_source": source, "layer_height_mm": height, "material_layer_height_mm": archive}
            value = resolve_layer_height_mm(ctx)
            layers.append({"ctx": ctx, "value": value, "text": f"{value:g}"})
layers.append({"ctx": {}, "value": resolve_layer_height_mm({}), "text": "0.08"})
coatings = [[height, resolve_coating_height_mm(height)] for height in [
    *heights, *(round(index * 0.005, 3) for index in range(1, 30)), 0.05, 0.07, 0.09, 0.11, 0.12, 0.1200001, 0.04, 0.0399]]

text = json.dumps({"cover": base64.b64encode(COVER.read_bytes()).decode(), "cases": cases, "templates": imported, "arguments": arguments, "raised": raised, "layers": layers,
                   "coatings": coatings}, ensure_ascii=False, allow_nan=False)
assert str(WORK) not in text
(OUT / "cases.json.gz").write_bytes(gzip.compress(text.encode(), 9, mtime=0))
print(len(cases), "cases", len(arguments), "arguments", len(raised), "errors", (OUT / "cases.json.gz").stat().st_size)
for case in cases:
    expected = case["expected"]
    if expected.get("raised") or expected["error"]:
        print(case["name"], "|", expected.get("raised") or expected["error"])
