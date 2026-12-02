# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for core/extractor.py and the ordinary LUT routes of api/routers/extractor.py.

    tools/oracle/run.sh python tools/oracle/gen_extractor.py

Runs upstream ec3df716. Writes tests/fixtures/extractor/:
  board.png   a calibration board photo made here: a 34 x 34 cell board (20 px cells, data cells coloured like
              generate_simulated_reference, padding grey), put into a 960 x 780 photo with cv2.warpPerspective,
              with a background gradient, a vignette and a colour cast. No outside image is used.
  cases.json  core functions (digests of arrays, LUT file bytes) and a list of HTTP requests to the extractor
              router run in order (FastAPI TestClient, only that router, its own SessionStore and FileRegistry).

Arrays are written as array_digest (oracle_common): SHA-256 of dtype, shape and C-order bytes. PNG files that a
response links to are decoded with Pillow and written the same way. LUT JSON files are written as the SHA-256 of
their bytes. Session ids are written "<session>", the workspace id "<workspace>", file ids "<file>", and this run's
folders "<dir>".
"""
from __future__ import annotations

import base64
import hashlib
import io
import json
import os
import re
import tempfile
from pathlib import Path
from typing import Any

import numpy as np
from oracle_common import DATA, FIXTURES, array_digest, deterministic, save_json, write_manifest

deterministic()

import cv2  # noqa: E402
from PIL import Image  # noqa: E402
from fastapi import FastAPI  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

import config  # noqa: E402
import core.extractor as ext  # noqa: E402
import api.routers.extractor as router_module  # noqa: E402
from api.dependencies import get_file_registry, get_session_store  # noqa: E402
from api.file_registry import FileRegistry  # noqa: E402
from api.session_store import SessionStore  # noqa: E402
from utils.lut_manager import LUTManager  # noqa: E402

OUT = FIXTURES / "extractor"

# Fresh working folder: the routes write "assets/temp_*.json" relative to it.
WORK = Path(tempfile.mkdtemp(prefix="extractor_", dir=DATA))
os.chdir(WORK)
LUT_FILE = str(WORK / "output" / "lumina_lut.json")
os.makedirs(WORK / "output", exist_ok=True)
config.LUT_FILE_PATH = LUT_FILE
ext.LUT_FILE_PATH = LUT_FILE
MASKS = [(str(WORK), "<dir>"), (str(Path(config.TEMP_DIR)), "<temp>")]
# A fresh Custom LUT folder, so that install-lut starts from an empty library on every run.
LUTManager.custom_lut_dir = classmethod(lambda cls: WORK / "lut-preset" / "Custom")


def mask(text: str) -> str:
    for value, name in MASKS:
        text = text.replace(value, name)
    return text


# ---------------------------------------------------------------- the photo

CELL = 20
GRID = 34


def simulated_color(i: int) -> np.ndarray:
    colors = {0: (250, 250, 250), 1: (220, 20, 60), 2: (255, 230, 0), 3: (0, 100, 240)}
    digits = []
    temp = i
    for _ in range(5):
        digits.append(temp % 4)
        temp //= 4
    return np.array([colors[d] for d in digits[::-1]], dtype=np.float64).sum(axis=0) / 5.0


def make_board() -> np.ndarray:
    board = np.full((GRID * CELL, GRID * CELL, 3), 90, dtype=np.uint8)
    for r in range(32):
        for c in range(32):
            color = simulated_color(r * 32 + c).astype(np.uint8)
            board[(r + 1) * CELL:(r + 2) * CELL, (c + 1) * CELL:(c + 2) * CELL] = color
    return board


QUAD = np.float32([[130, 90], [830, 70], [880, 700], [100, 730]])
PHOTO_W, PHOTO_H = 960, 780


def make_photo() -> tuple[np.ndarray, list[list[float]]]:
    board = make_board()
    side = GRID * CELL
    src = np.float32([[0, 0], [side, 0], [side, side], [0, side]])
    m = cv2.getPerspectiveTransform(src, QUAD)
    yy, xx = np.mgrid[0:PHOTO_H, 0:PHOTO_W]
    background = np.stack([60 + xx * 40 // PHOTO_W, 70 + yy * 30 // PHOTO_H, 65 + (xx + yy) * 20 // (PHOTO_W + PHOTO_H)], -1)
    photo = background.astype(np.uint8)
    warped = cv2.warpPerspective(board, m, (PHOTO_W, PHOTO_H))
    inside = cv2.warpPerspective(np.full((side, side), 255, np.uint8), m, (PHOTO_W, PHOTO_H)) > 127
    photo[inside] = warped[inside]
    r2 = ((xx - PHOTO_W / 2) / PHOTO_W) ** 2 + ((yy - PHOTO_H / 2) / PHOTO_H) ** 2
    vignette = 1.0 - 0.5 * r2
    tint = np.array([0.93, 1.0, 1.06])
    photo = np.clip(photo.astype(np.float64) * vignette[..., None] * tint, 0, 255).astype(np.uint8)
    centers = np.float32([[[CELL / 2, CELL / 2]], [[side - CELL / 2, CELL / 2]], [[side - CELL / 2, side - CELL / 2]],
                          [[CELL / 2, side - CELL / 2]]])
    corners = cv2.perspectiveTransform(centers, m).reshape(4, 2)
    return photo, [[float(x), float(y)] for x, y in corners]


def png_bytes(array: np.ndarray) -> bytes:
    buffer = io.BytesIO()
    Image.fromarray(array).save(buffer, "PNG")
    return buffer.getvalue()


photo, corner_floats = make_photo()
PHOTO_PNG = png_bytes(photo)
corners = [[int(round(x)), int(round(y))] for x, y in corner_floats]

# ---------------------------------------------------------------- core functions


def outcome(function, *args, **kwargs) -> dict[str, Any]:
    try:
        return {"result": function(*args, **kwargs)}
    except Exception as error:  # noqa: BLE001
        return {"error": {"type": type(error).__name__, "message": mask(str(error))}}


def digest_or_none(value) -> Any:
    if value is None:
        return None
    return array_digest(np.asarray(value))


def file_sha(path: str) -> str | None:
    return hashlib.sha256(Path(path).read_bytes()).hexdigest() if os.path.exists(path) else None


geometry = []
for params in [
    (32, 34, 1.0, 0.0, 0, 0, 1), (32, 34, 1.2, 0.2, 30, -30, 1), (32, 34, 0.8, -0.2, -7, 5, 1),
    (6, 8, 1.0, 0.0, 0, 0, 1), (36, 38, 1.1, 0.1, 3, 3, 1), (37, 39, 0.9, -0.1, 0, 0, 1), (32, 40, 1.0, 0.05, 0, 0, 4),
    (38, 40, 1.0, 0.0, 0, 0, 1), (1, 3, 1.0, 0.0, 0, 0, 1), (32, 34, 3.0, 0.9, 0, 0, 1),
]:
    cx, cy, roi = ext._compute_sampling_geometry(*params)
    geometry.append({"params": list(params), "centers_x": array_digest(cx), "centers_y": array_digest(cy),
                     "half_roi": array_digest(roi), "half_roi_values": sorted(set(int(v) for v in roi.ravel()))})

dark = np.full((40, 30, 3), 6, dtype=np.uint8)
rng = np.random.default_rng(1)
tiny = rng.integers(0, 256, size=(9, 13, 3), dtype=np.uint8)
gray_tinted = np.zeros((60, 80, 3), dtype=np.uint8)
gray_tinted[..., 0] = np.arange(80, dtype=np.uint8)[None, :] * 3
gray_tinted[..., 1] = 200
gray_tinted[..., 2] = np.arange(60, dtype=np.uint8)[:, None] * 4
WB_INPUTS = {"photo": photo, "dark": dark, "tiny": tiny, "gray_tinted": gray_tinted}
white_balance = {name: array_digest(ext.apply_auto_white_balance(image)) for name, image in WB_INPUTS.items()}

half = config.DST_SIZE / GRID / 2.0
dst = np.float32([[half, half], [config.DST_SIZE - half, half], [config.DST_SIZE - half, config.DST_SIZE - half],
                  [half, config.DST_SIZE - half]])
warped = cv2.warpPerspective(photo, cv2.getPerspectiveTransform(np.float32(corners), dst), (config.DST_SIZE, config.DST_SIZE))
brightness = {"warped": array_digest(warped), "corrected": array_digest(ext.apply_brightness_correction(warped)),
              "gray_tinted": array_digest(ext.apply_brightness_correction(np.ascontiguousarray(
                  np.tile(gray_tinted, (2, 2, 1)))))}

rotate = {label: digest_or_none(ext.rotate_image(photo, label))
          for label in ["左旋 90°", "Rotate Left 90°", "右旋 90°", "Rotate Right 90°", "other"]}

recipes = []
for mode, cells, page, full in [
    ("BW (Black & White)", 32, "Page 1", False), ("BW", 32, "Page 1", False), ("4-Color (RYBW)", 1024, "Page 1", False),
    ("4-Color (CMYW)", 1000, "Page 1", False), ("5-Color Extended", 1024, "Page 1", False),
    ("5-Color Extended", 1444, "Page 2", False), ("6-Color (CMYWGK 1296)", 1296, "Page 1", False),
    ("6-Color (RYBWGK 1296)", 1296, "Page 1", False), ("8-Color Max", 1369, "Page 1", False),
    ("8-Color Max", 1369, "Page 2", False), ("8-Color Max", 1369, "Page 9", False), ("8-Color Max", 1369, "Page 1", True),
    ("8-Color Max", 1369, "Page 24", True), ("8-Color Max", 1369, "Page 30", True), ("8-Color Max", 1369, "x", False),
]:
    stacks = ext._generate_recipes(mode, cells, page, eight_color_full_export=full)
    recipes.append({"mode": mode, "cells": cells, "page": page, "full": full, "digest": array_digest(stacks)})

EXTRACTIONS = [
    {"color_mode": "4-Color (RYBW)"},
    {"color_mode": "4-Color (CMYW)", "offset_x": 7, "offset_y": -4, "zoom": 1.05, "barrel": 0.08, "bright": True},
    {"color_mode": "4-Color (RYBW)", "auto_wb": True, "zoom": 0.92, "barrel": -0.1},
    {"color_mode": "4-Color (RYBW)", "auto_wb": True, "bright": True},
    {"color_mode": "BW (Black & White)"},
    {"color_mode": "6-Color (CMYWGK 1296)", "offset_x": -3},
    {"color_mode": "6-Color (RYBWGK 1296)"},
    {"color_mode": "5-Color Extended", "page_choice": "Page 1"},
    {"color_mode": "5-Color Extended", "page_choice": "Page 2"},
    {"color_mode": "8-Color Max", "page_choice": "Page 1"},
    {"color_mode": "8-Color Max", "page_choice": "Page 2", "zoom": 1.2, "barrel": 0.2},
    {"color_mode": "8-Color Max", "page_choice": "Page 3", "eight_color_full_export": True},
    {"color_mode": "4-Color (RYBW)", "zoom": 1.2, "barrel": 0.2, "offset_x": 30, "offset_y": 30},
]
extraction = []
for case in EXTRACTIONS:
    args = {"offset_x": 0, "offset_y": 0, "zoom": 1.0, "barrel": 0.0, "bright": False, **case}
    if os.path.exists(LUT_FILE):
        os.remove(LUT_FILE)
    vis, prev, path, status = ext.run_extraction(photo, corners, **args)
    extraction.append({"args": case, "vis": digest_or_none(vis), "preview": digest_or_none(prev),
                       "lut_path": mask(path) if path else path, "status": status, "lut_sha256": file_sha(LUT_FILE)})
extraction_errors = [
    {"case": "no image", "result": list(ext.run_extraction(None, corners, 0, 0, 1.0, 0.0, False))},
    {"case": "three points", "result": list(ext.run_extraction(photo, corners[:3], 0, 0, 1.0, 0.0, False))},
]

# manual_fix_cell and probe_lut_cell on the 4-colour LUT, then on an 8-colour page file.
ext.run_extraction(photo, corners, 0, 0, 1.0, 0.0, False, color_mode="4-Color (RYBW)")
FIX_CASES: list[dict[str, Any]] = [
    {"row_index": 5, "color_input": "#ff0000"},
    {"coord": [3, 4], "color_input": "rgb(10, 20, 30)"},
    {"coord": [31, 31], "color_input": "rgba(1.5, 2.7, 300, 0.5)"},
    {"row_index": 7, "color_input": "00ff7f"},
    {"row_index": 8, "color_input": "#zz0000"},
    {"row_index": 8, "color_input": "rgb(1,2)"},
    {"row_index": 8, "color_input": "#abc"},
    {"row_index": 1024, "color_input": "#000000"},
    {"row_index": -1, "color_input": "#000000"},
    {"coord": [32, 0], "color_input": "#000000"},
    {"coord": None, "color_input": "#000000"},
    {"row_index": 9, "color_input": "#123456", "page": ["4-Color (RYBW)", "Page 1"]},
    {"coord": [2, 2], "color_input": "#654321", "page": ["4-Color (RYBW)", "Page 1"]},
    {"coord": [33, 2], "color_input": "#654321", "page": ["4-Color (RYBW)", "Page 1"]},
    {"row_index": 3, "color_input": "#010203", "lut_path": "missing.json"},
]


def run_fix(case: dict[str, Any], lut_path: str) -> dict[str, Any]:
    page_layout = None
    if "page" in case:
        page_layout = ext.resolve_extraction_page_layout(case["page"][0], page=case["page"][1])
    kwargs = {"coord": tuple(case["coord"]) if case.get("coord") else None, "color_input": case["color_input"],
              "lut_path": case.get("lut_path", lut_path), "row_index": case.get("row_index"),
              "page_layout": page_layout}
    try:
        preview, message = ext.manual_fix_cell(**kwargs)
    except Exception as error:  # noqa: BLE001
        return {"case": case, "error": {"type": type(error).__name__, "message": mask(str(error))}}
    return {"case": case, "preview": digest_or_none(preview), "message": message, "lut_sha256": file_sha(lut_path)}


manual_fix = [run_fix(case, LUT_FILE) for case in FIX_CASES]
probe = [{"click": click, "result": [mask(str(v)) if isinstance(v, str) else v for v in
                                     ext.probe_lut_cell(LUT_FILE, tuple(click))]}
         for click in [(0, 0), (100, 37), (511, 511), (600, -5)]]
probe.append({"click": [1, 1], "path": "missing.json", "result": list(ext.probe_lut_cell("missing.json", (1, 1)))})
for item in probe:
    if isinstance(item["result"][2], tuple):
        item["result"][2] = list(item["result"][2])

ext.run_extraction(photo, corners, 0, 0, 1.0, 0.0, False, color_mode="8-Color Max", page_choice="Page 2")
pages_dir = WORK / "pages"
pages_dir.mkdir()
page_file = str(pages_dir / "temp_8c_page_2.json")
rgb, stacks, metadata = LUTManager.load_lut_with_metadata(LUT_FILE)
LUTManager.save_keyed_json(page_file, rgb, stacks, metadata)
eight_fix = run_fix({"row_index": 40, "color_input": "#0a0b0c",
                     "page": ["8-Color Max", "Page 2"]}, page_file)
eight_fix["assets_copy_sha256"] = file_sha(str(WORK / "assets" / "temp_8c_page_2.json"))
manual_fix.append(eight_fix)

draw = []
for mode, page in [("4-Color (RYBW)", None), ("4-Color (CMYW)", None), ("BW (Black & White)", None),
                   ("8-Color Max", None), ("6-Color (RYBWGK 1296)", None), ("5-Color Extended", "Page 1"),
                   ("5-Color Extended", "Page 2")]:
    points = corners + [[400, 400]]
    draw.append({"mode": mode, "page": page, "digest": array_digest(ext.draw_corner_points(photo, points, mode, page))})

core = {
    "geometry": geometry, "white_balance": white_balance, "brightness": brightness, "rotate": rotate,
    "recipes": recipes, "extraction": extraction, "extraction_errors": extraction_errors, "manual_fix": manual_fix,
    "probe": probe, "draw_corner_points": draw,
    "simulated_reference": array_digest(ext.generate_simulated_reference()),
    "constants": {"EIGHT_COLOR_FULL_TOTAL_PAGES": ext.EIGHT_COLOR_FULL_TOTAL_PAGES, "CELL_SIZE": config.CELL_SIZE},
}

# ---------------------------------------------------------------- routes

store = SessionStore()
registry = FileRegistry()
app = FastAPI()
app.include_router(router_module.router)
app.dependency_overrides[get_session_store] = lambda: store
app.dependency_overrides[get_file_registry] = lambda: registry
client = TestClient(app, base_url="http://127.0.0.1:8000")

ids: dict[str, str] = {}
FILE_URL = re.compile(r"/api/files/([0-9a-f-]+)")


def name_id(value: str, kind: str) -> str:
    if value not in ids:
        ids[value] = f"<{kind}{sum(1 for v in ids.values() if v.startswith('<' + kind))}>"
    return ids[value]


def describe_file(file_id: str) -> dict[str, Any]:
    resolved = registry.resolve(file_id)
    if resolved is None:
        return {"missing": True}
    path, filename = resolved
    data = Path(path).read_bytes()
    info: dict[str, Any] = {"filename": filename}
    if filename.endswith(".png"):
        info["pixels"] = array_digest(np.asarray(Image.open(io.BytesIO(data))))
    else:
        info["sha256"] = hashlib.sha256(data).hexdigest()
    return info


def normalize(value: Any, files: dict[str, Any]) -> Any:
    if isinstance(value, dict):
        return {k: normalize(v, files) for k, v in value.items()}
    if isinstance(value, list):
        return [normalize(v, files) for v in value]
    if isinstance(value, str):
        match = FILE_URL.fullmatch(value)
        if match:
            key = name_id(match.group(1), "file")
            files[key] = describe_file(match.group(1))
            return f"/api/files/{key}"
        if value in ids:
            return ids[value]
        return mask(value)
    return value


def session_lut_sha(session_id: str) -> str | None:
    data = store.get(session_id)
    if not data or not data.get("lut_path"):
        return None
    path = data["lut_path"]
    if not os.path.exists(path):
        return None
    # save_keyed_json writes the file's stem as "name". A merged session's LUT is the download copy, whose name is
    # random (tempfile.mkstemp), so the name is written "<stem>" when it is the stem of the session's LUT path.
    text = Path(path).read_text(encoding="utf-8")
    text = text.replace(f'"name": {json.dumps(Path(path).stem, ensure_ascii=False)}', '"name": "<stem>"', 1)
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


requests_log: list[dict[str, Any]] = []


def call(name: str, method: str, url: str, *, session_key: str | None = None, **kwargs) -> dict[str, Any]:
    response = client.request(method, url, **kwargs)
    body = response.json()
    if response.status_code == 422 and isinstance(body.get("detail"), list):
        body = {"detail": [{"type": d["type"], "loc": d["loc"], "msg": d["msg"]} for d in body["detail"]]}
    if isinstance(body, dict):
        if isinstance(body.get("session_id"), str):
            name_id(body["session_id"], "session")
        if isinstance(body.get("workspace_session_id"), str):
            name_id(body["workspace_session_id"], "workspace")
    files: dict[str, Any] = {}
    entry = {"name": name, "status": response.status_code, "body": normalize(body, files), "files": files}
    sid = body.get("session_id") if isinstance(body, dict) else None
    if session_key:
        sid = session_key
    if isinstance(sid, str):
        entry["session_lut_sha256"] = session_lut_sha(sid)
        session = store.get(sid) or {}
        entry["session"] = {k: mask(str(v)) if k in ("lut_path", "project_extractor_pages_dir") else v
                            for k, v in session.items() if k in ("color_mode", "page", "eight_color_full_export",
                                                                 "project_extractor_merged")}
    requests_log.append(entry)
    return body


def form(**fields: Any) -> dict[str, str]:
    base = {"corner_points": json.dumps(corners)}
    base.update({k: (json.dumps(v) if k == "corner_points" else str(v).lower() if isinstance(v, bool) else str(v))
                 for k, v in fields.items()})
    return base


def image_file(name: str = "board.png") -> dict[str, Any]:
    return {"image": (name, PHOTO_PNG, "image/png")}


call("rotate default", "POST", "/api/extractor/rotate", files=image_file())
call("rotate cw", "POST", "/api/extractor/rotate", params={"direction": " CW "}, files=image_file())
call("rotate bad", "POST", "/api/extractor/rotate", params={"direction": "up"}, files=image_file())
call("rotate not image", "POST", "/api/extractor/rotate", files={"image": ("x.png", b"not an image", "image/png")})
call("preview-wb", "POST", "/api/extractor/preview-wb", files=image_file())

call("extract bad json", "POST", "/api/extractor/extract", data={"corner_points": "[[1,2],"}, files=image_file())
call("extract three points", "POST", "/api/extractor/extract", data=form(corner_points=corners[:3]), files=image_file())
call("extract bad point", "POST", "/api/extractor/extract", data=form(corner_points=[[1, "a"], [2, 3], [4, 5], [6, 7]]),
     files=image_file())
call("extract no image", "POST", "/api/extractor/extract", data=form())
call("extract bad zoom", "POST", "/api/extractor/extract", data=form(zoom="abc"), files=image_file())

main = call("extract 4-color", "POST", "/api/extractor/extract",
            data=form(corner_points=corner_floats, color_mode="4-Color (RYBW)", offset_x=2, zoom=1.01,
                      distortion=0.02, vignette_correction=True), files=image_file())
sid = main["session_id"]
call("resolve-cell", "POST", "/api/extractor/resolve-cell", json={"session_id": sid, "x": 0.51, "y": 0.27},
     session_key=sid)
call("resolve-cell edge", "POST", "/api/extractor/resolve-cell", json={"session_id": sid, "x": 1.0, "y": 0.5},
     session_key=sid)
call("resolve-cell card", "POST", "/api/extractor/resolve-cell", json={"session_id": sid, "x": 0.5, "y": 0.5,
                                                                        "card_index": 3}, session_key=sid)
call("resolve-cell unknown", "POST", "/api/extractor/resolve-cell", json={"session_id": "nope", "x": 0.5, "y": 0.5})
call("manual-fix row", "POST", "/api/extractor/manual-fix",
     json={"session_id": sid, "row_index": 17, "override_color": "#11aa22"}, session_key=sid)
call("manual-fix coord", "POST", "/api/extractor/manual-fix",
     json={"session_id": sid, "cell_coord": [1, 2], "override_color": "rgb(5, 6, 7)"}, session_key=sid)
call("manual-fix bad color", "POST", "/api/extractor/manual-fix",
     json={"session_id": sid, "row_index": 1, "override_color": "#gg0000"}, session_key=sid)
call("manual-fix out of range", "POST", "/api/extractor/manual-fix",
     json={"session_id": sid, "row_index": 5000, "override_color": "#000000"}, session_key=sid)
call("manual-fix no locator", "POST", "/api/extractor/manual-fix", json={"session_id": sid, "override_color": "#000000"})
call("manual-fix nothing", "POST", "/api/extractor/manual-fix", json={"row_index": 1, "override_color": "#000000"})
call("manual-fix unknown", "POST", "/api/extractor/manual-fix",
     json={"session_id": "nope", "row_index": 1, "override_color": "#000000"})
call("confirm blank", "POST", "/api/extractor/confirm-palette",
     json={"session_id": sid, "palette": [{"color": "  ", "material": "PLA"}]})
call("confirm unknown", "POST", "/api/extractor/confirm-palette",
     json={"session_id": "nope", "palette": [{"color": "White"}]})
call("confirm empty", "POST", "/api/extractor/confirm-palette", json={"session_id": sid, "palette": []})
call("install before confirm", "POST", f"/api/extractor/{sid}/install-lut", session_key=sid)
call("confirm", "POST", "/api/extractor/confirm-palette", json={
    "session_id": sid, "manufacturer": "  bambu lab ", "type": "",
    "palette": [{"color": "White", "material": " PETG ", "hex_color": "#ffffff", "color_name": " Jade "},
                {"color": "Red", "material": "", "color_name": "  "}, {"color": "Yellow"},
                {"color": "Blue", "material": "PLA Matte"}]}, session_key=sid)
call("install", "POST", f"/api/extractor/{sid}/install-lut", session_key=sid)
call("install again", "POST", f"/api/extractor/{sid}/install-lut", session_key=sid)
call("install unknown", "POST", "/api/extractor/nope/install-lut")
installed = sorted(p.name for p in LUTManager.custom_lut_dir().glob("*.json"))

call("merge 5c missing", "POST", "/api/extractor/merge-5color-extended")
call("merge 8c missing", "POST", "/api/extractor/merge-8color", json={"eight_color_full_export": True})
first = call("extract 5c page 1", "POST", "/api/extractor/extract",
             data=form(color_mode="5-Color Extended", page="Page 1", workspace_session_id="new"), files=image_file())
workspace = first["workspace_session_id"]
call("extract 5c page 2", "POST", "/api/extractor/extract",
     data=form(color_mode="5-Color Extended", page="Page 2", workspace_session_id=workspace, auto_wb=True),
     files=image_file())
call("merge 5c unknown workspace", "POST", "/api/extractor/merge-5color-extended",
     params={"workspace_session_id": "nope"})
merged5 = call("merge 5c", "POST", "/api/extractor/merge-5color-extended", params={"workspace_session_id": workspace})
call("manual-fix merged 5c", "POST", "/api/extractor/manual-fix",
     json={"session_id": merged5["session_id"], "row_index": 2000, "override_color": "#102030"},
     session_key=merged5["session_id"])
call("resolve-cell merged 5c", "POST", "/api/extractor/resolve-cell",
     json={"session_id": merged5["session_id"], "x": 0.2, "y": 0.9, "card_index": 1})

p1 = call("extract 8c page 1", "POST", "/api/extractor/extract",
          data=form(color_mode="8-Color Max", page="Page 1"), files=image_file())
call("manual-fix 8c page 1", "POST", "/api/extractor/manual-fix",
     json={"session_id": p1["session_id"], "row_index": 100, "override_color": "#a0b0c0"}, session_key=p1["session_id"])
call("extract 8c page 2", "POST", "/api/extractor/extract",
     data=form(color_mode="8-Color Max", page="Page 2", offset_y=-3), files=image_file())
call("merge 8c", "POST", "/api/extractor/merge-8color")
call("extract 6c rybw", "POST", "/api/extractor/extract",
     data=form(color_mode="6-Color (RYBWGK 1296)"), files=image_file())
call("extract bw", "POST", "/api/extractor/extract", data=form(color_mode="BW"), files=image_file())
call("extract legacy mode", "POST", "/api/extractor/extract", data=form(color_mode="CMYW"), files=image_file())

routes = {"corners": corners, "corner_floats": corner_floats, "requests": requests_log, "installed": installed,
          "assets": sorted(p.name for p in (WORK / "assets").glob("*"))}

OUT.mkdir(parents=True, exist_ok=True)
(OUT / "board.png").write_bytes(PHOTO_PNG)
save_json(OUT / "cases.json", {
    "inputs": {name: base64.b64encode(png_bytes(image)).decode() for name, image in WB_INPUTS.items() if name != "photo"},
    "core": core, "routes": routes,
})
write_manifest(OUT, source="tools/oracle/gen_extractor.py (made here, upstream ec3df716)",
               license="AGPL-3.0-only")
print("ok", len(requests_log), "requests")
