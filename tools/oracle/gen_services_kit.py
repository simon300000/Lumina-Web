# SPDX-License-Identifier: AGPL-3.0-only
"""References for core/single_stage/kit.py (generate_single_stage_kit and its helpers).

Run: ORACLE_DATA=services-kit tools/oracle/run.sh python tools/oracle/gen_services_kit.py
Output: tests/fixtures/services/kit/cases.json (web/test/single_stage_kit.test.ts reads it).

Fixed for every case: datetime.now() (2026-01-02 03:04:05), uuid.uuid4 (threemf_common.fixed_uuids, restarted
for each case), MODELS_DIR and TEMP_DIR (below this run's data directory). The exporter is the real
export_scene_with_bambu_metadata; a wrapper records its arguments and the scene it gets. The upstream copy has
neither reference/ChromaPrint3D/modeling/data/ColorChecker nor assets/ColorChecker, so the real
_resolve_colorchecker_bundle() returns (None, None); this is recorded. Cases with a bundle replace the function by
one that returns files written here (the Web test injects the same files).

Comparison rules (fixed before the first Web run; they may only become stricter):
- errors: same Python type name and the same text;
- exporter arguments: slot_names, preview_colors, settings, color_mode, printer_id, slicer, nozzle_size,
  device_profile_id, build_plate_id, cover_source and material_types (ordered pairs) exact; the base name of
  output_path exact (Web writes to a storage path);
- the scene given to the exporter: geometry names and order, float64 vertices (identical bytes, SHA-256), int32
  faces in order (SHA-256), vertex and face counts, face colours (identical bytes, SHA-256), and metadata entries
  whose values are str/int/float/bool: exact;
- the 3MF inside the kit: threemf_common.describe() exact (every member except PNG is identical bytes; PNG
  pixels identical; member order, method, time and flags identical; L1 watermark and L2 flag identical);
- the kit ZIP: member names and order, compression method, size and SHA-256 of each member, and the text of the
  text members (manifest.json, README, placeholder, colorchecker files): exact. Not compared: member times,
  flag bits, external attributes and the compressed bytes (upstream uses the file times and a seekable
  zipfile.ZipFile; Web streams the ZIP with data descriptors);
- the manifest file (result.manifest_path): text exact; the file names of zip_path and manifest_path exact;
- preview_image: mode, width, height and SHA-256 of the pixel bytes exact;
- _compose_preview_grid: mode, size and SHA-256 of the pixel bytes exact (labels use the default font);
- helpers (_sanitize_token, _parse_hex_rgb, _resolve_rgb, _resolve_substrate_rgb, _format_hex_rgb,
  _build_shared_stage_entry, _build_stage_matrix, _build_preview_lookup): exact;
- result.jobs and result.message: exact.
"""
from __future__ import annotations

import hashlib
import io
import re
import shutil
import zipfile
from dataclasses import asdict
from datetime import datetime
from pathlib import Path
from typing import Any

import numpy as np

from oracle_common import DATA, FIXTURES, array_digest, deterministic, save_json

deterministic()

from PIL import Image  # noqa: E402

from threemf_common import describe, fix_metadata_date, fixed_uuids  # noqa: E402

from config import PaletteEntry  # noqa: E402
from core.single_stage import kit  # noqa: E402

OUT = FIXTURES / "services" / "kit"
fix_metadata_date()
WORK = DATA / "services_kit"
shutil.rmtree(WORK, ignore_errors=True)
(WORK / "models").mkdir(parents=True)
(WORK / "temp").mkdir(parents=True)
kit.MODELS_DIR = str(WORK / "models")
kit.TEMP_DIR = str(WORK / "temp")

FIXED_NOW = datetime(2026, 1, 2, 3, 4, 5)


class FixedDatetime:
    @staticmethod
    def now() -> datetime:
        return FIXED_NOW


kit.datetime = FixedDatetime

REAL_RESOLVER = kit._resolve_colorchecker_bundle
REAL_BUNDLE = [None if item is None else str(item) for item in REAL_RESOLVER()]

BUNDLE_DIR = WORK / "bundle"
BUNDLE_DIR.mkdir()
BUNDLE_JSON_TEXT = '{"name": "ColorChecker test", "patches": [[0.1, 0.2, 0.3]]}\n'
BUNDLE_DESC_TEXT = "Test ColorChecker description.\nZweite Zeile ü\n"
(BUNDLE_DIR / "ColorCheckerjson.json").write_text(BUNDLE_JSON_TEXT, encoding="utf-8")
(BUNDLE_DIR / "desc.txt").write_text(BUNDLE_DESC_TEXT, encoding="utf-8")

captured: list[dict[str, Any]] = []
real_exporter = kit.export_scene_with_bambu_metadata


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def normalize_text(text: str) -> str:
    """Error texts without local paths: the work directory and random temporary names are replaced."""
    text = text.replace(str(WORK), "<work>")
    text = re.sub(r"/single_stage_[a-z0-9_]{8}/", "/<workdir>/", text)
    return re.sub(r"\.lumina-3mf-[a-z0-9_]{8}\.tmp", "<tmp>", text)


def plain(value: Any) -> Any:
    if isinstance(value, np.generic):
        return value.item()
    if isinstance(value, (list, tuple)):
        return [plain(item) for item in value]
    return value


def describe_mesh(name: str, mesh: Any) -> dict[str, Any]:
    vertices = np.ascontiguousarray(mesh.vertices, dtype="<f8")
    faces = np.ascontiguousarray(mesh.faces, dtype="<i4")
    colors = np.ascontiguousarray(mesh.visual.face_colors, dtype=np.uint8)
    return {
        "name": name,
        "vertex_count": int(len(vertices)),
        "face_count": int(len(faces)),
        "vertices_sha256": sha(vertices.tobytes()),
        "faces_sha256": sha(faces.tobytes()),
        "face_colors_sha256": sha(colors.tobytes()),
        "bounds": plain(np.asarray(mesh.bounds).tolist()),
        "metadata": {key: value for key, value in mesh.metadata.items()
                     if isinstance(value, (str, int, float, bool))},
    }


def recording_exporter(**kwargs: Any) -> Any:
    scene = kwargs["scene"]
    captured.append({
        "output_name": Path(kwargs["output_path"]).name,
        "slot_names": list(kwargs["slot_names"]),
        "preview_colors": [[name, plain(list(color))] for name, color in kwargs["preview_colors"].items()],
        "settings": kwargs["settings"],
        "color_mode": kwargs["color_mode"],
        "printer_id": kwargs["printer_id"],
        "slicer": kwargs["slicer"],
        "nozzle_size": kwargs["nozzle_size"],
        "device_profile_id": kwargs["device_profile_id"],
        "build_plate_id": kwargs["build_plate_id"],
        "cover_source": kwargs["cover_source"],
        "material_types": [[key, value] for key, value in kwargs["material_types"].items()],
        "scene": [describe_mesh(name, mesh) for name, mesh in scene.geometry.items()],
    })
    return real_exporter(**kwargs)


kit.export_scene_with_bambu_metadata = recording_exporter

TEXT_SUFFIXES = (".json", ".txt")


def describe_kit_zip(path: Path) -> list[dict[str, Any]]:
    members = []
    with zipfile.ZipFile(path) as archive:
        for info in archive.infolist():
            data = archive.read(info)
            entry: dict[str, Any] = {
                "name": info.filename, "method": info.compress_type, "size": len(data), "sha256": sha(data),
            }
            if info.filename.endswith(".3mf"):
                entry["package"] = describe(data)
            elif info.filename.endswith(TEXT_SUFFIXES):
                entry["text"] = data.decode("utf-8")
            members.append(entry)
    return members


def describe_image(image: Image.Image) -> dict[str, Any]:
    return {"mode": image.mode, "size": list(image.size), "sha256": sha(image.tobytes())}


def entry(color: str, material: str = "PLA Basic", hex_color: str | None = None,
          color_name: str | None = None) -> dict[str, Any]:
    return {"color": color, "material": material, "hex_color": hex_color, "color_name": color_name}


def to_palette(items: list[dict[str, Any]]) -> list[PaletteEntry]:
    return [PaletteEntry(**item) for item in items]


cases: list[dict[str, Any]] = []


def run(name: str, palette: list[dict[str, Any]], *, spec: dict[str, Any] | None = None,
        bundle: str = "none", **kwargs: Any) -> None:
    """bundle: "none" (the real resolver), "json" (json only) or "both" (json and desc.txt)."""
    deterministic()
    captured.clear()
    for path in (WORK / "models").iterdir():
        path.unlink()
    if bundle == "none":
        kit._resolve_colorchecker_bundle = REAL_RESOLVER
    else:
        desc = BUNDLE_DIR / "desc.txt" if bundle == "both" else None
        kit._resolve_colorchecker_bundle = lambda: (BUNDLE_DIR / "ColorCheckerjson.json", desc)
    case: dict[str, Any] = {"name": name, "palette": palette, "spec": spec, "bundle": bundle, "kwargs": kwargs}
    call = dict(kwargs)
    if spec is not None:
        values = dict(spec)
        if "step_layers" in values:
            values["step_layers"] = tuple(values["step_layers"])
        call["spec"] = kit.SingleStageSpec(**values)
    with fixed_uuids() as uuids:
        try:
            result = kit.generate_single_stage_kit(to_palette(palette), **call)
        except Exception as error:  # noqa: BLE001
            case["error"] = [type(error).__name__, normalize_text(str(error))]
            case["exporter"] = captured[:]
            case["uuid_count"] = uuids.count
            cases.append(case)
            return
        case["uuid_count"] = uuids.count
    zip_path = Path(result.zip_path)
    manifest_path = Path(result.manifest_path)
    case["result"] = {
        "zip_name": zip_path.name,
        "manifest_name": manifest_path.name,
        "manifest_text": manifest_path.read_text(encoding="utf-8"),
        "zip": describe_kit_zip(zip_path),
        "preview": describe_image(result.preview_image),
        "jobs": result.jobs,
        "message": result.message,
    }
    case["exporter"] = captured[:]
    # The work directory is removed.
    case["temp_left"] = sorted(path.name for path in Path(kit.TEMP_DIR).iterdir())
    cases.append(case)


WHITE = entry("White", hex_color="#FFFFFF", color_name="White")
RED = entry("Red", hex_color="#DC143C")
CYAN = entry("Cyan")

run("default", [WHITE, RED])
run("one_entry", [RED])
run("substrate_only", [WHITE])
run("name_lookup", [entry("Deep Blue"), entry("x", color_name="Magenta")])
run("unknown_color", [entry("Unknown Colour", hex_color="#12345")])
run("hex_variants", [entry("A", hex_color=" 0a0B0c "), entry("B", hex_color="#ABCDEF")])
run("black_substrate", [CYAN, RED], substrate_id="black", substrate_display_name="Black")
run("palette_substrate", [entry("Red", material="PETG", hex_color="#AA0000"), CYAN],
    substrate_id="red-base", substrate_display_name="Red")
run("unknown_substrate", [CYAN], substrate_id="Grey 1", substrate_display_name="Grey One")
run("materials", [entry("White", material="PETG HF"), entry("Cyan", material="  "), RED],
    material_default="PLA Matte")
run("materials_ok", [entry("White", material="PLA Matte"), entry("Cyan", material="  "), RED])
run("empty_material", [entry("Cyan", material="")], material_default="ABS")
run("same_material_key", [entry("Cyan", material="Base - White")])
run("layer_008", [WHITE, RED], layer_height_mm=0.08)
run("layer_01", [RED], layer_height_mm=0.1)
run("layer_03", [RED], layer_height_mm=0.3)
run("orca_x1c", [RED], printer_id="bambu-x1c", slicer="OrcaSlicer", nozzle_size="0.4")
run("a1_mini", [RED], printer_id="bambu-a1-mini", slicer="BambuStudio", nozzle_size="0.6")
run("small_spec", [RED], spec={"grid_cols": 2, "grid_rows": 1, "max_step_layers": 5, "step_layers": [3, 5]})
run("odd_spec", [RED], spec={
    "grid_cols": 3, "grid_rows": 2, "block_mm": 4.0, "gap_mm": 2.0, "margin_mm": 1.5, "pixel_mm": 0.5,
    "layer_height_mm": 0.12, "base_mm": 0.6, "max_step_layers": 4, "step_layers": [0, 1, 2, 4, 7, -1],
    "shrink_xy_mm": 0.0})
run("extra_steps", [RED], spec={"grid_cols": 2, "grid_rows": 1, "max_step_layers": 2, "step_layers": [1, 2, 2, 1]})
run("no_steps", [RED], spec={"grid_cols": 2, "grid_rows": 1, "max_step_layers": 3, "step_layers": [0, 0]})
run("nested_substrate", [RED], substrate_id="a/b//c/", substrate_display_name="Nested")
run("backslash_substrate", [RED], substrate_id="a\\b", substrate_display_name="Slash")
run("empty_substrate", [RED], substrate_id="", substrate_display_name="")
run("dot_substrate", [RED], substrate_id="./x/.", substrate_display_name="Dot")
run("unicode_substrate", [RED], substrate_id="白色 Base", substrate_display_name="白色")
run("bundle_json", [WHITE, RED], bundle="json")
run("bundle_both", [WHITE, RED], bundle="both")
# Errors.
run("empty_palette", [])
run("zero_pixel", [RED], spec={"pixel_mm": 0.0})
run("negative_layers", [RED], spec={"max_step_layers": -60})
run("null_byte_substrate", [RED], substrate_id="a\0b")
run("long_token_substrate", [RED], substrate_id="x" * 300, substrate_display_name="Long")
run("long_folder_substrate", [RED], substrate_id="a/" + "é" * 130, substrate_display_name="Long folder")
# A lone surrogate cannot be saved in the JSON file: the case stores "<U+D800>" in its place.
run("surrogate_substrate", [RED], substrate_id="ab\ud800", substrate_display_name="Surrogate")
cases[-1]["kwargs"]["substrate_id"] = "ab<U+D800>"
# Escapes the work directory (a known difference: Web refuses it).
run("parent_substrate", [RED], substrate_id="..", substrate_display_name="Parent")

kit._resolve_colorchecker_bundle = REAL_RESOLVER

# Helpers.
TOKENS = ["White", "  Deep Blue ", "6-Color", "ÄÖÜ ß", "a__b--c", "", "   ", "İstanbul", "x y", "ＡＢＣ"]
HEXES = [None, "", "#FF0000", "ff0000", "  #00ff00\n", "#FFF", "#GG0000", "#ff00001", "##ff0000", "١" * 6]
helpers: dict[str, Any] = {
    "real_bundle": REAL_BUNDLE,
    "sanitize": [[value, kit._sanitize_token(value)] for value in TOKENS],
    "parse_hex": [[value, plain(kit._parse_hex_rgb(value))] for value in HEXES],
    "format_hex": [[rgb, kit._format_hex_rgb(tuple(rgb))] for rgb in ([0, 0, 0], [255, 16, 1], [10, 41, 137])],
    "preview_lookup": [[key, list(value)] for key, value in kit._PREVIEW_LOOKUP.items()],
}
RGB_ENTRIES = [entry("Red", hex_color="#010203"), entry("Cyan"), entry("zz", color_name="Black"),
               entry("Deep blue"), entry("Nothing"), entry("", color_name=""),
               entry("Yellow", hex_color="nope", color_name="Unknown")]
helpers["resolve_rgb"] = [[item, list(kit._resolve_rgb(PaletteEntry(**item)))] for item in RGB_ENTRIES]
SUBSTRATES = [("white", "X"), ("x", "Black"), ("x", "Red"), ("x", "Magenta"), ("x", "y"), ("", "")]
helpers["resolve_substrate"] = [
    [sid, name, list(kit._resolve_substrate_rgb(sid, name, to_palette(RGB_ENTRIES)))] for sid, name in SUBSTRATES]
SHARED = [
    ([WHITE, RED], "white", "White", "PLA Basic"),
    ([WHITE], "white", "White", "PLA Basic"),
    ([entry("White", material="  PETG  "), entry("white", color_name="White")], "white", "White", "ABS"),
    ([entry("", material=""), RED], "x", "", "TPU"),
]
helpers["shared_entry"] = [
    [palette, sid, name, default, asdict(kit._build_shared_stage_entry(to_palette(palette), sid, name, default))]
    for palette, sid, name, default in SHARED]
MATRIX_SPECS = [{}, {"grid_cols": 2, "grid_rows": 1, "max_step_layers": 5, "step_layers": (3, 5)},
                {"pixel_mm": 0.5, "block_mm": 4.0, "gap_mm": 1.25, "margin_mm": 0.75, "step_layers": (1, 30, 2)}]
helpers["stage_matrix"] = []
for values in MATRIX_SPECS:
    matrix = kit._build_stage_matrix(kit.SingleStageSpec(**values))
    helpers["stage_matrix"].append({
        "spec": {key: list(value) if isinstance(value, tuple) else value for key, value in values.items()},
        "shape": list(matrix.shape), "dtype": str(matrix.dtype), "digest": array_digest(matrix),
    })


def solid(width: int, height: int, rgb: tuple[int, int, int]) -> Image.Image:
    return Image.new("RGB", (width, height), rgb)


def gradient(width: int, height: int) -> Image.Image:
    array = np.fromfunction(lambda y, x, c: (x * 7 + y * 3 + c * 50) % 256, (height, width, 3))
    return Image.fromarray(array.astype(np.uint8))


grids: list[dict[str, Any]] = []
GRID_CASES = [
    ("empty", [], {}),
    ("one", [("Base - White", "g67x34")], {}),
    ("two", [("White", "s10x10"), ("Step - Sample", "g67x34")], {}),
    ("three_wide", [("A", "s5x8"), ("Bb", "g20x6"), ("Ccc", "s3x30")], {"columns": 3}),
    ("five", [("1", "g12x12"), ("2", "s12x12"), ("3", "g4x4"), ("4", "s9x2"), ("5", "g15x7")], {}),
    ("options", [("Text\nTwo lines", "g30x20"), ("", "s8x8")],
     {"tile_padding": 4, "label_height": 12, "columns": 1}),
    ("unicode", [("Ünïcødé – 白色", "g40x10")], {}),
]


def make_image(spec: str) -> Image.Image:
    width, height = (int(part) for part in spec[1:].split("x"))
    return gradient(width, height) if spec[0] == "g" else solid(width, height, (width * 9 % 256, 120, height))


for name, items, options in GRID_CASES:
    image = kit._compose_preview_grid([(label, make_image(spec)) for label, spec in items], **options)
    grids.append({"name": name, "items": [list(item) for item in items], "options": options,
                  "image": describe_image(image)})

save_json(OUT / "cases.json", {"cases": cases, "helpers": helpers, "grids": grids})
print(f"{len(cases)} kit cases, {len(grids)} grids written to {OUT}")
