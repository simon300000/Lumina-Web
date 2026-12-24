# SPDX-License-Identifier: AGPL-3.0-only
"""Reference results for the material, LUT-sync and public-catalog functions that contributions use (services
"regdeps", part 2), with the real registry modules on a library made here.

- ``prepare``: ``prepare_contribution("materials", key)`` (real ``resolve_saved_material_dir``,
  ``_resolve_stage_a_params_path``, ``_display_payload_from_material_archive``, ``_picker_metadata_from_archive``,
  ``_material_content_hash_from_file_records``). ``measured_gradient_preview`` is not ported yet: its result is
  recorded per case (``gradient_preview``) and the web test returns it. Then for each prepared material
  ``contribution_package`` and ``prepare_owned_revision`` of that package (and of broken copies of it).
- ``worlds``: material sync indexes (``materials/_sync/index.json``) and LUT sync indexes
  (``lut-preset/_sync/luts/index.json``); for each ``local_resource_references`` and ``local_resource_origin``
  (real ``get_material_sync_status``, ``catalog_material_source``, ``_local_material_content_hash``,
  ``read_installed_index``, ``_safe_index_installed_path``, ``LUTManager.get_lut_path/get_all_lut_files``), and
  ``preserve_origin_license`` of the origins.
- ``registry``: ``material_registry_url``, ``lut_registry_url`` and ``is_static_catalog`` with default sources.
- ``activity``: ``connection.activity(kind, ids)`` with a mirror source (``save_source_preferences("mirror", …)``)
  that points at a server on 127.0.0.1 made here; every case has its own path below the server.

``tree`` holds every file of the library (path relative to the data root, base64). Paths in messages are made
relative to the data root. Run: ``tools/oracle/run.sh python tools/oracle/gen_services_regdeps2.py``. Output:
``tests/fixtures/services/regdeps/library.json``. Only loopback is used. The reference is from upstream e31d78c8.

Comparison rules (web/test/services_regdeps2.test.ts, fixed before any web result): everything exact. Errors:
type and message (ContributionError also its status). Prepared contributions: fingerprint, files (bytes), resource
ID, byte count, and display/compatibility as JSON text with sorted keys (keeping 1 vs 1.0). Other values: equal
as JSON (1 vs 1.0 kept).
"""
from __future__ import annotations

import base64
import io
import json
import os
import shutil
import threading
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

from oracle_common import DATA, FIXTURES, deterministic, save_json

deterministic()
ROOT = DATA / "regdeps2"
shutil.rmtree(ROOT, ignore_errors=True)
MATERIALS = ROOT / "materials"
LUTS = ROOT / "lut-preset"
MATERIALS.mkdir(parents=True)
LUTS.mkdir(parents=True)
(ROOT / "settings").mkdir()
os.environ["LUMINA_MATERIALS_DIR"] = str(MATERIALS)
os.environ["LUMINA_SETTINGS_PATH"] = str(ROOT / "settings" / "user_settings.json")
for name in ("LUMINA_CUSTOM_LUT_DIR", "LUMINA_CLOUD_LUT_DIR", "LUMINA_PUBLIC_CATALOG_URL",
             "LUMINA_MATERIAL_REGISTRY_URL", "LUMINA_LUT_REGISTRY_URL"):
    os.environ.pop(name, None)
OUT = FIXTURES / "services" / "regdeps"

from core.single_stage import material_runs  # noqa: E402
import utils.lut_manager as lut_manager  # noqa: E402
from api.services import resource_activity  # noqa: E402
from api.services.resource_contribution import ContributionError, connection  # noqa: E402
from core import public_resources, resource_sources  # noqa: E402
from core import resource_contribution as core  # noqa: E402
from core.single_stage import material_files, material_package, material_sync  # noqa: E402
from utils.lut_manager import LUTManager  # noqa: E402

material_files.MATERIALS_DIR = str(MATERIALS)
LUTManager.LUT_PRESET_DIR = str(LUTS)
lut_manager._lut_preset_cache_value = None
lut_manager._lut_preset_cache_at = None


def b64(data: bytes) -> str:
    return base64.b64encode(data).decode("ascii")


def clean(text: str) -> str:
    return text.replace(str(ROOT) + "/", "").replace(str(ROOT), "")


def outcome(fn: Any) -> dict[str, Any]:
    try:
        return {"value": fn()}
    except ContributionError as exc:
        return {"error": "ContributionError", "status": exc.status, "message": clean(str(exc))}
    except Exception as exc:
        return {"error": type(exc).__name__, "message": clean(str(exc))}


def describe(prepared: core.PreparedContribution) -> dict[str, Any]:
    return {
        "kind": prepared.kind, "key": prepared.key, "fingerprint": prepared.fingerprint,
        "display": json.dumps(prepared.display, sort_keys=True),
        "compatibility": json.dumps(prepared.compatibility, sort_keys=True),
        "files": [[name, b64(data)] for name, data in prepared.files.items()], "resource_id": prepared.resource_id,
        "bytes": prepared.summary()["bytes"],
    }


# ----------------------------------------------------------------------------------------------- library
PARAMS = {"param_type": "stage_A", "parameters": {"channels": [
    {"color_name": "Red", "E": [1, .2, .3], "k": [2, 3.0, 4]}],
    "substrates": [{"substrate_id": "white", "C0": [.9, .9, .9]}, {"substrate_id": "black", "C0": [.025, .025, .025]}]},
    "validation": {"delta_e": 1.0},
    "meta": {"schema_version": "1", "workflow": "gradient", "source_image": "/private/photo.jpg"},
    "source": {"spec": {"layer_height_mm": .08}, "image_path": "/private/photo.jpg"}}
ARCHIVE = {"kind": "lumina_stage_a_material", "schema_version": "1.1", "brand": "Brand", "material_name": "Red",
           "material_type": "PLA", "created_at": "2026-01-01", "stage_a_params_file": "stage_A_parameters.json",
           "fit_summary": {"mean_delta_e": 2.0}, "material_summary": {"layer_height_mm": 0.08},
           "source": {"image_path": "/private/photo.jpg"}, "verification_runs": [{"secret": "private"}],
           "verification_count": 1}


def material(key: str, archive: Any, params: Any = PARAMS, params_name: str = "stage_A_parameters.json") -> None:
    directory = MATERIALS / key
    directory.mkdir(parents=True, exist_ok=True)
    if params is not None:
        (directory / params_name).parent.mkdir(parents=True, exist_ok=True)
        (directory / params_name).write_text(params if isinstance(params, str) else json.dumps(params))
    (directory / "material.json").write_text(archive if isinstance(archive, str) else json.dumps(archive, indent=2))


material("Brand/Red", ARCHIVE)
material("Brand/Nested/Blue", {**ARCHIVE, "material_name": "Blue", "material_type": "",
                               "stage_a_params_file": "fits/stage.json", "updated_at": "2026-02-02"},
         params_name="fits/stage.json")
material("Typed", {"material_name": "Galaxy PETG Black", "stage_a_params_file": "stage_A_parameters.json",
                   "fit_summary": {}, "display": {"license": "CC-BY-4.0"}})
material("Silk", {**ARCHIVE, "brand": "", "material_name": "Silk Gold", "material_type": None,
                  "filament": {"material_type": "PLA Silk"}})
material("Unicode/红色", {**ARCHIVE, "material_name": "红色", "schema_version": 1.0, "layer_height_mm": 1})
material("Escape", {**ARCHIVE, "stage_a_params_file": "../Brand/Red/stage_A_parameters.json"})
material("Backslash", {**ARCHIVE, "stage_a_params_file": "fits\\stage.json"}, params_name="fits/stage.json")
material("NoParamsFile", ARCHIVE, params=None)
material("Licensed", {**ARCHIVE, "material_name": "Licensed", "license": "CC0-1.0",
                      "attribution": {"relationship": "original", "original_author": "Me"}})

LUT_FILES = {"Custom/mine.npy": "rybw4.npy", "Cloud/cloud.npy": "bw.npy", "plain.npy": "cmyw4.npy",
             "Custom/copy.npy": "rybw4.npy"}
for target, source in LUT_FILES.items():
    (LUTS / target).parent.mkdir(parents=True, exist_ok=True)
    shutil.copy(FIXTURES / "common" / "luts" / source, LUTS / target)

# measured_gradient_preview is not ported: record what it returns.
gradient: dict[str, Any] = {}
_original_gradient = material_runs.measured_gradient_preview


def _recorded_gradient(archive: Any) -> Any:
    result = _original_gradient(archive)
    gradient["value"] = json.dumps(result)
    return result


material_runs.measured_gradient_preview = _recorded_gradient


def tree() -> dict[str, str]:
    return {path.relative_to(ROOT).as_posix(): b64(path.read_bytes())
            for path in sorted(ROOT.rglob("*")) if path.is_file() and "settings" not in path.relative_to(ROOT).parts}


library_tree = tree()

# ----------------------------------------------------------------------------------------------- prepare
KEYS = ["Brand/Red", "Brand/Nested/Blue", "Typed", "Silk", "Unicode/红色", "Escape", "Backslash", "NoParamsFile",
        "Licensed", "Missing", "Brand", "Brand/Red/", "./Brand/Red", "Brand\\Red", "../materials/Brand/Red", "",
        "/Brand/Red"]
prepare_cases = []
for key in KEYS:
    gradient.clear()
    result = outcome(lambda: core.prepare_contribution("materials", key))
    entry: dict[str, Any] = {"key": key}
    if "value" in result:
        prepared = result["value"]
        entry["value"] = describe(prepared)
        entry["gradient_preview"] = gradient["value"]
        display = {**prepared.display, "contributor_name": "Tester"}
        payload, resource_id, revision_id = core.contribution_package(prepared, display, "subject-1")
        entry["package"] = {"display": json.dumps(display), "resource_id": resource_id, "revision_id": revision_id,
                            "sha256": core.sha(payload)}

        def rewrite(change: Any) -> bytes:
            with zipfile.ZipFile(io.BytesIO(payload)) as source:
                items = {info.filename: source.read(info) for info in source.infolist()}
            change(items)
            buffer = io.BytesIO()
            with zipfile.ZipFile(buffer, "w", compression=zipfile.ZIP_STORED) as target:
                for name, data in items.items():
                    target.writestr(name, data)
            return buffer.getvalue()

        def tamper(items: dict[str, bytes]) -> None:
            name = next(name for name in items if name.endswith("stage_A_parameters.json"))
            items[name] = items[name] + b" "

        def drop(items: dict[str, bytes]) -> None:
            manifest = json.loads(items["lumina_material_bundle.json"])
            manifest["packages"][0]["files"] = manifest["packages"][0]["files"][:1]
            items["lumina_material_bundle.json"] = json.dumps(manifest).encode()

        owned = []
        for label, data, rid, rev in [
            ("same", payload, resource_id, revision_id), ("other_revision", payload, resource_id, "rev_other"),
            ("tampered", rewrite(tamper), resource_id, revision_id), ("dropped", rewrite(drop), resource_id, revision_id),
        ]:
            outcome_value = outcome(lambda: describe(core.prepare_owned_revision("materials", rid, rev, data, display)))
            owned.append({"label": label, "payload": b64(data), "resource_id": rid, "revision_id": rev, **outcome_value})
        entry["owned"] = owned
    else:
        entry.update(result)
    prepare_cases.append(entry)

# ----------------------------------------------------------------------------------------------- worlds
HASH_RED = material_package._local_material_content_hash(
    MATERIALS / "Brand/Red", json.loads((MATERIALS / "Brand/Red/material.json").read_text()))
HASH_TYPED = material_package._local_material_content_hash(
    MATERIALS / "Typed", json.loads((MATERIALS / "Typed/material.json").read_text()))
OTHER = "sha256:" + "b" * 64
lut_hash = "sha256:" + core.sha((LUTS / "Custom/mine.npy").read_bytes())
cloud_hash = core.sha((LUTS / "Cloud/cloud.npy").read_bytes())

row_red = {"revision_id": "rev_red", "content_hash": HASH_RED, "channel": "stable", "source": "catalog",
           "local_directory": "Brand/Red", "display_brand": "Brand", "display_name": "Red",
           "installed_at": "2026-01-01T00:00:00+00:00"}
material_worlds: list[Any] = [
    None,
    "{broken",
    [],
    {"installed": {"mat_red": row_red}},
    {"installed": {"mat_red": {**row_red, "content_hash": OTHER}}},
    {"installed": {"mat_red": {**row_red, "source": "package", "channel": "community"},
                   "mat_typed": {**row_red, "content_hash": HASH_TYPED, "local_directory": "Typed", "source": None,
                                 "channel": "manual", "display_name": "Typed"}}},
    {"installed": {"mat_red": {**row_red, "source": "registry_adopted"},
                   "mat_gone": {**row_red, "local_directory": "Gone", "display_name": "Gone"},
                   "mat_escape": {**row_red, "local_directory": "../materials/Brand/Red", "display_name": "Esc"},
                   "mat_bad": "x"}},
    {"installed": {"mat_red": {**row_red, "revision_id": "", "display": {
        "attribution": {"original_author": "原作者" * 100}, "license": "CC-BY-4.0" * 200}}}},
    {"installed": {"mat_red": {**row_red, "display": {"contributor_name": " ", "author": "Author", "license": 3}},
                   "mat_typed": {**row_red, "content_hash": HASH_TYPED, "local_directory": "Typed",
                                 "display_name": "Typed", "channel": "Bad Channel", "source": None}},
     "revisions": {"mat_red": {"rev_red": {"installed_at": "x"}}}},
]
lut_row = {"lut_id": "lut_mine", "revision_id": "rev_mine", "content_hash": lut_hash, "installed_at": "2026-01-01",
           "installed_path": "Custom/mine.npy"}
lut_worlds: list[Any] = [
    None,
    "{broken",
    [],
    {"luts": "x"},
    {"luts": {"a": lut_row}},
    {"luts": {"a": {**lut_row, "content_hash": lut_hash[7:], "installed_path": None},
              "b": {"lut_id": "lut_cloud", "revision_id": "r", "content_hash": cloud_hash,
                    "installed_path": "Cloud/cloud.npy", "display": {"author": "Cloud Author", "license": "CC0-1.0"}}}},
    {"luts": {"a": {**lut_row, "content_hash": OTHER, "installed_at": "2026-03-01"},
              "b": {**lut_row, "lut_id": "lut_b", "installed_at": None},
              "c": {**lut_row, "lut_id": "lut_c", "installed_path": "../lut-preset/Custom/mine.npy"},
              "d": "x"}},
    {"luts": {"a": {**lut_row, "installed_path": "/abs/mine.npy"},
              "b": {**lut_row, "lut_id": "lut_b", "installed_path": "Custom/missing.npy"}}},
    {"luts": {"a": {**lut_row, "revision_id": ""}, "b": {**lut_row, "lut_id": "lut_b", "installed_path": "plain.npy",
                                                          "content_hash": OTHER}}},
]
MATERIAL_KEYS = ["Brand/Red", "Typed", "Gone", "Missing"]
LUT_KEYS = ["Custom - mine", "Cloud - cloud", "plain", "Custom - copy", "missing"]
LICENSE_DISPLAYS = [{}, {"license": "Old"}]


def write_index(path: Path, value: Any, pad: int) -> str | None:
    if value is None:
        if path.exists():
            path.unlink()
        return None
    text = value if isinstance(value, str) else json.dumps(value | {"pad": "x" * pad} if isinstance(value, dict) else value)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")
    return text


worlds = []
for index in range(max(len(material_worlds), len(lut_worlds))):
    material_sync._MATERIAL_SYNC_STATUS_CACHE.clear()
    material_text = write_index(MATERIALS / "_sync" / "index.json",
                                material_worlds[index] if index < len(material_worlds) else None, index)
    lut_text = write_index(LUTS / "_sync" / "luts" / "index.json",
                           lut_worlds[index] if index < len(lut_worlds) else None, index)
    calls: dict[str, Any] = {}
    for kind in ("materials", "luts"):
        calls[f"references:{kind}"] = outcome(lambda: resource_activity.local_resource_references(kind))
    for kind, keys in (("materials", MATERIAL_KEYS), ("luts", LUT_KEYS)):
        for key in keys:
            origin = outcome(lambda: resource_activity.local_resource_origin(kind, key))
            calls[f"origin:{kind}:{key}"] = origin
            if "value" in origin:
                calls[f"license:{kind}:{key}"] = [
                    resource_activity.preserve_origin_license(display, origin["value"]) for display in LICENSE_DISPLAYS]
    worlds.append({"material_index": material_text, "lut_index": lut_text, "calls": calls})
material_sync._MATERIAL_SYNC_STATUS_CACHE.clear()
(MATERIALS / "_sync" / "index.json").unlink(missing_ok=True)
(LUTS / "_sync" / "luts" / "index.json").unlink(missing_ok=True)

# ----------------------------------------------------------------------------------------------- registry
registry = {
    "material_registry_url": public_resources.material_registry_url(),
    "lut_registry_url": public_resources.lut_registry_url(),
    "is_static": {url: public_resources.is_static_catalog(url) for url in [
        public_resources.GITHUB_CATALOG_URL, public_resources.GITHUB_CATALOG_URL + "/", "",
        "https://example.invalid/catalog", "http://127.0.0.1:9/x"]},
}

# ----------------------------------------------------------------------------------------------- activity
REVISIONS = [{"revision_id": "r1", "content_hash": "sha256:" + "c" * 64, "note": 1}]
ROWS = [
    {"resource_id": "a", "likes": 1, "saves": 2, "downloads": 3, "revisions": REVISIONS, "extra": True},
    {"resource_id": "b", "likes": 5, "saves": 6, "downloads": 7, "revisions": []},
    {"resource_id": "c", "likes": 0, "saves": 0, "downloads": 0, "revisions": [], "liked": True},
]
DOCUMENTS: dict[str, tuple[int, bytes]] = {}
for kind in ("materials", "luts"):
    DOCUMENTS[f"/ok/{kind}/activity.json"] = (200, json.dumps(
        {"schema_version": 1, "generated_at": "2026-01-01T00:00:00Z", "items": ROWS}).encode())
    DOCUMENTS[f"/no_time/{kind}/activity.json"] = (200, json.dumps({"schema_version": 1, "items": ROWS[:2]}).encode())
    DOCUMENTS[f"/missing_field/{kind}/activity.json"] = (200, json.dumps(
        {"schema_version": 1, "items": [{"resource_id": "a", "likes": 1}]}).encode())
    DOCUMENTS[f"/float_count/{kind}/activity.json"] = (200, json.dumps(
        {"schema_version": 1, "items": [{**ROWS[0], "likes": 1.0}]}).encode())
    DOCUMENTS[f"/non_dict_row/{kind}/activity.json"] = (200, json.dumps(
        {"schema_version": 1, "items": [ROWS[0], "x"]}).encode())
    DOCUMENTS[f"/old_schema/{kind}/activity.json"] = (200, json.dumps({"schema_version": 2, "items": []}).encode())
    DOCUMENTS[f"/not_found/{kind}/activity.json"] = (404, b"{}")
    DOCUMENTS[f"/bad_json/{kind}/activity.json"] = (200, b"{")
    DOCUMENTS[f"/not_object/{kind}/activity.json"] = (200, b"[]")


class Handler(BaseHTTPRequestHandler):
    def do_GET(self) -> None:  # noqa: N802
        status, body = DOCUMENTS.get(self.path, (404, b"{}"))
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *_args: Any) -> None:
        pass


server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
threading.Thread(target=server.serve_forever, daemon=True).start()
closed = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
closed_port = closed.server_address[1]
closed.server_close()
activity = []
IDS = ["a", "c", "zz"]
for case in ("ok", "no_time", "missing_field", "float_count", "non_dict_row", "old_schema", "not_found", "bad_json",
             "not_object", "refused"):
    port = closed_port if case == "refused" else server.server_address[1]
    resource_sources.save_source_preferences("mirror", f"http://127.0.0.1:{port}/{case}")
    for kind in ("materials", "luts"):
        activity.append({"case": case, "kind": kind, "ids": IDS, **outcome(lambda: connection.activity(kind, IDS))})
server.shutdown()
documents = {path: [status, b64(body)] for path, (status, body) in DOCUMENTS.items()}

save_json(OUT / "library.json", {"tree": library_tree, "prepare": prepare_cases, "worlds": worlds,
                                 "material_keys": MATERIAL_KEYS, "lut_keys": LUT_KEYS,
                                 "license_displays": LICENSE_DISPLAYS, "registry": registry,
                                 "documents": documents, "activity": activity})
