# SPDX-License-Identifier: AGPL-3.0-only
"""References for the materials in a .lum project (core/projects/materials.py).

1. ``old``: the older upstream (ec3df716) exports complete material packages, which its projects contain. The result
   is committed and must not be generated again:
     ORACLE_REV=ec3df7165375732f968dbab79165ea6fe76992be ORACLE_DATA=project-materials-old \\
       tools/oracle/run.sh python tools/oracle/gen_project_materials.py old
   -> tests/fixtures/project_materials_old/<case>.zip
2. ``new`` (e31d78c8) packs the same library, and opens the old and new packages, other older layouts and damaged
   files:
     ORACLE_DATA=project-materials tools/oracle/run.sh python tools/oracle/gen_project_materials.py new
   -> tests/fixtures/project_materials/reference.json. It contains the archives as base64.
"""
from __future__ import annotations

import base64
import io
import json
import shutil
import struct
import sys
import zipfile
from pathlib import Path
from typing import Any

from oracle_common import DATA, FIXTURES, save_json, write_manifest

OLD, NEW = FIXTURES / "project_materials_old", FIXTURES / "project_materials"
LICENSE = "AGPL-3.0-only (synthetic materials)"


def stage(first: float = 0.1, **more: Any) -> dict[str, Any]:
    return {"meta": {"source": "/private/log"}, "parameters": {
        "channels": [{"color_name": "x", "E": [first, 0.2, 1.0], "k": [1, 2.0, 3.5], "path": "/private/log"}],
        "substrates": [{"substrate_id": "white", "C0": [1.0, 0.98, 0.97]}, {"substrate_id": "black", "C0": [0, 0, 0]}],
    }, **more}


LIBRARY: dict[str, tuple[dict[str, Any], str, dict[str, Any]]] = {
    "Brand/Red": ({"schema_version": "1.1", "brand": "Brand", "material_name": "Red", "material_type": "PLA",
                   "color_name": "Red", "material_summary": {"estimated_rgb": [200, 20.9, 30.0], "image": "/private"},
                   "source_path": "/private/photo"}, "stage_A_parameters.json", stage()),
    "多层/P家/PLA白": ({"material_name": "PLA白", "stage_a_params_file": "data\\参数.json",
                     "material_id": "mat_white", "revision_id": "rev_1"}, "data/参数.json",
                    {"parameters": {"channels": stage(0.4)["parameters"]["channels"]},
                     "fitted_substrates": {"white": {"C0": [0.7, 0.8, 0.9]}}}),
    "Blue": ({"material_name": "", "schema_version": 2, "material_summary": {"estimated_rgb": [1, 2, 256]}},
             "stage_A_parameters.json", stage(0.6)),
}
SETS = {"single": ["Brand/Red"], "nested": ["多层/P家/PLA白", "Brand/Red"], "all": list(LIBRARY)}


def write_library() -> Path:
    root = DATA / "library"
    shutil.rmtree(root, ignore_errors=True)
    for name, (material, stage_path, parameters) in LIBRARY.items():
        path = root / name / stage_path
        path.parent.mkdir(parents=True)
        path.write_text(json.dumps(parameters, ensure_ascii=False), encoding="utf-8")
        (root / name / "material.json").write_text(json.dumps(material, ensure_ascii=False), encoding="utf-8")
        (root / name / "photo.png").write_bytes(bytes(range(64)))
    return root


def write_old() -> None:
    from core.single_stage import material_library

    root = write_library()
    OLD.mkdir(parents=True, exist_ok=True)
    for case, names in SETS.items():
        material_library.export_saved_stage_a_material_archives(
            directory_names=names, materials_dir=str(root), output_path=str(OLD / f"{case}.zip"))
    write_manifest(OLD, source="Lumina-Layers ec3df716 core/single_stage/material_library.py", license=LICENSE,
                   extra={"note": "Packages of older projects. Do not generate them again."})


def members(data: bytes) -> dict[str, bytes]:
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        return {name: archive.read(name) for name in archive.namelist()}


def pack(entries: dict[str, bytes] | list[tuple[str, bytes]], method: int = zipfile.ZIP_DEFLATED) -> bytes:
    output = io.BytesIO()
    with zipfile.ZipFile(output, "w", method) as archive:
        for name, data in entries.items() if isinstance(entries, dict) else entries:
            archive.writestr(zipfile.ZipInfo(name), data, method)
    return output.getvalue()


def encode(value: Any) -> bytes:
    return json.dumps(value, ensure_ascii=False).encode()


def archives(root: Path) -> list[tuple[str, bytes, list[str]]]:
    from core.projects.materials import pack_material_source

    red = ["Brand/Red"]
    new = members(pack_material_source(red, materials_dir=str(root)))
    material, parameters = new["materials/Brand/Red/material.json"], new["materials/Brand/Red/stage_a.json"]
    manifest = json.loads(new["lumina_material_bundle.json"])
    plain = {"material.json": b'{"material_name":"Red","stage_a_params_file":null}', "stage_A_parameters.json": parameters}
    result: list[tuple[str, bytes, list[str]]] = []

    def add(name: str, data: Any, names: list[str] = red) -> None:
        result.append((name, data if isinstance(data, bytes) else pack(data), names))

    def changed(change: Any) -> dict[str, bytes]:
        value = json.loads(json.dumps(manifest))
        change(value, value["packages"][0])
        return {**new, "lumina_material_bundle.json": encode(value)}

    def layout(prefix: str, name: str = "Brand/Red") -> dict[str, bytes]:
        return {f"{prefix}{name}/{file}": data for file, data in plain.items()}

    export = {"kind": "lumina_material_export", "directory_names": red}
    # Older layouts
    add("raw", layout(""))
    add("raw below materials", layout("materials/"))
    add("raw one level", layout("", "Red"), ["Red"])
    add("wrapped raw", layout("Folder/"))
    add("wrapped raw without the names", layout("Folder/"), ["Other"])
    add("wrapped materials", layout("Folder/materials/"))
    add("wrapped bundle", {**{"Folder/" + k: v for k, v in new.items()}, ".DS_Store": b"-", "__MACOSX/Folder/._x": b"-"})
    add("export manifest", {**layout("materials/"), "lumina_material_export.json": encode(export)})
    add("export manifest without materials", {**layout(""), "lumina_material_export.json": encode(export)})
    add("export manifest repeats a name", {**layout("materials/"), "lumina_material_export.json": encode(
        {**export, "directory_names": red * 2, "material_count": 1})})
    add("history", {**layout("materials/"), "materials/Brand/Red/runs/1/material.json": b"{}"})
    add("file name case", {"materials/Brand/Red/MATERIAL.JSON": plain["material.json"],
                           "materials/Brand/Red/STAGE_a_PARAMETERS.json": parameters,
                           "lumina_material_export.json": encode(export)})
    add("directory case", layout("materials/", "brand/red"))
    add("directory case is not unique", {**layout("materials/", "brand/red"), **layout("materials/", "BRAND/RED")})
    add("two names differ in case", layout(""), ["Brand/Red", "brand/red"])
    add("bundle directory case is exact", new, ["brand/red"])
    add("windows paths", changed(lambda m, p: [r.update(path=r["path"].replace("/", "\\")) for r in p["files"]]))
    add("directory entries", [("materials/", b""), ("materials/Brand/", b""), *layout("materials/").items()])
    add("bzip2", pack(new, zipfile.ZIP_BZIP2))
    add("lzma", pack(new, zipfile.ZIP_LZMA))
    add("byte order mark", {**layout(""), "Brand/Red/material.json": b"\xef\xbb\xbf" + plain["material.json"]})
    # Damaged and unsafe files
    add("not a zip", b"broken")
    add("truncated", pack(new)[:-30])
    add("empty", pack({}))
    add("no materials", {"readme.txt": b"x"})
    add("parent path", {**new, "../unsafe": b"x"})
    add("absolute path", {**new, "/unsafe": b"x"})
    add("drive path", {**new, "C:\\unsafe": b"x"})
    add("stream path", {**new, "materials/a:b": b"x"})
    add("dot path", {**new, "materials/./x": b"x"})
    add("same path twice", [*new.items(), ("materials\\Brand\\Red\\material.json", material)])
    add("too many entries", {**new, **{f"x{i}": b"" for i in range(520)}})
    add("compression ratio", {**new, "x.bin": bytes(400_000)})
    bad_crc = bytearray(pack(new, zipfile.ZIP_STORED))
    bad_crc[bad_crc.index(material) + 5] ^= 1
    add("checksum", bytes(bad_crc))
    huge = bytearray(pack({**new, "x.bin": b"abc"}, zipfile.ZIP_STORED))
    at = huge.rindex(b"PK\x01\x02")
    while huge[at + 46:at + 51] != b"x.bin":
        at = huge.rindex(b"PK\x01\x02", 0, at)
    huge[at + 24:at + 28] = struct.pack("<L", 60 * 1024 * 1024)
    add("declared size", bytes(huge))
    encrypted = bytearray(pack(new))
    encrypted[encrypted.rindex(b"PK\x01\x02") + 8] |= 1
    add("encrypted", bytes(encrypted))
    add("missing file", {k: v for k, v in new.items() if not k.endswith("stage_a.json")})
    add("missing parameters", {k: v for k, v in layout("").items() if k.endswith("material.json")})
    add("changed file", {**new, "materials/Brand/Red/stage_a.json": parameters.replace(b"0.1", b"0.2")})
    add("no required files", changed(lambda m, p: p.update(files=[])))
    add("no roles", changed(lambda m, p: p["files"].pop()))
    add("duplicate role", changed(lambda m, p: p["files"][1].update(role="material_archive")))
    add("swapped roles", changed(lambda m, p: [p["files"][0].update(role="stage_a_parameters"),
                                               p["files"][1].update(role="material_archive")]))
    add("content hash", changed(lambda m, p: p.update(content_hash="sha256:0")))
    add("wrong size", changed(lambda m, p: p["files"][0].update(bytes=3)))
    add("no size", changed(lambda m, p: p["files"][0].pop("bytes")))
    add("numeric id", changed(lambda m, p: p.update(material_id=123)))
    add("blank id", changed(lambda m, p: p.update(revision_id=" ")))
    add("record outside the package", changed(lambda m, p: p["files"][0].update(path="materials/Other/material.json")))
    add("package directory", changed(lambda m, p: p.update(local_directory="../Red")))
    add("package twice", changed(lambda m, p: m["packages"].append(p)))
    add("package count", changed(lambda m, p: m.update(material_count=2)))
    add("schema version", changed(lambda m, p: m.update(schema_version="3.0")))
    add("bundle kind", changed(lambda m, p: m.update(kind="other")))
    add("export count", {**layout(""), "lumina_material_export.json": encode({**export, "material_count": 5})})
    add("export kind", {**layout(""), "lumina_material_export.json": encode({**export, "kind": "other"})})
    add("export names differ", {**new, "lumina_material_export.json": encode({**export, "directory_names": ["Other"]})})
    add("explicit null id", {**layout(""), "Brand/Red/material.json": b'{"material_id":null}'})
    add("material is a list", {**layout(""), "Brand/Red/material.json": b"[]"})
    add("material is not JSON", {**layout(""), "Brand/Red/material.json": b"{"})
    add("parameters without channels", {**layout(""), "Brand/Red/stage_A_parameters.json": b"{}"})
    add("parameters outside", {**layout(""), "Brand/Red/material.json": b'{"stage_a_params_file":"../x.json"}'})
    add("name is not in the project", new, ["Other"])
    add("one name is not in the project", new, ["Brand/Red", "Backing/White"])
    return result


def write_new() -> None:
    import asyncio

    from fastapi import HTTPException, UploadFile

    from api import project_resources as resources
    from core.projects.materials import pack_material_source

    root = write_library()
    sessions = DATA / "sessions"
    shutil.rmtree(sessions, ignore_errors=True)
    sessions.mkdir(parents=True)
    resources.TEMP_DIR = str(sessions)

    def open_archive(data: bytes, names: list[str]) -> dict[str, Any]:
        try:
            staged = asyncio.run(resources.stage_project_resources(None, UploadFile(file=io.BytesIO(data)), names))
        except HTTPException as error:
            assert not list(sessions.iterdir())
            return {"status": error.status_code, "detail": error.detail}
        directory = Path(staged.materials_dir)
        files = {path.relative_to(directory).as_posix(): path.read_text(encoding="utf-8")
                 for path in sorted(directory.rglob("*")) if path.is_file()}
        resources.discard_project_resources(staged)
        return {"files": files}

    library = {path.relative_to(root).as_posix(): path.read_text(encoding="utf-8")
               for path in sorted(root.rglob("*.json"))}
    packed, opened = [], []
    for case, names in SETS.items():
        data = pack_material_source(names, materials_dir=str(root))
        packed.append({"name": case, "directory_names": names,
                       "members": [[name, value.decode()] for name, value in members(data).items()]})
        opened.append({"name": f"new {case}", "directory_names": names, "archive": base64.b64encode(data).decode(),
                       **open_archive(data, names)})
        opened.append({"name": f"old {case}", "directory_names": names, "file": f"{case}.zip",
                       **open_archive((OLD / f"{case}.zip").read_bytes(), names)})
    for name, data, names in archives(root):
        opened.append({"name": name, "directory_names": names, "archive": base64.b64encode(data).decode(),
                       **open_archive(data, names)})
    NEW.mkdir(parents=True, exist_ok=True)
    save_json(NEW / "reference.json", {"library": library, "packed": packed, "opened": opened})
    write_manifest(NEW, source="Lumina-Layers e31d78c8 core/projects/materials.py, api/project_resources.py",
                   license=LICENSE)
    for item in opened:
        print(item["name"], "->", item.get("detail", {}).get("code", "ok"))


if __name__ == "__main__":
    {"old": write_old, "new": write_new}[sys.argv[1]]()
