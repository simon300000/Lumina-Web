# SPDX-License-Identifier: AGPL-3.0-only
"""Reference results for the feedback code (`web/test/services_feedback_oracle.test.ts`).

    tools/oracle/run.sh python tools/oracle/gen_services_feedback.py

Nothing is sent: uploads use an httpx MockTransport, and the API runs in Starlette's test client with uploads
switched off. JSON inputs are saved as text, because the difference between 1 and 1.0 matters.

Comparison rules, fixed before any web result existed: every value, text, status code and byte must be the same,
except for
- random ticket IDs, times, request IDs and multipart boundaries, which are fixed or replaced on both sides;
- the log archive, which contains the web engine log in the web version;
- the compressed bytes and sizes of ZIP files (the names and contents of their entries must be the same);
- `error_type` of network failures, for which browsers give no details.

MIME types are the results of unmodified Python, which also reads the type files of this computer.
`gen_services_feedback_mime.py` shows which results depend on these files.
"""
from __future__ import annotations

import asyncio
import base64
import copy
import hashlib
import io
import json
import logging
import os
import shutil
import zipfile
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace

import httpx

from oracle_common import DATA, FIXTURES, deterministic, save_json

deterministic()

from fastapi.testclient import TestClient

import api.feedback_assembler as assembler
import api.feedback_config as config
import api.feedback_hosted as hosted
import api.feedback_ticket as ticket_module
import api.routers.feedback as router_module
from api.app import create_app
from api.feedback_index import generate_index_markdown, generate_summary_text
from api.feedback_materials_bundle import pack_materials
from api.feedback_mime import guess_mime
from api.feedback_time import BEIJING_TZ, format_received_cst, format_ticket_date
from api.local_origin_guard import require_local_app_origin
from api.session_value_codec import encode_session_value
from utils.lut_manager import LUTManager

WORK = DATA / "services_feedback"
shutil.rmtree(WORK, ignore_errors=True)
WORK.mkdir(parents=True)
OUT = FIXTURES / "services" / "feedback"
TICKET = "LUM-202605-0123abcd"
NOW = datetime(2026, 5, 31, 23, 59, 59, 123000, tzinfo=BEIJING_TZ)


def text(value) -> str:
    return json.dumps(value, ensure_ascii=False, indent=2)


def b64(value: bytes) -> str:
    return base64.b64encode(value).decode()


def new_dir(name: str) -> Path:
    path = WORK / name
    path.mkdir(parents=True)
    return path


class Records(logging.Handler):
    def __init__(self) -> None:
        super().__init__()
        self.records: list[logging.LogRecord] = []

    def emit(self, record: logging.LogRecord) -> None:
        self.records.append(record)


# --- Times, ticket IDs, settings ---------------------------------------------------------------


def gen_basics() -> dict:
    moments = [
        NOW, datetime(2026, 1, 1, tzinfo=BEIJING_TZ), datetime(2025, 12, 31, 15, 59, 59, 999000, tzinfo=timezone.utc),
        datetime(2025, 12, 31, 16, 0, tzinfo=timezone.utc), datetime(2024, 2, 29, 23, 0, 0, 1000, tzinfo=timezone.utc),
    ]
    tokens = iter(["00000001", "00000001", "deadbeef"])
    ticket_module.secrets = SimpleNamespace(token_hex=lambda _size: next(tokens))
    root = new_dir("reserve")
    reserved = [ticket_module.generate_ticket_id(root, NOW), ticket_module.generate_ticket_id(root, NOW)]
    ids = [TICKET, "LUM-202613-0123abcd", "LUM-202605-0123ABCD", "LUM-202605-0123abc", "../LUM-202605-0123abcd",
           f"{TICKET}\n", "LUM-２０２６05-0123abcd", ""]

    def locate(ticket_id: str):
        try:
            return ticket_module.ticket_dir_from_id(Path("feedback"), ticket_id).as_posix()
        except ValueError as exc:
            return {"error": str(exc)}

    handler = Records()
    logger = config.log
    target = getattr(logger, "logger", logger)
    target.addHandler(handler)
    settings = []
    for name, read in ((config.ENV_TICKET_TTL_DAYS, config.ticket_attachment_ttl_days),
                       (config.ENV_MATERIALS_BUNDLE_TIMEOUT_S, config.materials_bundle_timeout_s)):
        for raw in (None, "0", "7", " +1_0\t", "-0", "-3", "", "abc", "1.5", "1__0", "x" * 100, "😀" * 81):
            os.environ.pop(name, None)
            if raw is not None:
                os.environ[name] = raw
            handler.records.clear()
            value = read()
            logs = [{"message": r.getMessage(), "level": r.levelname, **{key: getattr(r, key) for key in (
                "event", "env_name", "raw_value", "default_value", "error_type", "error_message", "purpose",
            )}} for r in handler.records]
            settings.append({"name": name, "raw": raw, "value": value, "logs": logs})
        os.environ.pop(name, None)
    target.removeHandler(handler)

    urls, timeouts = [], []
    for raw in (None, "", "  ", "off", " OFF ", "Disabled", "FALSE", "0", "none", "no", "http://127.0.0.1:1",
                " http://127.0.0.1:1/base/// ", "/"):
        os.environ.pop(hosted.ENV_FEEDBACK_SERVER_URL, None)
        if raw is not None:
            os.environ[hosted.ENV_FEEDBACK_SERVER_URL] = raw
        urls.append({"raw": raw, "url": hosted.feedback_server_url()})
    os.environ[hosted.ENV_FEEDBACK_SERVER_URL] = "off"
    for raw in (None, "", "5", " 2.5e1 ", "-1", "0", "nan", "abc", "1_000", ".5"):
        os.environ.pop(hosted.ENV_FEEDBACK_SERVER_TIMEOUT_S, None)
        if raw is not None:
            os.environ[hosted.ENV_FEEDBACK_SERVER_TIMEOUT_S] = raw
        timeouts.append({"raw": raw, "seconds": hosted._timeout().read})
    os.environ.pop(hosted.ENV_FEEDBACK_SERVER_TIMEOUT_S, None)

    names = ["a.png", "a.PNG", "a.jpg", "a.jfif", "a.JPEG", "a.webp", "a.heic", "a.heif", "a.svg", "a.svgz", "a.bmp",
             "a.gif", "a.tif", "a.tiff", "a.dng", "a.cr2", "a.3mf", "a.npy", "a.npz", "a.msgpack", "a.zip", "a.json",
             "a.tar.gz", "a.tgz", "a.gz", "a.Z", "a.txt", "a.bin", "a", ".png", "a.", "a.b.PnG", "a.xyz", "文件.pdf"]
    download_urls = [
        "/api/files/abc", " /api/files/abc ", "/api/files/abc?x=1#y", "/api/files/abc;p=1", "/api/files/a;b/c",
        "/api/files/", "/api/files/..", "/api/files/a/b", "/api/files/a\\b", "/api/files/a b", "http://x/api/files/abc",
        "//x/api/files/abc", "///api/files/abc", "/api/file/abc", "api/files/abc", "", None, 5, "/api/files/a\tb",
        "/api/files/a%2Fb", "/api/files/abc;p?q=/x",
    ]
    data_urls = [
        "data:image/png;base64,QUJD", "data: IMAGE/PNG ;base64,QUJD", "data:image/jpg;base64,QUI=",
        "data:image/webp;base64,QQ==", "data:image/gif;base64,QUJD\n", "data:image/png;base64,",
        "data:image/svg+xml;base64,QUJD", "data:image/png,QUJD", "data:image/png;charset=x;base64,QUJD", "x",
        *(f"data:image/bmp;base64,{payload}" for payload in (
            "=", "====", "Q", "Q=", "QQ", "QQ=", "QQ===", "QUI", "QUI=", "QUI==", "QUJD=", "QUJD====", "QUJD=QUJD",
            "QQ==QQ==", "QQ=Q", "Q=Q=", "QUJDQ", "Q-_D", "QUJD QUJD", "QUJ\u00e9", "QR==", "+/+/",
        )),
    ]

    def screenshot(value: str):
        try:
            extension, raw = router_module._decode_screenshot_data_url(value)
            return {"extension": extension, "data": b64(raw)}
        except router_module.HTTPException as exc:
            return {"status": exc.status_code, "detail": exc.detail}

    return {
        "times": [{"ms": round(moment.timestamp() * 1000), "ticket_date": format_ticket_date(moment),
                   "received": format_received_cst(moment),
                   "utc": moment.astimezone(timezone.utc).isoformat().replace("+00:00", "Z"),
                   "dir": ticket_module.ticket_dir_for(Path("feedback"), TICKET, moment).as_posix()}
                  for moment in moments],
        "reserved": reserved,
        "ids": [{"id": item, "result": locate(item)} for item in ids],
        "settings": settings, "urls": urls, "timeouts": timeouts,
        "mime": {name: guess_mime(name) for name in names},
        "download_urls": [[url, assembler._extract_file_id_from_download_url(url)] for url in download_urls],
        "screenshots": [[url, screenshot(url)] for url in data_urls],
        "created_at": [[value, assembler._format_created_at(value)]
                       for value in (0, 1780243199.123, 1780243199.5, 1780243199.000001, -1.25)],
    }


# --- index.md and summary.txt ------------------------------------------------------------------


def report_payload() -> dict:
    actions = [
        {"timestamp": 1780243199000 + index * 61000.5, "action_type": kind, "changed_fields": changed,
         "snapshot": snapshot, **extra}
        for index, (kind, changed, snapshot, extra) in enumerate([
            ("set_lut", {"lut_name": {"from": None, "to": "a|b"}, "bad": 3}, {"lut_name": "x"}, {}),
            ("set_size", {"w": {"from": 1, "to": 2.0}, "on": {"from": True, "to": [1.5, "it's", {"k": "\n\"'"}]}},
             {"source_version": "material", "color_mode": "8-Color", "lut_name": "", "active_tab": "converter"}, {}),
            ("api_error", {}, None, {"error": {"status_code": 500, "request_id": "r|1", "path": "/api/x",
                                               "error_message": ""}}),
            ("api_error", None, {}, {"error": None}),
            ("api_error", {"w": {}}, {}, {"error": {"status_code": 0, "path": "/api/y", "error_message": "多|行"}}),
        ])
    ]
    return {
        "schema_version": 3, "ticket_id": TICKET, "received_at_cst": format_received_cst(NOW),
        "description": "颜色 | 不对\n第二行 <b>", "user_email": "a_b@example.com", "user_contact": "a_b@example.com",
        "needs_reply": True,
        "context": {
            "active_tab": "converter", "source_version": "material", "color_mode": "8-Color", "lut_name": "l|ut",
            "selected_material_dir_names": ["PLA 'A'", "B"], "material_layer_count": 5,
            "material_dynamic_layer_count_enabled": True, "material_min_layer_count": 5,
            "material_max_layer_count": 12, "material_delta_e00_tolerance": 1.0, "material_layer_height_mm": 0.08,
            "material_backing_material_dir_name": "B", "preserve_upload_filename_for_3mf": True,
            "enable_wipe_tower_auto_placement": False, "enable_smooth_vector_preview": True,
            "vector_preview_renderer": "vector_analytic", "vector_preview_fallback_reason": "gl|x",
            "custom_3mf_template_id": "tpl|1", "action_history": actions,
            "session_history": [{"workstream": "converter", "session_id": "s1", "last_seen_at": 1.0}, 3, {},
                                {"session_id": None}, {}, {}, {}],
            "workshop": {"module_id": "m|x", "module_version": "1.0", "install_source": "seed",
                         "audit_status": "official", "runtime_mode": "browser-restricted", "error_code": None,
                         "secret": "not shown"},
            "advanced_params": {
                "dimensions": {"target_width_mm": 60.0, "target_height_mm": 45.25, "spacer_thick": 1.2,
                               "backing_infill_density_percent": None},
                "generation": {"structure_mode": "Double-sided", "modeling_mode": "", "svg_pixels_per_mm": 1e-07,
                               "enable_wipe_tower_auto_placement": False, "svg_hole_compensation_enabled": True,
                               "svg_hole_max_area_mm2": 1e16, "backing_output": None,
                               "wipe_tower_warning_codes": list("abcdefghij")},
                "relief": {"enable_relief": True}, "cloisonne": {},
                "outline": {"enable_outline": False, "enable_inner_outline": True, "outline_width": 2.0,
                            "inner_outline_width": 1.25},
                "coating": {"enable_coating": True, "coating_material": {"source": "x", "key": 1.0}},
                "loop": [], "fridge_magnet": {"enable_fridge_magnet": 1}, "puzzle": {"puzzleEnabled": True},
                "color_replacement": {"spatial_edit_count": 0},
            },
        },
        "attachments": {
            "original_image": {"status": "attached", "filename": "original.png", "size_bytes": 0,
                               "capture_source": "browser_upload", "direct_upload_status": "attached"},
            "final_artifact": {"status": "failed", "error_message": "x"},
            "lut": {"status": "attached", "kind": "preset", "preset_relative_path": "lut-preset/a.npy",
                    "filename": "lut.npy", "size_bytes": 12},
            "materials_bundle": {"status": "attached", "filename": "materials.zip", "compressed_size_bytes": 99,
                                 "entry_count": 3, "included_dirs": ["A", "B"]},
            "screenshot": "bad", "session_data": {"status": "failed", "error_type": "KeyError"},
            "source_files": [{"status": "attached", "filename": "source_0000.svg", "size_bytes": 4,
                              "original_filename": "图|1.svg"}, {}],
        },
    }


def changed(base: dict, *changes) -> dict:
    value = copy.deepcopy(base)
    for path, item in changes:
        target = value
        *parents, last = path.split(".")
        for key in parents:
            target = target[key]
        if item is ...:
            target.pop(last, None)
        else:
            target[last] = item
    return value


def gen_index() -> list[dict]:
    base = report_payload()
    payloads = {
        "full": base,
        "empty": {},
        "legacy": changed(base, ("user_contact", ...), ("needs_reply", ...), ("context.source_version", "legacy"),
                          ("context.workshop", None), ("context.advanced_params", None),
                          ("context.enable_smooth_vector_preview", False),
                          ("context.vector_preview_renderer", "segmented"),
                          ("context.preserve_upload_filename_for_3mf", None),
                          ("context.enable_wipe_tower_auto_placement", True),
                          ("context.vector_preview_fallback_reason", ""), ("context.custom_3mf_template_id", "")),
        "fixed_layers": changed(base, ("needs_reply", False), ("context.material_dynamic_layer_count_enabled", False),
                                ("context.selected_material_dir_names", []), ("context.material_layer_count", 0),
                                ("context.vector_preview_renderer", "other"),
                                ("context.advanced_params._size_trimmed", True),
                                ("context.advanced_params.dimensions", [1]),
                                ("context.advanced_params.generation", "x"), ("attachments", {})),
        "contact": changed(base, ("user_contact", "  \\`*_{}[]<>!&~|#x\u3000"), ("user_email", "x|y"),
                           ("description", ""), ("context.action_history", [])),
        "timestamps": changed(base, ("context.action_history", [
            {"timestamp": item, "action_type": kind} for item, kind in (
                (True, "true"), (None, None), ("1", 1), (-1, 1.0), (-62135596800000, False), (253402300799999, {}),
                (253402300800000, []), (1e300, "1e300"), (999.9999, "x"), (1780243199999, "y"))])),
        "bad_error": changed(base, ("context.action_history", [{"action_type": "api_error", "error": "text"}])),
        "bad_context": changed(base, ("context", [1])),
        "bad_source": changed(base, ("attachments.source_files", ["x"])),
    }

    def run(function, *args):
        try:
            return {"text": function(*args)}
        except Exception as exc:  # noqa: BLE001
            return {"error": type(exc).__name__}

    return [{"name": name, "payload": text(payload),
             "index": run(generate_index_markdown, TICKET, Path("x"), payload),
             "summary": run(generate_summary_text, TICKET, payload)} for name, payload in payloads.items()]


# --- Bundles, proof of work and uploads --------------------------------------------------------


BUNDLE_FILES = {
    "original.png": b"\x89PNG\x00\xff", "final.3mf": b"3mf", "lut.npy": b"lut", "lut_2.json": b"{}",
    "lut_x.npy": b"x", "materials.zip": b"zip", "screenshot.jpg": b"", "source_0000.svg": b"<svg/>",
    'source_0001.a"\\\x01é': b"quoted", "session-data.zip": b"s" * 130, "Z.bin": b"Z",
}


def make_bundle(name: str, payload: dict, texts: dict[str, str], files: dict[str, bytes]) -> Path:
    directory = new_dir(name)
    for filename, content in texts.items():
        (directory / filename).write_text(content, encoding="utf-8")
    for filename, content in files.items():
        (directory / filename).write_bytes(content)
    (directory / "ticket.json").write_text(text(payload), encoding="utf-8")
    return directory


def gen_hosted() -> dict:
    payload = changed(report_payload(), ("submission", {"status": "pending", "attempts": 2}),
                      ("context.big", 2**70), ("context.emoji", "😀\u2028\x7f"), ("context.\ufb01", 1),
                      ("context.😀", 1e21), ("context.small", 5e-324), ("context.zero", -0.0))
    texts = {"index.md": "# 标题\n", "summary.txt": "摘要\n"}
    directory = make_bundle("bundle", payload, texts, BUNDLE_FILES)
    bundle = hosted.build_ticket_bundle(directory, payload)
    empty = hosted.build_ticket_bundle(make_bundle("empty", {}, {}, {}), {})

    proofs = []
    for challenge, ticket_id, bits in (
        ("c", TICKET, 0), ("challenge", TICKET, 1), ("v1.abc.def", TICKET, 8), ("x" * 40, TICKET, 12),
        ("x" * 43, TICKET, 12), ("x" * 100, "", 13), ("", "None", 16), ("base64+/=.", TICKET, 18),
    ):
        proofs.append({"challenge": challenge, "ticket_id": ticket_id, "bits": bits,
                       "nonce": hosted.solve_proof_of_work(challenge, ticket_id, bits)})
    too_hard = []
    for bits in (-1, 27):
        try:
            hosted.solve_proof_of_work("c", TICKET, bits)
        except hosted.HostedSubmissionError as exc:
            too_hard.append({"bits": bits, "error_type": exc.error_type, "message": str(exc)})

    # One complete upload, with the exact request.
    class FixedOs:
        def __getattr__(self, name):
            return getattr(os, name)

        def urandom(self, size: int) -> bytes:
            return bytes(range(size))

    import httpx._multipart as multipart
    multipart.os = FixedOs()
    requests: list[dict] = []
    challenge = {"challenge": "v1.test", "difficulty_bits": 8, "algorithm": "sha256-leading-zero-bits"}

    def record(request: httpx.Request) -> None:
        requests.append({
            "method": request.method, "path": request.url.path,
            "headers": {key: value for key, value in request.headers.items()
                        if key not in {"host", "accept", "accept-encoding", "connection", "user-agent"}},
            "body": b64(request.content),
        })

    def success(request: httpx.Request) -> httpx.Response:
        record(request)
        if request.url.path.endswith("/challenges"):
            return httpx.Response(200, json=challenge)
        return httpx.Response(201, json={"status": "received", "ticket_id": TICKET})

    os.environ[hosted.ENV_FEEDBACK_SERVER_URL] = "http://127.0.0.1:1/base/"
    section = asyncio.run(hosted.submit_ticket_directory(
        directory, payload, transport=httpx.MockTransport(success)))
    upload = {"requests": requests[:], "section": {**section, "last_attempt_at_utc": "T", "submitted_at_utc": "T"}}

    # Wrong answers. `challenge` and `receipt` are the answers of the two requests.
    hosted._RETRY_DELAY_S = 0
    ok = {"status": 200, "body": json.dumps(challenge)}
    answers: list[tuple[str, dict, dict | None]] = []
    for status in (400, 403, 404, 408, 409, 413, 422, 429, 500, 503):
        answers.append((f"challenge_{status}", {"status": status, "body": "{}"}, None))
        answers.append((f"bundle_{status}", ok, {"status": status, "body": "{}"}))
    answers.append(("challenge_redirect", {"status": 302, "body": "", "location": "/elsewhere"}, None))
    answers.append(("bundle_redirect", ok, {"status": 307, "body": "", "location": "/elsewhere"}))
    for name, body in {
        "not_json": "<html>", "empty": "", "list": "[]", "string": '"x"', "null": "null", "no_challenge":
        '{"difficulty_bits": 1}', "no_bits": '{"challenge": "c"}', "no_algorithm":
        '{"challenge": "c", "difficulty_bits": 1}', "other_algorithm":
        '{"challenge": "c", "difficulty_bits": 1, "algorithm": "scrypt"}', "null_bits":
        '{"challenge": "c", "difficulty_bits": null}', "bad_bits": '{"challenge": "c", "difficulty_bits": "x"}',
        "not_ascii": '{"challenge": "é", "difficulty_bits": 1, "algorithm": "sha256-leading-zero-bits"}',
        "too_hard": '{"challenge": "c", "difficulty_bits": 27, "algorithm": "sha256-leading-zero-bits"}',
        "negative": '{"challenge": "c", "difficulty_bits": -1, "algorithm": "sha256-leading-zero-bits"}',
    }.items():
        answers.append((f"challenge_{name}", {"status": 200, "body": body}, None))
    for name, body in {"text_bits": '{"challenge": "c", "difficulty_bits": " 4 ", "algorithm": "sha256-leading-zero-bits"}',
                       "float_bits": '{"challenge": 12.0, "difficulty_bits": 3.9, "algorithm": "sha256-leading-zero-bits"}',
                       "bool_bits": '{"challenge": true, "difficulty_bits": true, "algorithm": "sha256-leading-zero-bits"}',
                       }.items():
        answers.append((f"accepted_{name}", {"status": 200, "body": body}, {"status": 200, "body": '{"status": "ok"}'}))
    for name, body in {"not_json": "<html>", "empty": "", "list": "[]", "null": "null", "no_status": "{}",
                       "null_status": '{"status": null}', "number_status": '{"status": 1.0}'}.items():
        answers.append((f"receipt_{name}", ok, {"status": 200, "body": body}))

    failures = []
    small = make_bundle("small", {"ticket_id": TICKET}, texts, {"original.png": b"x"})
    for name, first, second in answers:
        requests.clear()

        def answer(request: httpx.Request) -> httpx.Response:
            record(request)
            given = first if request.url.path.endswith("/challenges") else second
            headers = {"location": given["location"]} if "location" in given else {}
            return httpx.Response(given["status"], content=given["body"].encode(), headers=headers)

        try:
            result = asyncio.run(hosted.submit_ticket_directory(
                small, {"ticket_id": TICKET}, transport=httpx.MockTransport(answer)))
            for key in ("last_attempt_at_utc", "submitted_at_utc"):
                result[key] = result[key] and "T"
        except Exception as exc:  # noqa: BLE001
            result = {"raised": type(exc).__name__}
        failures.append({"name": name, "challenge": first, "bundle": second, "result": result,
                         "requests": [item["path"] for item in requests],
                         "proofs": [item["headers"].get("x-lumina-proof") for item in requests]})
    os.environ[hosted.ENV_FEEDBACK_SERVER_URL] = "off"
    disabled = asyncio.run(hosted.submit_ticket_directory(directory, payload))
    return {
        "bundle": {"payload": text(payload), "texts": texts, "files": {k: b64(v) for k, v in BUNDLE_FILES.items()},
                   "document": json.dumps(bundle.document, ensure_ascii=False),
                   "empty_document": json.dumps(empty.document, ensure_ascii=False)},
        "proofs": proofs, "too_hard": too_hard, "upload": upload, "answers": failures, "disabled": disabled,
    }


# --- Attachment collection ---------------------------------------------------------------------


class Registry:
    def __init__(self, directory: Path, files: list[dict]) -> None:
        self.entries = {}
        for item in files:
            path = directory / item["path"]
            if item.get("exists", True):
                path.write_bytes(item["path"].encode())
            self.entries[item["id"]] = {
                "path": str(path), "filename": item["filename"], "session_id": item["session_id"],
                "created_at": item["created_at"], "is_public": item.get("is_public", True),
                "lifecycle": item.get("lifecycle", "session_bound"),
            }

    def get_session_entries(self, session_id):
        return {key: item for key, item in self.entries.items() if item["session_id"] == session_id}

    def get_entry(self, file_id):
        return self.entries.get(file_id)

    def resolve(self, file_id):
        entry = self.entries.get(file_id)
        return (entry["path"], entry["filename"]) if entry and Path(entry["path"]).is_file() else None


def ticket_files(directory: Path) -> dict[str, str]:
    return {path.name: path.read_text() for path in sorted(directory.iterdir())}


def gen_collection() -> dict:
    files = [
        {"id": "preview", "path": "p.png", "filename": "Preview.png", "session_id": "s", "created_at": 1.0},
        {"id": "late", "path": "late.png", "filename": "late.png", "session_id": "s", "created_at": 9.5},
        {"id": "image", "path": "u1.jpg", "filename": "照片.JPG", "session_id": "s", "created_at": 2.25},
        {"id": "old3mf", "path": "o.3mf", "filename": "old.3mf", "session_id": "s", "created_at": 3.0},
        {"id": "new3mf", "path": "n.zip", "filename": "new.zip", "session_id": "s", "created_at": 1780243199.5},
        {"id": "private", "path": "priv.3mf", "filename": "x.3mf", "session_id": "t", "created_at": 4.0,
         "is_public": False},
        {"id": "kept", "path": "kept.3mf", "filename": "kept.3mf", "session_id": None, "created_at": 5.0,
         "lifecycle": "ephemeral"},
        {"id": "other", "path": "other.3mf", "filename": "other.3mf", "session_id": "o", "created_at": 6.0},
        {"id": "gone", "path": "gone.3mf", "filename": "gone.3mf", "session_id": "g", "created_at": 6.0,
         "exists": False},
        {"id": "goneimg", "path": "gone.png", "filename": "gone.png", "session_id": "g", "created_at": 6.0,
         "exists": False},
        {"id": "text", "path": "t.txt", "filename": "t.txt", "session_id": "n", "created_at": 6.0},
    ]
    image = lambda session, **extra: {"active_original_image_ref": {"session_id": session, **extra}}
    final = lambda session, url=None, kind="3mf": {
        "active_final_artifact_ref": {"session_id": session, "download_url": url, "artifact_type": kind}}
    cases = {
        "none": {}, "bad_refs": {"active_original_image_ref": "x", "active_final_artifact_ref": [1]},
        "image": image("s"), "image_missing": image("g"), "image_no_candidate": image("n"),
        "image_only_name": image(None, source="converter", filename="a.png"),
        "image_other_source": image(None, source="single_stage", filename="a.png"),
        "image_session": image("session-image"), "image_session_bad_type": image("session-text"),
        "final_session": final("s"), "final_url": final("s", "/api/files/old3mf"),
        "final_private": final("t", "/api/files/private"), "final_kept": final("x", "/api/files/kept"),
        "final_other_session": final("s", "/api/files/other"), "final_gone": final("g", "/api/files/gone"),
        "final_wrong_type": final("n", "/api/files/text"), "final_unknown": final(None, "/api/files/unknown"),
        "final_disk_path": {"active_final_artifact_ref": {"disk_path": "/etc/hosts.zip"}},
        "final_zip_type": final("s", "/api/files/new3mf", None),
    }
    directs = {
        "direct_too_large": (image("s"), {"status": "too_large", "direct_upload_status": "too_large"}),
        "direct_too_large_missing": (image("g"), {"status": "too_large", "direct_upload_status": "too_large"}),
        "direct_failed": (image("g"), {"status": "failed", "direct_upload_status": "failed", "error_type": "OSError"}),
        "direct_attached": (image("s"), {"status": "attached", "direct_upload_status": "attached"}),
    }
    inputs = [(name, context, None) for name, context in cases.items()]
    inputs += [(name, context, direct) for name, (context, direct) in directs.items()]
    temp = new_dir("temp")
    assembler.TEMP_DIR = str(temp)
    session_files = {"session-image": "img.webp", "session-text": "img.txt"}
    for filename in session_files.values():
        (temp / filename).write_text(filename)
    store = SimpleNamespace(get=lambda session: (
        {"image_path": str(temp / session_files[session])} if session in session_files else {}))
    results = []
    for name, context, direct in inputs:
        directory = new_dir(f"collect_{name}")
        registry = Registry(temp, files)
        payload = {"ticket_id": TICKET, "context": context}
        if direct is not None:
            payload["attachments"] = {"original_image": direct}
        result = assembler.collect_sync_attachments(directory, payload, registry, session_store=store)
        results.append({"name": name, "context": context, "direct": direct, "files": ticket_files(directory),
                        "result": {"original_image": result.original_image, "final_artifact": result.final_artifact,
                                   "lut": result.lut}})

    # LUTs. `display` is what LUTManager.get_lut_path returns.
    preset = new_dir("lut-preset")
    library = ["a.npy", "a.json", "Bambu/b.npz", "Custom/mine.npy", "My Custom LUTs/c.msgpack", "Sub/CaSe.JSON",
               "Cloud/cloud.npy", "notes.txt", "Custom x.npy"]
    for item in library:
        (preset / item).parent.mkdir(parents=True, exist_ok=True)
        (preset / item).write_text(item)
    LUTManager.LUT_PRESET_DIR = str(preset)
    for name in ("LUMINA_CUSTOM_LUT_DIR", "LUMINA_CLOUD_LUT_DIR"):
        os.environ.pop(name, None)
    display = {"Bambu - B": "Bambu/b.npz", "Cloud LUT": "Cloud/cloud.npy", "text": "notes.txt",
               "Mine": "Custom/mine.npy"}
    LUTManager.get_lut_path = classmethod(
        lambda cls, name: str(preset / display[name]) if name in display else None)
    lut_contexts = [
        {"lut_name": "a"}, {"lut_name": " Bambu - B "}, {"lut_name": "case"}, {"lut_name": "missing"},
        {"lut_name": "Mine"}, {"lut_name": "c"}, {"lut_name": "Cloud LUT"}, {"lut_name": "text"},
        {"lut_name": "Custom x"}, {"lut_name": "../a"}, {"lut_name": "a\\b"}, {"lut_name": ".."}, {"lut_name": "c:.."},
        {"lut_name": "  "}, {"lut_name": "a", "lut_names": ["a", "Mine", " ", 5, "missing"]},
        {"lut_names": ["a", "Cloud LUT"], "source_lut_names": ["a", "c"]},
        {"source_version": "material", "lut_name": "a", "lut_names": ["Mine"], "source_lut_names": ["case"]},
        {"source_version": "native", "lut_name": "a"},
    ]
    luts = []
    for index, context in enumerate(lut_contexts):
        directory = new_dir(f"lut_{index}")
        luts.append({"context": context, "result": assembler._collect_lut(directory, context),
                     "files": ticket_files(directory)})

    # Manifest checks.
    manifest = {
        "original_image": {"status": "attached", "filename": "original.png", "size_bytes": 8,
                           "mime_type": "image/png"},
        "final_artifact": {"status": "attached", "filename": "final.3mf", "size_bytes": 5, "artifact_type": "3mf"},
        "lut": {"status": "attached", "kind": "custom", "name": "a", "filename": "lut.npy", "size_bytes": 3},
    }
    base = {"context": {"active_tab": "converter", "lut_name": "a", "active_original_image_ref": {"session_id": "s"},
                        "active_final_artifact_ref": {"download_url": "/x"}}, "attachments": manifest}
    preset_lut = {"status": "preset_reference_only", "kind": "preset", "name": "a", "size_bytes": 5,
                  "preset_relative_path": "lut-preset/a.npy"}
    variants = [
        base, {"context": None, "attachments": None}, {"context": base["context"]},
        {"context": base["context"], "attachments": {"original_image": 1, "final_artifact": None, "lut": []}},
        *(changed(base, (f"attachments.{path}", value)) for path, value in [
            ("original_image.status", "failed"), ("original_image.filename", "../original.png"),
            ("original_image.filename", "a\\original.png"), ("original_image.filename", "c:original.png"),
            ("original_image.filename", "."), ("original_image.filename", None),
            ("original_image.filename", "missing.png"), ("original_image.size_bytes", 9),
            ("original_image.size_bytes", -1), ("original_image.size_bytes", True),
            ("original_image.size_bytes", 8.0), ("original_image.mime_type", "image/jpeg"),
            ("final_artifact.artifact_type", "zip"), ("final_artifact.artifact_type", " "),
            ("final_artifact.filename", "lut.npy"), ("final_artifact.size_bytes", None),
            ("lut.kind", "multiple"), ("lut.name", ""), ("lut.filename", "final.3mf"), ("lut.status", "unavailable"),
            ("lut", preset_lut), ("lut", {**preset_lut, "size_bytes": 4}), ("lut", {**preset_lut, "kind": "custom"}),
            ("lut", {**preset_lut, "name": None}),
            *(("lut", {**preset_lut, "preset_relative_path": path}) for path in (
                "lut-preset/../a.npy", "/lut-preset/a.npy", "lut-preset\\a.npy", "other/a.npy", "lut-preset",
                "lut-preset/./a.npy", "lut-preset/none.npy", "lut-preset/notes.txt", "c:/lut-preset/a.npy", 5)),
            ("lut", {**preset_lut, "size_bytes": 15, "preset_relative_path": "lut-preset/Cloud/cloud.npy"}),
            ("lut.items", [manifest["lut"], 5]), ("lut.items", [manifest["lut"], preset_lut]), ("lut.items", []),
        ]),
        changed(base, ("context.active_tab", "extractor"), ("attachments.lut.status", "failed")),
        changed(base, ("context.active_tab", "extractor"), ("context.source_lut_names", ["a"]),
                ("attachments.lut.status", "failed")),
    ]
    checks = []
    directory = new_dir("manifest")
    manifest_files = {"original.png": "original", "final.3mf": "final", "lut.npy": "lut"}
    for filename, content in manifest_files.items():
        (directory / filename).write_text(content)
    for payload in variants:
        before = text(payload)
        payload = json.loads(before)
        complete = assembler._critical_sync_attachments_complete(payload, directory)
        checks.append({"payload": before, "complete": complete, "after": text(payload)})

    # Material archives.
    materials = new_dir("materials")
    material_files = ["A/material.json", "A/_solver_cache/x.npz", "Brand/B/material.json", "Brand/B/图.png",
                      "Brand/C/c.txt"]
    for item in material_files:
        (materials / item).parent.mkdir(parents=True, exist_ok=True)
        (materials / item).write_text(item)
    packed = []
    for selected in ([], ["A"], ["Brand/B", "A"], ["Brand", "missing"], ["missing"], ["", " ", "/A", "../A", "A/.."],
                     ["A/"], ["./Brand/./C"], ["."], ["a\\b"], ["A", "A/_solver_cache"]):
        output = WORK / "materials.zip"
        output.unlink(missing_ok=True)
        result = pack_materials(materials, selected, output)
        names = []
        if output.exists():
            with zipfile.ZipFile(output) as archive:
                names = sorted(archive.namelist())
        packed.append({"selected": selected, "status": result.status, "included": result.included_dirs,
                       "count": result.entry_count, "names": names})
    clock = iter([0.0, 1.0, 5.0])
    timed_out = pack_materials(materials, ["A"], WORK / "t.zip", 5, now_fn=lambda: next(clock))
    return {"registry": files, "session_files": session_files, "cases": results,
            "lut_library": library, "lut_display": display, "luts": luts,
            "manifest_files": manifest_files, "manifests": checks,
            "material_files": material_files, "materials": packed,
            "materials_timeout": {"status": timed_out.status, "exists": (WORK / "t.zip").exists()}}


# --- Startup cleanup ---------------------------------------------------------------------------


def gen_cleanup() -> dict:
    bulky = ["original.png", "originals.png", "final.3mf", "lut.npy", "lut_1.npy", "materials.zip", "screenshot.png",
             "source_0000.svg", "source_0001", "session-data.zip", "backend-logs.zip", "other.zip", "materials.zip2"]
    ages = {
        "30d": timedelta(days=30), "30d_1ms": timedelta(days=30, milliseconds=1), "29d": timedelta(days=29),
        "1d": timedelta(days=1), "10m": timedelta(minutes=10), "10m_1ms": timedelta(minutes=10, milliseconds=1),
        "new": timedelta(0), "future": -timedelta(days=1),
    }
    tickets = []
    states = [("in_progress", {"status": "pending"}), ("done", {"status": "pending", "attempts": 1}),
              ("pending", {"status": "failed"}), ("partial_failed", {"status": "submitted"}), ("done", "x")]
    for age, delta in ages.items():
        for index, (assembly, submission) in enumerate(states):
            tickets.append({"ticket_id": f"LUM-202604-{len(tickets):08x}", "age": age, "state": index,
                            "received_at_cst": format_received_cst(NOW - delta), "assembly_status": assembly,
                            "submission": submission})
    old = format_received_cst(NOW - timedelta(days=40))
    raw = ["{broken", "[]", "{}", text({"received_at_cst": 5}), text({"received_at_cst": "yesterday"}),
           text({"received_at_cst": "2020-01-01T00:00:00", "assembly_status": "pending"}),
           text({"received_at_cst": "2020-01-01"}), text({"received_at_cst": "2020-01-01T00:00:00Z"}),
           text({"received_at_cst": "2020-01-01 00:00+08:00", "assembly_status": "in_progress"}),
           text({"received_at_cst": old, "keep": [1.0, 2, "é"], "assembly_status": "in_progress"})]
    sources = [(item["ticket_id"], text(item)) for item in tickets]
    sources += [(f"LUM-202603-{index:08x}", item) for index, item in enumerate(raw)]

    runs = []
    for env in ({}, {"LUMINA_FEEDBACK_TICKET_TTL_DAYS": "1"}, {"LUMINA_FEEDBACK_TICKET_TTL_DAYS": "0"},
                {"LUMINA_FEEDBACK_STARTUP_CLEANUP": "False"}):
        os.environ.update(env)
        root = WORK / "cleanup"
        shutil.rmtree(root, ignore_errors=True)
        for ticket_id, content in sources:
            directory = root / f"{ticket_id[4:8]}-{ticket_id[8:10]}" / ticket_id
            directory.mkdir(parents=True)
            (directory / "ticket.json").write_text(content, encoding="utf-8")
            (directory / "index.md").write_text("index")
            for filename in bulky:
                (directory / filename).write_text("x")
        counters = assembler.run_startup_cleanup(root, now=NOW)
        after = {}
        for ticket_id, content in sources:
            directory = root / f"{ticket_id[4:8]}-{ticket_id[8:10]}" / ticket_id
            current = (directory / "ticket.json").read_text(encoding="utf-8")
            kept = {path.name for path in directory.iterdir()} - {"ticket.json", "index.md"}
            after[ticket_id] = {"ticket": None if current == content else current,
                                "removed": sorted(set(bulky) - kept)}
            assert (directory / "index.md").read_text() == "index"
        runs.append({"env": env, "counters": counters, "after": after})
        for name in env:
            del os.environ[name]
    return {"now": round(NOW.timestamp() * 1000), "attachments": bulky,
            "tickets": [{"id": ticket_id, "text": content} for ticket_id, content in sources], "runs": runs}


# --- API ---------------------------------------------------------------------------------------


def gen_api() -> dict:
    context = {
        "url": "http://localhost/", "user_agent": "UA", "screen_width": 1920, "screen_height": 1080,
        "device_pixel_ratio": 2, "app_version": "2.0.1", "language": "zh", "theme": "dark", "active_tab": "converter",
        "active_session_ids": {"converter": None, "single_stage": None, "extractor": None},
    }
    base = {"description": "问题 <描述>", "user_email": None, "needs_reply": False, "context": context}
    full = changed(
        base, ("needs_reply", True), ("user_contact", " 微信 abc "), ("user_email", "a@b.cn"), ("ignored", 1),
        ("context.lut_names", [" x ", "x", "", 5, "y"]), ("context.material_delta_e00_tolerance", 1),
        ("context.material_layer_height_mm", "0.08"), ("context.material_layer_count", 5.0),
        ("context.material_min_layer_count", None), ("context.device_pixel_ratio", 1.5),
        ("context.workflow_state", {"a": 1.0, "b": [1, 2.5, None, True], "é": "😀"}),
        ("context.workshop", {"module_id": "m", "module_version": "1", "extra": {"x": 1.0}}),
        ("context.source_version", "material"), ("context.active_session_ids.converter", "missing-session"),
        ("context.active_final_artifact_ref", {"session_id": "missing-session", "disk_path": "/etc/passwd.zip"}),
        ("context.recent_client_logs", [{"label": "x", "n": 1.0}]), ("context.advanced_params", {}),
        ("context.source_file_ids", ["missing-file"]), ("context.selected_material_dir_names", ["missing-material"]),
        ("screenshot_data_url", "data:image/png;base64,QUJD"), ("context.preserve_upload_filename_for_3mf", "yes"),
    )
    bodies: list[tuple[str, dict | str]] = [("minimal", base), ("full", full)]
    for name, *changes in [
        ("legacy_email", ("needs_reply", ...), ("user_email", "a@b.cn")),
        ("legacy_empty_email", ("needs_reply", ...), ("user_email", "")),
        ("legacy_none", ("needs_reply", ...)),
        ("contact_is_email", ("needs_reply", True), ("user_contact", "x@y.zz")),
        ("email_only", ("needs_reply", 1), ("user_email", "x@y.zz")),
        ("no_contact", ("needs_reply", True)), ("blank_contact", ("needs_reply", True), ("user_contact", " \u3000")),
        ("short_contact", ("needs_reply", False), ("user_contact", "a b")),
        ("long_contact", ("user_contact", "x" * 321)), ("long_contact_ok", ("user_contact", f" {'😀' * 320} ")),
        ("control_contact", ("user_contact", "abc\u2028")), ("newline_contact", ("user_contact", "abc\n")),
        ("bad_email", ("user_email", "a@b")), ("space_email", ("user_email", "a b@c.d")),
        ("long_email", ("user_email", "a" * 320 + "@b.cn")), ("number_email", ("user_email", 5)),
        ("blank_description", ("description", " \n\u3000")), ("empty_description", ("description", "")),
        ("no_description", ("description", ...)), ("no_context", ("context", ...)), ("null_context", ("context", None)),
        ("list_context", ("context", [1])), ("bad_needs_reply", ("needs_reply", "maybe")),
        ("number_needs_reply", ("needs_reply", 2)), ("float_needs_reply", ("needs_reply", 1.0)),
        ("bad_numbers", ("context.screen_width", -1), ("context.screen_height", 100001),
         ("context.device_pixel_ratio", 10.5), ("context.material_layer_count", 1001),
         ("context.material_min_layer_count", 4), ("context.material_max_layer_count", 31),
         ("context.material_delta_e00_tolerance", 5.1), ("context.material_layer_height_mm", -0.1)),
        ("bad_types", ("context.screen_width", "x"), ("context.screen_height", 1.5), ("context.url", 5),
         ("context.device_pixel_ratio", None), ("context.language", "fr"), ("context.theme", 1.0),
         ("context.lut_names", "x"), ("context.selected_native_db_names", "x"),
         ("context.recent_client_logs", [1]), ("context.action_history", {}), ("context.advanced_params", []),
         ("context.workshop", {"module_id": "", "install_source": "web"}), ("context.source_version", "other"),
         ("context.active_session_ids", "x"), ("context.active_original_image_ref", 5),
         ("context.active_final_artifact_ref", {"artifact_type": "stl", "source": "x", "session_id": 1}),
         ("context.vector_preview_renderer", "x"), ("context.vector_preview_fallback_reason", "x" * 129),
         ("context.enable_smooth_vector_preview", "x"), ("description", 5), ("screenshot_data_url", 5)),
        ("missing_fields", ("context", {})), ("null_session_ids", ("context.active_session_ids", None)),
        ("null_lut_names", ("context.lut_names", None)), ("bad_workshop", ("context.workshop", 5)),
        ("bad_artifact", ("context.active_final_artifact_ref", 5)),
        ("screenshot_format", ("screenshot_data_url", "x")), ("screenshot_empty", ("screenshot_data_url", "")),
        ("screenshot_type", ("screenshot_data_url", "data:image/svg+xml;base64,QUJD")),
        ("screenshot_base64", ("screenshot_data_url", "data:image/png;base64,!!!")),
        ("image_expected", ("context.active_original_image_ref", {"source": "converter", "filename": "a.png"})),
        ("image_other_tab", ("context.active_tab", "extractor"),
         ("context.active_original_image_ref", {"source": "converter", "filename": "a.png"})),
        ("image_session", ("context.active_original_image_ref", {"source": "converter", "session_id": "none"})),
    ]:
        bodies.append((name, changed(base, *changes)))
    bodies += [("empty_body", ""), ("broken_json", '{"a": 1,'), ("broken_json_unicode", '{"😀": x}'),
               ("list_body", "[]"), ("null_body", "null"), ("string_body", '"x"'), ("extra_data", "{} {}"),
               ("nan", json.dumps(changed(base, ("context.device_pixel_ratio", float("nan")))))]

    png = {"filename": "照片.PNG", "data": b64(b"\x89PNG")}
    forms: list[tuple[str, list]] = []
    payload = ["request_payload", json.dumps(base)]
    converter = ["request_payload", json.dumps(changed(
        base, ("context.active_original_image_ref", {"source": "converter", "filename": "a.png"})))]
    forms += [
        ("image", [converter, ["original_image", png]]),
        ("image_windows_name", [payload, ["original_image", {"filename": "C:\\x.y\\a", "data": ""}]]),
        ("sources", [payload, ["source_files", {"filename": "a/b\\图.tar.gz", "data": b64(b"1")}],
                     ["source_files", {"filename": "noext", "data": ""}],
                     ["source_files", {"filename": "x.S V", "data": b64(b"22")}]]),
        ("image_and_sources", [converter, ["original_image", png], ["source_files", png]]),
        ("too_large", [converter, ["original_image_omission_reason", "too_large"]]),
        ("too_large_unexpected", [payload, ["original_image_omission_reason", "too_large"]]),
        ("no_payload", [["original_image", png]]),
        ("payload_file", [["request_payload", png]]),
        ("broken_payload", [["request_payload", '{"a": x}']]),
        ("bom_payload", [["request_payload", "\ufeff{}"]]),
        ("invalid_payload", [["request_payload", "{}"], ["original_image", png]]),
        ("list_payload", [["request_payload", "[]"]]),
        ("unexpected_file", [payload, ["other", png]]),
        ("unexpected_text", [payload, ["other", "x"]]),
        ("text_image", [payload, ["original_image", "x"]]),
        ("text_source", [payload, ["source_files", "x"]]),
        ("bad_omission", [payload, ["original_image_omission_reason", "x"]]),
        ("empty_omission", [payload, ["original_image_omission_reason", ""]]),
        ("image_and_omission", [payload, ["original_image", png], ["original_image_omission_reason", "too_large"]]),
        ("two_payloads", [["request_payload", "broken"], payload]),
        ("two_images", [converter, ["original_image", {"filename": "a.gif", "data": b64(b"GIF")}],
                        ["original_image", png]]),
    ]

    root = WORK / "api"
    os.environ["LUMINA_FEEDBACK_DUMP_DIR"] = str(root)
    os.environ[hosted.ENV_FEEDBACK_SERVER_URL] = "off"
    app = create_app()
    app.dependency_overrides[require_local_app_origin] = lambda: None
    client = TestClient(app)  # without `with`, so startup tasks do not run
    counter = iter(range(1, 10_000))
    ticket_module.secrets = SimpleNamespace(token_hex=lambda _size: f"{next(counter):08x}")

    def result(response: httpx.Response) -> dict:
        body = response.json()
        item: dict = {"status": response.status_code, "body": body}
        if response.status_code == 200:
            ticket_id = body["ticket_id"]
            directory = root / f"{ticket_id[4:8]}-{ticket_id[8:10]}" / ticket_id
            saved = json.loads((directory / "ticket.json").read_text(encoding="utf-8"))
            item["files"] = {path.name: b64(path.read_bytes()) for path in sorted(directory.iterdir())
                             if path.name not in {"ticket.json", "index.md", "summary.txt", "session-data.zip",
                                                  "backend-logs.zip"}}
            with zipfile.ZipFile(directory / "session-data.zip") as archive:
                item["session_data"] = {name: archive.read(name).decode() for name in archive.namelist()}
            item["session_files"] = saved["attachments"]["session_data"]["files"]
            # These sizes and the log archive differ.
            del saved["attachments"]["session_data"]["size_bytes"], saved["attachments"]["backend_logs"]
            ticket, received = saved["ticket_id"], saved["received_at_cst"]
            def fixed(value: str) -> str:
                return (value.replace(ticket, "<ticket>").replace(received, "<cst>")
                        .replace(saved["received_at_utc"], "<utc>").replace(saved["server"]["request_id"], "<request>"))
            item["ticket"] = fixed(text(saved))
            item["index"] = fixed(generate_index_markdown(ticket, directory, saved))
            item["summary"] = fixed(generate_summary_text(ticket, saved))
            item["body"] = json.loads(fixed(json.dumps(body)).replace(ticket[4:8] + "-" + ticket[8:10], "<month>"))
            status = client.get(f"/api/feedback/bug-report/{ticket_id}/status")
            item["status_response"] = json.loads(fixed(status.text))
        return item

    json_results = []
    for name, body in bodies:
        content = body if isinstance(body, str) else json.dumps(body, ensure_ascii=False)
        response = client.post("/api/feedback/bug-report", content=content.encode(),
                               headers={"Content-Type": "application/json"})
        json_results.append({"name": name, "text": content, **result(response)})
    form_results = []
    for name, fields in forms:
        # Like a browser, write the file names as UTF-8 and escape only quotes and line breaks.
        boundary = "oracle-boundary"
        out = io.BytesIO()
        for field, value in fields:
            disposition = f'form-data; name="{field}"'
            extra = ""
            data = value.encode() if isinstance(value, str) else base64.b64decode(value["data"])
            if not isinstance(value, str):
                disposition += f'; filename="{value["filename"]}"'
                extra = "Content-Type: application/octet-stream\r\n"
            out.write(f"--{boundary}\r\nContent-Disposition: {disposition}\r\n{extra}\r\n".encode() + data + b"\r\n")
        out.write(f"--{boundary}--\r\n".encode())
        response = client.post("/api/feedback/bug-report", content=out.getvalue(),
                               headers={"Content-Type": f"multipart/form-data; boundary={boundary}"})
        form_results.append({"name": name, "fields": fields, **result(response)})
    response = client.post("/api/feedback/bug-report", content=b"x", headers={"Content-Type": "multipart/form-data"})
    no_boundary = {"status": response.status_code, "body": response.json()}

    # Status and resubmission of saved tickets.
    month = root / "2026-04"
    stored = {
        "broken": "{", "list": "[]", "empty": "{}", "legacy": text({"assembly_status": "done", "submission": None}),
        "submitted": text({"assembly_status": "done", "submission": {
            "status": "submitted", "uploaded_attachments": ["a"], "held_back_attachments": [
                {"name": "b", "size_bytes": 1, "reason": "too_large"}]}}),
        "failed": text({"assembly_status": "partial_failed", "submission": {
            "status": "failed", "error_type": "RateLimited", "uploaded_attachments": None}}),
        "no_status": text({"submission": {}}),
    }
    statuses = []
    for index, (name, content) in enumerate(stored.items()):
        ticket_id = f"LUM-202604-{index:08x}"
        (month / ticket_id).mkdir(parents=True)
        (month / ticket_id / "ticket.json").write_text(content, encoding="utf-8")
        responses = [client.get(f"/api/feedback/bug-report/{ticket_id}/status"),
                     client.post(f"/api/feedback/bug-report/{ticket_id}/resubmit")]
        statuses.append({"name": name, "id": ticket_id, "text": content,
                         "responses": [{"status": item.status_code, "body": item.json()} for item in responses]})
    for ticket_id in ("LUM-202604-ffffffff", "bad"):
        responses = [client.get(f"/api/feedback/bug-report/{ticket_id}/status"),
                     client.post(f"/api/feedback/bug-report/{ticket_id}/resubmit")]
        statuses.append({"name": "missing", "id": ticket_id, "text": None,
                         "responses": [{"status": item.status_code, "body": item.json()} for item in responses]})
    return {"json": json_results, "forms": form_results, "no_boundary": no_boundary, "statuses": statuses}


def gen_codec() -> list[dict]:
    import numpy as np

    values = {
        "plain": {"a": 1, "b": 1.5, "c": None, "d": True, "e": "é\n😀", "f": [1, [2]], "": {}},
        "floats": [float("nan"), float("inf"), float("-inf"), 1e-07, 1e16],
        "bytes": b"\x00\x01\xff" * 1000,
        "arrays": [np.arange(5, dtype=dtype) for dtype in (
            "uint8", "int8", "uint16", "int16", "uint32", "int32", "int64", "uint64", "float32", "float64")],
        "set": {"a"},
        "map": {1: "x", "y": np.zeros(0, np.uint8)},
    }
    return [{"name": name, "text": json.dumps(encode_session_value(value), ensure_ascii=False)}
            for name, value in values.items()]


def gen_dump() -> list[dict]:
    """`_dump_bug_report_request` with and without `include_existing_defaults`, for payloads of old and new clients.

    `_resolve_reply_contact` assigns with `self.x = …`, which adds the field to `model_fields_set` even when the
    value does not change, so `exclude_unset=True` writes it. Everything must be equal: the JSON texts of both
    dumps, the sorted `model_fields_set` and, for invalid payloads, the errors of `model_validate`.
    """
    from pydantic import ValidationError

    context = {"url": "http://localhost/", "user_agent": "test", "screen_width": 1, "screen_height": 1,
               "device_pixel_ratio": 1, "app_version": "1", "language": "en", "theme": "light",
               "active_tab": "converter", "active_session_ids": {}}
    # Nested models, an extra field and only some of the dynamic material fields.
    rich = {**context, "active_session_ids": {"converter": "s1"}, "material_min_layer_count": 6,
            "material_layer_height_mm": 1, "extra_key": [1, 2.5], "active_original_image_ref": {"file_id": "f1"}}
    email = "a@example.com"
    payloads = {
        "legacy_nothing": {},
        "legacy_email": {"user_email": email},
        "legacy_empty_email": {"user_email": ""},
        "legacy_null_email": {"user_email": None},
        "legacy_email_screenshot": {"user_email": email, "screenshot_data_url": None},
        "reply_contact_email": {"needs_reply": True, "user_contact": email},
        "reply_contact_qq": {"needs_reply": True, "user_contact": "12345678"},
        "reply_contact_spaces": {"needs_reply": True, "user_contact": "  wx_id  "},
        "reply_contact_blank_email": {"needs_reply": True, "user_contact": "   ", "user_email": email},
        "reply_contact_empty_email": {"needs_reply": True, "user_contact": "", "user_email": email},
        "reply_email_only": {"needs_reply": True, "user_email": email},
        "reply_both_same": {"needs_reply": True, "user_contact": email, "user_email": email},
        "reply_qq_and_email": {"needs_reply": True, "user_contact": "12345678", "user_email": "b@example.com"},
        "reply_nothing": {"needs_reply": True},
        "reply_blank_contact": {"needs_reply": True, "user_contact": "  "},
        "no_reply": {"needs_reply": False},
        "no_reply_contact": {"needs_reply": False, "user_contact": "12345678"},
        "no_reply_email": {"needs_reply": False, "user_contact": email, "user_email": email},
        "no_reply_number": {"needs_reply": 0, "user_email": email},
        "missing_reply_qq": {"user_contact": "12345678"},
        "missing_reply_contact_email": {"user_contact": email},
        "missing_reply_empty_contact": {"user_contact": ""},
        "missing_reply_empty_contact_email": {"user_contact": "", "user_email": email},
        "missing_reply_null_contact_email": {"user_contact": None, "user_email": email},
        "missing_reply_blank_contact_email": {"user_contact": " \t ", "user_email": email},
    }
    cases = []
    for name, fields in payloads.items():
        for context_name, value in (("plain", context), ("rich", rich)):
            if context_name == "rich" and name not in {"legacy_email", "legacy_nothing", "reply_contact_qq",
                                                       "no_reply", "missing_reply_contact_email"}:
                continue
            payload = {"description": "text", "context": copy.deepcopy(value), **fields}
            case = {"name": f"{name}/{context_name}", "input": json.dumps(payload)}
            try:
                request = router_module.BugReportRequest.model_validate(payload)
            except ValidationError as error:
                case["errors"] = error.errors(include_url=False, include_context=False, include_input=False)
            else:
                case["fields_set"] = sorted(request.model_fields_set)
                case["exclude_unset"] = json.dumps(router_module._dump_bug_report_request(
                    request, include_existing_defaults=False))
                case["existing_defaults"] = json.dumps(router_module._dump_bug_report_request(request))
            cases.append(case)
    return cases


def main() -> None:
    save_json(OUT / "dump.json", gen_dump())
    save_json(OUT / "basics.json", gen_basics())
    save_json(OUT / "index.json", gen_index())
    save_json(OUT / "hosted.json", gen_hosted())
    save_json(OUT / "collection.json", gen_collection())
    save_json(OUT / "cleanup.json", gen_cleanup())
    save_json(OUT / "api.json", gen_api())
    save_json(OUT / "codec.json", gen_codec())
    others = {"manifest.json", "mime.json", "env.json", "timeouts.json"}  # the last three have their own scripts
    files = sorted(path for path in OUT.glob("*.json") if path.name not in others)
    save_json(OUT / "manifest.json", {
        "source": "Generated by tools/oracle/gen_services_feedback.py from Lumina-Layers ec3df716",
        "license": "AGPL-3.0-only",
        "files": {path.name: hashlib.sha256(path.read_bytes()).hexdigest() for path in files},
    })


main()
