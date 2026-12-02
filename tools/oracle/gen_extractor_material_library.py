# SPDX-License-Identifier: AGPL-3.0-only
"""Reference responses of GET /api/extractor/gradient-card-materials (api/routers/single_stage.py).

    ORACLE_DATA=extractor-materials tools/oracle/run.sh python tools/oracle/gen_extractor_material_library.py

Writes a small material library to tests/fixtures/extractor_materials/materials (read by the Web test as the
user's "materials/") and records the route's responses through an in-process FastAPI client on 127.0.0.1.
Writes tests/fixtures/extractor_materials/expected.json. The comparison rules are in
web/test/extractor_material_library.test.ts.
"""
from __future__ import annotations

import json
import os
import re
import shutil
from typing import Any

from oracle_common import FIXTURES, deterministic

deterministic()

from fastapi import FastAPI  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from api.routers import single_stage as single_stage_router  # noqa: E402
from core import material_lut_synthesis  # noqa: E402
from core.single_stage import material_files  # noqa: E402

OUT = FIXTURES / "extractor_materials"
MATERIALS = OUT / "materials"
# Every file gets this modification time (2026-01-01T00:00:00Z).
FILE_MTIME = 1767225600
# The current time of _now_iso(): an archive without updated_at or created_at gets it as its seeded run's captured_at.
NOW_ISO = "2026-01-02T00:00:00+00:00"


def stage_a(E: list[float], k: list[float], C0: list[float]) -> dict[str, Any]:
    return {"parameters": {"channels": [{"color_name": "x", "E": E, "k": k}],
                           "substrates": [{"substrate_id": "white", "C0": C0},
                                          {"substrate_id": "black", "C0": [0.02, 0.02, 0.03]}]}}


def write(path, value: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2), encoding="utf-8")


def make_library() -> None:
    shutil.rmtree(MATERIALS, ignore_errors=True)
    archives: dict[str, dict[str, Any]] = {
        "Bambu Lab/PLA Basic Red": {
            "material_name": "PLA Basic Red", "brand": " bambu lab ", "material_type": "PLA",
            "created_at": "2026-01-02T03:04:05+00:00", "updated_at": "2026-01-03T03:04:05+00:00",
            "material_summary": {"estimated_rgb": [200, 30, 40], "layer_height_mm": 0.04, "mean_delta_e": 1.25},
            "display": {"name": "Red"},
        },
        "Generic White": {
            "material_name": "Generic White", "material_summary": {"estimated_rgb": [245, 245, 240]},
        },
        "eSUN/PETG Blue": {
            "material_name": "PETG Blue", "brand": "esun", "material_type": " PETG ",
            "material_summary": {"estimated_rgb": [20, 40, 220], "layer_height_mm": 0.08},
            "verification_count": 2,
        },
        "Brandless/Blank brand": {"material_name": "Blank brand", "brand": "   "},
        "Odd/Number brand": {"material_name": "Number brand", "brand": 7},
    }
    for directory, archive in archives.items():
        write(MATERIALS / directory / "material.json", archive)
        write(MATERIALS / directory / "stage_A_parameters.json", stage_a([0.6, 0.1, 0.12], [3.0, 5.0, 4.0],
                                                                          [0.86, 0.88, 0.9]))
    # An unreadable archive and an internal directory.
    (MATERIALS / "Broken").mkdir(parents=True)
    (MATERIALS / "Broken" / "material.json").write_text("{", encoding="utf-8")
    write(MATERIALS / "_solver_cache" / "x" / "material.json", {"material_name": "cache"})
    for path in MATERIALS.rglob("*"):
        if path.is_file():
            os.utime(path, (FILE_MTIME, FILE_MTIME))


def masked(text: str) -> Any:
    text = re.sub(r"/api/files/[0-9a-f-]{32,36}", "/api/files/<id>", text)
    if "/Users/" in text or "/private/" in text or "/var/folders/" in text:
        raise RuntimeError("local path in a response")
    return json.loads(text)


def main() -> None:
    make_library()
    material_files._now_iso = lambda: NOW_ISO
    material_files.MATERIALS_DIR = str(MATERIALS)
    material_lut_synthesis.MATERIALS_DIR = str(MATERIALS)
    app = FastAPI()
    app.include_router(single_stage_router.router)
    client = TestClient(app, base_url="http://127.0.0.1:8000")
    cases = []
    for label, params in [("default", None), ("with file urls", {"include_file_urls": "true"}),
                          ("include_file_urls=no", {"include_file_urls": "no"}),
                          ("include_file_urls=abc", {"include_file_urls": "abc"})]:
        response = client.get("/api/extractor/gradient-card-materials", params=params)
        cases.append({"label": label, "params": params, "status": response.status_code,
                      "body": masked(response.text)})
    # An empty library: the root does not exist.
    material_files.MATERIALS_DIR = str(OUT / "missing")
    material_lut_synthesis.MATERIALS_DIR = str(OUT / "missing")
    response = client.get("/api/extractor/gradient-card-materials")
    cases.append({"label": "no library", "params": None, "status": response.status_code,
                  "body": masked(response.text), "library": "missing"})
    text = json.dumps({"cases": cases}, ensure_ascii=False, indent=1)
    (OUT / "expected.json").write_text(text + "\n", encoding="utf-8")


main()
