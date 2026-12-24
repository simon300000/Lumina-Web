# SPDX-License-Identifier: AGPL-3.0-only
"""POST /api/extractor/extract-single-stage and /fit-stage-a of the original server. Started by
gen_single_stage_routes.mjs.

    tools/oracle/run.sh python tools/oracle/gen_single_stage_routes.py <server port> <output dir>

The standard install has no reference/ChromaPrint3D, so a valid dataset ends in FileNotFoundError and
HTTP 500 (the user decided not to port ChromaPrint3D; the Web version keeps these answers). The cases
cover every answer before that point. Each record is the request, the status and the JSON body. Session
ids of this run are written as "<varies:session:N>". All inputs are made here or are files of
tests/fixtures/numerics/gradient_fit/inputs (for one gradient card session).
"""
from __future__ import annotations

import io
import json
import sys
import zipfile
from pathlib import Path
from typing import Any

import httpx
from oracle_common import FIXTURES, save_json, write_manifest

PORT, OUT = int(sys.argv[1]), Path(sys.argv[2])
API = f"http://127.0.0.1:{PORT}/api/extractor"
INPUTS = FIXTURES / "numerics" / "gradient_fit" / "inputs"
client = httpx.Client(trust_env=False, timeout=300)
records: list[dict[str, Any]] = []
inputs: dict[str, bytes] = {}
ids: dict[str, str] = {}


def make_zip(files: dict[str, str | bytes], method: int = zipfile.ZIP_DEFLATED) -> bytes:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", method) as archive:
        for name, content in files.items():
            info = zipfile.ZipInfo(name, date_time=(2026, 1, 1, 0, 0, 0))
            info.compress_type = method
            archive.writestr(info, content)
    return buffer.getvalue()


def session_name(value: Any) -> Any:
    if not isinstance(value, str):
        return value
    return ids.setdefault(value, f"<varies:session:{len(ids) + 1}>")


def post(label: str, route: str, form: dict[str, str], files: dict[str, tuple[str, bytes]]) -> dict[str, Any]:
    for filename, content in files.values():
        inputs[filename] = content
    request = {"route": route, "form": {k: ids.get(v, v) if k == "session_id" else v for k, v in form.items()},
               "files": {field: filename for field, (filename, _) in files.items()}}
    response = client.post(f"{API}/{route}", data=form, files=files or None)
    body = response.json()
    if isinstance(body, dict) and "session_id" in body:
        body["session_id"] = session_name(body["session_id"])
    for key in ("stage_a_params_url", "white_warp_preview_url", "black_warp_preview_url", "stage_json_url"):
        if isinstance(body, dict) and isinstance(body.get(key), str):
            body[key] = "<varies>"
    record = {"label": label, "request": request, "status": response.status_code, "body": body}
    records.append(record)
    print(label, response.status_code)
    return record


LABELME = json.dumps({"version": "5.0.0", "shapes": [], "imagePath": "a.png", "imageData": None})

# extract-single-stage
post("not_a_zip_name", "extract-single-stage", {}, {"dataset_zip": ("dataset.txt", b"x")})
post("missing_file", "extract-single-stage", {}, {})
post("malformed_zip", "extract-single-stage", {}, {"dataset_zip": ("bad.zip", b"not a zip")})
post("unsafe_entry", "extract-single-stage", {}, {"dataset_zip": ("unsafe.zip", make_zip({"../escape.json": "{}"}))})
post("no_directories", "extract-single-stage", {}, {"dataset_zip": ("flat.zip", make_zip({"a.json": LABELME}))})
post("missing_labelme", "extract-single-stage", {},
     {"dataset_zip": ("nolabel.zip", make_zip({"white/red/a.png": b"\x89PNG", "white/red/notes.txt": "x"}))})
post("missing_labelme_wrapped", "extract-single-stage", {},
     {"dataset_zip": ("wrapped_nolabel.zip", make_zip({"kit/white/red/a.png": b"\x89PNG"}))})
post("valid_dataset", "extract-single-stage", {},
     {"dataset_zip": ("valid.zip", make_zip({"white/red/a.json": LABELME, "white/red/a.png": b"\x89PNG",
                                             "black/red/a.json": LABELME}))})
post("valid_dataset_wrapped", "extract-single-stage", {},
     {"dataset_zip": ("wrapped.zip", make_zip({"kit/white/red/a.json": LABELME}))})
post("empty_zip", "extract-single-stage", {}, {"dataset_zip": ("empty.zip", make_zip({}))})

for label, name in {"unsafe_backslash": "a\\..\\b.json", "unsafe_drive": "C:\\a.json", "unsafe_absolute": "/a.json"}.items():
    post(label, "extract-single-stage", {}, {"dataset_zip": (f"{label}.zip", make_zip({name: LABELME}))})
post("stored_zip", "extract-single-stage", {},
     {"dataset_zip": ("stored.zip", make_zip({"white/red/a.json": LABELME}, zipfile.ZIP_STORED))})
post("unsupported_compression", "extract-single-stage", {},
     {"dataset_zip": ("bzip2.zip", make_zip({"white/red/a.json": LABELME}, zipfile.ZIP_BZIP2))})
post("too_many_entries", "extract-single-stage", {},
     {"dataset_zip": ("entries.zip", make_zip({f"white/red/{i}": "" for i in range(4097)}, zipfile.ZIP_STORED))})
post("ratio_bomb", "extract-single-stage", {},
     {"dataset_zip": ("bomb.zip", make_zip({"white/red/a.json": bytes(4 * 1024 * 1024)}))})

# fit-stage-a
post("nothing", "fit-stage-a", {}, {})
post("missing_session", "fit-stage-a", {"session_id": "missing"}, {})
gradient = post("gradient_card_session", "extract-gradient-card-stage-a", {
    "white_corner_points": "[[0, 0], [1339, 0], [1339, 679], [0, 679]]",
    "black_corner_points": "[[0, 0], [1339, 0], [1339, 679], [0, 679]]",
    "manual_white_orientation": "identity", "manual_black_orientation": "identity", "image_source": "raw",
}, {"dataset_zip": ("kit.zip", (INPUTS / "kit.zip").read_bytes()),
    "white_image": ("a_white.png", (INPUTS / "a_white.png").read_bytes()),
    "black_image": ("a_black.png", (INPUTS / "a_black.png").read_bytes())})
assert gradient["status"] == 200
real_session = next(k for k, v in ids.items() if v == gradient["body"]["session_id"])
records[-1]["body"] = {"session_id": gradient["body"]["session_id"]}  # the rest is checked elsewhere
post("session_without_dataset", "fit-stage-a", {"session_id": real_session}, {})
post("stage_json_upload", "fit-stage-a", {}, {"stage_json": ("stage.json", b'{"datasets": []}')})
post("empty_session_id_and_upload", "fit-stage-a", {"session_id": ""},
     {"stage_json": ("stage.json", b'{"datasets": []}')})

for name, content in inputs.items():
    if not (INPUTS / name).exists():
        (OUT / "inputs").mkdir(parents=True, exist_ok=True)
        (OUT / "inputs" / name).write_bytes(content)
save_json(OUT / "routes.json", {"records": records})
write_manifest(OUT, source="Synthetic requests; results from the original server (upstream e31d78c8)",
               license="AGPL-3.0-only")
