# SPDX-License-Identifier: AGPL-3.0-only
"""Reference responses of the material library routes DELETE/PATCH /api/extractor/gradient-card-materials/{dir},
POST /api/extractor/gradient-card-materials/export and POST /api/extractor/gradient-card-materials/import
(api/routers/single_stage.py).

    ORACLE_DATA=extractor-material-edit tools/oracle/run.sh python tools/oracle/gen_extractor_material_edit.py

The library starts as a copy of tests/fixtures/extractor_materials/materials (read only). The cases run in order
through an in-process FastAPI client on 127.0.0.1, because they change the library; after each case the library's
files are recorded (JSON parsed, other files as SHA-256). _now_iso() is fixed to NOW_ISO. Exported ZIP files are
recorded as their entry names and contents, and also kept as upload inputs in tests/fixtures/extractor_material_edit.
Writes tests/fixtures/extractor_material_edit/expected.json. The comparison rules are in
web/test/extractor_material_edit.test.ts.
"""
from __future__ import annotations

import hashlib
import io
import json
import re
import shutil
import zipfile
from pathlib import Path
from typing import Any

from oracle_common import DATA, FIXTURES, deterministic

deterministic()

from fastapi import FastAPI  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from api import dependencies  # noqa: E402
from api.routers import single_stage as single_stage_router  # noqa: E402
from core import material_lut_synthesis  # noqa: E402
from core.single_stage import material_files  # noqa: E402

SOURCE = FIXTURES / "extractor_materials" / "materials"
OUT = FIXTURES / "extractor_material_edit"
WORK = DATA / "library"
NOW_ISO = "2026-01-02T00:00:00+00:00"


def snapshot() -> dict[str, Any]:
    files: dict[str, Any] = {}
    for path in sorted(WORK.rglob("*")):
        if not path.is_file():
            continue
        key = path.relative_to(WORK).as_posix()
        data = path.read_bytes()
        if path.suffix == ".json":
            try:
                files[key] = {"json": json.loads(data.decode("utf-8"))}
                continue
            except (UnicodeDecodeError, json.JSONDecodeError):
                pass
        files[key] = {"sha256": hashlib.sha256(data).hexdigest()}
    return files


def zip_contents(data: bytes) -> list[dict[str, Any]]:
    entries = []
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        for info in archive.infolist():
            raw = archive.read(info)
            item: dict[str, Any] = {"name": info.filename}
            if info.filename.endswith(".json"):
                item["json"] = json.loads(raw.decode("utf-8"))
            else:
                item["sha256"] = hashlib.sha256(raw).hexdigest()
            entries.append(item)
    return entries


def masked(text: str) -> Any:
    text = re.sub(r"/api/files/[0-9a-f-]{32,36}", "/api/files/<id>", text)
    text = re.sub(r"lumina_materials_(\d+)_\d{8}_\d{6}\.zip", r"lumina_materials_\1_<timestamp>.zip", text)
    for bad in ("/Users/", "/private/", "/var/folders/", str(WORK)):
        if bad in text:
            raise RuntimeError(f"local path in a response: {bad}")
    return json.loads(text)


def unsafe_zip() -> bytes:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        archive.writestr("../evil/material.json", "{}")
    return buffer.getvalue()


def main() -> None:
    shutil.rmtree(WORK, ignore_errors=True)
    shutil.copytree(SOURCE, WORK)
    shutil.rmtree(OUT, ignore_errors=True)
    OUT.mkdir(parents=True)
    material_files.MATERIALS_DIR = str(WORK)
    material_lut_synthesis.MATERIALS_DIR = str(WORK)
    material_files._now_iso = lambda: NOW_ISO
    registry = dependencies.get_file_registry()
    app = FastAPI()
    app.include_router(single_stage_router.router)
    client = TestClient(app, base_url="http://127.0.0.1:8000")
    uploads: dict[str, bytes] = {"unsafe.zip": unsafe_zip(), "garbage.zip": b"not a zip"}
    cases: list[dict[str, Any]] = []

    def run(label: str, method: str, path: str, *, json_body: Any = None, files: list[tuple[str, str]] | None = None,
            export_as: str | None = None) -> None:
        kwargs: dict[str, Any] = {}
        if json_body is not None:
            kwargs["json"] = json_body
        if files is not None:
            kwargs["files"] = [("archives", (name, uploads[source], "application/zip")) for name, source in files]
        response = client.request(method, path, **kwargs)
        case: dict[str, Any] = {"label": label, "method": method, "path": path, "status": response.status_code,
                                "body": masked(response.text)}
        if json_body is not None:
            case["json"] = json_body
        if files is not None:
            case["files"] = files
        body = response.json()
        if response.status_code == 200 and "download_url" in body:
            entry = registry.resolve(body["download_url"].rsplit("/", 1)[-1])
            data = Path(entry[0] if isinstance(entry, tuple) else entry["path"]).read_bytes()
            case["zip"] = zip_contents(data)
            if export_as:
                uploads[export_as] = data
                (OUT / export_as).write_bytes(data)
        if response.status_code == 200 and "material" in body:
            case["registered"] = [body["material"].get("material_file_url") is not None,
                                  body["material"].get("stage_a_params_url") is not None]
        case["library"] = snapshot()
        cases.append(case)

    base = "/api/extractor/gradient-card-materials"
    # PATCH
    run("patch rename", "PATCH", f"{base}/Generic White",
        json_body={"material_name": "  Generic White 2 ", "brand": " Acme ", "estimated_rgb": [1, 2, 3]})
    run("patch keep rgb", "PATCH", f"{base}/eSUN/PETG Blue", json_body={"material_name": "PETG Blue", "brand": None})
    run("patch blank name", "PATCH", f"{base}/eSUN/PETG Blue", json_body={"material_name": "  "})
    run("patch bad rgb length", "PATCH", f"{base}/eSUN/PETG Blue", json_body={"material_name": "x", "estimated_rgb": [1, 2]})
    run("patch rgb out of range", "PATCH", f"{base}/eSUN/PETG Blue",
        json_body={"material_name": "x", "estimated_rgb": [1, 2, 256]})
    run("patch missing", "PATCH", f"{base}/Nope", json_body={"material_name": "x"})
    run("patch dotdot", "PATCH", f"{base}/eSUN/../Generic White", json_body={"material_name": "x"})
    run("patch broken archive", "PATCH", f"{base}/Broken", json_body={"material_name": "x"})
    # export
    run("export two", "POST", f"{base}/export",
        json_body={"directory_names": ["Generic White", "Bambu Lab/PLA Basic Red"]}, export_as="two.zip")
    run("export one", "POST", f"{base}/export", json_body={"directory_names": [" eSUN/PETG Blue "]}, export_as="one.zip")
    run("export empty", "POST", f"{base}/export", json_body={"directory_names": []})
    run("export blank", "POST", f"{base}/export", json_body={"directory_names": ["a", " "]})
    run("export missing", "POST", f"{base}/export", json_body={"directory_names": ["Nope"]})
    # DELETE
    run("delete", "DELETE", f"{base}/Bambu Lab/PLA Basic Red")
    run("delete again", "DELETE", f"{base}/Bambu Lab/PLA Basic Red")
    run("delete dotdot", "DELETE", f"{base}/a/../b")
    run("delete broken archive", "DELETE", f"{base}/Broken")
    # import
    run("import two", "POST", f"{base}/import", files=[("two.zip", "two.zip")])
    run("import not zip name", "POST", f"{base}/import", files=[("two.txt", "two.zip")])
    run("import garbage", "POST", f"{base}/import", files=[("garbage.zip", "garbage.zip")])
    run("import unsafe", "POST", f"{base}/import", files=[("unsafe.zip", "unsafe.zip")])
    run("import rollback", "POST", f"{base}/import", files=[("one.zip", "one.zip"), ("garbage.zip", "garbage.zip")])
    run("import one", "POST", f"{base}/import", files=[("one.zip", "one.zip")])

    for name in ("unsafe.zip", "garbage.zip"):
        (OUT / name).write_bytes(uploads[name])
    text = json.dumps({"now": NOW_ISO, "cases": cases}, ensure_ascii=False, indent=1)
    for bad in ("/Users/", "/private/", "/var/folders/"):
        if bad in text:
            raise RuntimeError(f"local path in the reference: {bad}")
    (OUT / "expected.json").write_text(text + "\n", encoding="utf-8")


main()
