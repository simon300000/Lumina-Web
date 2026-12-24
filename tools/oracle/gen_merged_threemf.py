# SPDX-License-Identifier: AGPL-3.0-only
"""Reference results of the original merged 3MF writer and the puzzle assembler.

Writes tests/fixtures/merged_threemf/: ``sources/*.3mf`` are small exports of the original
single-model writer. ``cases.json.gz`` holds ``sources`` (a base file with edited members, or
raw bytes), ``cases`` (the arguments, and the normalized 3MF or the error) and ``palettes``
(results of the puzzle palette selection). The merged files themselves go to
tests/local-data/merged_threemf/.

Run: tools/oracle/run.sh python tools/oracle/gen_merged_threemf.py
"""
from __future__ import annotations

import base64
import gzip
import io
import json
import math
import random
import shutil
import struct
import zipfile
from dataclasses import asdict, replace
from pathlib import Path
from typing import Any

from PIL import Image

from oracle_common import DATA, FIXTURES, LOCAL, UPSTREAM, deterministic

deterministic()

from threemf_common import build_scene, describe, fix_metadata_date, fixed_uuids  # noqa: E402

fix_metadata_date()

import core.puzzle_3mf as puzzle  # noqa: E402
from core import custom_3mf_templates as templates  # noqa: E402
from core.errors import NativeMaterialSelectionError, PuzzleLayoutError  # noqa: E402
from core.machine_registry import (  # noqa: E402
    _registry_printer_slug, load_machine_registry, resolve_machine_registry_root,
)
from core.puzzle_3mf import PuzzlePiece3MFSource, assemble_puzzle_3mf  # noqa: E402
from utils.fatcat_metadata import (  # noqa: E402
    read_source_metadata, select_metadata_target, select_user_template_metadata_target,
)
from utils.merged_bambu_3mf_writer import read_merge_source_info  # noqa: E402
from utils.slicer_3mf_writer import (  # noqa: E402
    MaterialSlot, MergedItem, MergedSlicer3MFWriter, export_scene_with_slicer_metadata,
    read_wipe_tower_placement_warnings,
)

OUT = FIXTURES / "merged_threemf"
RAW = LOCAL / "merged_threemf"
WORK = DATA / "merged_threemf"
for path in (OUT / "sources", RAW):
    path.mkdir(parents=True, exist_ok=True)
for old in (OUT / "sources").glob("*.3mf"):
    old.unlink()
shutil.rmtree(WORK, ignore_errors=True)
WORK.mkdir(parents=True)

MODEL, PART = "3D/3dmodel.model", "3D/Objects/object_1.model"
PROJECT, SETTINGS = "Metadata/project_settings.config", "Metadata/model_settings.config"
RANGES = "Metadata/layer_config_ranges.xml"

# --------------------------------------------------------------------------- sources
sources: dict[str, dict[str, Any]] = {}
members: dict[str, dict[str, bytes]] = {}
random.seed(7)


def base(name: str, scene: list[dict[str, Any]], **options: Any) -> str:
    """Export a source file with the original single-model writer."""
    options.setdefault("slot_names", [item["name"] for item in scene])
    options.setdefault("preview_colors", {i: (200 - i * 20, 30 * i, 10, 255) for i in range(len(scene))})
    for key, value in {"base_height_mm": 1.2, "color_height_mm": 0.4, "face_orientation": "up"}.items():
        options.setdefault(key, value)
    with fixed_uuids():
        path = export_scene_with_slicer_metadata(build_scene(scene), str(WORK / f"{name}.3mf"), **options)
    payload = Path(path).read_bytes()
    (OUT / "sources" / f"{name}.3mf").write_bytes(payload)
    with zipfile.ZipFile(io.BytesIO(payload)) as package:
        members[name] = {member: package.read(member) for member in package.namelist()}
    sources[name] = {"file": f"{name}.3mf"}
    return name


def add_member(package: zipfile.ZipFile, member: str, data: bytes, method: int) -> None:
    """``writestr`` with a fixed time, so that the same bytes are written every time."""
    entry = zipfile.ZipInfo(member)
    entry.compress_type = method
    package.writestr(entry, data)


def edit(name: str, origin: str, replace_text: dict[str, list[tuple[str, str]]] | None = None,
         contents: dict[str, str | bytes] | None = None, remove: list[str] | None = None) -> str:
    """Derive a source: replace the first match of each text, set whole members, or remove them."""
    result = dict(members[origin])
    spec: dict[str, Any] = {"base": origin}
    if replace_text:
        spec["replace"] = {member: [list(pair) for pair in pairs] for member, pairs in replace_text.items()}
        for member, pairs in replace_text.items():
            text = result[member].decode()
            for old, new in pairs:
                assert old in text, (name, member, old)
                text = text.replace(old, new, 1)
            result[member] = text.encode()
    if contents:
        spec["contents"] = {}
        for member, value in contents.items():
            data = value.encode() if isinstance(value, str) else value
            spec["contents"][member] = base64.b64encode(data).decode()
            result[member] = data
    if remove:
        spec["remove"] = remove
        for member in remove:
            del result[member]
    with zipfile.ZipFile(WORK / f"{name}.3mf", "w", zipfile.ZIP_DEFLATED) as package:
        for member, data in result.items():
            add_member(package, member, data, zipfile.ZIP_DEFLATED)
    members[name] = result
    sources[name] = spec
    return name


def raw(name: str, payload: bytes) -> str:
    (WORK / f"{name}.3mf").write_bytes(payload)
    sources[name] = {"raw": base64.b64encode(payload).decode()}
    return name


def stored(name: str, origin: str, change: Any) -> str:
    """A stored (uncompressed) copy whose bytes are changed, without updating its checksums."""
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_STORED) as package:
        for member, data in members[origin].items():
            if not member.endswith(".png") and member != PROJECT:
                add_member(package, member, data, zipfile.ZIP_STORED)
        add_member(package, PROJECT, members[origin][PROJECT], zipfile.ZIP_DEFLATED)
    return raw(name, change(buffer.getvalue()))


# --------------------------------------------------------------------------- cases
cases: list[dict[str, Any]] = []
errors_seen: dict[tuple[str, str], int] = {}
ERROR_FIELDS = ("error_type", "layout", "material_selection", "required_slots", "available_slots")


def source_path(name: str) -> Path:
    return WORK / f"{name}.3mf"


def make_target(spec: dict[str, Any] | None) -> Any:
    if spec is None:
        return None
    if "template" in spec:
        return select_user_template_metadata_target(
            slicer=spec["template"], build_plate_id=spec.get("build_plate_id"))
    target = select_metadata_target(
        slicer=spec["slicer"], printer_id=spec["printer_id"], nozzle_size=spec["nozzle_size"],
        device_profile_id=spec.get("device_profile_id"), build_plate_id=spec.get("build_plate_id"))
    return replace(target, **spec["replace"]) if "replace" in spec else target


def slots_of(name: str, target: dict[str, Any] | None = None) -> list[dict[str, Any]]:
    """The slots that callers read from a source before merging it."""
    return [asdict(MaterialSlot(**slot)) for slot in read_source_metadata(source_path(name), target=make_target(target))["slots"]]


def slot(index: int, name: str = "Black", colour: str = "#101010", material: str = "GFL00",
         source: int | None = None) -> dict[str, Any]:
    return {"slot_id": index, "slot_name": name, "preview_color": colour, "material_id": material,
            "source_slot_index": source}


def record(case: dict[str, Any], call: Any, keep: bool) -> None:
    output = WORK / case["output"]
    output.unlink(missing_ok=True)
    with fixed_uuids() as uuids:
        try:
            case["result"] = call(output)
        except Exception as error:  # the type and text are part of the reference
            case["error"] = {"type": type(error).__name__, "message": str(error)}
            for key in ERROR_FIELDS:
                if hasattr(error, key):
                    case["error"][key] = getattr(error, key)
            if isinstance(error, PuzzleLayoutError):
                case["error"].update(reason=error.reason, measurements=error.measurements)
            key = (type(error).__name__, str(error)[:150])
            errors_seen[key] = errors_seen.get(key, 0) + 1
        case["uuid_count"] = uuids.count
    if "error" not in case and case["kind"] != "info":
        payload = output.read_bytes()
        case["expected"] = describe(payload)
        case["warnings"] = read_wipe_tower_placement_warnings(output)
        if keep:
            (RAW / f"{case['name'].replace('/', '_')}.3mf").write_bytes(payload)
    output.unlink(missing_ok=True)
    cases.append(case)


def item(source: str, slots: list[dict[str, Any]] | None = None, x: float = 0.0, y: float = 0.0,
         name: str | None = None) -> dict[str, Any]:
    return {"source": source, "slots": slots_of(source) if slots is None else slots,
            "tx_mm": x, "ty_mm": y, "name": f"{source}.png" if name is None else name}


def make_items(specs: list[dict[str, Any]]) -> list[MergedItem]:
    return [MergedItem(
        source_filename=spec["name"], source_3mf_path=source_path(spec["source"]),
        slots=tuple(MaterialSlot(**value) if isinstance(value, dict) and "slot_id" in value else value
                    for value in spec["slots"]),
        tx_mm=spec["tx_mm"], ty_mm=spec["ty_mm"],
    ) for spec in specs]


def write(name: str, items: list[dict[str, Any]], target: dict[str, Any] | None = None, *,
          output: str = "merged.3mf", keep: bool = False, **options: Any) -> None:
    case = {"kind": "write", "name": name, "items": items, "target": target, "output": output, "options": options}
    record(case, lambda path: MergedSlicer3MFWriter().write(
        make_items(items), path, plate_width_mm=200.0, plate_depth_mm=200.0,
        metadata_target=make_target(target), **options), keep)


def write_puzzle(name: str, items: list[dict[str, Any]], transforms: list[list[float]], target: dict[str, Any],
                 *, overview: str | None = None, keep: bool = False, **options: Any) -> None:
    for key in ("device_profile_id", "build_plate_id"):
        options.setdefault(key, target.get(key))
    options.setdefault("printer_id", target.get("printer_id"))
    options.setdefault("nozzle_size", target.get("nozzle_size"))
    options.setdefault("enable_wipe_tower_auto_placement", True)
    case = {"kind": "write_puzzle", "name": name, "items": items, "transforms": transforms, "target": target,
            "output": "puzzle.3mf", "overview": overview, "options": options}
    record(case, lambda path: MergedSlicer3MFWriter().write_puzzle(
        make_items(items), path, build_transforms=transforms, metadata_target=make_target(target),
        overview_png_bytes=base64.b64decode(overview) if overview is not None else None, **options), keep)


def assemble(name: str, pieces: list[list[Any]], target: dict[str, Any], *,
             piece_slots: list[list[dict[str, Any]]] | None = None, colors: list[list[Any]] | None = None,
             overview: str | None = None, keep: bool = False, **options: Any) -> None:
    """``pieces``: [label, source, x, y]; ``colors``: [key, value] pairs of preview_colors."""
    if piece_slots is None:
        piece_slots = [slots_of(piece[1], target) for piece in pieces]
    options.setdefault("slot_names", None)
    options.setdefault("slot_index_by_name", None)
    for key in ("device_profile_id", "build_plate_id"):
        options.setdefault(key, target.get(key))
    options.setdefault("printer_id", target.get("printer_id"))
    options.setdefault("nozzle_size", target.get("nozzle_size"))
    case = {"kind": "assemble", "name": name, "pieces": pieces, "piece_slots": piece_slots, "colors": colors,
            "target": target, "output": "combined.3mf", "overview": overview, "options": options}

    def call(path: Path) -> None:
        returned = assemble_puzzle_3mf(
            piece_sources=[PuzzlePiece3MFSource(label, str(source_path(source)), x, y) for label, source, x, y in pieces],
            piece_slots=[tuple(MaterialSlot(**value) for value in slots) for slots in piece_slots],
            output_path=str(path), preview_colors=None if colors is None else {key: value for key, value in colors},
            overview_png_bytes=base64.b64decode(overview) if overview is not None else None,
            metadata_target=make_target(target), **options)
        assert returned == str(path)

    record(case, call, keep)


def info(name: str, source: str, target: dict[str, Any] | None = None, *, names: bool = False) -> None:
    case = {"kind": "info", "name": name, "source": source, "target": target, "names": names, "output": "unused"}
    record(case, lambda _path: read_merge_source_info(
        source_path(source), metadata_target=make_target(target), use_base_material_names=names), False)


def png(width: int, height: int, color: tuple[int, int, int] = (230, 180, 90)) -> str:
    image = Image.new("RGB", (width, height), color)
    image.putpixel((1, 1), (1, 2, 3))
    buffer = io.BytesIO()
    image.save(buffer, format="PNG")
    return base64.b64encode(buffer.getvalue()).decode()


def shift(x: float, y: float, z: float = 0.0) -> list[float]:
    return [1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, x, y, z]


TWO = [
    {"name": "白色 White", "boxes": [[-20.1, -15.25, 0.0, 20.3, 15.75, 1.2]]},
    {"name": "Cyan & <Blue>", "boxes": [[-20.1, -15.25, 1.2, 0.1, 15.75, 1.6]]},
]
ONE = [{"name": "Black", "boxes": [[3.3, 4.7, 0.0, 13.4, 12.8, 2.0]]}]
PALETTE = ["Color", "Unused", "Backing"]
PALETTE_COLORS = [["Color", [255, 0, 0]], ["Unused", [0, 0, 0]], ["Backing", [255, 255, 255]]]

# ------------------------------------------------ every slicer, with its first two devices
registry = load_machine_registry(resolve_machine_registry_root() / "registry.json")
overview = png(32, 32)
SLICERS = ("BambuStudio", "OrcaSlicer", "QIDIStudio", "ElegooSlicer", "AnycubicSlicerNext", "FlashStudio",
           "SnapmakerOrca", "PrusaSlicer")
first_source: dict[str, str] = {}
targets: dict[str, dict[str, Any]] = {}
for slicer in SLICERS:
    devices = [d for d in registry.devices_by_id.values() if d.slicer_id == slicer and d.supported]
    devices.sort(key=lambda d: d.nozzle_size != "0.4")
    printers: list[str] = []
    for device in devices:
        printer = _registry_printer_slug(device.display_name)
        if printer in printers or len(printers) == 2:
            continue
        printers.append(printer)
        target = {"slicer": slicer, "printer_id": printer, "nozzle_size": device.nozzle_size,
                  "device_profile_id": device.device_profile_id}
        label = f"{slicer}-{len(printers)}"
        types = {entry["name"]: "PLA" for entry in [*TWO, *ONE]}
        one = base(f"{label}-one", ONE, material_types=types, **target)
        pair = [one, one]
        try:
            pair = [base(f"{label}-two", TWO, material_types=types, **target), one]
        except Exception as error:
            print("no two-material source for", label, type(error).__name__)
        if slicer not in targets:
            targets[slicer], first_source[slicer] = target, pair[0]
        keep = len(printers) == 1
        hardware = {key: target[key] for key in ("printer_id", "nozzle_size", "device_profile_id")}
        write(f"{label} single", [item(pair[0], x=30.5, y=40.25)], target, keep=keep, **hardware)
        write(f"{label} inferred", [item(one, x=10.0, y=20.0), item(one, x=40.0, y=20.0)], keep=keep)
        write(f"{label} printer only", [item(one, x=10.0, y=20.0)], printer_id=printer, nozzle_size=device.nozzle_size)
        write(f"{label} different", [item(pair[0], x=10.0, y=10.0), item(pair[1], x=60.1, y=10.0)], target, keep=keep, **hardware)
        write(f"{label} fixed", [item(pair[0], x=10.0, y=10.0), item(pair[0], x=60.1, y=60.7)], target,
              enable_wipe_tower_auto_placement=False, **hardware)
        for plate in device.build_plates[:2]:
            write(f"{label} other plate {plate.id}", [item(one, x=10.0, y=10.0)], {**target, "build_plate_id": plate.id},
                  build_plate_id=plate.id, **hardware)
            if len(printers) == 2:
                continue
            try:
                plated = base(f"{label}-{plate.id}", ONE, material_types=types, build_plate_id=plate.id, **target)
            except NativeMaterialSelectionError:
                continue  # this plate does not support PLA
            write(f"{label} plate {plate.id}", [item(plated, x=10.0, y=10.0)], {**target, "build_plate_id": plate.id},
                  build_plate_id=plate.id, **hardware)
            write(f"{label} inferred plate {plate.id}", [item(plated, x=10.0, y=10.0)],
                  build_plate_id=plate.id, **hardware)
            assemble(f"{label} puzzle plate {plate.id}", [["A1", plated, 10.0, 10.0]], {**target, "build_plate_id": plate.id},
                     slot_names=["Black"], colors=[["Black", [0, 0, 0]]], overview=overview)
        info(f"{label} info", pair[0], target)
        info(f"{label} info names", pair[0], target, names=True)
        info(f"{label} info inferred", one)
        names = [value["slot_name"] for value in slots_of(pair[0], target)]
        assemble(f"{label} puzzle", [["A1", pair[0], 10.25, 20.5], ["A2", pair[0], 60.1, 20.5]], target, keep=keep,
                 slot_names=names, colors=[[name, [10 * i, 20, 30]] for i, name in enumerate(names)], overview=overview,
                 material_types={name: "PLA" for name in names})
        assemble(f"{label} puzzle sparse", [["A1", pair[0], 10.25, 20.5], ["中文 2", pair[1], 60.1, 20.5]], target,
                 slot_names=[*names, *[n for n in ("Black",) if n not in names], "Extra 材料"], colors=[[0, [1, 2, 3]], ["1", [4, 5, 6]], [7, [1, 1, 1]]])
        assemble(f"{label} puzzle source palette", [["A1", pair[0], 0.0, 0.0]], target,
                 enable_wipe_tower_auto_placement=False)
        meshes = [entry["name"] for entry in (TWO if pair[0] != one else ONE)]
        assemble(f"{label} puzzle mesh names", [["A1", pair[0], 10.25, 20.5], ["A2", pair[0], 60.1, 20.5]], target,
                 piece_slots=[[slot(i, n, "#102030", f"m{i}") for i, n in enumerate(meshes)]] * 2,
                 slot_names=meshes, colors=[[n, [10 * i, 20, 30]] for i, n in enumerate(meshes)], overview=overview)
        write_puzzle(f"{label} write_puzzle", [item(pair[0]), item(pair[0])], [shift(5, 6), shift(55, 6, 1.5)], target,
                     overview=overview)

BAMBU, ORCA, PRUSA = targets["BambuStudio"], targets["OrcaSlicer"], targets["PrusaSlicer"]
X1C = {"slicer": "BambuStudio", "printer_id": "bambu-x1c", "nozzle_size": "0.4"}
X1C_HARDWARE = {"printer_id": "bambu-x1c", "nozzle_size": "0.4"}
two = base("x1c-two", TWO, **X1C)
one = base("x1c-one", ONE, **X1C, enable_base_layer_height_modifier=False)
# Objects on one plate need the same layer heights, so `one` is merged with `two` in this form.
matched = edit("x1c-one-matched", one, contents={RANGES: members[two][RANGES]})
core = first_source["PrusaSlicer"]
CORE_HARDWARE = {key: PRUSA[key] for key in ("printer_id", "nozzle_size", "device_profile_id")}

# ------------------------------------------------ arguments, slots and palettes
write("arguments empty", [])
write("slots empty", [item(one), item(one, [])])
write("slots duplicate", [item(one, [slot(1), slot(1, "Red")])], X1C)
write("slots not a slot", [item(one, ["Black"])], X1C)
write("slots dict", [item(one, [{"name": "Black"}])], X1C)
write("source missing", [item(one), item("does-not-exist", [slot(0)])], X1C)
for name in ("合并 & <1>.3mf", "a.b.c.3MF"):
    write(f"output {name}", [item(two)], X1C, output=name, **X1C_HARDWARE)
for label, name in [("empty", ""), ("chinese", "小猫 & <图>.png"), ("quotes", "a\"b'c\n.png")]:
    write(f"file name {label}", [item(two, name=name), item(matched, x=50.0, name=name)], X1C, **X1C_HARDWARE)
black, red = slot(0), slot(0, "Red", "#FF0000", "GFA00")
write("materials same", [item(one, [black]), item(one, [black], 30.0)], X1C, **X1C_HARDWARE, keep=True)
write("materials same slot, other material", [item(one, [black]), item(one, [red], 30.0)], X1C, **X1C_HARDWARE, keep=True)
write("materials same name, other id", [item(one, [black]), item(one, [slot(0, material="GFX")], 30.0)], X1C, **X1C_HARDWARE)
write("materials same id, other name", [item(one, [black]), item(one, [slot(0, "Dark")], 30.0)], X1C, **X1C_HARDWARE)
write("materials same id, other colour", [item(one, [black]), item(one, [slot(0, colour="#202020")], 30.0)], X1C, **X1C_HARDWARE)
write("materials empty id", [item(one, [slot(0, material="")]), item(one, [slot(1, "Red", material="")], 30.0)], X1C, **X1C_HARDWARE)
write("materials other slots", [item(one, [slot(3)]), item(one, [slot(1, "White", "#FFFFFF", "GFA01")], 30.0)], X1C, **X1C_HARDWARE)
write("materials bad colour", [item(one, [slot(0, colour="black")])], X1C, **X1C_HARDWARE)
write("materials negative slot", [item(one, [slot(-1)])], X1C, **X1C_HARDWARE)
pair_slots = slots_of(two)
write("slots reversed", [item(two, pair_slots[::-1]), item(two, pair_slots, 60.0)], X1C, **X1C_HARDWARE)
write("slots subset", [item(two, pair_slots[:1])], X1C, **X1C_HARDWARE)
write("slots subset second", [item(two, pair_slots[1:]), item(matched, x=80.0)], X1C, **X1C_HARDWARE)
swapped = [{**pair_slots[0], "source_slot_index": 1}, {**pair_slots[1], "source_slot_index": 0}]
write("source_slot_index swapped", [item(two, swapped), item(two, pair_slots, 60.0)], X1C, **X1C_HARDWARE, keep=True)
write("source_slot_index moved", [item(two, [slot(4, "C", "#00FF00", "c", 1), slot(2, "D", "#0000FF", "d", 0)])], X1C, **X1C_HARDWARE)
write("source_slot_index missing", [item(two, [slot(0, "C", "#00FF00", "c", 9)])], X1C, **X1C_HARDWARE)
write("source_slot_index repeated", [item(two, [slot(0, "C", "#00FF00", "c", 0), slot(1, "D", "#0000FF", "d", 0)])], X1C, **X1C_HARDWARE)
many = base("x1c-many", [{"name": f"Slot {i}", "boxes": [[i * 5.0, 0, 0, i * 5.0 + 4.1, 7, 1]]} for i in range(6)], **X1C)
write("materials many", [item(many), item(two, x=40.0), item(one, x=90.0)], X1C, **X1C_HARDWARE)
write("items many", [item([matched, two][i % 2], x=i % 4 * 45.0, y=i // 4 * 35.0) for i in range(12)], X1C, **X1C_HARDWARE)
for number in range(24):
    chosen = []
    for index in range(random.randint(1, 5)):
        source = random.choice([matched, matched, two])
        count = 1 if source == matched else random.randint(1, 2)
        ids = random.sample(range(5), count)
        chosen.append(item(source, [slot(value, f"材料 {value}", f"#{value:02X}10FF", f"id-{value}") for value in ids],
                           round(random.uniform(-20, 200), 3), round(random.uniform(-20, 200), 3), f"图 {index}.png"))
    write(f"random {number}", chosen, X1C, **X1C_HARDWARE, enable_wipe_tower_auto_placement=number % 3 != 0)

# ------------------------------------------------ targets and devices
write("target other slicer", [item(one)], ORCA, **{key: ORCA[key] for key in ("printer_id", "nozzle_size", "device_profile_id")})
write("target other printer", [item(one)], {**X1C, "printer_id": "bambu-a1-mini"}, printer_id="bambu-a1-mini", nozzle_size="0.4")
write("target prusa for bambu", [item(one)], PRUSA, **CORE_HARDWARE)
write("target bambu for prusa", [item(core)], X1C, **X1C_HARDWARE)
write("target without printer", [item(one)], X1C)
write("target old version", [item(one)], {**X1C, "replace": {"application_version": "01.00.00.00"}}, **X1C_HARDWARE)
write("mixed printers", [item(one), item("BambuStudio-2-one", x=40.0)])
write("mixed slicers", [item(one), item("OrcaSlicer-1-one", x=40.0)])
write("mixed slicers with target", [item(one), item("OrcaSlicer-1-one", x=40.0)], X1C, **X1C_HARDWARE)
for nozzle in ("0.2", "0.6", "9"):
    write(f"nozzle {nozzle}", [item(one)], nozzle_size=nozzle)
    write(f"nozzle {nozzle} target", [item(one)], X1C, printer_id="bambu-x1c", nozzle_size=nozzle)
write("printer unknown", [item(one)], printer_id="unknown-printer")
write("device unknown", [item(one)], X1C, **X1C_HARDWARE, device_profile_id="nope")
write("device blank", [item(one)], X1C, **X1C_HARDWARE, device_profile_id="  ", build_plate_id=" ")
write("plate without device", [item(one)], X1C, **X1C_HARDWARE, build_plate_id="smooth-pei-plate")
write("plate unknown", [item(one)], build_plate_id="nope", **X1C_HARDWARE)
write("template target", [item(one)], {"template": "BambuStudio", "build_plate_id": "cool-plate"}, **X1C_HARDWARE)
write("template target without plate", [item(one)], {"template": "BambuStudio"}, **X1C_HARDWARE)
for label, value in [("unknown", "Other printer"), ("empty", ""), ("null", None), ("list", ["Bambu Lab X1 Carbon 0.4 nozzle"])]:
    project = json.loads(members[one][PROJECT])
    project["printer_settings_id"] = value
    write(f"identity {label}", [item(edit(f"identity-{label}", one, contents={PROJECT: json.dumps(project)}))])
for label, value in [("0.2", ["0.2"]), ("empty", []), ("text", "0.4"), ("bad", ["x"])]:
    project = json.loads(members[one][PROJECT])
    project["nozzle_diameter"] = value
    name = edit(f"diameter-{label}", one, contents={PROJECT: json.dumps(project)})
    write(f"diameter {label}", [item(name, [black])])
    write(f"diameter {label} target", [item(name, [black])], X1C, printer_id="bambu-x1c")
x2d = {"slicer": "BambuStudio", "printer_id": "bambu-lab-x2d", "nozzle_size": "0.4",
       "device_profile_id": "BambuStudio:bbl:bambu-lab-x2d:0.4"}
spool = base("x2d-two", TWO, **x2d)
for material in ("白色 White", "Cyan & <Blue>", "none", ""):
    write(f"external spool {material}", [item(spool), item(spool, x=60.0)], x2d, printer_id="bambu-lab-x2d",
          nozzle_size="0.4", device_profile_id=x2d["device_profile_id"], external_spool_material=material)
write("external spool x1c", [item(two)], X1C, **X1C_HARDWARE, external_spool_material="白色 White")
write("external spool twice", [item(spool, [slot(0, "A", "#000000", "a", 0), slot(1, "A", "#FFFFFF", "b", 1)])], x2d,
      printer_id="bambu-lab-x2d", nozzle_size="0.4", device_profile_id=x2d["device_profile_id"], external_spool_material="A")
info("external spool names", spool, x2d, names=True)

# ------------------------------------------------ templates
template_root = WORK / "templates"
template_root.mkdir()
templates._root = lambda: template_root
for slicer in ("BambuStudio", "OrcaSlicer"):
    payload = (OUT / "sources" / f"{first_source[slicer]}.3mf").read_bytes()
    identifier = templates.import_template(payload, f"Template {slicer}", slicer_hint=slicer)["id"]
    options = dict(targets[slicer])
    name = base(f"template-{slicer}", ONE, custom_3mf_template_id=identifier, **options)
    write(f"template {slicer}", [item(name), item(name, x=50.0)], {"template": slicer},
          **{key: options[key] for key in ("printer_id", "nozzle_size")})
    write(f"template {slicer} inferred", [item(name), item(first_source[slicer], x=50.0)])
project = json.loads(members[one][PROJECT])
for label, extra in [
    ("hints", {"_lumina_template_source_slicer": "OrcaSlicer", "_lumina_template_source_version": "2.3.0", "_lumina_template_x": 1}),
    ("numbers", {"vendor_number": 1.0, "vendor_integer": 1, "vendor_big": 12345678901234567890, "vendor_list": [1.0, 2, -0.0, 1e20]}),
    ("layer", {"layer_height": "0.2", "initial_layer_print_height": "0.1", "min_layer_height": ["0.07"]}),
    ("no area", {"printable_area": []}),
    ("small area", {"printable_area": ["0x0", "40x0", "40x40", "0x40"]}),
    ("no tower", {"enable_prime_tower": "0"}),
]:
    name = edit(f"project-{label}", one, contents={PROJECT: json.dumps({**project, **extra}, ensure_ascii=False)})
    write(f"project {label}", [item(name, [black], 60.0, 65.0), item(name, [black], 90.0, 65.0)], X1C, **X1C_HARDWARE)
    write(f"project {label} second", [item(one, [black]), item(name, [black], 30.0)], X1C, **X1C_HARDWARE)
    write_puzzle(f"project {label} puzzle", [item(name, [black]), item(name, [black])], [shift(5, 6), shift(40, 6)], X1C)

# ------------------------------------------------ layout
wide = base("a1mini-wide", [{"name": "Black", "boxes": [[0, 0, 0, 50, 60, 2]]}], printer_id="bambu-a1-mini", slicer="BambuStudio")
full = base("a1mini-full", [{"name": "Black", "boxes": [[0, 0, 0, 179, 179, 2]]}], printer_id="bambu-a1-mini",
            slicer="BambuStudio", enable_wipe_tower_auto_placement=False)
tall = base("x1c-tall", [{"name": "Black", "boxes": [[0, 0, 0, 40, 40, 150]]}], **X1C)
for automatic in (True, False):
    write(f"tower group {automatic}", [item(wide, [slot(0)], 10.0, 10.0), item(wide, [slot(1, "White", "#FFFFFF", "GFA00")], 120.0, 10.0)],
          enable_wipe_tower_auto_placement=automatic)
    write(f"tower no fit {automatic}", [item(full, [slot(0)], 0.5, 0.5)], enable_wipe_tower_auto_placement=automatic)
write("tower no fit puzzle", [item(full, [slot(0)], 0.5, 0.5)], {**X1C, "printer_id": "bambu-a1-mini"}, printer_id="bambu-a1-mini")
A1 = {"slicer": "BambuStudio", "printer_id": "bambu-a1-mini", "nozzle_size": "0.4"}
write_puzzle("tower puzzle no fit", [item(full)], [shift(0.5, 0.5)], A1, overview=overview)
write_puzzle("tower puzzle group", [item(wide), item(wide)], [shift(10, 10), shift(120, 10)], A1)
write_puzzle("tower puzzle off", [item(wide), item(wide)], [shift(10, 10), shift(120, 10)], A1, enable_wipe_tower_auto_placement=False)
write("tower tall", [item(tall), item(tall, x=60.0)], X1C, **X1C_HARDWARE)
write("tower outside", [item(one, x=-500.0, y=1000.0)], X1C, **X1C_HARDWARE)
write("tower far apart", [item(one), item(one, x=250.0, y=250.0)], X1C, **X1C_HARDWARE)

# ------------------------------------------------ layer ranges
thick = base("h2d-thick", [{"name": "Black", "boxes": [[0, 0, 0, 10, 8, 10.4]]}], printer_id="bambu-h2d", slicer="BambuStudio",
             face_orientation="down", backing_infill_density_percent=20, base_height_mm=10.0, color_height_mm=0.4)
write("ranges three", [item(thick), item(thick, x=50.0, y=20.0)], enable_wipe_tower_auto_placement=False, keep=True)
write("ranges one source", [item(thick), item(one, [black], 50.0, 20.0)], printer_id="bambu-h2d", nozzle_size="0.4")
HEAD = '<?xml version="1.0" encoding="UTF-8"?>\n'
range_texts = {
    "several": HEAD + '<objects><object id="1"><range min_z="0" max_z="1"><option opt_key="layer_height">0.04</option></range>'
                      '<range min_z="1" max_z="2"><option opt_key="layer_height"> 0.1 </option><option opt_key="x"/></range></object></objects>',
    "objects": HEAD + '<objects><object id="1"><range min_z="0" max_z="1"><option opt_key="layer_height">0.2</option></range></object>'
                      '<object id="2"><range min_z="0" max_z="1"><option opt_key="layer_height">0.05</option></range></object></objects>',
    "empty": HEAD + '<objects/>',
    "empty height": HEAD + '<objects><object id="1"><range min_z="0" max_z="1"><option opt_key="layer_height"></option></range></object></objects>',
    "bad height": HEAD + '<objects><object id="1"><range min_z="0" max_z="1"><option opt_key="layer_height">x</option></range></object></objects>',
    "bad xml": HEAD + "<objects>\n <object></objects>",
    "not xml": "",
}
COAT = [{**slot(0), "slot_name": "Coating"}]
for label, text in range_texts.items():
    name = edit(f"ranges-{label}", one, contents={RANGES: text})
    write(f"ranges {label}", [item(name, [black]), item(name, [black], 40.0)], X1C, **X1C_HARDWARE)
    write(f"ranges {label} coating", [item(name, COAT)], X1C, **X1C_HARDWARE)
    write_puzzle(f"ranges {label} puzzle coating", [item(name, COAT), item(name, COAT)], [shift(5, 6), shift(40, 6)], X1C)
name = edit("ranges-utf8", one, contents={RANGES: b"<objects>\xff</objects>"})
write("ranges invalid utf-8", [item(name, [black])], X1C, **X1C_HARDWARE)
film = base("x1c-film", [
    {"name": "body", "boxes": [[0, 0, 0, 30, 30, 1.2]]}, {"name": "Coating", "boxes": [[0, 0, -0.08, 30, 30, 0.0]]},
], **{**X1C, "face_orientation": "down"}, coating_height_mm=0.08)
write("coating", [item(film), item(film, x=50.0)], X1C, **X1C_HARDWARE)
write_puzzle("coating puzzle", [item(film), item(two)], [shift(5, 6), shift(60, 30)], X1C, overview=overview)
for names in (["body"], ["body", "Coating"], ["Coating", "body"], ["body", "Other"], None):
    assemble(f"coating assemble {names}", [["A1", film, 5.0, 6.0], ["A2", film, 60.0, 6.0]], X1C, slot_names=names,
             colors=[["body", [9, 8, 7]]], slot_index_by_name=None if names is None else {"body": 0, "Other": 1})

# ------------------------------------------------ source geometry and structure
def transformed(name: str, *values: str | None, origin: str = two) -> str:
    pairs = []
    for index, value in zip((2, 3), values):
        if value is not None:
            pairs.append((f'objectid="{index}"', f'objectid="{index}" transform="{value}"'))
    return edit(name, origin, {MODEL: pairs})


def text(values: list[float]) -> str:
    return " ".join(repr(value) for value in values)


def rotation(degrees: float, axis: int, scale: float = 1.0, offset: tuple[float, float, float] = (0.0, 0.0, 0.0)) -> list[float]:
    c, s = math.cos(math.radians(degrees)) * scale, math.sin(math.radians(degrees)) * scale
    a, b = [(1, 2), (2, 0), (0, 1)][axis]
    matrix = [[0.0] * 3 for _ in range(3)]
    matrix[axis][axis] = scale
    matrix[a][a], matrix[b][b], matrix[a][b], matrix[b][a] = c, c, s, -s
    return [value for row in matrix for value in row] + list(offset)


transforms = {
    "move": [text(shift(10.125, -3.3, 0.7))],
    "move both": [text(shift(10.1, 0, 0)), text(shift(0, 20.2, -5.5))],
    "rotate z": [text(rotation(30, 2))],
    "rotate all": [text(rotation(33.3, 0, 1.1, (1.1, 2.2, 3.3))), text(rotation(-77.7, 1, 0.7, (0.1, -0.2, 0.3)))],
    "mirror": ["-1 0 0 0 1 0 0 0 1 0 0 0"],
    "spaces": [" \t1  0 0\n0 1 0 0 0 1 5 6 7 "],
    "blank": ["  "],
    "empty": [""],
    "unicode": ["１ 0 0 0 1 0 0 0 1 1_0 +.5e1 -0"],
    "eleven": ["1 0 0 0 1 0 0 0 1 0 0"],
    "text": ["1 0 0 0 1 0 0 0 1 0 0 x"],
    "infinite": ["1 0 0 0 1 0 0 0 1 0 0 inf"],
    "nan": ["1 0 0 0 1 0 0 0 nan 0 0 0"],
    "flat": ["0 0 0 0 1 0 0 0 1 0 0 0", "0 0 0 0 1 0 0 0 1 0 0 0"],
    "huge": ["1e308 0 0 0 1 0 0 0 1 0 0 0"],
    "overflow": ["1e300 1e300 0 -1e300 1e300 0 0 0 1 0 0 0"],
    "float32": ["1e39 0 0 0 1 0 0 0 1 0 0 0"],
}
for label, values in transforms.items():
    name = transformed(f"component-{label}", *values)
    write(f"component {label}", [item(name, pair_slots, 12.5, 13.5), item(matched, x=100.0)], X1C, **X1C_HARDWARE, keep=label == "rotate all")
    info(f"component {label} info", name)
    if label in ("move both", "rotate all", "mirror"):
        write_puzzle(f"component {label} puzzle", [item(name, pair_slots), item(two)],
                     [shift(50, 60, 0.4), [0, 1, 0, -1, 0, 0, 0, 0, 1, 80, 120, 0]], X1C, overview=overview)
core_text = members[core][MODEL].decode()
for label, value in [("move", text(shift(4.4, 5.5, 6.6))), ("rotate", text(rotation(12.5, 2, 1.0, (1, 2, 3))))]:
    name = edit(f"core-{label}", core, {MODEL: [('<component objectid="2"', f'<component objectid="2" transform="{value}"')]})
    write(f"core component {label}", [item(name, x=10.0), item(core, x=70.0)], PRUSA, **CORE_HARDWARE)

BUILD = 'transform="1 0 0 0 1 0 0 0 1 '
builds = {
    "lifted": (BUILD, 'x="', ), "rotated": ('transform="1 0 0 0 1', 'transform="0 1 0 -1 0'),
    "nearly": ('transform="1 0 0 0 1 0 0 0 1', 'transform="1.0000000005 0 1e-9 0 1 0 0 0 1'),
    "nearly not": ('transform="1 0 0 0 1 0 0 0 1', 'transform="1.000000002 0 0 0 1 0 0 0 1'),
    "scaled": ('transform="1 0 0 0 1', 'transform="2 0 0 0 2'), "none": (' transform="', ' ignored="'),
    "bad": ('transform="1 0', 'transform="1 x'), "short": ('transform="1 0 0', 'transform="1 0'),
    "no objectid": ('<item objectid="4"', '<item'), "wrong objectid": ('<item objectid="4"', '<item objectid="9"'),
    "text objectid": ('<item objectid="4"', '<item objectid="four"'), "no uuid": (' p:UUID="00000000-0000-5234-8000-000000000007"', ""),
    "no assembly uuid": (' p:UUID="00000000-0000-5234-8000-000000000006"', ""),
    "no component uuid": (' p:UUID="00000000-0000-5234-8000-000000000002"', ""),
    "empty component uuid": ('p:UUID="00000000-0000-5234-8000-000000000004"', 'p:UUID=""'),
    "bad uuid": ('p:UUID="00000000-0000-5234-8000-000000000004"', 'p:UUID="not a uuid"'),
    "no build": ("<build", "<other"), "no component id": ('objectid="2" ', ""), "empty component id": ('objectid="2" ', 'objectid="" '),
    "unknown component": ('objectid="2"', 'objectid="77"'), "text component": ('objectid="2"', 'objectid="x"'),
    "other path": ('p:path="/3D/Objects/object_1.model" objectid="3"', 'p:path="/3D/Objects/b.model" objectid="3"'),
    "no path": ('p:path="/3D/Objects/object_1.model" objectid="3"', 'objectid="3"'),
    "components renamed": ("<components>", "<parts>"), "resources renamed": ("<resources>", "<things>"),
    "other namespace": ("core/2015/02", "core/2099/01"), "application": ("BambuStudio-02.09.02.62", "PrusaSlicer-2.9"),
    "no application": ('<metadata name="Application">', '<metadata name="Other">'),
    "entity": ("<model ", '<!DOCTYPE model [<!ENTITY id "4"><!ATTLIST component transform CDATA "1 0 0 0 1 0 0 0 1 3 0 0">]><model '),
}
CLOSE = {"no build": ("</build>", "</other>"), "components renamed": ("</components>", "</parts>"),
         "resources renamed": ("</resources>", "</things>"), "entity": ('<item objectid="4"', '<item objectid="&id;"')}
for label, pair in builds.items():
    if label == "lifted":
        for z in ("5.25", "-5.25"):
            tail = members[two][MODEL].decode().split(BUILD, 1)[1].split('"', 1)[0]
            name = edit(f"build-z{z}", two, {MODEL: [(BUILD + tail, BUILD + f"1 2 {z}")]})
            write(f"build z {z}", [item(name), item(matched, x=60.0)], X1C, **X1C_HARDWARE)
            write_puzzle(f"build z {z} puzzle", [item(name), item(matched)], [shift(1, 2), shift(60, 0, 0.5)], X1C)
        continue
    pairs = [pair] + ([CLOSE[label]] if label in CLOSE else [])
    name = edit(f"build-{label}", two, {MODEL: pairs})
    write(f"build {label}", [item(matched, x=60.0), item(name, pair_slots)], X1C, **X1C_HARDWARE)
    info(f"build {label} info", name)
two_model = members[two][MODEL].decode()
component = two_model[two_model.index("<component p:path"):two_model.index("/>", two_model.index("<component p:path")) + 2]
for label, pairs in {
    "second item": [("</build>", '<item objectid="4"/></build>')], "no item": [("<item ", "<thing ")],
    "repeated component": [(component, component + component.replace("002", "099").replace("/>", f' transform="{text(shift(50, 0, 0))}"/>'))],
    "one component": [(component, "")], "foreign component": [("<components>", '<components><component xmlns="urn:x" objectid="5"/>')],
    "xml error": [("</components>", "</component>")], "unclosed": [("</model>", "")], "junk": [("</model>", "</model>x")],
    "doctype": [("<model ", '<!DOCTYPE model SYSTEM "http://127.0.0.1:9/x.dtd"><model ')],
    "external entity": [("<model ", '<!DOCTYPE model [<!ENTITY e SYSTEM "file:///etc/hosts">]><model '), ("</model>", "&e;</model>")],
    "encoding": [('encoding="UTF-8"', 'encoding="nope"')], "latin1": [('encoding="UTF-8"', 'encoding="gbk"')],
    "comment": [("<build", "<!-- <build> --><?x y?><build")],
}.items():
    name = edit(f"model-{label}", two, {MODEL: pairs})
    write(f"model {label}", [item(name, pair_slots)], X1C, **X1C_HARDWARE)
    info(f"model {label} info", name)
name = edit("model-no components", two, {MODEL: [(two_model[two_model.index("<components>"):two_model.index("</components>") + 13], "")]})
write("model no components", [item(name, pair_slots)], X1C, **X1C_HARDWARE)
for codec, bom in (("utf-16-le", b"\xff\xfe"), ("utf-16-be", b"\xfe\xff")):
    contents = {member: bom + members[two][member].decode().replace("UTF-8", "UTF-16").encode(codec) for member in (MODEL, PART)}
    write(f"model {codec}", [item(edit(f"model-{codec}", two, contents=contents), pair_slots)], X1C, **X1C_HARDWARE)
write("model bom", [item(edit("model-bom", two, contents={member: b"\xef\xbb\xbf" + members[two][member] for member in (MODEL, PART)}),
                         pair_slots)], X1C, **X1C_HARDWARE)

VERTEX = '<vertex x="-20.1000004" y="-15.25" z="0"/>'
TRIANGLE = '<triangle v1="0" v2="2" v3="1"/>'
OBJECT = '<object id="2" name="白色 White" type="model" pid="1" pindex="0" p:UUID="00000000-0000-5234-8000-000000000001">'
assert VERTEX in members[two][PART].decode() and TRIANGLE in members[two][PART].decode()
assert OBJECT in members[two][PART].decode()
CYAN = '<base name="Cyan &amp; &lt;Blue&gt;" displaycolor="#B41E0A"/>'
assert CYAN in members[two][PART].decode()


def obj(old: str, new: str) -> tuple[str, str]:
    return (OBJECT, OBJECT.replace(old, new))


parts: dict[str, list[tuple[str, str]]] = {
    "vertex spaces": [(VERTEX, '<vertex x=" -20.5 " y="-1_5.25" z="&#48;"/>')], "vertex exponent": [(VERTEX, '<vertex z="-1.5e-3" y="-152.5E-1" x="-.201e+2" q="1"/>')],
    "vertex precise": [(VERTEX, '<vertex x="-20.100000381469726562500001" y="-15.2500000000000000001" z="1e-60"/>')],
    "vertex unicode": [(VERTEX, '<vertex x="-２１" y="-16" z="٣"/>')], "vertex no z": [(VERTEX, '<vertex x="-30" y="-15.25"/>')],
    "vertex no x": [(VERTEX, '<vertex y="-99" z="0"/>')], "vertex empty": [(VERTEX, '<vertex/>')], "vertex text": [(VERTEX, '<vertex x="abc" y="0" z="0"/>')],
    "vertex text without y": [(VERTEX, '<vertex x="abc" z="0"/>')], "vertex blank": [(VERTEX, '<vertex x="" y="0" z="0"/>')],
    "vertex nan": [(VERTEX, '<vertex x="nan" y="0" z="0"/>')], "vertex inf": [(VERTEX, '<vertex x="0" y="-Infinity" z="0"/>')],
    "vertex 1e400": [(VERTEX, '<vertex x="0" y="0" z="1e400"/>')], "vertex 1e200": [(VERTEX, '<vertex x="1e200" y="0" z="0"/>')],
    "vertex hidden nan": [(VERTEX, '<vertex x="nan" z="0"/>')], "vertex foreign": [(VERTEX, VERTEX + '<v:vertex xmlns:v="urn:v" x="7" y="8" z="9"/>')],
    "vertex foreign text": [(VERTEX, VERTEX + '<other x="7" y="q" z="9"/>')], "vertex children": [(VERTEX, '<vertex x="-21" y="-16" z="0">a<b x="1"/>c</vertex>')],
    "vertex duplicate": [(VERTEX, '<vertex x="1" x="2" y="0" z="0"/>')], "vertex outside": [("<vertices>", '<vertex x="-77" y="5" z="1"/><vertices>')],
    "triangle text": [(TRIANGLE, '<triangle v1="0" v2="two" v3="1"/>')], "triangle float": [(TRIANGLE, '<triangle v1="0" v2="2.0" v3="1"/>')],
    "triangle negative": [(TRIANGLE, '<triangle v1="0" v2="-2" v3="1"/>')], "triangle large": [(TRIANGLE, '<triangle v1="0" v2="4294967296" v3="1"/>')],
    "triangle huge": [(TRIANGLE, '<triangle v1="0" v2="99999999999999999999" v3="1"/>')], "triangle range": [(TRIANGLE, '<triangle v1="0" v2="4294967295" v3="1"/>')],
    "triangle spaces": [(TRIANGLE, '<triangle v1=" 0" v2="+2" v3="0_1"/>')], "triangle missing": [(TRIANGLE, '<triangle v2="2" v3="1"/>')],
    "triangle same": [(TRIANGLE, '<triangle v1="2" v2="2" v3="1"/>')], "triangle foreign": [(TRIANGLE, '<t:triangle xmlns:t="urn:t" v1="0" v2="2" v3="1" pid="1"/>' + TRIANGLE)],
    "both bad": [(VERTEX, '<vertex x="1e200" z="0"/>'), (TRIANGLE, '<triangle v1="q"/>')],
    "vertex and triangle bad": [(VERTEX, '<vertex x="w" z="0"/>'), (TRIANGLE, '<triangle v1="q"/>')],
    "property p1": [(TRIANGLE, '<triangle v1="0" v2="2" v3="1" p1="1"/>')], "property pid": [(TRIANGLE, '<triangle v1="0" v2="2" v3="1" pid="1"/>')],
    "property all": [(TRIANGLE, '<triangle v1="0" v2="2" v3="1" pid="1" p1="1" p2="0" p3=" 1 "/>')],
    "property same": [(TRIANGLE, '<triangle v1="0" v2="2" v3="1" p1="1" p2="1" p3="1"/>')],
    "property same pid": [(TRIANGLE, '<triangle v1="0" v2="2" v3="1" pid="1" p1=" 1" p2="+1" p3="0_1"/>')],
    "property last": [("</triangles>", '<triangle v1="0" v2="1" v3="4" pid="1" p1="1" p2="1" p3="1"/></triangles>')],
    "property zero": [(TRIANGLE, '<triangle v1="0" v2="2" v3="1" pid="1" p1="0" p2="0" p3="0"/>')],
    "property empty": [(TRIANGLE, '<triangle v1="0" v2="2" v3="1" pid="" p1="" p2="1"/>')], "property unknown pid": [(TRIANGLE, '<triangle v1="0" v2="2" v3="1" pid="9"/>')],
    "property p2 only": [(TRIANGLE, '<triangle v1="0" v2="2" v3="1" p2="1"/>')], "property large index": [(TRIANGLE, '<triangle v1="0" v2="2" v3="1" p1="7"/>')],
    "property text": [(TRIANGLE, '<triangle v1="0" v2="2" v3="1" p1="x"/>')], "property negative": [(TRIANGLE, '<triangle v1="0" v2="2" v3="1" p3="-1"/>')],
    "property 2^32": [(TRIANGLE, '<triangle v1="0" v2="2" v3="1" p3="4294967296"/>')],
    "property without object pid": [obj(' pid="1" pindex="0"', ""), (TRIANGLE, '<triangle v1="0" v2="2" v3="1" p1="1"/>')],
    "property pid without object pid": [obj(' pid="1" pindex="0"', ""), (TRIANGLE, '<triangle v1="0" v2="2" v3="1" pid="1" p1="1" p2="1" p3="1"/>')],
    "property without pindex": [obj(' pindex="0"', ""), (TRIANGLE, '<triangle v1="0" v2="2" v3="1" p1="1"/>')],
    "property late": [("</triangles>", '<triangle v1="0" v2="1" v3="4" pid="1" p1="1"/></triangles>')],
    "object no pid": [obj(' pid="1"', "")], "object no pindex": [obj(' pindex="0"', "")], "object no material": [obj(' pid="1" pindex="0"', "")],
    "object empty pindex": [obj('pindex="0"', 'pindex=""')], "object bad pindex": [obj('pindex="0"', 'pindex="x"')], "object negative pindex": [obj('pindex="0"', 'pindex="-1"')],
    "object large pindex": [obj('pindex="0"', 'pindex="5"')], "object huge pindex": [obj('pindex="0"', 'pindex="4294967296"')],
    "object unknown pid": [obj('pid="1"', 'pid="6"')], "object empty pid": [obj('pid="1"', 'pid=""')],
    "object no name": [obj(' name="白色 White"', "")], "object empty name": [obj('name="白色 White"', 'name=""')], "object no uuid": [obj(' p:UUID="00000000-0000-5234-8000-000000000001"', "")],
    "object bad uuid": [obj('p:UUID="00000000-0000-5234-8000-000000000001"', 'p:UUID="x"')],
    "object partnumber": [obj(' type=', ' partnumber="件 &amp; 1" type=')], "object empty partnumber": [obj(' type=', ' partnumber="" type=')],
    "object support": [obj('type="model"', 'type="support"')], "object extra": [obj(' type=', ' thumbnail="/x" custom="1" type=')],
    "object id": [obj('id="2" name', 'id="9" name')], "object no id": [obj('id="2" name', 'name')], "object spaced id": [obj('id="2" name', 'id=" 2" name')],
    "object metadata": [(OBJECT, OBJECT + '<metadatagroup><metadata name="BambuStudio:part" type="xs:string" preserve="1">值 &amp; &lt;</metadata>'
                         '<metadata name="Title"/></metadatagroup>')],
    "object bad metadata": [(OBJECT, OBJECT + '<metadatagroup><metadata>x</metadata></metadatagroup>')],
    "object unknown metadata": [(OBJECT, OBJECT + '<metadatagroup><metadata name="custom">x</metadata></metadatagroup>')],
    "object duplicate": [(OBJECT, OBJECT.replace("白色 White", "First") + '<mesh><vertices><vertex x="-90" y="0" z="0"/></vertices><triangles/></mesh></object>' + OBJECT)],
    "object nested": [(OBJECT, OBJECT + '<object id="3"><mesh><vertices><vertex x="5" y="5" z="5"/></vertices></mesh></object>')],
    "object nested before": [(VERTEX, VERTEX + '<object id="50"/>')], "object unused": [(OBJECT, '<object id="70"><mesh><vertices><vertex x="bad" y="bad"/></vertices><triangles><triangle v1="q"/></triangles></mesh></object>' + OBJECT)],
    "mesh missing": [(OBJECT, OBJECT + "</object><object>")], "mesh renamed": [(OBJECT + "\n<mesh>", OBJECT + "\n<m>"), ("</mesh>", "</m>")],
    "mesh second": [(OBJECT + "\n<mesh>", OBJECT + '\n<mesh><vertices><vertex x="1" y="1" z="1"/></vertices></mesh><mesh>')],
    "mesh second properties": [("</mesh>\n</object>", '</mesh><mesh><triangles><triangle pid="1" p1="1"/></triangles></mesh>\n</object>')],
    "mesh first triangles": [(OBJECT + "\n<mesh>", OBJECT + '\n<mesh><triangles><triangle v1="1" v2="2" v3="3"/></triangles>')],
    "mesh second vertices": [("</vertices>", '</vertices><vertices><vertex x="44" y="0" z="0"/></vertices>')],
    "mesh empty": [(OBJECT + "\n<mesh>", OBJECT + "\n<mesh><vertices/><triangles/>")], "mesh no triangles": [("<triangles>", "<faces>"), ("</triangles>", "</faces>")],
    "material no name": [(CYAN, '<base displaycolor="#B41E0A"/>')], "material empty name": [(CYAN, '<base name="" displaycolor="#B41E0A"/>')], "material no colour": [(CYAN, '<base name="A"/>')],
    "material alpha": [(CYAN, '<base name="A" displaycolor="#b41e0a80"/>')], "material short": [(CYAN, '<base name="A" displaycolor="#FFF"/>')],
    "material bad colour": [(CYAN, '<base name="A" displaycolor="#GG0000"/>')], "material no hash": [(CYAN, '<base name="A" displaycolor="B41E0A"/>')],
    "material empty colour": [(CYAN, '<base name="A" displaycolor=""/>')], "material removed": [(CYAN, "")], "material three": [(CYAN, CYAN + '<base name="第三" displaycolor="#010203"/>')],
    "material group no id": [('<basematerials id="1">', "<basematerials>")], "material empty group": [(OBJECT, '<basematerials id="8"/>' + OBJECT)],
    "material groups": [(OBJECT, '<basematerials id="8"><base name="X" displaycolor="#112233"/></basematerials>' + OBJECT),
                        (TRIANGLE, '<triangle v1="0" v2="2" v3="1" pid="8" p1="0"/>')],
    "material groups object": [obj('pid="1"', 'pid="8"'), ("<basematerials", '<basematerials id="8"><base name="Cyan &amp; &lt;Blue&gt;" displaycolor="#112233"/></basematerials><basematerials')],
    "material same id": [(OBJECT, '<basematerials id="1"><base name="X" displaycolor="#112233"/></basematerials>' + OBJECT)],
    "material colour group": [(OBJECT, '<m:colorgroup xmlns:m="urn:m" id="8"><m:color color="#112233"/></m:colorgroup>' + OBJECT), obj('pid="1"', 'pid="8"')][:1],
    "resources renamed": [("<resources>", "<things>"), ("</resources>", "</things>")], "other namespace": [("core/2015/02", "core/2099/01")],
    "vertex root": [], "xml error": [("</vertices>", "</vertice>")], "xml error late": [("</resources>", "</resource>")], "xml error after text": [(VERTEX, '<vertex x="abc" y="0"/>'), ("</vertices>", "</vertice>")],
    "xml unclosed": [("</model>", "")], "doctype": [("<model ", '<!DOCTYPE model [<!ENTITY n "-20.75"><!ATTLIST vertex z CDATA "0.5">]><model '),
                                                        (VERTEX, '<vertex x="&n;" y="-15.25"/>')],
    "undefined entity": [(VERTEX, '<vertex x="&n;" y="-15.25"/>')], "cdata": [(OBJECT, "<![CDATA[<x>]]>" + OBJECT)], "encoding": [('encoding="UTF-8"', 'encoding="x-none"')],
}
palette_names = [value["slot_name"] for value in pair_slots]
for label, pairs in parts.items():
    if label == "vertex root":
        name = edit(f"part-{label}", two, contents={PART: "<vertex xmlns='http://schemas.microsoft.com/3dmanufacturing/core/2015/02'/>"})
    else:
        name = edit(f"part-{label}", two, {PART: pairs})
    write(f"part {label}", [item(name, pair_slots, 12.5, 13.5), item(matched, x=100.0)], X1C, **X1C_HARDWARE, keep=label == "property all")
    info(f"part {label} info", name, names=True)
    if label.startswith(("property", "material", "object")):
        assemble(f"part {label} puzzle", [["A1", name, 5.5, 6.5]], X1C, slot_names=palette_names,
                 piece_slots=[pair_slots], colors=[[0, [1, 2, 3]], [1, [4, 5, 6]]])
write("part missing", [item(edit("part-missing", two, remove=[PART]), pair_slots)], X1C, **X1C_HARDWARE)
core_object = core_text[core_text.index('<object id="2"'):core_text.index(">", core_text.index('<object id="2"')) + 1]
for label, pairs in {
    "metadata": [(core_object, core_object + '<metadatagroup><metadata name="Title">T</metadata></metadatagroup>')],
    "partnumber": [(core_object, core_object.replace(" type=", ' partnumber="P-1" type='))],
    "triangle material": [('<triangle v1="0" v2="2" v3="1"/>', '<triangle v1="0" v2="2" v3="1" pid="1" p1="0"/>')],
}.items():
    name = edit(f"core-{label}", core, {MODEL: pairs})
    write(f"core {label}", [item(name, x=10.0), item(core, x=70.0)], PRUSA, **CORE_HARDWARE)

# ------------------------------------------------ packages
for label, removed in {"project": PROJECT, "settings": SETTINGS, "model": MODEL, "ranges": RANGES,
                       "slice info": "Metadata/slice_info.config", "placement": "Metadata/lumina_wipe_tower_placement.json"}.items():
    name = edit(f"without-{label}", two, remove=[removed])
    write(f"package without {label}", [item(name, pair_slots)], X1C, **X1C_HARDWARE)
    write(f"package without {label} inferred", [item(name, pair_slots), item(matched, x=60.0)])
for label, contents in {
    "bad project": {PROJECT: "{"}, "list project": {PROJECT: "[1]"}, "bom project": {PROJECT: b"\xef\xbb\xbf{}"}, "empty project": {PROJECT: "{}"},
    "binary project": {PROJECT: b"\xff\xfe"}, "bad settings": {SETTINGS: "<config>"}, "binary settings": {SETTINGS: b"<config>\xff</config>"},
    "bad slice info": {"Metadata/slice_info.config": "<config"}, "bad placement": {"Metadata/lumina_wipe_tower_placement.json": "x"},
}.items():
    name = edit(f"package-{label}", one, contents=contents)
    write(f"package {label}", [item(name, [black])], X1C, **X1C_HARDWARE)
    info(f"package {label} info", name)
raw("raw-empty", b"")
raw("raw-text", b"This is not a ZIP file")
raw("raw-empty-zip", b"PK\x05\x06" + bytes(18))


def flip(member: str, offset: int) -> Any:
    def change(payload: bytes) -> bytes:
        with zipfile.ZipFile(io.BytesIO(payload)) as package:
            header = package.getinfo(member).header_offset
        start = header + 30 + sum(struct.unpack_from("<HH", payload, header + 26))
        data = bytearray(payload)
        data[start + offset] ^= 1
        return bytes(data)
    return change


part_x = members[one][PART].decode().encode().index(b'x="') + 3
stored("raw-crc-model", one, flip(MODEL, 300))
stored("raw-crc-part", one, flip(PART, part_x))
stored("raw-crc-tag", one, flip(PART, members[one][PART].index(b"<vertices>") + 1))
stored("raw-crc-settings", one, flip(SETTINGS, 5))
stored("raw-truncated", one, lambda payload: payload[:-100])
stored("raw-prefixed", one, lambda payload: b"prefix" + payload)


def encrypted(payload: bytes) -> bytes:
    data = bytearray(payload)
    with zipfile.ZipFile(io.BytesIO(payload)) as package:
        data[package.getinfo(PART).header_offset + 6] |= 1
    position = data.index(b"PK\x01\x02")
    while data[position:position + 4] == b"PK\x01\x02":
        sizes = struct.unpack_from("<HHH", data, position + 28)
        if data[position + 46:position + 46 + sizes[0]] == PART.encode():
            data[position + 8] |= 1
        position += 46 + sum(sizes)
    return bytes(data)


stored("raw-encrypted", one, encrypted)
for name in [name for name in sources if name.startswith("raw-")]:
    write(f"package {name}", [item(one, [black]), item(name, [black], 40.0)], X1C, **X1C_HARDWARE)
    info(f"package {name} info", name)


def padded(position_of: str, total_size: int) -> bytes:
    """A part longer than one 16 KiB read, with a bad vertex near the start or the end."""
    value = members[one][PART].decode()
    filler = "<!--" + "x" * (total_size - len(value) - 20) + "-->"
    bad = '<vertex x="abc" y="0" z="0"/>'
    first, rest = value.split("<vertices>", 1)
    return (first + "<vertices>" + (bad + filler if position_of == "start" else filler + bad) + rest).encode()


for label, where, size in [("start", "start", 40000), ("end", "end", 40000), ("exact", "end", 32768)]:
    content = padded(where, size)
    origin = edit(f"long-{label}", one, contents={PART: content})
    write(f"package long {label}", [item(origin, [black])], X1C, **X1C_HARDWARE)
    name = stored(f"raw-long-crc-{label}", origin, flip(PART, len(content) - 3))
    write(f"package long crc {label}", [item(name, [black])], X1C, **X1C_HARDWARE)

# ------------------------------------------------ puzzle
write_puzzle("puzzle empty", [], [], X1C)
write_puzzle("puzzle lengths", [item(one)], [], X1C)
write_puzzle("puzzle slots", [item(one, [])], [shift(0, 0)], X1C)
write_puzzle("puzzle missing", [item("does-not-exist", [black])], [shift(0, 0)], X1C)
write_puzzle("puzzle integers", [item(one)], [[1, 0, 0, 0, 1, 0, 0, 0, 1, 5, 6, 0]], X1C)
write_puzzle("puzzle scaled", [item(one)], [[2, 0, 0, 0, 2, 0, 0, 0, 1, 5.5, 6.25, 0]], X1C)
write_puzzle("puzzle short transform", [item(one)], [[1, 0, 0]], X1C)
write_puzzle("puzzle materials", [item(two), item(matched)], [shift(0, 0), shift(60, 0)], X1C, source_materials=[
    {"name": "Cyan & <Blue>", "colour": "#0000FF", "material_type": "PLA"}, {"name": "白色 White", "colour": "#FFFFFF80", "material_type": None},
    {"name": "Black", "colour": "#000000", "material_type": "PLA", "native_filament_profile_name": "Bambu PLA Basic @BBL X1C"}])
write_puzzle("puzzle missing material", [item(two)], [shift(0, 0)], X1C, source_materials=[
    {"name": "白色 White", "colour": "#FFFFFF", "material_type": "PLA"}])
write_puzzle("puzzle duplicate materials", [item(two)], [shift(0, 0)], X1C, source_materials=[
    {"name": name, "colour": "#FFFFFF", "material_type": "PLA"} for name in (*palette_names, palette_names[0])])
write_puzzle("puzzle bad colour", [item(one)], [shift(0, 0)], X1C, source_materials=[{"name": "Black", "colour": "red"}])
for label, image in {"tiny": png(2, 2), "wide": png(300, 100), "broken": base64.b64encode(b"not an image").decode(),
                     "empty": ""}.items():
    write_puzzle(f"puzzle overview {label}", [item(one)], [shift(0, 0)], X1C, overview=image)
flash = targets["FlashStudio"]
write_puzzle("puzzle overview small", [item(first_source["FlashStudio"])], [shift(0, 0)], flash, overview=png(300, 100))
write_puzzle("puzzle external spool", [item(spool)], [shift(0, 0)], x2d, external_spool_material="白色 White")
write_puzzle("puzzle external spool missing", [item(spool)], [shift(0, 0)], x2d, external_spool_material="x")
write_puzzle("puzzle device", [item("BambuStudio-1-one")], [shift(0, 0)], BAMBU, device_profile_id=" ")
write_puzzle("puzzle unknown device", [item(one)], [shift(0, 0)], X1C, device_profile_id="nope")
assemble("assemble empty", [], X1C, piece_slots=[])
assemble("assemble lengths", [["A1", one, 0.0, 0.0]], X1C, piece_slots=[])
assemble("assemble missing", [["A1", "does-not-exist", 0.0, 0.0]], X1C, piece_slots=[[black]])
assemble("assemble integers", [["A1", one, 0, 0], ["A2", one, 20, 0]], X1C)
assemble("assemble empty palette", [["A1", two, 0.0, 0.0]], X1C, slot_names=[], colors=[])
assemble("assemble blank names", [["A1", two, 0.0, 0.0]], X1C, slot_names=["", "白色 White", "Cyan & <Blue>"], colors=[])
assemble("assemble other names", [["A1", two, 0.0, 0.0]], X1C, slot_names=["X", "Y"], colors=[[0, [1, 2, 3, 255]], [1, [4, 5, 6, 0]]])
assemble("assemble too few names", [["A1", two, 0.0, 0.0]], X1C, slot_names=["X"], colors=[])
assemble("assemble no match", [["A1", one, 0.0, 0.0]], X1C, slot_names=["X", "Y", "Z"], colors=[])
assemble("assemble bad colour", [["A1", one, 0.0, 0.0]], X1C, slot_names=["Black"], colors=[["Black", [1, 2]]])
assemble("assemble types", [["A1", two, 0.0, 0.0]], X1C, slot_names=palette_names, colors=[],
         material_types={palette_names[0]: "PETG", palette_names[1]: None})
assemble("assemble profiles", [["A1", one, 0.0, 0.0]], X1C, slot_names=["Black", "White"], colors=[],
         material_types={"Black": "PLA", "White": "PLA"}, native_filament_profiles={"White": "Bambu PLA Matte @BBL X1C"})
assemble("assemble bad profile", [["A1", one, 0.0, 0.0]], X1C, slot_names=["Black", "White"], colors=[],
         native_filament_profiles={"White": "No such profile"})
assemble("assemble external spool", [["A1", spool, 0.0, 0.0]], x2d, slot_names=palette_names, colors=[],
         external_spool_material="Cyan & <Blue>")
assemble("assemble duplicate names", [["A1", two, 0.0, 0.0]], X1C, slot_names=[palette_names[0]] * 2, colors=[])
for slicer, printer in (("BambuStudio", "bambu-h2d"), ("OrcaSlicer", "bambu-h2d"), ("SnapmakerOrca", "snapmaker-u1"), ("OrcaSlicer", "bambu-p1s")):
    target = {"slicer": slicer, "printer_id": printer, "nozzle_size": "0.4"}
    for density in (20, 100):
        name = base(f"puzzle-{slicer}-{printer}-{density}", [
            {"name": "Color", "boxes": [[0, 0, 0, 16, 16, 0.4]]}, {"name": "Backing", "boxes": [[0, 0, 0.4, 16, 16, 5.2]]},
        ], **target, project_slot_names=PALETTE, preview_colors={key: tuple(value) for key, value in PALETTE_COLORS},
            settings={"layer_height": 0.04, "initial_layer_print_height": 0.04}, base_height_mm=4.8, color_height_mm=0.4,
            face_orientation="down", backing_infill_density_percent=density, preserve_template_filament_slots=True)
        assemble(f"assemble {slicer} {printer} {density}", [["A1", name, 0, 0], ["A2", name, 20, 0]], target,
                 slot_names=PALETTE, colors=PALETTE_COLORS, overview=overview)
        for volume in (None, "45", "30") if slicer == "OrcaSlicer" and density == 100 else ():
            project = json.loads(members[name][PROJECT])
            project.pop("prime_volume", None)
            project.update({} if volume is None else {"prime_volume": volume})
            if volume != "45":
                project["min_layer_height"] = ["0.03"] * len(project["min_layer_height"])
            derived = edit(f"{name}-{volume}", name, contents={PROJECT: json.dumps(project)})
            assemble(f"assemble {slicer} {printer} prime volume {volume}", [["A1", derived, 0, 0], ["A2", derived, 20, 0]],
                     target, slot_names=PALETTE, colors=PALETTE_COLORS)
            assemble(f"assemble {slicer} {printer} mixed prime volume {volume}", [["A1", name, 0, 0], ["A2", derived, 20, 0]],
                     target, slot_names=PALETTE, colors=PALETTE_COLORS)

# ------------------------------------------------ separate print positions
project = json.loads(members[one][PROJECT])
GRID = [("A1", 0, 0), ("A2", 40, 0), ("A10", 80, 0), ("B1", 0, 30), ("B2", 40, 30)]


def grid(sources: list[str], step_x: float, step_y: float, columns: int) -> tuple[list[dict[str, Any]], list[list[float]]]:
    """Pieces in rows A, B, ...; the last row comes first."""
    order = sorted(range(len(sources)), key=lambda index: (-(index // columns), index))
    return ([item(sources[i], name=f"{chr(65 + i // columns)}{i % columns + 1}") for i in order],
            [shift(i % columns * step_x, i // columns * step_y, 0.25 * (i % 2)) for i in order])


for slicer in SLICERS:
    target, source = targets[slicer], first_source[slicer]
    pieces, moves = grid([source] * 4, 20.0, 15.0, 2)
    for automatic in (True, False):
        write_puzzle(f"separate {slicer} {automatic}", pieces, moves, target, overview=overview,
                     separate_print_positions=True, enable_wipe_tower_auto_placement=automatic)
    large = base(f"{slicer}-large", [{"name": "Black", "boxes": [[-10, -5, 0, 130, 120, 2]]}], **target)
    pieces, moves = grid([large, source, large], 120.0, 100.0, 2)
    for automatic in (True, False):
        write_puzzle(f"separate {slicer} plates {automatic}", pieces, moves, target, overview=overview, keep=automatic,
                     separate_print_positions=True, enable_wipe_tower_auto_placement=automatic)
pieces = [item(two, name=name) for name, _, _ in GRID]
moves = [shift(x, y) for _, x, y in GRID]
write_puzzle("separate no overview", pieces, moves, X1C, separate_print_positions=True)
write_puzzle("separate names", [item(two, name=name) for name in ("", "7", "行1", "行2", "行3a")], moves, X1C, separate_print_positions=True)
write_puzzle("separate one piece", pieces[:1], moves[:1], X1C, separate_print_positions=True)
write_puzzle("separate shelves", *grid([one, tall, one, one, tall, two], 20.0, 20.0, 6), X1C, separate_print_positions=True)
write_puzzle("separate exceeds bed", [item(full), item(wide)], moves[:2], A1, separate_print_positions=True)
write_puzzle("separate exceeds bed fixed", [item(full), item(wide)], moves[:2], A1, separate_print_positions=True, enable_wipe_tower_auto_placement=False)
huge = base("a1mini-huge", [{"name": "Black", "boxes": [[0, 0, 0, 181, 60, 2]]}], **A1, enable_wipe_tower_auto_placement=False)
write_puzzle("separate too large", [item(wide), item(huge)], moves[:2], A1, separate_print_positions=True)
write_puzzle("separate plates A1 mini", *grid([wide] * 9, 50.0, 60.0, 3), A1, separate_print_positions=True)
write_puzzle("separate 36 plates", *grid([wide] * 36, 50.0, 60.0, 6), A1, separate_print_positions=True)
write_puzzle("separate 37 plates", *grid([wide] * 37, 50.0, 60.0, 6), A1, separate_print_positions=True)
write_puzzle("separate no bed", [item(edit("separate-no-area", one, contents={PROJECT: json.dumps({**project, "printable_area": []})}))],
             moves[:1], X1C, separate_print_positions=True)
write_puzzle("separate small bed fixed", *grid([edit("separate-small-area", one, contents={
    PROJECT: json.dumps({**project, "printable_area": ["0x0", "40x0", "40x40", "0x40"]})})] * 3, 10.0, 10.0, 3), X1C,
    separate_print_positions=True, enable_wipe_tower_auto_placement=False)
write_puzzle("separate missing material", [item(two)], moves[:1], X1C, separate_print_positions=True,
             source_materials=[{"name": "白色 White", "colour": "#FFFFFF", "material_type": "PLA"}])
write_puzzle("separate external spool", [item(spool), item(spool)], moves[:2], x2d, separate_print_positions=True,
             external_spool_material="白色 White")
assemble("assemble separate", [["A1", two, 0.0, 0.0], ["A2", one, 41.0, 0.0]], X1C, slot_names=[*palette_names, "Black"], colors=[],
         overview=overview, separate_print_positions=True)

# ------------------------------------------------ variable layer heights on one plate
RANGE = '<range min_z="{}" max_z="{}"><option opt_key="{}">{}</option></range>'


def ranged(name: str, *spans: tuple[str, str, str, str], origin: str = one) -> str:
    text = "".join(RANGE.format(*span) for span in spans)
    return edit(f"spans-{name}", origin, contents={RANGES: HEAD + f'<objects><object id="1">{text}</object></objects>'})


coarse = ranged("coarse", ("0.2", "1.2", "layer_height", "0.16"))
split = ranged("split", ("0.7", "1.2", "layer_height", "0.16"), ("0.2", "0.70000001", "layer_height", "0.160"), ("0", "3", "wall_loops", "2"))
other = ranged("other", ("0.2", "1.3", "layer_height", "0.16"))
wide_other = ranged("wide other", ("0.2", "1.3", "layer_height", "0.16"), origin=wide)
unit = ranged("no edge", ("0.2", "1.2", "layer_height", "0.16"), origin=one)
no_edge = edit("spans-no-start", one, contents={RANGES: HEAD + '<objects><object id="1"><range max_z="1"><option opt_key="layer_height">0.1</option></range></object></objects>'})
for label, pair in {"same": (coarse, unit), "split": (coarse, split), "other": (coarse, other), "none": (coarse, one), "no start": (no_edge, no_edge)}.items():
    write(f"spans {label}", [item(pair[0], [black], 10.0, 60.0), item(pair[1], [black], 40.0, 60.0)], X1C, **X1C_HARDWARE)
    for automatic in (True, False):
        write_puzzle(f"spans {label} puzzle {automatic}", [item(name, [black], name=f"A{i}") for i, name in enumerate(pair)],
                     [shift(0, 0), shift(30, 0)], X1C, separate_print_positions=automatic, enable_wipe_tower_auto_placement=False)
write_puzzle("spans other plates", [item(name, [black], name=f"A{i}") for i, name in enumerate([wide, wide_other, wide, wide, wide, wide])],
             [shift(60 * i, 0) for i in range(6)], A1, separate_print_positions=True)

# ------------------------------------------------ machine minimum, coating conflicts, base material names
def limited(name: str, minimum: Any, registered: bool, **changes: Any) -> str:
    value = {**project, "min_layer_height": minimum, **changes}
    if registered:
        scopes = list(value.get("different_settings_to_system") or ["", "", ""])
        scopes[-1] = "min_layer_height"
        value["different_settings_to_system"] = scopes
    return edit(f"limit-{name}", one, contents={PROJECT: json.dumps(value, ensure_ascii=False)})


low, lower = limited("low", ["0.04"], True), limited("lower", ["0.0350"], False)
limits = {"registered": (low, one), "second": (one, low), "both": (low, lower), "not registered": (lower, one),
          "wrong": (low, limited("text", ["x"], False)), "zero": (low, limited("zero", ["0"], True)),
          "string": (low, limited("string", "0.05", False)), "lengths": (low, limited("lengths", ["0.05", "0.05"], False)),
          "other printer": (low, limited("printer", ["0.05"], False, printer_settings_id="Other printer"))}
for label, pair in limits.items():
    write(f"limit {label}", [item(pair[0], [black], 10.0, 60.0), item(pair[1], [black], 40.0, 60.0)], X1C, **X1C_HARDWARE)
    write_puzzle(f"limit {label} puzzle", [item(name, [black]) for name in pair], [shift(0, 0), shift(30, 0)], X1C)
COATING_PART = "Metadata/lumina_coating_alignment.json"
CONFLICT = {"schema_version": 1, "warning_code": "coating_stepped_roof_alignment_conflict", "requested_thickness_mm": 0.16,
            "conflicts": [{"deviation_mm": 0.04}], "recommended_thicknesses_mm": [0.12, 0.2]}
conflict = edit("coating-conflict", one, contents={COATING_PART: json.dumps(CONFLICT)})
second_conflict = edit("coating-conflict-2", one, contents={COATING_PART: json.dumps({**CONFLICT, "备注": "层", "requested_thickness_mm": 0.2})})
nothing = edit("coating-conflict-none", one, contents={COATING_PART: "{"})
for label, names in {"one": [one, conflict], "two": [conflict, second_conflict], "none": [nothing, one]}.items():
    write(f"conflict {label}", [item(name, [black], 10.0 + 30 * i, 60.0) for i, name in enumerate(names)], X1C, **X1C_HARDWARE)
materials = lambda *names: [{"name": name, "colour": "#FFFFFF", "material_type": "PLA"} for name in names]  # noqa: E731
for label, names in {"spaces": ("  cyan & <BLUE> ", "白色 white"), "normalized twice": ("cyan & <blue>", "CYAN & <BLUE>", "白色 White"),
                     "exact first": ("CYAN & <BLUE>", "Cyan & <Blue>", "白色 White"), "blank": (" ", "白色 White", "Cyan & <Blue>")}.items():
    write_puzzle(f"names {label}", [item(two)], [shift(0, 0)], X1C, source_materials=materials(*names))
    write_puzzle(f"names {label} slot subset", [item(two, pair_slots[:1])], [shift(0, 0)], X1C, source_materials=materials(*names))
three = edit("names-three", two, {PART: [(CYAN, CYAN + '<base name="cyan &amp; &lt;blue&gt;" displaycolor="#010203"/><base name="第三"/>')]})
write_puzzle("names source twice", [item(three, pair_slots[:1])], [shift(0, 0)], X1C, source_materials=materials("白色 White", "CYAN & <BLUE>"))
write_puzzle("names unused base", [item(three, pair_slots)], [shift(0, 0)], X1C, source_materials=materials(*palette_names))
for label, changes in {"manual": {"filament_map_mode": "Nozzle Manual", "filament_nozzle_map": ["0", "3"]},
                       "default": {}, "sublayer": {"enable_mixed_color_sublayer": "1"}}.items():
    p3c = edit(f"p3c-{label}", two, contents={PROJECT: json.dumps({**json.loads(members[two][PROJECT]), "printer_model": "Bambu Lab P3C", **changes})})
    write(f"P3C {label}", [item(p3c, pair_slots), item(p3c, pair_slots, 60.0)], X1C, **X1C_HARDWARE)
anycubic = targets["AnycubicSlicerNext"]
colours = base("anycubic-five", [{"name": f"C{i}", "boxes": [[i * 5.0, 0, 0, i * 5.0 + 4.1, 7, 1]]} for i in range(5)], **anycubic)
write("purge volumes", [item(colours), item(colours, x=40.0)], anycubic,
      **{key: anycubic[key] for key in ("printer_id", "nozzle_size", "device_profile_id")})

# ------------------------------------------------ auxiliary slots of puzzle pieces
wired = base("x1c-wire", [*TWO, {"name": "Wire", "boxes": [[0.2, -15.25, 1.2, 5, 15.75, 1.6]]},
                         {"name": " Frame PETG ", "boxes": [[6, -15.25, 1.2, 9, 15.75, 1.6]]}], **X1C)
wired_slots = slots_of(wired, X1C)
unnamed = edit("wire-unnamed", wired, {PART: [('<base name="Wire"', '<base name="Slot 3"')]})
no_bases = edit("wire-no-bases", wired, {PART: [("<basematerials ", "<other "), ("</basematerials>", "</other>")]})
types = json.loads(members[wired][PROJECT])
petg = edit("wire-types", wired, contents={PROJECT: json.dumps({**types, "filament_type": ["PLA", "", " PETG ", None]})})
for source in (wired, unnamed, no_bases, petg):
    for label, names in {"optical": palette_names, "all": [*palette_names, "Wire", "Frame PETG"], "own wire": ["Wire", *palette_names],
                         "spaces": [f" {name} " for name in palette_names], "none": None}.items():
        assemble(f"auxiliary {source} {label}", [["A1", source, 0.0, 0.0], ["A2", two, 60.0, 0.0]], X1C, slot_names=names, colors=[],
                 slot_index_by_name=None if label != "spaces" else {" 白色 White": 0, "Cyan & <Blue> ": 1},
                 material_types=None if label != "all" else {" Wire ": "PETG", "Frame PETG": None})
for label, names in {"alias": ["body", "outline", "Wire", "Air"], "air": ["空气", " Slot  12 ", "Wire ", "x"], "blank": ["", " ", "Coating", "Wire"]}.items():
    aliased = [{**value, "slot_name": name} for value, name in zip(wired_slots, names)]
    for source in (wired, unnamed, no_bases):
        assemble(f"auxiliary {source} names {label}", [["A1", source, 0.0, 0.0]], X1C, piece_slots=[aliased], slot_names=palette_names, colors=[])

# ------------------------------------------------ palette selection without files
palettes: list[dict[str, Any]] = []


def palette(piece_slots: list[list[dict[str, Any]]], names: list[str] | None, colors: list[list[Any]] | None,
            indexes: dict[str, int] | None, auxiliary: list[str] | None = None) -> None:
    case: dict[str, Any] = {"piece_slots": piece_slots, "slot_names": names, "colors": colors, "indexes": indexes}
    options = {}
    if auxiliary is not None:
        case["auxiliary"] = auxiliary
        options["auxiliary_names"] = tuple(auxiliary)
    try:
        case["result"] = [[asdict(value) for value in selected] for selected in puzzle._select_puzzle_palette_slots(
            piece_slots=[[MaterialSlot(**value) for value in slots] for slots in piece_slots], slot_names=names,
            preview_colors=None if colors is None else {key: value for key, value in colors}, slot_index_by_name=indexes, **options)]
    except Exception as error:
        case["error"] = {"type": type(error).__name__, "message": str(error)}
    palettes.append(case)


full_palette = [slot(index, value, "#FFFFFF", "PLA") for index, value in enumerate(["Red", "Slot 2", "Blue", "White"])]
palette([full_palette], ["Red", "Yellow", "Blue", "White"], [], {"White": 0, "Red": 1, "Yellow": 2, "Blue": 3})
palette([full_palette, full_palette[:2]], None, None, None)
palette([], ["Red"], None, None)
vocabulary = ["Red", "Blue", "Coating", "Slot 1", "Slot 2", "Slot 3", "白色", "White", ""]
for _ in range(600):
    names = random.choice([None, [], random.choices(vocabulary, k=random.randint(1, 5)), random.sample(vocabulary, k=random.randint(1, 6))])
    pieces = [[slot(random.choice([index, index, random.randrange(6)]), random.choice(vocabulary),
                    random.choice(["#102030", "#abcdef", "#12345", "red", "#1020304", "#FFFFFF\n"]), f"m{index}",
                    random.choice([None, None, random.randrange(4)])) for index in range(random.randint(0, 5))]
              for _ in range(random.randint(0, 2))]
    keys: list[Any] = [*vocabulary, 0, 1, 2, "0", "1", "3"]
    colors = random.choice([None, [[key, [random.randrange(256) for _ in range(random.choice([3, 3, 4]))]]
                                   for key in random.sample(keys, k=random.randint(0, 4))]])
    indexes = random.choice([None, {}, {key: random.randrange(5) for key in random.sample(vocabulary, k=3)}])
    palette(pieces, names, colors, indexes)
vocabulary += [" Red", "Wire", "Wire "]
for number in range(200):
    palette([[slot(index, random.choice(vocabulary), "#102030", f"m{index}") for index in range(random.randint(0, 5))]],
            random.choices(vocabulary, k=random.randint(1, 5)), [], random.choice([None, {"Red ": 2, "Wire": 0}]),
            random.choice([None, [], ["Coating", "Wire"], [" Red "]]))
palette([full_palette], ["Red"], [["Red", [1]]], None)
palette([full_palette], ["Red"], [["Red", "red"]], None)

document = json.dumps({"sources": sources, "cases": cases, "palettes": palettes}, ensure_ascii=False)
document = document.replace(str(WORK), "<work>").replace(str(UPSTREAM), "<upstream>")
(OUT / "cases.json.gz").write_bytes(gzip.compress(document.encode(), 9, mtime=0))
print(len(cases), "cases,", sum(errors_seen.values()), "errors,", len(sources), "sources,", len(palettes), "palettes")
for key, count in sorted(errors_seen.items(), key=lambda entry: -entry[1]):
    print(count, *key)
