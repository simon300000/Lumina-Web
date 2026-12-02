# SPDX-License-Identifier: AGPL-3.0-only
"""Reference responses of POST /api/extractor/save-gradient-card-material (api/routers/single_stage.py).

    ORACLE_DATA=extractor-material-save tools/oracle/run.sh python tools/oracle/gen_extractor_material_save.py

The library starts as a copy of tests/fixtures/extractor_materials/materials (read only). Sessions hold a computed
gradient-card result made here (the keys that extract-gradient-card-stage-a writes); its material summary has no fit
samples, so a merge aggregates by mean and never calls _fit_component. The cases run in order through an in-process
FastAPI client on 127.0.0.1; after each case the library's files are recorded. _now_iso() is fixed to NOW_ISO.
Writes tests/fixtures/extractor_material_save/expected.json. The comparison rules are in
web/test/extractor_material_save.test.ts.
"""
from __future__ import annotations

import copy
import hashlib
import json
import re
import shutil
from typing import Any

from oracle_common import DATA, FIXTURES, deterministic

deterministic()

from fastapi import FastAPI  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from api.dependencies import get_session_store  # noqa: E402
from api.routers import single_stage as single_stage_router  # noqa: E402
from core import material_lut_synthesis  # noqa: E402
from core.single_stage import material_files  # noqa: E402

SOURCE = FIXTURES / "extractor_materials" / "materials"
OUT = FIXTURES / "extractor_material_save"
WORK = DATA / "library"
NOW_ISO = "2026-01-02T00:00:00+00:00"


def stage_a(name: str, E: list[float], k: list[float], white: list[float]) -> dict[str, Any]:
    return {
        "meta": {"material_name": name, "schema_version": "1.0"},
        "parameters": {"channels": [{"color_name": name, "E": E, "k": k}],
                       "substrates": [{"substrate_id": "white", "C0": white},
                                      {"substrate_id": "black", "C0": [0.02, 0.025, 0.03]}]},
        "validation": {"overall": {"mean_delta_e": 1.0}},
    }


def result(name: str, E: list[float], k: list[float], white: list[float], *, image_source: str = "raw",
           captured: str = "2026-01-01T10:00:00+00:00") -> dict[str, Any]:
    return {
        "gradient_card_stage_a_params": stage_a(name, E, k, white),
        "gradient_card_fit_summary": {
            "colors": [name], "warnings": [],
            "overall_validation": {"mean_delta_e": 1.2, "max_delta_e": 2.4, "rmse_linear": 0.01,
                                   "channel_rmse": [0.01, 0.02, 0.03]},
        },
        "gradient_card_material_summary": {"estimated_rgb": [200, 30, 40], "layer_height_mm": 0.04,
                                           "captured_at": captured},
        "gradient_card_source_summary": {"image_source": image_source, "white_detected_orientation": "up",
                                         "black_detected_orientation": "down"},
    }


SESSIONS: dict[str, dict[str, Any]] = {
    "s-red": result("Red", [0.6, 0.1, 0.12], [3.0, 5.0, 4.0], [0.86, 0.88, 0.9]),
    "s-red2": result("Red", [0.62, 0.11, 0.13], [3.1, 5.2, 4.1], [0.87, 0.88, 0.91]),
    "s-restored": result("Red", [0.6, 0.1, 0.12], [3.0, 5.0, 4.0], [0.86, 0.88, 0.9], image_source="restored"),
    "s-empty": {"gradient_card_stage_a_params": {"x": 1}},
}


def snapshot() -> dict[str, Any]:
    files: dict[str, Any] = {}
    for path in sorted(WORK.rglob("*")):
        if not path.is_file() or path.name == "refresh.lock":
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


def masked(text: str) -> Any:
    text = re.sub(r"/api/files/[0-9a-f-]{32,36}", "/api/files/<id>", text)
    for bad in ("/Users/", "/private/", "/var/folders/", str(WORK)):
        if bad in text:
            raise RuntimeError(f"local path in a response: {bad}")
    return json.loads(text)


def main() -> None:
    shutil.rmtree(WORK, ignore_errors=True)
    shutil.copytree(SOURCE, WORK)
    material_files.MATERIALS_DIR = str(WORK)
    material_lut_synthesis.MATERIALS_DIR = str(WORK)
    material_files._now_iso = lambda: NOW_ISO
    store = get_session_store()
    for session_id, data in SESSIONS.items():
        store.create(session_id)
        for key, value in data.items():
            store.put(session_id, key, copy.deepcopy(value))
    app = FastAPI()
    app.include_router(single_stage_router.router)
    client = TestClient(app, base_url="http://127.0.0.1:8000")
    cases: list[dict[str, Any]] = []

    def run(label: str, form: dict[str, str]) -> None:
        response = client.post("/api/extractor/save-gradient-card-material", data=form)
        case = {"label": label, "form": form, "status": response.status_code, "body": masked(response.text),
                "library": snapshot()}
        cases.append(case)

    run("missing session", {"session_id": "nope", "material_name": "x"})
    run("blank name", {"session_id": "s-red", "material_name": "  "})
    run("no result", {"session_id": "s-empty", "material_name": "x"})
    run("missing name field", {"session_id": "s-red"})
    run("new", {"session_id": "s-red", "material_name": " Red ", "brand": " Acme "})
    run("new again, same name", {"session_id": "s-red", "material_name": "Red", "brand": "Acme"})
    run("new without brand", {"session_id": "s-red2", "material_name": "Red"})
    run("merge", {"session_id": "s-red2", "material_name": "Red", "target_directory_name": "Acme/Red"})
    run("merge, odd mode", {"session_id": "s-red", "material_name": "Red", "target_directory_name": " Acme/Red ",
                            "save_mode": "SIDEWAYS"})
    run("override", {"session_id": "s-red2", "material_name": "Red 2", "target_directory_name": "Acme/Red",
                     "save_mode": " Override "})
    run("merge other image source", {"session_id": "s-restored", "material_name": "Red",
                                     "target_directory_name": "Acme/Red"})
    run("target missing", {"session_id": "s-red", "material_name": "Red", "target_directory_name": "Nope"})
    run("target unsafe", {"session_id": "s-red", "material_name": "Red", "target_directory_name": "../x"})
    run("target broken archive", {"session_id": "s-red", "material_name": "Red", "target_directory_name": "Broken"})

    OUT.mkdir(parents=True, exist_ok=True)
    text = json.dumps({"now": NOW_ISO, "sessions": SESSIONS, "cases": cases}, ensure_ascii=False, indent=1)
    for bad in ("/Users/", "/private/", "/var/folders/"):
        if bad in text:
            raise RuntimeError(f"local path in the reference: {bad}")
    (OUT / "expected.json").write_text(text + "\n", encoding="utf-8")


main()
