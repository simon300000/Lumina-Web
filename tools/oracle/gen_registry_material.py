# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for the material library, packages, synchronization and its API routes.

All materials, packages and catalogs are made here. Run with
``tools/oracle/run.sh python tools/oracle/gen_registry_material.py``.

Each case starts with the files of a library and runs some steps on the original. After every step, it
saves the result (or the type and message of the error) and all files of the library. Times and random
identifiers are fixed. Calls to modules that other parts of the port own are saved as well, so the Web
tests can use the original results.
"""
from __future__ import annotations

import os

from oracle_common import DATA, FIXTURES, deterministic, save_json, write_manifest

# The browser version has no environment variables, so the original must run without them too.
for _name in list(os.environ):
    if _name.startswith("LUMINA_") and ("REGISTRY" in _name or "CATALOG" in _name):
        del os.environ[_name]
os.environ["LUMINA_MATERIALS_DIR"] = str(DATA / "registry_material" / "materials")
os.environ["LUMINA_SETTINGS_PATH"] = str(DATA / "registry_material" / "settings" / "user_settings.json")

import asyncio
import base64
import copy
import hashlib
import io
import json
import re
import shutil
import struct
import uuid
import warnings
import zipfile
from dataclasses import asdict, is_dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Callable

import httpx
from pydantic import ValidationError

deterministic()
warnings.simplefilter("ignore")

from api.app import create_app
from core import material_lut_synthesis, public_catalog, registry_catalog_cache, resource_contribution, resource_sources
from core.single_stage import (
    material_files, material_library, material_package, material_registry_client, material_runs, material_sync, measurement,
)

OUT = FIXTURES / "registry_material"
ROOT = Path(os.environ["LUMINA_MATERIALS_DIR"])
IMPORT = DATA / "registry_material_import.zip"
BASE = "https://mirror.test/public/v1"
START = datetime(2026, 1, 2, 3, 4, 5, 678000, tzinfo=timezone.utc)
clock = START
assert Path(material_files.MATERIALS_DIR) == ROOT


class FakeDatetime(datetime):
    @classmethod
    def now(cls, tz=None):
        return clock if tz else clock.replace(tzinfo=None)


for _module in (material_files, material_library, public_catalog, registry_catalog_cache):
    _module.datetime = FakeDatetime
uuid_count = 0


def fake_uuid4() -> uuid.UUID:
    global uuid_count
    uuid_count += 1
    return uuid.UUID(int=uuid_count)


material_library.uuid = SimpleNamespace(uuid4=fake_uuid4)


# --- Calls to modules that are ported elsewhere ---

calls: dict[str, Any] = {}


def canonical(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def outcome(function: Callable[[], Any]) -> tuple[Any, dict[str, Any], BaseException | None]:
    try:
        result = function()
    except Exception as exc:  # noqa: BLE001 - every error is part of the reference
        if isinstance(exc, ValidationError):  # The Web version has its own texts for these.
            return None, {"error": "ValueError", "message": "<pydantic>"}, exc
        return None, {"error": type(exc).__name__, "message": relative(str(exc))}, exc
    return result, {"result": result}, None


def record(name: str, key: list[Any], function: Callable[[], Any], save: Callable[[Any], Any] = lambda x: x) -> Any:
    key_text = name + hashlib.sha256(canonical(key).encode()).hexdigest()
    result, saved, error = outcome(function)
    if error is None:
        saved = {"result": copy.deepcopy(save(result))}
    assert calls.setdefault(key_text, saved) == saved, f"{name} has two results for {key}"
    if error is not None:
        raise error
    return result


def wrap(module: Any, attribute: str, name: str, make_key: Callable[..., list[Any]],
         save: Callable[[Any], Any] = lambda x: x, also: tuple[Any, ...] = ()) -> None:
    original = getattr(module, attribute)

    def wrapped(*args: Any, **kwargs: Any) -> Any:
        key = copy.deepcopy(make_key(*args, **kwargs))
        return record(name, key, lambda: original(*args, **kwargs), save)

    for owner in (module, *also):
        setattr(owner, attribute, wrapped)


def file_hash(path: Path) -> str | None:
    return hashlib.sha256(path.read_bytes()).hexdigest() if path.is_file() else None


def load_key(directory_name: str, *, materials_dir: str, **_: Any) -> list[Any]:
    directory = Path(materials_dir) / directory_name
    return [directory_name, {
        path.relative_to(directory).as_posix(): file_hash(path)
        for path in directory.rglob("*") if path.is_file()
    } if directory.is_dir() else None]


wrap(material_package, "filament_display", "filament_display", lambda value: [value],
     also=(material_library, material_sync))
wrap(material_registry_client, "catalog_thumbnail_metadata", "catalog_thumbnail_metadata", lambda item: [item])
wrap(material_lut_synthesis, "validate_stage_a_solver_parameters", "validate_stage_a_solver_parameters",
     lambda stage_a, *, material_label: [stage_a, material_label], lambda _: None)
wrap(material_lut_synthesis, "load_material_params", "load_material_params", load_key, lambda _: None)
wrap(material_runs, "_load_existing_verification_runs", "load_existing_verification_runs",
     lambda directory, payload: [file_hash(directory / "stage_A_parameters.json"), payload])
wrap(material_runs, "_summarize_verification_runs", "summarize_verification_runs", lambda runs: [runs])
wrap(material_runs, "measured_gradient_preview", "measured_gradient_preview", lambda archive: [archive])
wrap(material_runs, "_coerce_image_source", "coerce_image_source", lambda value: [value])
wrap(material_runs, "_collect_run_image_sources", "collect_run_image_sources", lambda runs: [runs], sorted)
wrap(material_runs, "_build_verification_run", "build_verification_run",
     lambda **kw: [kw["params_payload"], kw["fit_summary"], kw["material_summary"], kw["source_summary"],
                   clock.isoformat(), kw.get("captured_at")])
wrap(material_runs, "_compute_session_white_c0_reference", "compute_session_white_c0_reference",
     lambda root, *, image_source, captured_at_iso, exclude_directory:
     [image_source, captured_at_iso, exclude_directory.relative_to(root).as_posix()])
wrap(material_runs, "_aggregate_stage_a_runs", "aggregate_stage_a_runs",
     lambda **kw: [kw["material_name"], kw["params_payload"], kw["fit_summary"], kw["material_summary"],
                   kw["verification_runs"], kw["session_white_c0_reference"]], list)
wrap(material_runs, "_update_stage_a_payload_material_name", "update_stage_a_payload_material_name",
     lambda payload, name: [payload, name])


# --- Library files and steps ---

def relative(text: str) -> str:
    for prefix in (str(ROOT.resolve()), str(ROOT)):
        text = text.replace(prefix, "materials")
    # The temporary places of an archive. The Web version keeps archives in memory.
    text = re.sub(r"materials/_sync/staging/material_archive_import_[^/]+/", "", text)
    return text.replace(str(IMPORT), "archive.zip")


def plain(value: Any) -> Any:
    if is_dataclass(value):
        value = asdict(value)
    if isinstance(value, dict):
        return {key: plain(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [plain(item) for item in value]
    return relative(value) if isinstance(value, str) else value


def encode(data: bytes) -> Any:
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError:
        return {"base64": base64.b64encode(data).decode()}


def library_files() -> dict[str, Any]:
    """All files except caches and the store of Workshop measurements, which the Web version does not have."""
    return {
        "materials/" + path.relative_to(ROOT).as_posix(): encode(path.read_bytes())
        for path in sorted(ROOT.rglob("*"))
        if path.is_file() and path.name != "refresh.lock" and not {"catalogs", "measurements"} & set(path.relative_to(ROOT).parts)
    }


def reset() -> None:
    global clock, uuid_count
    clock, uuid_count = START, 0
    shutil.rmtree(ROOT.parent, ignore_errors=True)
    ROOT.mkdir(parents=True)
    Path(os.environ["LUMINA_SETTINGS_PATH"]).parent.mkdir(parents=True)
    material_files._MATERIAL_LIBRARY_CACHE.clear()
    material_sync._MATERIAL_SYNC_STATUS_CACHE.clear()
    material_registry_client._MATERIAL_REGISTRY_REMOTE_CATALOG_CACHE.clear()
    resource_sources.save_source_preferences("mirror", BASE)


server: dict[str, Any] = {}


def respond(request: httpx.Request) -> httpx.Response:
    url = str(request.url.copy_with(query=None))
    reply = server.get(url.removeprefix(BASE))
    if reply is None or reply.get("fail") == "connect":
        raise httpx.ConnectError("connection failed", request=request)
    if reply.get("fail") == "timeout":
        raise httpx.ReadTimeout("read timed out", request=request)
    body = archives[reply["archive"]] if "archive" in reply else reply.get("body", "").encode()
    return httpx.Response(reply.get("status", 200), content=body, headers=reply.get("headers"), request=request)


transport = httpx.MockTransport(respond)
httpx.Client._transport_for_url = lambda self, url: transport
app = create_app()


async def call_api(step: dict[str, Any]) -> dict[str, Any]:
    kwargs: dict[str, Any] = {}
    if "json" in step:
        kwargs["json"] = step["json"]
    if "upload" in step:
        kwargs["files"] = {"archive": (step["filename"], archives[step["upload"]], "application/zip")}
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app, raise_app_exceptions=False), base_url="http://localhost:8000",
    ) as client:
        response = await client.request(step["method"], "/api/material-sync" + step["path"], **kwargs)
    body = response.json()
    if isinstance(body, dict) and "source_scope" in body:
        body["source_scope"] = None  # It uses a random key.
    return {"status": response.status_code, "body": plain(body)}


def zip_contents(path: str) -> list[list[Any]]:
    with zipfile.ZipFile(path) as archive:
        return [[info.filename, info.external_attr >> 16, info.compress_type, encode(archive.read(info))]
                for info in archive.infolist()]


def export_result(**kwargs: Any) -> dict[str, Any]:
    result = material_library.export_saved_stage_a_material_archives(**kwargs)
    contents = zip_contents(result.archive_path)
    Path(result.archive_path).unlink()
    return {"download_filename": result.download_filename, "names": result.exported_directory_names,
            "contents": contents}


def import_archive(*, archive: str, **kwargs: Any) -> Any:
    IMPORT.write_bytes(archives[archive])
    return material_library.import_saved_stage_a_material_archives(archive_path=str(IMPORT), **kwargs)


def validate_archive(*, archive: str) -> Any:
    IMPORT.write_bytes(archives[archive])
    return material_package.validate_material_bundle_archive(archive_path=str(IMPORT))


def remote_catalog(**kwargs: Any) -> Any:
    catalog = material_registry_client.list_material_registry_catalog(**kwargs)
    return {**catalog, "source_scope": None, "fetched_at": None}


OPERATIONS: dict[str, Callable[..., Any]] = {
    "import": import_archive,
    "validate": validate_archive,
    "rollback": material_sync.rollback_material_sync_revision,
    "status": material_sync.get_material_sync_status,
    "list": material_library.list_saved_stage_a_material_archives,
    "save": material_library.save_stage_a_material_archive,
    "update": material_library.update_saved_stage_a_material_archive_metadata,
    "delete": material_library.delete_saved_stage_a_material_archive,
    "usage": material_files.record_material_usage,
    "get_usage": lambda directory: material_files.get_material_usage(ROOT / directory),
    "export": export_result,
    "catalog": remote_catalog,
    "install": material_registry_client.install_material_registry_package,
    "refresh": material_registry_client.refresh_material_sync_from_registry,
}

cases: list[dict[str, Any]] = []


def case(name: str, *steps: dict[str, Any], files: dict[str, Any] | None = None) -> None:
    """Run a case. A step is ``{op, args}``, ``{method, path, …}``, ``{server}`` or ``{write}``."""
    global clock
    assert all(item["name"] != name for item in cases), name
    reset()
    server.clear()
    for path, data in (files or {}).items():
        write(path, data)
    results = []
    for step in copy.deepcopy(steps):
        step = dict(step)
        clock += timedelta(seconds=1)
        if "server" in step:
            server.clear()
            server.update(step["server"])
        elif "write" in step:
            for path, data in step["write"].items():
                write(path, data)
        elif "method" in step:
            step["expected"] = asyncio.run(call_api(step))
        else:
            _, expected, _ = outcome(lambda: OPERATIONS[step["op"]](**copy.deepcopy(step.get("args", {}))))
            step["expected"] = plain(expected)
        step["files"] = library_files()
        results.append(step)
    cases.append({"name": name, "library": files or {}, "steps": results})


def write(path: str, data: Any) -> None:
    target = ROOT.parent / path
    if data is None:
        target.unlink()
        return
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(base64.b64decode(data["base64"]) if isinstance(data, dict) else data.encode())


def op(name: str, **args: Any) -> dict[str, Any]:
    return {"op": name, "args": args}


# --- Materials and archives ---

def dump(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, indent=2)


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def stage_a(name: str = "PLA 白", e: Any = (0.1, 0.2, 0.3)) -> dict[str, Any]:
    return {
        "meta": {"material_name": name, "scale": 1.0, "big": 12345678901234567890},
        "parameters": {
            "channels": [{"color_name": name, "E": list(e), "k": [1.0, 1.1, 1.2]}],
            "substrates": [
                {"substrate_id": "white", "C0": [1.0, 0.98, 0.97]},
                {"substrate_id": "black", "C0": [0.05, 0.05, 0.06]},
            ],
        },
    }


def material(name: str = "PLA 白", **extra: Any) -> dict[str, Any]:
    return {
        "schema_version": "1.1", "brand": "瑞贝思", "material_name": name,
        "stage_a_params_file": "stage_A_parameters.json",
        "created_at": "2025-01-01T00:00:00+00:00", "verification_count": 2,
        "material_summary": {"estimated_rgb": [240, 241.0, "242"], "layer_height_mm": 0.08},
        "fit_summary": {"colors": [name], "overall_validation": {"mean_delta_e": 1.0, "rmse_linear": 0.0125}},
        **extra,
    }


def material_files_for(directory: str, payload: dict[str, Any] | None = None,
                       params: Any = None) -> dict[str, str]:
    return {
        f"materials/{directory}/material.json": dump(payload or material()),
        f"materials/{directory}/stage_A_parameters.json": dump(params or stage_a()),
    }


def make_zip(entries: list[tuple[Any, Any]], method: int = zipfile.ZIP_DEFLATED) -> bytes:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", method) as archive:
        for name, data in entries:
            info = name
            if isinstance(name, str):
                info = zipfile.ZipInfo("placeholder", (2026, 1, 1, 0, 0, 0))
                info.filename = name
                info.compress_type = method
            archive.writestr(info, data)
    return buffer.getvalue()


def package(directory: str, files: dict[str, Any], *, material_id: str = "mat_1", revision_id: str = "rev_1",
            channel: str = "official", **extra: Any) -> dict[str, Any]:
    records = []
    for path, data in files.items():
        data = data.encode() if isinstance(data, str) else data
        name = path.rsplit("/", 1)[-1]
        role = {"material.json": "material_archive", "stage_A_parameters.json": "stage_a_parameters"}.get(
            name if path.count("/") == directory.count("/") + 2 else "", "sidecar")
        records.append({"path": path, "role": role, "sha256": sha(data), "bytes": len(data),
                        "required": role != "sidecar"})
    return {
        "material_id": material_id, "revision_id": revision_id,
        "content_hash": material_package._material_content_hash_from_file_records(records),
        "channel": channel, "visibility": channel, "local_directory": directory,
        "display": {"brand": "瑞贝思", "material_name": "PLA 白", "sku": "R-1",
                    "purchase_links": [{"url": "https://example.com/a", "label": "店", "token": "x"}]},
        "files": records, "compatibility": {},
    } | extra


def manifest(packages: Any, **extra: Any) -> dict[str, Any]:
    return {"kind": "lumina_material_bundle", "schema_version": "2.0", "packages": packages, **extra}


def bundle(files: dict[str, Any], value: Any, extra: list[tuple[Any, Any]] | None = None) -> bytes:
    return make_zip([*files.items(), *(extra or []),
                     ("lumina_material_bundle.json", value if isinstance(value, (str, bytes)) else dump(value))])


def patch_central(data: bytes, index: int, **fields: int) -> bytes:
    """Change fields of one entry in the central directory, without changing its local header."""
    offsets = {"flags": (8, "<H"), "method": (10, "<H"), "crc": (16, "<I"), "compressed": (20, "<I"),
               "size": (24, "<I"), "offset": (42, "<I")}
    out = bytearray(data)
    position = struct.unpack("<I", data[data.rindex(b"PK\x05\x06") + 16:][:4])[0]
    for _ in range(index):
        name, extra, comment = struct.unpack("<HHH", data[position + 28:position + 34])
        position += 46 + name + extra + comment
    for field, value in fields.items():
        offset, kind = offsets[field]
        struct.pack_into(kind, out, position + offset, value)
    return bytes(out)


archives: dict[str, bytes] = {}
DIR = "瑞贝思/PLA 白"
FILES = material_files_for(DIR)
PACKAGE = package(DIR, FILES)
OBJECT_NPY = (b"\x93NUMPY\x01\x00\x76\x00{'descr': '|O', 'fortran_order': False, 'shape': (1,), }"
              + b" " * 59 + b"\n" + b"\x80\x04N.")

archives["ok"] = bundle(FILES, manifest([PACKAGE]))
FILES_2 = material_files_for(DIR, material(updated=True), stage_a(e=(0.2, 0.3, 0.4)))
PACKAGE_2 = package(DIR, FILES_2, revision_id="rev_2")
archives["ok_rev2"] = bundle(FILES_2, manifest([PACKAGE_2]))
SIDECARS = {**FILES, f"materials/{DIR}/photos/a.bin": b"\x00\xff\x01", f"materials/{DIR}/objects.npy": OBJECT_NPY,
            f"materials/{DIR}/usage_stats.json": "{\"total\": 99}",
            f"materials/{DIR}/_solver_cache/x.npz": "cache"}
archives["sidecars"] = bundle(SIDECARS, manifest([package(DIR, SIDECARS)]),
                              [(f"materials/{DIR}/unlisted.txt", "not in the manifest")])
OTHER = material_files_for("Other/PETG", material("Other PETG", brand=None), stage_a("Other PETG"))
archives["two"] = bundle({**FILES, **OTHER}, manifest([
    PACKAGE, package("Other/PETG", OTHER, material_id="mat_2", revision_id="rev_9", channel="team"),
]))
archives["package_source"] = bundle(FILES, manifest([package(DIR, FILES, catalog_source="registry_adopted")]))
archives["manual_channel"] = bundle(FILES, manifest([package(DIR, FILES, channel="manual")]))
archives["duplicate_revision"] = bundle(FILES, manifest([PACKAGE, PACKAGE]))
archives["export"] = make_zip([*FILES.items(), ("lumina_material_export.json", dump({
    "kind": "lumina_material_export", "directory_names": [DIR, DIR.replace("/", "\\")]}))])
archives["plain"] = make_zip([(path.removeprefix("materials/"), data) for path, data in {**OTHER, **FILES}.items()])
archives["plain_wrapped"] = make_zip([("wrapper/" + path, data) for path, data in {**OTHER, **FILES}.items()])
archives["plain_nested"] = make_zip([
    *FILES.items(), (f"materials/{DIR}/history/material.json", "{}"),
    (f"materials/{DIR}/usage_stats.json", "{\"total\": 3}"), ("materials/empty/", ""),
])
archives["publish_name"] = make_zip([(path.replace(DIR, "_publish"), data) for path, data in FILES.items()])
INTERNAL = material_files_for("_SYNC/history/x", material("Internal <1>"))
archives["internal"] = bundle(INTERNAL, manifest([package("_SYNC/history/x", INTERNAL)]))
# Names in the Web library are case-sensitive, but this file system is not. "_SYNC" must not meet "_sync".
KEPT = material_files_for("_sync/history/x", material("Internal <1>"))
archives["internal_kept"] = bundle(KEPT, manifest([package("_sync/history/x", KEPT)]))
RESERVED = material_files_for("_sync/history/y", material("_Solver_Cache"))
archives["internal_reserved_name"] = make_zip(list(RESERVED.items()))
BROKEN_INTERNAL = material_files_for("_sync/history/z", material(), {"parameters": {}})
archives["internal_invalid"] = make_zip(list(BROKEN_INTERNAL.items()))

for index, name in enumerate([
    "../evil.txt", "materials/../../evil.txt", "/abs.txt", "//server/x", "\\abs.txt", "\\\\server\\share\\x",
    "C:\\x.txt", "c:x.txt", "a\\..\\..\\x", "  ../x", "..", "é:x",
]):
    archives[f"path_{index}"] = bundle(FILES, manifest([PACKAGE]), [(name, "x")])
for index, name in enumerate(["./", "a/./b//c.txt", "...", "safe..name.txt", "x:y/z", " spaced ", "é.txt"]):
    archives[f"safe_path_{index}"] = bundle(FILES, manifest([PACKAGE]), [(name, b"" if name.endswith("/") else b"x")])
archives["empty_name"] = bundle(FILES, manifest([PACKAGE]), [(".", "x")])
link = zipfile.ZipInfo(f"materials/{DIR}/link")
link.create_system, link.external_attr = 3, 0o120777 << 16
archives["symlink"] = make_zip([*FILES.items(), (link, "/etc/passwd")])
fifo = zipfile.ZipInfo(f"materials/{DIR}/fifo")
fifo.create_system, fifo.external_attr = 3, 0o010644 << 16
archives["fifo"] = make_zip([*FILES.items(), (fifo, "data")])
archives["file_over_directory"] = make_zip([("a/b.txt", "x"), ("a", "y"), *FILES.items()])
archives["directory_over_file"] = make_zip([("a", "x"), ("a/", ""), *FILES.items()])
archives["child_of_file"] = make_zip([("a", "x"), ("a/b.txt", "y"), *FILES.items()])
archives["grandchild_of_file"] = make_zip([("a", "x"), ("a/b/c.txt", "y"), *FILES.items()])
archives["duplicate_entry"] = make_zip([
    (f"materials/{DIR}/material.json", "{}"), *FILES.items(), ("lumina_material_bundle.json", dump(manifest([PACKAGE]))),
])

padding = [(f"pad/{index}", "") for index in range(509)]
archives["entries_512"] = bundle(FILES, manifest([PACKAGE]), padding)
archives["entries_513"] = bundle(FILES, manifest([PACKAGE]), [*padding, ("pad/last", "")])
archives["ratio_bomb"] = bundle(FILES, manifest([PACKAGE]), [("bomb.bin", bytes(1024 * 1024))])
small = make_zip([(str(index), b"x") for index in range(4)], zipfile.ZIP_STORED)
MIB = 1024 * 1024
archives["entry_too_large"] = patch_central(small, 1, size=50 * MIB + 1, compressed=50 * MIB)
large = small
for index in range(4):
    large = patch_central(large, index, size=40 * MIB, compressed=MIB)
archives["total_too_large"] = large
archives["size_lie"] = patch_central(
    make_zip([("lie.bin", bytes(range(256)) * 8)], zipfile.ZIP_STORED), 0, size=4)
archives["overlapped"] = patch_central(
    make_zip([("a.txt", "a" * 40), ("b.txt", "b" * 40)], zipfile.ZIP_STORED), 0, compressed=100, size=100)
archives["encrypted"] = patch_central(small, 2, flags=1)
archives["unsupported_method"] = patch_central(small, 2, method=99)
archives["crc_mismatch"] = patch_central(small, 2, crc=1)
archives["not_zip"] = b"not a zip file"
archives["empty_file"] = b""
archives["truncated"] = archives["ok"][:-30]
archives["empty_zip"] = make_zip([])
archives["no_materials"] = make_zip([("readme.txt", "x")])
deflated = make_zip([("a.txt", "abcdefgh" * 4)])
archives["bad_deflate"] = deflated.replace(deflated[35:38], b"\xff\xff\xff", 1)


def bad_manifest(name: str, value: Any) -> None:
    archives[f"manifest_{name}"] = bundle(FILES, value)


bad_manifest("not_json", "{")
bad_manifest("not_utf8", b"\xff\xfe")
bad_manifest("bom", "\ufeff" + dump(manifest([PACKAGE])))
bad_manifest("list", "[]")
bad_manifest("kind", manifest([PACKAGE], kind="other"))
bad_manifest("schema", manifest([PACKAGE], schema_version="1.0"))
bad_manifest("schema_float", manifest([PACKAGE], schema_version=2.0))
bad_manifest("schema_int", manifest([PACKAGE], schema_version=2))
bad_manifest("no_packages", manifest(None))
bad_manifest("empty_packages", manifest([]))
bad_manifest("package_text", manifest(["x"]))


def bad_package(name: str, **changes: Any) -> None:
    bad_manifest(f"package_{name}", manifest([{**PACKAGE, **changes}]))


def bad_record(name: str, index: int = 0, **changes: Any) -> None:
    records = copy.deepcopy(PACKAGE["files"])
    records[index].update(changes)
    bad_package(f"record_{name}", files=records)


bad_package("no_material_id", material_id="")
bad_package("no_revision_id", revision_id=None)
bad_package("number_id", material_id=12, revision_id=1.0)
bad_package("no_files", files=[])
bad_package("files_object", files={"a": 1})
bad_package("file_text", files=["x"])
bad_package("duplicate_role", files=[*PACKAGE["files"], PACKAGE["files"][0]])
bad_package("missing_role", files=PACKAGE["files"][:1])
bad_package("content_hash", content_hash="sha256:" + "0" * 64)
bad_package("content_hash_missing", content_hash=None)
for index, directory in enumerate(["", ".", "..", "/abs", "a/../b", "Other", None, "瑞贝思\\PLA 白/", " 瑞贝思//PLA 白 ", 5]):
    bad_package(f"directory_{index}", local_directory=directory)
for index, path in enumerate([
    None, "", "  ", 5, "/abs", "\\abs", "C:\\x", "C:x", "a/../b", "./a", "materials/none", "//",
    "materials\\瑞贝思\\PLA 白\\material.json",
]):
    bad_record(f"path_{index}", path=path)
bad_record("sidecar_outside", role="sidecar", path="lumina_material_bundle.json")
bad_record("hash", sha256="0" * 64)
bad_record("hash_upper", sha256=PACKAGE["files"][0]["sha256"].upper())
bad_record("stage_a_hash", 1, sha256="0" * 64)
size = PACKAGE["files"][0]["bytes"]
for name, value in {"wrong": size + 1, "text": str(size), "float": size + 0.5, "none": None, "word": "big",
                    "list": [], "spaces": f" {size} ", "true": True}.items():
    bad_record(f"bytes_{name}", bytes=value)
bad_record("stage_a_path", 1, path=f"materials/{DIR}/other.json")
outside = {**FILES, "materials/outside.txt": "x"}
archives["outside_material"] = bundle(outside, manifest([package(DIR, outside)]))


def bad_material(name: str, payload: Any, params: Any = None) -> None:
    files = {f"materials/{DIR}/material.json": payload if isinstance(payload, (str, bytes)) else dump(payload),
             f"materials/{DIR}/stage_A_parameters.json": params if isinstance(params, str) else dump(params or stage_a())}
    archives[f"material_{name}"] = bundle(files, manifest([package(DIR, files)]))
    archives[f"material_plain_{name}"] = make_zip(list(files.items()))


bad_material("not_json", "nope")
bad_material("list", "[]")
bad_material("not_utf8", b"{\"a\": \"\xff\"}")
for index, value in enumerate(["../x.json", "", "  ", "missing.json", None, 0, 7, "./stage_A_parameters.json",
                               "\\stage_A_parameters.json", "/stage_A_parameters.json", "x\x00y"]):
    bad_material(f"stage_a_file_{index}", material(stage_a_params_file=value))
bad_material("stage_a_not_json", material(), "nope")
bad_material("stage_a_list", material(), "[]")
for index, e in enumerate([[0.1, 0.2], [0.1, 0.2, 2], [0.1, 0.2, "x"]]):
    bad_material(f"stage_a_e_{index}", material(), stage_a(e=e))
bad_material("odd_values", material(
    "  ", brand=" ", material_type=" pla+ ", contributor_name=5, verification_count="3", verification_runs=[{}, 1],
    aggregation={"method": 1, "selection": {"selected_indices": [0, 1.0], "run_scores": []}},
    material_summary={"estimated_rgb": [300, 0, 0]}, updated_at="", display={"title": "T", "secret": 1},
))
bad_material("no_count", material("PLA-CF", verification_count="x", verification_runs=[{}, {}, {}], brand=3))
bad_material("infinite_count", "{\"stage_a_params_file\": null, \"verification_count\": 1e999}")
bad_material("text_rgb", material(material_summary={"estimated_rgb": ["1", "x", 3]}))
bad_material("no_material_id", material(material_id=None))
bad_material("empty_material_id", material(material_id=""))
bad_material("own_ids", material(material_id="mine", revision_id="r.1"))
bad_material("bad_revision_id", material(revision_id="a b"))
bad_material("contributors", material(
    contributor_name=" Anonymous ", display={"title": "T", "contributor": "匿名", "author": " 张三 "}))
bad_material("contributor", material(contributor_name=" 李四 ", display={"contributor": "张三"}))


def backing(side: str, **extra: Any) -> dict[str, Any]:
    return {"id": f"b_{side}", "revision": "1", "side": side, "thickness_mm": 3, "reflectance_ratio": [0.5, 0.25, 1],
            "optics": {"unit": "reflectance_ratio", "channel_kind": "rgb", "geometry": "45/0",
                       "centres_nm": [450, 550.5, 650], "response_curve_ref": "/home/x/curve.csv", "slot": 1},
            "device_path": "/home/x", **extra}


SIDES = {"white": backing("white"), "black": backing("black")}
REF = {side: {"id": f"b_{side}", "revision": "1"} for side in SIDES}
bad_material("backing_ref", material(backing_ref=REF))
bad_material("backing_ref_null", material(backing_ref=None))
bad_material("backing_ref_text", material(backing_ref="x"))
bad_material("backing", material(backing_ref=REF, backing_snapshot=SIDES))
bad_material("backing_no_ref", material(backing_snapshot=SIDES))
bad_material("backing_null", material(backing_snapshot=None))
bad_material("backing_other_ref", material(
    backing_ref={**REF, "black": {"id": "z", "revision": "1"}}, backing_snapshot=SIDES))
bad_material("backing_swapped", material(backing_snapshot={"white": SIDES["black"], "black": SIDES["white"]}))
bad_material("backing_channels", material(backing_snapshot={**SIDES, "black": backing(
    "black", reflectance_ratio=[0.5], optics={**SIDES["black"]["optics"], "centres_nm": [450]})}))
bad_material("backing_same_id", material(backing_snapshot={side: backing(side, id="same") for side in SIDES}))
bad_material("backing_thickness", material(backing_snapshot={**SIDES, "white": backing("white", thickness_mm=2)}))
bad_package("id_with_space", material_id="a b")
bad_package("id_with_scheme", revision_id="file:x")
bad_package("id_too_long", material_id="x" * 129)

for name, value in {
    "kind": {"kind": "x"}, "no_names": {"kind": "lumina_material_export"},
    "empty_names": {"kind": "lumina_material_export", "directory_names": []},
    "number_name": {"kind": "lumina_material_export", "directory_names": [5]},
    "missing_name": {"kind": "lumina_material_export", "directory_names": ["none"]},
    "parent_name": {"kind": "lumina_material_export", "directory_names": ["瑞贝思"]},
    "file_name": {"kind": "lumina_material_export", "directory_names": [f"{DIR}/material.json"]},
    "unsafe_name": {"kind": "lumina_material_export", "directory_names": ["../x"]},
}.items():
    archives[f"export_{name}"] = make_zip([*FILES.items(), ("lumina_material_export.json", dump(value))])

# --- Cases ---

for name in list(archives):
    case(f"import {name}", op("import", archive=name))
    if name.startswith(("ok", "manifest_", "path_")):
        case(f"validate {name}", op("validate", archive=name))
for name in ["two", "ok", "duplicate_revision", "plain"]:
    case(f"import selected {name}", op(
        "import", archive=name, selected_material_id=" mat_1 ", selected_revision_id="rev_1",
        selected_display={"title": "目录标题", "secret": 1}, selected_channel="community"))
case("import selected missing", op("import", archive="ok", selected_material_id="mat_1", selected_revision_id="rev_8"))
case("import selected one id", op("import", archive="ok", selected_material_id="mat_1"))
case("import internal kept", op("import", archive="internal_kept", preserve_internal_paths=True),
     op("import", archive="internal_kept"), op("import", archive="internal_kept"), op("list"), op("status"))
case("import again", op("import", archive="ok"), op("import", archive="ok"))
case("import collision", op("import", archive="plain"), op("import", archive="plain"), op("list"))
case("import after local edit", op("import", archive="ok"),
     {"write": {f"materials/{DIR}/material.json": dump(material("Edited"))}}, op("import", archive="ok"),
     op("status"), op("list"), op("export", directory_names=[DIR]))
case("import over files", op("import", archive="ok"), files={"materials/瑞贝思": "a file"})
case("import failure keeps the library", op("import", archive="ok"), op("import", archive="manifest_package_content_hash"),
     op("import", archive="ok_rev2"), op("import", archive="ratio_bomb"), op("status"))

UPDATE = (op("import", archive="ok"), op("import", archive="ok_rev2"))
case("rollback", *UPDATE, op("status"), op("rollback", material_id=" mat_1 ", revision_id="rev_1"), op("status"),
     op("list"), op("rollback", material_id="mat_1", revision_id="rev_2"), op("import", archive="ok"),
     op("rollback", material_id="mat_1", revision_id="rev_1"))
case("rollback errors", op("rollback", material_id="mat_1", revision_id="rev_1"), *UPDATE,
     op("rollback", material_id="", revision_id="rev_1"), op("rollback", material_id="mat_1", revision_id="none"),
     {"write": {f"materials/{DIR}/material.json": None}}, op("rollback", material_id="mat_1", revision_id="rev_1"))

INDEX = "materials/_sync/index.json"
ENTRY = {"revision_id": "rev_1", "content_hash": PACKAGE["content_hash"], "channel": "official",
         "local_directory": DIR, "display_brand": "瑞贝思", "display_name": "ß Straße"}
for name, text in {
    "not json": "{", "not utf8": {"base64": "/w=="}, "list": "[]", "empty": "{}",
    "wrong sections": dump({"installed": [], "revisions": 5, "registries": [], "local_overrides": "x"}),
    "odd entries": dump({
        "schema_version": 2.0, "last_sync_at": None, "registries": {"u": {"count": 1.0}},
        "installed": {
            "mat_1": ENTRY, "bad": 5, "mat_b": {**ENTRY, "local_directory": "../x", "display_name": "SS"},
            "mat_c": {"local_directory": "none", "display_brand": "Éa"}, " ": ENTRY, "mat_d": {},
            "mat_e": {**ENTRY, "local_directory": DIR.replace("/", "\\"), "display": {"title": "索引"}},
        },
        "revisions": {"mat_1": {"rev_1": {"installed_at": "t"}, "rev_0": 4, "中": {}}, "mat_b": []},
        "local_overrides": {"mat_1": {}},
    }),
    "duplicate key": '{"installed": {}, "installed": {}}',
    "duplicate nested key": '{"installed": {"a": {"revision_id": "1", "revision_id": "2"}}}',
    "not a number": '{"installed": {}, "x": NaN}',
}.items():
    case(f"index {name}", op("status"), op("list"), op("export", directory_names=[DIR]),
         op("rollback", material_id="mat_1", revision_id="rev_1"), op("import", archive="ok_rev2"),
         op("status"), files={INDEX: text, **FILES})
for index, extra in enumerate([
    {"source": "catalog"}, {"source": "registry_adopted", "channel": ""}, {"source": "package"},
    {"source": "package", "channel": "manual"}, {"source": "local"}, {"source": None, "channel": "Team"},
    {"channel": None}, {"revision_id": 5}, {"display": {"title": "来自索引"}},
    {"display": {"title": "旧"}, "content_hash": "sha256:old"},
]):
    case(f"identity {index}", op("list"), op("export", directory_names=[DIR]), op("status"),
         files={INDEX: dump({"installed": {"mat_x": {**ENTRY, **extra}}}), **FILES})
case("identity ambiguous", op("export", directory_names=[DIR]),
     files={INDEX: dump({"installed": {"a": ENTRY, "b": ENTRY}}), **FILES})

SOME = {
    **FILES, **OTHER,
    "materials/no_params/material.json": dump(material("No params")),
    "materials/damaged/material.json": "{",
    "materials/loose.txt": "x",
    "materials/_sync/history/old/material.json": dump(material("Internal")),
    "materials/Other/PETG/sub/material.json": "{}",
    "materials/Other/PETG/z.txt": "1", "materials/Other/PETG/a/b.txt": "2", "materials/Other/PETG/a.txt": "3",
    f"materials/{DIR}/_solver_cache/x.json": "{}",
}
case("export", op("export", directory_names=[DIR, "Other/PETG", DIR.replace("/", "\\")]), files=SOME)
for index, names in enumerate([[], [""], [5], ["none"], ["no_params"], ["damaged"], ["../x"], ["Other"], ["/x"]]):
    case(f"export error {index}", op("export", directory_names=names), files=SOME)
case("list and status", op("status"), op("list"), files=SOME)
case("list empty", op("list"), op("status"))
case("list root archive", op("list"), op("status"), files=material_files_for("."))

case("list order", op("list"),
     {"write": {f"materials/{DIR}/stage_A_parameters.json": dump(stage_a("rewritten"))}}, op("list"),
     op("usage", directory_names=[DIR], color_mode="4-Color"), op("list"),
     op("usage", directory_names=["Other/PETG"], color_mode="4-Color"), op("list"),
     op("usage", directory_names=[DIR], color_mode="4-Color"), op("list"), files={**FILES, **OTHER})
case("usage", op("usage", directory_names=[], color_mode="x"),
     op("usage", directory_names=[DIR, DIR.replace("/", "\\"), "../x", "none", "", 5, "Other"], color_mode=None),
     op("usage", directory_names=[DIR], color_mode=" 6-Color ", used_at="T1"),
     op("usage", directory_names=[DIR], color_mode="", used_at=" "), op("get_usage", directory=DIR),
     op("get_usage", directory="none"), op("list"), files={**FILES, **OTHER})
for index, text in enumerate([
    "[", "[]", "{}", dump({"total": -5, "by_color_mode": {"a": "2", "b": 0, "c": [], "d": 1.9, "e": None},
                          "last_used_at": " ", "last_used_color_mode": 5, "history": [1, {"color_mode": "a"}]}),
    dump({"total": "7", "by_color_mode": [], "last_used_at": "t", "last_used_color_mode": "m",
          "history": [{"color_mode": "a", "used_at": str(i), "x": 1} for i in range(60)]}),
    dump({"total": "x", "history": {}}), dump({"total": 12345678901234567890}), "{\"total\": 1e999}",
]):
    case(f"usage file {index}", op("get_usage", directory=DIR), op("usage", directory_names=[DIR], color_mode="a"),
         op("list"), files={**FILES, f"materials/{DIR}/usage_stats.json": text})

case("update", op("update", directory_name=DIR, material_name=" 新名 ", brand=" 新牌 ", estimated_rgb=[1, 2.9, "3"]),
     op("update", directory_name=DIR, material_name="Name", brand=" "), op("list"), files=FILES)
case("update small archive", op("update", directory_name="a", material_name="Name", estimated_rgb=[0, 0, 0]),
     files=material_files_for("a", {"material_summary": 5, "fit_summary": []}))
for index, args in enumerate([
    {"material_name": " "}, {"estimated_rgb": []}, {"estimated_rgb": "123"}, {"estimated_rgb": [1, 2, 256]},
    {"estimated_rgb": [1, 2, "x"]}, {"estimated_rgb": [1, 2, None]}, {"directory_name": "none"},
    {"directory_name": "no_params"}, {"directory_name": "damaged"}, {"directory_name": "../x"},
    {"directory_name": "Other"}, {"estimated_rgb": None},
]):
    case(f"update error {index}", op("update", **{"directory_name": DIR, "material_name": "N", **args}), files=SOME)
case("delete", op("delete", directory_name=DIR), op("delete", directory_name=DIR),
     op("delete", directory_name="damaged"), op("delete", directory_name="Other"),
     op("delete", directory_name="."), op("list"), files=SOME)


def save_args(source: Any = "jpeg", **extra: Any) -> dict[str, Any]:
    return {
        "material_name": "新 <料>.", "params_payload": stage_a("新料"),
        "fit_summary": {"colors": ["新料"], "overall_validation": {"mean_delta_e": 1.0, "rmse_linear": 0.01}},
        "source_summary": {"image_source": source, "layer_height": 0.1, "scale": 1.0},
        "material_summary": {"estimated_rgb": [1, 2, 3], "estimated_k": [1.0, 1.1, 1.2]}, **extra,
    }


case("save new", op("save", **save_args(brand=" 品牌: ")), op("save", **save_args(brand="品牌:")),
     op("save", **save_args(brand=" ")), op("list"))
case("save merge", op("save", **save_args()),
     op("save", **save_args(existing_directory_name="新 _料_")),
     op("save", **save_args("raw", existing_directory_name="新 _料_")),
     op("save", **save_args("raw", existing_directory_name="新 _料_", save_mode="override")), op("list"))
case("save keeps other fields", op("save", **save_args(existing_directory_name=DIR)),
     op("save", **save_args("raw", existing_directory_name=DIR, save_mode="override")), op("list"),
     files=material_files_for(DIR, material(material_id="mine", backing_ref=REF, workshop={"a": 1.0}, notes=None)))
case("export own IDs", op("export", directory_names=[DIR]), op("export", directory_names=["Other/PETG"]),
     files={**material_files_for(DIR, material(material_id="mine", revision_id="r1", backing_ref=REF)),
            **material_files_for("Other/PETG", material(material_id=None))})
case("save to old archive", op("save", **save_args(existing_directory_name=DIR)),
     files=material_files_for(DIR, material(material_type=" PLA ", material_profile_id="profile_x")))
for index, args in enumerate([
    {"save_mode": "x"}, {"existing_directory_name": "none"}, {"existing_directory_name": "damaged"},
    {"existing_directory_name": "Other"}, {"params_payload": {}},
]):
    case(f"save error {index}", op("save", **save_args(**args)), files=SOME)


# --- Catalog, installation and routes ---

def entry(archive: str, source: dict[str, Any], **extra: Any) -> dict[str, Any]:
    return {
        **{key: source[key] for key in ("material_id", "revision_id", "content_hash", "channel", "visibility",
                                        "local_directory", "display", "compatibility")},
        "package_url": f"{BASE}/packages/{archive}.zip", "package_sha256": "sha256:" + sha(archives[archive]),
        "package_bytes": len(archives[archive]), **extra,
    }


def serve(entries: Any, *names: str, **catalog: Any) -> dict[str, Any]:
    body = {"schema_version": 1, "generated_at": "2026-01-01T00:00:00Z", "materials": entries, "cursor": 5, **catalog}
    return {"server": {"/materials/catalog.json": {"body": json.dumps(body, ensure_ascii=False)},
                       **{f"/packages/{name}.zip": {"archive": name} for name in names}}}


def api(method: str, path: str, **extra: Any) -> dict[str, Any]:
    return {"method": method, "path": path, **extra}


TWO = json.loads(zipfile.ZipFile(io.BytesIO(archives["two"])).read("lumina_material_bundle.json"))["packages"]
ONE = entry("ok", PACKAGE, card_metadata={"fit": 1.0})
SECOND = entry("two", {**TWO[1], "channel": "community"}, package_url="packages/two.zip",
               display={"brand": "Other", "material_name": "PETG", "palette_rgb": [[1, 2, 3]]})
HIDDEN = entry("ok", {**PACKAGE, "material_id": "mat_team", "channel": "team"})
REQUEST = {"package_url": ONE["package_url"], "package_sha256": ONE["package_sha256"],
           "material_id": "mat_1", "revision_id": "rev_1"}

case("catalog", serve([ONE, HIDDEN, SECOND]), op("catalog"), op("catalog", limit=1), op("catalog", limit=1, offset=1),
     op("catalog", offset=5), op("catalog", query="  petg "), op("catalog", query="瑞贝思", limit=5),
     op("catalog", channels=["community"]), op("catalog", channels=["", " "]), op("catalog", use_cache=False, limit=1))
case("catalog errors", serve([ONE]), op("catalog", limit=0), op("catalog", offset=-1),
     op("catalog", channels=["Bad!"]), op("catalog", channels=["team"]))
case("catalog cached", serve([ONE]), op("catalog"), {"server": {}}, op("catalog"), op("catalog", use_cache=False),
     api("GET", "/catalog?refresh=true"), op("refresh"))
for name, reply in {
    "connect": {"fail": "connect"}, "timeout": {"fail": "timeout"}, "not json": {"body": "x"}, "list": {"body": "[]"},
    "schema": {"body": json.dumps({"schema_version": 2, "materials": []})},
    "entry": {"body": json.dumps({"schema_version": 1, "materials": [5]})},
    **{f"status {status}": {"status": status} for status in (401, 403, 404, 429, 500)},
}.items():
    case(f"catalog failure {name}", {"server": {"/materials/catalog.json": reply}}, op("catalog"),
         api("GET", "/catalog"), api("POST", "/refresh"), api("POST", "/install-from-registry", json=REQUEST), op("list"),
         files=FILES)
case("install", serve([ONE], "ok"), api("POST", "/install-from-registry", json=REQUEST),
     api("POST", "/install-from-registry", json=REQUEST), api("GET", "/status"), op("list"))
case("install relative url", serve([SECOND], "two"), api("POST", "/install-from-registry", json={
    **REQUEST, "package_url": f"{BASE}/packages/two.zip", "package_sha256": SECOND["package_sha256"].upper(),
    "material_id": "mat_2", "revision_id": "rev_9"}), api("GET", "/status"))
for index, changes in enumerate([
    {"package_url": f"{BASE}/packages/x.zip"}, {"package_url": "https://evil.test/packages/ok.zip"},
    {"package_sha256": "0" * 64}, {"material_id": "x"}, {"revision_id": "x"}, {"material_id": " "},
    {"account_id": "x" * 201}, {"package_url": None},
]):
    case(f"install request {index}", serve([ONE], "ok"),
         api("POST", "/install-from-registry", json={**REQUEST, **changes}))
for name, reply in {
    "connect": {"fail": "connect"}, "timeout": {"fail": "timeout"}, "404": {"status": 404}, "500": {"status": 500},
    "hash": {"archive": "ok_rev2"}, "empty": {"body": ""},
    "content length": {"archive": "ok", "headers": {"content-length": str(100 * MIB + 1)}},
    "odd content length": {"archive": "ok", "headers": {"content-length": "x"}},
}.items():
    step = serve([ONE])
    step["server"]["/packages/ok.zip"] = reply
    case(f"install failure {name}", step, api("POST", "/install-from-registry", json=REQUEST),
         op("install", **REQUEST), api("POST", "/refresh"))
for name in ["ratio_bomb", "entries_513", "manifest_schema", "manifest_package_record_hash", "path_0", "not_zip",
             "duplicate_revision", "encrypted", "outside_material", "material_stage_a_e_0", "two"]:
    bad = entry(name, PACKAGE)
    case(f"install archive {name}", serve([bad], name),
         api("POST", "/install-from-registry", json={**REQUEST, "package_url": bad["package_url"],
                                                     "package_sha256": bad["package_sha256"]}),
         api("POST", "/refresh"), files=OTHER)
for index, url in enumerate([
    "https://evil.test/packages/ok.zip", "ftp://x/packages/ok.zip", f"{BASE}/other/ok.zip",
    f"{BASE}/packages/../ok.zip", f"{BASE}/packages/%2e%2e/ok.zip", "", "http://mirror.test/public/v1/packages/ok.zip",
]):
    case(f"install url {index}", serve([{**ONE, "package_url": url}], "ok"),
         op("install", **{**REQUEST, "package_url": url}), api("POST", "/refresh"))
case("install arguments", serve([ONE], "ok"), op("install", **{**REQUEST, "material_id": " "}),
     op("install", **{**REQUEST, "package_sha256": "x"}),
     op("install", **REQUEST, display={"title": "标题"}, channel="community"), op("status"))

NEW = entry("ok_rev2", PACKAGE_2)
case("refresh", serve([ONE, HIDDEN, SECOND], "ok", "two"), api("POST", "/refresh"), api("GET", "/status"),
     api("POST", "/refresh"), serve([NEW], "ok_rev2"), api("POST", "/refresh"), api("GET", "/status"),
     op("rollback", material_id="mat_1", revision_id="rev_1"), op("refresh"))
case("refresh adopts local files", serve([ONE]), op("refresh"), op("status"), op("list"), files=FILES)
case("refresh links package", op("import", archive="manual_channel"), serve([ONE]), op("refresh"), op("status"))
case("refresh local edit", serve([ONE], "ok"), op("refresh"),
     {"write": {f"materials/{DIR}/material.json": dump(material("Edited"))}}, op("refresh"),
     serve([NEW], "ok_rev2"), op("refresh"), op("status"), op("list"))
case("refresh ambiguous revision", serve([ONE, NEW], "ok", "ok_rev2"), op("refresh"))
case("refresh ambiguous signature", serve([ONE, {**ONE, "material_id": "mat_z"}], "ok"), op("refresh"), files=FILES)
case("refresh local match used", serve([ONE], "ok"), op("refresh"),
     files={INDEX: dump({"installed": {"other": ENTRY}}), **FILES})
case("refresh bad entries", serve([
    {**ONE, "material_id": ""}, {**ONE, "content_hash": " "}, {**ONE, "package_sha256": "x"},
    {**ONE, "material_id": 5, "revision_id": 6.0},
], "ok"), op("refresh"))
case("refresh old validator", serve([ONE], "ok"), op("refresh"), files={INDEX: dump({
    "registries": [], "catalog_validators": {BASE: {"official,community": {"etag": "\"x\""}, "official": {}},
                                             "other": {}}})})

case("api install", *(api("POST", "/install", upload=archive, filename=name) for archive, name in [
    ("ok", "a.zip"), ("two", "B.ZIP"), ("ok", "a.txt"), ("manifest_schema", "a.zip"), ("not_zip", "a.zip"),
    ("export_missing_name", "a.zip"), ("encrypted", "a.zip"), ("child_of_file", "a.zip"),
    ("manifest_package_record_bytes_list", "a.zip"), ("bad_deflate", "a.zip"), ("material_odd_values", "a.zip"),
]), api("POST", "/install"), api("GET", "/status"))
case("api rollback", *UPDATE, api("POST", "/rollback", json={"material_id": " mat_1 ", "revision_id": "rev_1"}),
     api("POST", "/rollback", json={"material_id": "mat_1", "revision_id": "x"}),
     api("POST", "/rollback", json={"material_id": " ", "revision_id": "x"}), api("POST", "/rollback", json={}))
case("api invalid index", api("GET", "/status"), api("POST", "/rollback", json={"material_id": "a", "revision_id": "b"}),
     files={INDEX: dump({"installed": []})})
for query in ["limit=0", "limit=501", "offset=-1", "q=" + "x" * 201, "refresh=maybe", "q=petg&limit=1&offset=0&refresh=1"]:
    case(f"api catalog {query[:40]}", serve([ONE, SECOND]), api("GET", f"/catalog?{query}"))

case("index damaged stays", op("import", archive="ok"), op("save", **save_args()), serve([ONE], "ok"), op("refresh"),
     api("POST", "/install", upload="ok", filename="a.zip"), api("POST", "/refresh"),
     api("POST", "/install-from-registry", json=REQUEST),
     api("POST", "/rollback", json={"material_id": "mat_1", "revision_id": "rev_1"}),
     op("list"), op("status"), files={INDEX: "{", **FILES})

# --- Small functions ---

TEXTS = ["", " ", ".", "..", "a", "a/b", "a\\b", "/a", "a//b/", "a/./b", "a/../b", "  a  ", ". a .", "<>:\"/\\|?*\x01",
         "名/字", "\u3000全角\u3000", "\x1ca\x1f", "\ufeffa", "_SYNC/x", "x/_Solver_Cache", "_ſync", "C:/x", "a\x00b"]
NAMES = ["PLA", "pla", "XPLA", "PLA2", "中PLA中", "PETG PLA", "PLA-CF", "ſPLA", "PLAı", "\u212aPETG", "éPLA", "PLA_x", "apetg"]


LOCAL_PATHS = ["", "plain text", "/etc/x", "a /etc", "a/b", "~/x", "x ~/y", "file:x", "see file:///a", "C:\\x", "C:x", "c:/x",
               "12:30", "a 12:30", "at C:/x", "\\\\server\\x", "x \\\\server\\x", "//server/x", "../a", "x ../a", "..\\a",
               "https://example.com/a/b", "HTTP://x/y /etc", "https://x/y:/z", "(/a)", "x=/a", "[/a]", "x:/a", "'/a'", "a / b",
               "a\u3000/b", "a\x85/b", "é:x", "\x1c/a", "x\n/a", "1/2", "a://b", "中:文"]


def table(function: Callable[[Any], Any], values: list[Any]) -> list[Any]:
    return [[value, outcome(lambda: plain(function(value)))[1]] for value in values]


functions = {
    "sanitize": table(material_files._sanitize_material_dirname, TEXTS),
    "normalize": table(material_files._normalize_relative_directory_name, TEXTS),
    "internal": table(material_files._is_internal_material_directory, TEXTS),
    "manifest_path": table(lambda value: material_package._safe_manifest_relative_path(value).as_posix(),
                           [*TEXTS, None, 5, "c:", "é:x", "\\\\?\\x", "a:b/c", "ab:c"]),
    "stage_a_path": table(lambda value: material_files._resolve_stage_a_params_path(
        ROOT, {"stage_a_params_file": value}).relative_to(ROOT).as_posix(), [*TEXTS, None, 0, 5, 1.0, True, []]),
    "material_type": table(lambda value: material_files._resolve_picker_material_type(
        {}, material_name=value, relative_directory_name="x"), NAMES),
    "rgb": table(material_files._safe_rgb_triplet,
                 [None, [], [1, 2], [1.9, "2", True, "x"], ["x"], [None], ["１", "1_0", " 3 "], [[], 1], {}]),
    "catalog_source": table(material_sync.catalog_material_source, [
        {"source": source, "channel": channel}
        for source in (None, "catalog", "registry_adopted", "package", "local", 5)
        for channel in (None, "", "manual", "local", "official", "Team", "a_b-1", "a\n", 5)]),
    "local_path": table(measurement.contains_local_path, LOCAL_PATHS),
    "public_calibration": table(resource_contribution._public_calibration, [
        {"a_path": 1, "path": 2, "calibration_ref": 3, "paths": [1, 2.0, None, True], "note": "/tmp/x", "url": "https://a/b"},
        {"warnings": ["ok", "C:\\x", 5, "see ../x"], "x": {"warnings": "~/x", "y": [{"b_path": 1, "c": "file:x"}]}},
        *LOCAL_PATHS,
    ]),
    "backing_ref": table(lambda value: measurement.BackingRef.model_validate(value).model_dump(), [
        REF, {**REF, "extra": 1}, None, [], {}, {"white": REF["white"]}, {**REF, "black": {"id": " ", "revision": "1"}},
        {**REF, "black": {"id": "\ufeff", "revision": "\x1c"}}, {**REF, "black": {"id": 1, "revision": "1"}},
    ]),
    "backing_fields": table(lambda value: measurement.BackingSnapshot.model_validate(value).public_fields(), [
        backing("white"), backing("black", thickness_mm=3.0), backing("red"), backing("white", thickness_mm=True),
        backing("white", thickness_mm="3"), backing("white", reflectance_ratio=[]), backing("white", reflectance_ratio=[-1]),
        backing("white", reflectance_ratio=[0.5]), backing("white", optics={}), backing("white", optics=None),
        *(backing("white", optics={**SIDES["white"]["optics"], **changes}) for changes in (
            {"centres_nm": None}, {"centres_nm": []}, {"response_curve_ref": "curve 1"}, {"illuminant": "D50", "observer": 2},
            {"illuminant": "D50", "observer": "2"}, {"unit": "x"}, {"geometry": ""})),
        None, "x",
    ]),
    "channels": table(lambda value: material_registry_client._normalize_material_registry_channels(
        value, registry_url=BASE), [None, [], ["a", " a ", "b"], ["A"], [""], ["a\n"], ["a b"]]),
}

shutil.rmtree(OUT, ignore_errors=True)
save_json(OUT / "archives.json", {name: base64.b64encode(data).decode() for name, data in archives.items()})
# These files contain values that `save_json` rejects or changes, such as infinite numbers.
for file_name, content in {"cases": cases, "calls": calls, "functions": functions}.items():
    (OUT / f"{file_name}.json").write_text(json.dumps(content, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
write_manifest(OUT, source="Materials, packages and catalogs made by this script", license="AGPL-3.0-only")
shutil.rmtree(ROOT.parent, ignore_errors=True)
IMPORT.unlink(missing_ok=True)
print(f"{len(cases)} cases, {sum(len(item['steps']) for item in cases)} steps, {len(archives)} archives, {len(calls)} calls")
