# SPDX-License-Identifier: AGPL-3.0-only
"""Reference responses of the original api/routers/lut.py.

    tools/oracle/run.sh python tools/oracle/gen_lut_router.py

The LUT library is a copy of tests/fixtures/lut/library/lut-preset (the fixture itself is never changed) in the
oracle data directory, plus upload payloads made here in tests/fixtures/lut/router/uploads. Requests go to an
in-process FastAPI test client; cases run in a fixed order because uploads and merges add files to the library.

Functions of modules that the Web router reaches through ports (lut_registry_sync, preview_cache_artifacts,
material_lut_synthesis, projects.dependencies, pipeline_utils.extract_lut_available_colors) run as in upstream;
their inputs and results are recorded so that the Web test can connect fixed results. Only the two registry
functions are replaced by fixed mappings, so that the display merge has data.

Paths are written relative to the library copy ("lut-preset/..."); random opaque references, temporary paths and
the merge timestamp are masked. The comparison rules are in web/test/lut_router.test.ts.
"""
from __future__ import annotations

import base64
import gzip
import hashlib
import io
import json
import os
import re
import shutil
from pathlib import Path
from typing import Any
from urllib.parse import quote

import numpy as np

from oracle_common import DATA, FIXTURES, UPSTREAM, array_digest, deterministic

deterministic()

# run.sh points the Custom and Cloud LUT folders into the oracle data directory. In the Web version they are
# always lut-preset/Custom and lut-preset/Cloud (upstream's default without these settings), so remove them.
os.environ.pop("LUMINA_CUSTOM_LUT_DIR", None)
os.environ.pop("LUMINA_CLOUD_LUT_DIR", None)

import msgpack  # noqa: E402
from fastapi import FastAPI  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

import config  # noqa: E402
from api.dependencies import get_session_store  # noqa: E402
from api.routers import lut as lut_router  # noqa: E402
from core import material_lut_synthesis  # noqa: E402
from core.pipeline import pipeline_utils  # noqa: E402
from core.projects import dependencies as project_dependencies  # noqa: E402
from api import preview_cache_artifacts  # noqa: E402
from utils.lut_manager import LUTManager  # noqa: E402

SOURCE = FIXTURES / "lut" / "library" / "lut-preset"
OUT = FIXTURES / "lut" / "router"
UPLOADS = OUT / "uploads"
WORK = DATA / "lut_router"
shutil.rmtree(WORK, ignore_errors=True)
WORK.mkdir(parents=True)
shutil.copytree(SOURCE, WORK / "lut-preset")
TEMP = Path(config.TEMP_DIR).resolve()

LUTManager.LUT_PRESET_DIR = str(WORK / "lut-preset")
lut_router.invalidate_lut_details_service_cache()

ROOTS = sorted({str(WORK), str(WORK.resolve())}, key=len, reverse=True)


def local(text: str) -> str:
    """Library paths become "lut-preset/...", temporary files "<temp>", opaque references and times are masked."""
    for root in ROOTS:
        text = text.replace(root + "/", "")
        escaped = json.dumps(root + "/", ensure_ascii=False)[1:-1]
        text = text.replace(escaped, "")
    text = re.sub(re.escape(str(TEMP)) + r"/[^\"'\]\s,]+", "<temp>", text)
    text = re.sub(r"lut-ref/[0-9a-f]{32}", "lut-ref/<opaque>", text)
    text = re.sub(r"(Merged_[^\"/]*?)_\d{8}_\d{6}", r"\1_<timestamp>", text)
    text = text.replace(str(UPSTREAM.resolve()) + "/", "<upstream>/").replace(str(UPSTREAM) + "/", "<upstream>/")
    return text


def absolute(relative: str) -> str:
    return str(WORK / relative)


# ------------------------------------------------------------------------------------------- recorded ports
RECORD: dict[str, list[Any]] = {}


def recorded(name: str, function: Any) -> Any:
    def wrapper(*args: Any) -> Any:
        try:
            value = function(*args)
        except Exception as exc:
            RECORD.setdefault(name, []).append({"error": [type(exc).__name__, local(str(exc))]})
            raise
        RECORD.setdefault(name, []).append({"value": value})
        return value
    return wrapper


lut_router.is_preview_cache_artifact_ref = recorded("is_preview_cache_artifact_ref", preview_cache_artifacts.is_preview_cache_artifact_ref)
lut_router.infer_material_archive_base_channel_idx = recorded(
    "infer_material_archive_base_channel_idx", material_lut_synthesis.infer_material_archive_base_channel_idx)

_extract = pipeline_utils.extract_lut_available_colors


def extract_wrapper(path: str) -> Any:
    value = _extract(path)
    RECORD.setdefault("extract_lut_available_colors", []).append(
        {"path": local(path), "value": [{"color": list(c["color"]), "hex": c["hex"]} for c in value]})
    return value


pipeline_utils.extract_lut_available_colors = extract_wrapper
import core.converter  # noqa: E402

core.converter.extract_lut_available_colors = extract_wrapper

_pack = project_dependencies.pack_lut_source


def pack_wrapper(path: str) -> bytes:
    entry: dict[str, Any] = {"path": local(path)}
    RECORD.setdefault("pack_lut_source", []).append(entry)
    try:
        data = _pack(path)
    except Exception as exc:
        entry["error"] = [type(exc).__name__, local(str(exc))]
        raise
    entry["bytes"] = base64.b64encode(data).decode() if len(data) < 4096 else None
    entry["sha256"] = hashlib.sha256(data).hexdigest()
    entry["length"] = len(data)
    return data


project_dependencies.pack_lut_source = pack_wrapper

INSTALLED_DISPLAYS = {
    "lut-preset/Custom/keyed6.json": {"vendor_name": "Registry vendor", "lut_board_preview": {"family": "installed"}},
    "lut-preset/RYBW top.npy": {"name": "Installed name"},
}
INSTALLED_VERSIONS = {
    "lut-preset/Custom/a.json": {"current": True, "installed_at": "2026-01-02T03:04:05Z"},
    "lut-preset/BW 黑白.npy": {"current": False, "installed_at": None},
}
lut_router.installed_lut_displays = lambda: {
    str((WORK / key).resolve()): value for key, value in INSTALLED_DISPLAYS.items()}
lut_router.installed_lut_versions = lambda: {
    str((WORK / key).resolve()): value for key, value in INSTALLED_VERSIONS.items()}

app = FastAPI()
app.include_router(lut_router.router)
client = TestClient(app, base_url="http://127.0.0.1:8000")
store = get_session_store()


def reduce_422(body: Any) -> Any:
    """The engine answers 422 with loc, msg and type only."""
    if isinstance(body, dict) and isinstance(body.get("detail"), list):
        return {"detail": [{"loc": d["loc"], "msg": d["msg"], "type": d["type"]}
                           if isinstance(d, dict) and "loc" in d else d for d in body["detail"]]}
    return body


CASES: list[dict[str, Any]] = []


def request(case_id: str, method: str, path: str, *, query: dict[str, str] | None = None,
            headers: dict[str, str] | None = None, json_body: Any = None, upload: dict[str, str] | None = None,
            ) -> dict[str, Any]:
    url = "/api/lut" + "/".join(quote(part, safe="") for part in path.split("/"))
    kwargs: dict[str, Any] = {"params": query, "headers": headers}
    if json_body is not None:
        kwargs["json"] = json_body
    if upload is not None:
        data = upload_bytes(upload["source"])
        kwargs["files"] = {"file": (upload["filename"], data, "application/octet-stream")}
    for key in list(RECORD):
        RECORD[key] = []
    unhandled = None
    try:
        response = client.request(method, url, **kwargs)
    except Exception as exc:  # noqa: BLE001
        # An exception that the router does not handle reaches api/app.py's catch-all handler (500).
        unhandled = [type(exc).__name__, local(str(exc))]
    if unhandled is not None:
        content_type = "application/json"
        body: Any = {"detail": "Internal server error"}
    elif (content_type := response.headers.get("content-type", "")).startswith("application/json"):
        body: Any = json.loads(local(json.dumps(reduce_422(response.json()), ensure_ascii=False)))
    else:
        body = {"_bytes_sha256": hashlib.sha256(response.content).hexdigest(), "_length": len(response.content)}
    case: dict[str, Any] = {"id": case_id, "method": method, "path": "/api/lut" + path}
    if query:
        case["query"] = query
    if headers:
        case["headers"] = headers
    if json_body is not None:
        case["json"] = json_body
    if upload is not None:
        case["upload"] = upload
    case["status"] = 500 if unhandled is not None else response.status_code
    case["body"] = body
    if unhandled is not None:
        case["unhandled"] = unhandled
    else:
        extra_headers = {k: v for k, v in response.headers.items() if k.lower() in {"x-project-filename"}}
        if extra_headers:
            case["response_headers"] = extra_headers
    case["media_type"] = content_type.split(";")[0]
    calls = {key: json.loads(local(json.dumps(value, ensure_ascii=False, default=str))) for key, value in RECORD.items() if value}
    if calls:
        case["calls"] = calls
    CASES.append(case)
    return case


# ------------------------------------------------------------------------------------------- upload payloads
if UPLOADS.exists():
    shutil.rmtree(UPLOADS)
UPLOADS.mkdir(parents=True)


def npy_bytes(array: np.ndarray) -> bytes:
    buffer = io.BytesIO()
    np.save(buffer, array, allow_pickle=False)
    return buffer.getvalue()


def npz_bytes(**arrays: np.ndarray) -> bytes:
    buffer = io.BytesIO()
    np.savez(buffer, **arrays)
    return buffer.getvalue()


rng = np.random.default_rng(20261202)
GENERATED: dict[str, bytes] = {
    "rgb10.npy": npy_bytes(rng.integers(0, 256, (10, 3), dtype=np.uint8)),
    "grid.npy": npy_bytes(rng.integers(0, 256, (2, 2, 3), dtype=np.uint8)),
    "flat12.npy": npy_bytes(rng.integers(0, 256, (12,), dtype=np.uint8)),
    "over.npy": npy_bytes(np.array([[0.0, 1.0, 300.0]])),
    "nan.npy": npy_bytes(np.array([[0.0, np.nan, 3.0]])),
    "four_dim.npy": npy_bytes(np.zeros((1, 1, 1, 3), dtype=np.uint8)),
    "odd.npy": npy_bytes(np.zeros((7,), dtype=np.uint8)),
    "empty.npy": npy_bytes(np.zeros((0, 3), dtype=np.uint8)),
    "garbage.npy": b"not an npy file",
    "flat.json": json.dumps([{"rgb": [1, 2, 3]}, {"rgb": [250, 251, 252], "recipe": ["White"] * 5}]).encode(),
    "flat_nocolor.json": json.dumps([{"rgb": [1, 2]}, {"lab": [1, "x", 3]}, 5]).encode(),
    "root_number.json": b"42",
    "broken.json": b"{\"entries\": ",
    "keyed_empty.json": json.dumps({"palette": {"White": {}}, "entries": {}}).encode(),
    "npz_ok.npz": npz_bytes(rgb=rng.integers(0, 256, (6, 3), dtype=np.uint8),
                            stacks=rng.integers(0, 4, (6, 5), dtype=np.int32)),
    "npz_norgb.npz": npz_bytes(stacks=np.zeros((2, 5), dtype=np.int32)),
    "npz_rows.npz": npz_bytes(rgb=np.zeros((3, 3), dtype=np.uint8), stacks=np.zeros((2, 5), dtype=np.int32)),
    "npz_1d.npz": npz_bytes(rgb=np.zeros((3, 3), dtype=np.uint8), stacks=np.zeros((3,), dtype=np.int32)),
    "flat.msgpack": msgpack.packb([{"rgb": [9, 8, 7]}], use_bin_type=True),
    "number.msgpack": msgpack.packb(7),
    "garbage.msgpack": b"\xc1\xc1\xc1",
}
for name, data in GENERATED.items():
    (UPLOADS / name).write_bytes(data)


def upload_bytes(source: str) -> bytes:
    if source == "big":
        return b"\x00" * (50 * 1024 * 1024 + 1)
    kind, name = source.split(":", 1)
    if kind == "uploads":
        return (UPLOADS / name).read_bytes()
    if kind == "library":
        return (SOURCE / name).read_bytes()
    raise ValueError(source)


def file_state(relative: str) -> Any:
    path = WORK / relative
    if not path.exists():
        return None
    data = path.read_bytes()
    state: dict[str, Any] = {"sha256": hashlib.sha256(data).hexdigest()}
    if path.suffix == ".json":
        state["json"] = json.loads(data)
    try:
        rgb, stacks, metadata = LUTManager.load_lut_with_metadata(str(path))
        state["load"] = {"rgb": array_digest(np.asarray(rgb)),
                         "stacks": None if stacks is None else array_digest(np.asarray(stacks)),
                         "metadata": json.loads(local(json.dumps(metadata.to_dict(), ensure_ascii=False)))}
    except Exception as exc:  # noqa: BLE001
        state["load"] = {"error": [type(exc).__name__, local(str(exc))]}
    return state


def temp_count() -> int:
    return sum(1 for p in TEMP.rglob("*") if p.is_file()) if TEMP.exists() else 0


def custom_files() -> list[str]:
    return sorted(p.relative_to(WORK).as_posix() for p in (WORK / "lut-preset" / "Custom").iterdir() if p.is_file())


# ------------------------------------------------------------------------------------------- sessions
SESSIONS: dict[str, dict[str, Any]] = {
    "sess-lut": {"lut_path": "lut-preset/Custom/keyed6.json", "lut_name": "My keyed6"},
    "sess-lut-noname": {"lut_path": "lut-preset/sub/dir/CMYW 6-color.npy"},
    "sess-lut-pkg": {"lut_path": "lut-preset/Custom/pkg.msgpack", "lut_name": "Pkg"},
    "sess-missing-file": {"lut_path": "lut-preset/Custom/gone.json"},
    "sess-empty": {},
    "sess-material": {
        "material_source": "material_archive", "selected_materials": ["PLA_Red", "PLA_White", "PETG Blue"],
        "preview_cache": {"slot_names": ["Red", None, "Blue"], "preview_colors": {"0": [200, 10, 10, 255], "2": [1, 2, 300]}},
        "material_layer_count": 7, "lut_name": "Archive",
    },
    "sess-material-colors": {
        "material_source": "material_archive", "selected_materials": ["a", "b"],
        "preview_cache": {"schema": "preview_cache_artifact_v1", "metadata": {
            "slot_names": "bad", "preview_colors": {"0": [10, 20, 30], "1": [245, 245, 240]},
            "color_layers": 4, "layer_height_mm": 0.12}},
    },
    "sess-material-plain": {
        "material_source": "material_archive", "selected_materials": ["x"], "preview_cache": ["not", "a", "dict"],
        "material_layer_height_mm": 0.04,
    },
    "sess-material-none": {"material_source": "material_archive", "selected_materials": []},
    "ctx-project": {"project_luts": {"Project A": "lut-preset/Custom/keyed6.json",
                                     "RYBW top": "lut-preset/sub/dir/CMYW 6-color.npy",
                                     "Project 8": "lut-preset/Custom/flat8色.npy"}},
    "ctx-noluts": {"other": 1},
}


def session_value(key: str, value: Any) -> Any:
    if key == "lut_path":
        return absolute(value)
    if key == "project_luts":
        return {name: absolute(path) for name, path in value.items()}
    if key == "preview_cache" and isinstance(value, dict):
        # Upstream keeps preview colours with integer keys.
        def int_keys(cache: dict[str, Any]) -> dict[str, Any]:
            if isinstance(cache.get("preview_colors"), dict):
                cache = {**cache, "preview_colors": {int(k): v for k, v in cache["preview_colors"].items()}}
            return cache
        if "metadata" in value:
            return {**value, "metadata": int_keys(value["metadata"])}
        return int_keys(value)
    return value


for session_id, data in SESSIONS.items():
    store.create(session_id)
    for key, value in data.items():
        store.put(session_id, key, session_value(key, value))

# ------------------------------------------------------------------------------------------- read-only routes
names = list(LUTManager.get_all_lut_files())
request("list", "GET", "/list")
request("list-cached", "GET", "/list")
request("catalog", "GET", "/catalog")
request("details-catalog", "GET", "/details/catalog")

for name in names + ["missing LUT"]:
    request(f"colors {name}", "GET", f"/{name}/colors")
    request(f"info {name}", "GET", f"/{name}/info")
    request(f"details {name}", "GET", f"/{name}/details")

for session_id in ["sess-lut", "sess-lut-pkg", "sess-missing-file", "sess-empty", "nope"]:
    request(f"colors session {session_id}", "GET", "/ignored name/colors", query={"session_id": session_id})
request("colors empty session id", "GET", "/Custom - a/colors", query={"session_id": ""})
for session_id in list(SESSIONS) + ["nope"]:
    request(f"session info {session_id}", "GET", f"/session/{session_id}/info")

CTX = {"X-Lumina-Project-Context": "ctx-project"}
for name in ["Project A", "RYBW top", "Custom - a", "missing LUT"]:
    request(f"info ctx {name}", "GET", f"/{name}/info", headers=CTX)
    request(f"details ctx {name}", "GET", f"/{name}/details", headers=CTX)
request("info ctx expired", "GET", "/Custom - a/info", headers={"X-Lumina-Project-Context": "nope"})
request("info ctx without luts", "GET", "/Custom - a/info", headers={"X-Lumina-Project-Context": "ctx-noluts"})
request("details ctx expired", "GET", "/Custom - a/details", headers={"X-Lumina-Project-Context": "nope"})
request("info ctx empty", "GET", "/Custom - a/info", headers={"X-Lumina-Project-Context": ""})

# ------------------------------------------------------------------------------------------- predictive
from core.predictive_lut import resolve_predictive_runtime  # noqa: E402

for name in names + ["missing LUT"]:
    modes: list[dict[str, Any]] = []
    try:
        _rgb, _stacks, metadata = LUTManager.load_lut_with_metadata(LUTManager.get_lut_path(name) or "")
        modes = [dict(m) for m in metadata.get_supported_modes()] if metadata.supports_predictive_match() else []
    except Exception:  # noqa: BLE001
        modes = []
    if not modes:
        request(f"predict {name}", "POST", f"/{name}/predict-recipe-color",
                json_body={"recipe": [0, 1, 0, 1, 0], "color_layers": 5, "layer_height_mm": 0.08})
        request(f"search {name}", "POST", f"/{name}/search-recipes",
                json_body={"pattern": "*", "color_layers": 5, "layer_height_mm": 0.08})
        continue
    for index, mode in enumerate(modes):
        layers = int(mode.get("color_layers") or 5)
        height = float(mode.get("layer_height_mm") or 0.08)
        order = str(mode.get("layer_order") or "Top2Bottom")
        runtime = resolve_predictive_runtime(metadata, height, layers, order)
        recipes = runtime.candidate_recipes.tolist() if runtime is not None else []
        for r_index, recipe in enumerate(recipes[:2] + [[0] * layers]):
            for req_order in [order, "Bottom2Top" if order == "Top2Bottom" else "Top2Bottom"]:
                request(f"predict {name} mode{index} r{r_index} {req_order}", "POST", f"/{name}/predict-recipe-color",
                        json_body={"recipe": recipe, "color_layers": layers, "layer_height_mm": height,
                                   "layer_order": req_order})
        palette = [(e.color_name or e.color or "?")[:1].upper() for e in metadata.palette]
        first = "".join(palette[i] if 0 <= i < len(palette) else "?" for i in recipes[0]) if recipes else ""
        for p_index, (pattern, limit) in enumerate([
            ("", 32), ("*", 2), ("*", 128), (first, 32), (first[:2] + "*", 32), ("?" * layers, 3),
            ("-".join(first.lower()), 32), ("*" + first[-1:], 32), ("Z*", 32), (first[:1] + "*" + first[-1:], 5),
            ("**", 32), ("*?", 32), (first + "?", 32),
        ]):
            request(f"search {name} mode{index} p{p_index}", "POST", f"/{name}/search-recipes",
                    json_body={"pattern": pattern, "color_layers": layers, "layer_height_mm": height,
                               "layer_order": order, "limit": limit})
        request(f"search {name} mode{index} other order", "POST", f"/{name}/search-recipes",
                json_body={"pattern": "*", "color_layers": layers, "layer_height_mm": height,
                           "layer_order": "Bottom2Top" if order == "Top2Bottom" else "Top2Bottom", "limit": 4})
        request(f"search {name} mode{index} other layers", "POST", f"/{name}/search-recipes",
                json_body={"pattern": "*", "color_layers": layers + 1, "layer_height_mm": height})

for case_id, body in [
    ("predict validation empty recipe", {"recipe": [], "color_layers": 5, "layer_height_mm": 0.08}),
    ("predict validation height", {"recipe": [0], "color_layers": 5, "layer_height_mm": 0}),
    ("predict validation layers", {"recipe": [0], "color_layers": 21, "layer_height_mm": 0.08}),
    ("predict validation missing", {"recipe": [0]}),
]:
    request(case_id, "POST", "/Custom - pkg/predict-recipe-color", json_body=body)
for case_id, body in [
    ("search validation limit", {"pattern": "*", "color_layers": 5, "layer_height_mm": 0.08, "limit": 0}),
    ("search validation pattern", {"color_layers": 5, "layer_height_mm": 0.08}),
]:
    request(case_id, "POST", "/Custom - pkg/search-recipes", json_body=body)

# ------------------------------------------------------------------------------------------- project source
for case_id, selection, headers in [
    ("project-source single", {"source_kind": "legacy_single", "lut_name": "Custom - keyed6"}, None),
    ("project-source single npy", {"source_kind": "legacy_single", "lut_name": "RYBW top"}, None),
    ("project-source single bad", {"source_kind": "legacy_single", "lut_name": "Custom - bad"}, None),
    ("project-source missing", {"source_kind": "legacy_single", "lut_name": "missing LUT"}, None),
    ("project-source multi", {"source_kind": "legacy_multi", "lut_names": ["RYBW top", "BW 黑白"]}, None),
    ("project-source multi missing", {"source_kind": "legacy_multi", "lut_names": ["RYBW top", "missing LUT"]}, None),
    ("project-source native", {"source_kind": "native_bundle", "vendor": "BambuLab", "material_type": "PLA",
                               "db_names": ["RYBW_008_5L.json"]}, None),
    ("project-source native unknown", {"source_kind": "native_bundle", "vendor": "X", "material_type": "PLA",
                                       "db_names": ["a.json"]}, None),
    ("project-source ctx", {"source_kind": "legacy_single", "lut_name": "Project A"}, CTX),
    ("project-source ctx fallback", {"source_kind": "legacy_single", "lut_name": "Custom - a"}, CTX),
    ("project-source ctx missing", {"source_kind": "legacy_single", "lut_name": "missing LUT"}, CTX),
    ("project-source ctx expired", {"source_kind": "legacy_single", "lut_name": "Custom - a"},
     {"X-Lumina-Project-Context": "nope"}),
    ("project-source ctx multi", {"source_kind": "legacy_multi", "lut_names": ["RYBW top", "BW 黑白"]}, CTX),
    ("project-source invalid", {"source_kind": "legacy_single"}, None),
]:
    before = temp_count()
    case = request(case_id, "POST", "/project-source", json_body=selection, headers=headers)
    case["temp_file_delta"] = temp_count() - before

# ------------------------------------------------------------------------------------------- compare
for index, (a, b, top_n, headers) in enumerate([
    ("Custom - keyed6", "Custom - keyed6", 10, None),
    ("Custom - keyed6", "sub - dir - CMYW 6-color", 3, None),
    ("RYBW top", "Custom - a", 20, None),
    ("Custom - flat8色", "Custom - merged", 5, None),
    ("Custom - pkg", "Custom - keyed", 10, None),
    ("BW 黑白", "Custom - bad", 10, None),
    ("missing LUT", "RYBW top", 10, None),
    ("RYBW top", "missing LUT", 10, None),
    ("Project A", "RYBW top", 10, CTX),
]):
    request(f"compare {index} {a} | {b}", "POST", "/compare",
            json_body={"lut_a_name": a, "lut_b_name": b, "top_n": top_n}, headers=headers)
request("compare validation", "POST", "/compare", json_body={"lut_a_name": "a", "lut_b_name": "b", "top_n": 0})

# ------------------------------------------------------------------------------------------- merge
MERGES: list[tuple[str, list[str], float, dict[str, str] | None]] = [
    ("Custom - keyed6", [], 3.0, None),
    ("missing LUT", ["RYBW top"], 3.0, None),
    ("RYBW top", ["BW 黑白"], 3.0, None),
    ("sub - dir - CMYW 6-color", ["missing LUT"], 3.0, None),
    ("sub - dir - CMYW 6-color", ["Custom - merged"], 3.0, None),
    ("sub - dir - CMYW 6-color", ["RYBW top", "BW 黑白"], 3.0, None),
    ("sub - dir - CMYW 6-color", ["RYBW top", "BW 黑白", "missing LUT"], 0.0, None),
    ("Custom - flat8色", ["sub - dir - CMYW 6-color", "RYBW top"], 5.0, None),
    ("Custom - keyed6", ["Custom - a"], 3.0, None),
    ("Custom - keyed6", ["Custom - a", "RYBW top"], 0.0, None),
    ("Custom - flat8色", ["Custom - bad"], 3.0, None),
    ("Project A", ["RYBW top"], 2.0, CTX),
]
for index, (primary, secondaries, threshold, headers) in enumerate(MERGES):
    before = set(custom_files())
    case = request(f"merge {index} {primary} + {secondaries}", "POST", "/merge",
                   json_body={"primary_name": primary, "secondary_names": secondaries, "dedup_threshold": threshold},
                   headers=headers)
    created = sorted(set(custom_files()) - before)
    case["created"] = {local(path): file_state(path) for path in created}
request("merge validation", "POST", "/merge", json_body={"primary_name": "a", "secondary_names": ["b"], "dedup_threshold": 21})
request("merge validation missing", "POST", "/merge", json_body={"primary_name": "a"})

# ------------------------------------------------------------------------------------------- upload
UPLOAD_CASES: list[tuple[str, str]] = [
    ("rgb10.npy", "uploads:rgb10.npy"),
    ("rgb10.npy", "uploads:rgb10.npy"),
    ("grid.NPY", "uploads:grid.npy"),
    ("flat12.npy", "uploads:flat12.npy"),
    ("over.npy", "uploads:over.npy"),
    ("nan.npy", "uploads:nan.npy"),
    ("four_dim.npy", "uploads:four_dim.npy"),
    ("odd.npy", "uploads:odd.npy"),
    ("empty.npy", "uploads:empty.npy"),
    ("garbage.npy", "uploads:garbage.npy"),
    ("a.json", "library:Custom/keyed6.json"),
    ("flat.json", "uploads:flat.json"),
    ("flat_nocolor.json", "uploads:flat_nocolor.json"),
    ("root_number.json", "uploads:root_number.json"),
    ("broken.json", "uploads:broken.json"),
    ("keyed_empty.json", "uploads:keyed_empty.json"),
    ("utf8.json", "library:Custom/bad_utf8.json"),
    ("npz_ok.npz", "uploads:npz_ok.npz"),
    ("npz_norgb.npz", "uploads:npz_norgb.npz"),
    ("npz_rows.npz", "uploads:npz_rows.npz"),
    ("npz_1d.npz", "uploads:npz_1d.npz"),
    ("zip.npz", "library:Custom/bad_zip.npz"),
    ("pkg.msgpack", "library:Custom/pkg.msgpack"),
    ("nomodes.msgpack", "library:Custom/pkg_nomodes.msgpack"),
    ("keyed.msgpack", "library:Custom/keyed.msgpack"),
    ("flat.msgpack", "uploads:flat.msgpack"),
    ("number.msgpack", "uploads:number.msgpack"),
    ("garbage.msgpack", "uploads:garbage.msgpack"),
    ("  spaced name.json  ", "library:Custom/keyed6.json"),
    ("", "uploads:rgb10.npy"),
    ("   ", "uploads:rgb10.npy"),
    ("dir/x.npy", "uploads:rgb10.npy"),
    ("dir\\x.npy", "uploads:rgb10.npy"),
    ("..", "uploads:rgb10.npy"),
    ("C:x.npy", "uploads:rgb10.npy"),
    (".npy", "uploads:rgb10.npy"),
    ("x.txt", "uploads:rgb10.npy"),
    ("noext", "uploads:rgb10.npy"),
    ("big.npy", "big"),
]
for index, (filename, source) in enumerate(UPLOAD_CASES):
    before = set(custom_files())
    temp_before = temp_count()
    case = request(f"upload {index} {filename!r}", "POST", "/upload", upload={"filename": filename, "source": source})
    created = sorted(set(custom_files()) - before)
    case["created"] = {local(path): file_state(path) for path in created}
    case["temp_file_delta"] = temp_count() - temp_before

request("list after changes", "GET", "/list")
request("details catalog after changes", "GET", "/details/catalog")

out = {
    "installed_displays": INSTALLED_DISPLAYS,
    "installed_versions": INSTALLED_VERSIONS,
    "sessions": SESSIONS,
    "uploads": sorted(GENERATED),
    "cases": CASES,
}
text = json.dumps(out, ensure_ascii=False)
for marker in ("/Users/", "/private/", "/var/folders/"):
    assert marker not in text, f"a local path is left: {marker}"
# Large (paths, colours and details of every library LUT), so compressed like other big fixtures.
(OUT / "expected.json.gz").write_bytes(gzip.compress((json.dumps(
    out, ensure_ascii=False, indent=1, allow_nan=False) + "\n").encode("utf-8"), compresslevel=9, mtime=0))
print(len(CASES), "cases;", sum(c["status"] >= 400 for c in CASES), "errors;", len(text), "bytes")
