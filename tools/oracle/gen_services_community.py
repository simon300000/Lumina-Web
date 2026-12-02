# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for the community account, contribution and queue code.

    tools/oracle/run.sh python tools/oracle/gen_services_community.py

Nothing uses the network: `httpx` gets a transport that returns scripted replies and records the requests.
The clock and the job IDs are fixed. All sample data is made here.

Comparison rules (written before any web result existed): everything is exact. Values, error types, messages
and HTTP statuses must be equal, response bodies are compared as parsed JSON, and packages and saved
snapshots must have the same bytes (TZ=UTC, same clock). Multipart boundaries are ignored.
"""
from __future__ import annotations

import base64
import copy
import hashlib
import io
import json
import os
import shutil
import types
import uuid as real_uuid
import zipfile
from pathlib import Path
from typing import Any
from urllib.parse import parse_qsl

from oracle_common import DATA, FIXTURES, deterministic, save_json, write_manifest

BASE = "http://127.0.0.1:9/api/material-registry/v1"
os.environ["LUMINA_CONTRIBUTION_REGISTRY_URL"] = BASE
ROOT = DATA / "community"
shutil.rmtree(ROOT, ignore_errors=True)
MATERIALS = ROOT / "materials"
MATERIALS.mkdir(parents=True)
os.environ["LUMINA_MATERIALS_DIR"] = str(MATERIALS)
deterministic()

import httpx
import numpy as np
from fastapi.testclient import TestClient
from PIL import Image

from api.app import create_app
from api.routers import contributions as contributions_router
from api.services import contribution_queue as service
from api.services import resource_activity
from api.services import resource_contribution as remote
from config import LUTMetadata, PaletteEntry
from core import contribution_queue as queue_module
from core import resource_contribution as core
from core.contribution_queue import ContributionQueue
from core.resource_attribution import normalize_attribution
from core.resource_contribution import PreparedContribution
from core.single_stage import material_files, material_package, material_sync
from utils.lut_manager import LUTManager

OUT = FIXTURES / "services" / "community"
shutil.rmtree(OUT, ignore_errors=True)


def b64(data: bytes) -> str:
    return base64.b64encode(data).decode("ascii")


# --- Fixed clock and IDs -------------------------------------------------------------------------------

class Clock:
    now = 1_800_000_000.0
    ids = 0


import time as real_time

fake_time = types.SimpleNamespace(
    time=lambda: Clock.now, localtime=lambda value=None: real_time.gmtime(Clock.now), monotonic=real_time.monotonic,
)


def next_id() -> Any:
    Clock.ids += 1
    return real_uuid.UUID(hashlib.md5(f"job-{Clock.ids}".encode()).hexdigest())


queue_module.time = fake_time
queue_module.uuid = types.SimpleNamespace(uuid4=next_id)
service.time = fake_time
remote.time = fake_time
zipfile.time = fake_time


def outcome(fn: Any) -> dict[str, Any]:
    try:
        return {"value": fn()}
    except Exception as exc:
        return {"error": type(exc).__name__, "message": str(exc),
                **({"status": exc.status} if isinstance(exc, remote.ContributionError) else {})}


# --- Pure functions ------------------------------------------------------------------------------------

def gen_attribution() -> list[dict[str, Any]]:
    good = {"relationship": "adapted", "original_author": " Maker ", "rights_basis": "CC\r\n\tBY",
            "source_url": "https://example.test/x"}
    source = {"kind": "luts", "resource_id": "lut_a", "revision_id": "rev_1", "content_hash": "sha256:" + "a" * 64}
    cases: list[Any] = [
        None, [], "original", {}, {"relationship": 1}, {"relationship": "stolen"},
        {"relationship": "original", "original_author": "Somebody", "source": {"kind": 1}},
        good, {**good, "relationship": "redistributed", "unknown": 1},
        {**good, "original_author": "a" * 200}, {**good, "original_author": "a" * 201},
        {**good, "original_author": " " + "\U0001f600" * 200 + " "}, {**good, "original_author": "\U0001f600" * 201},
        {**good, "original_author": "a\nb"}, {**good, "original_author": None}, {**good, "original_author": "  "},
        {**good, "rights_basis": ""}, {**good, "rights_basis": "a\x00"}, {**good, "rights_basis": "b" * 1001},
        {**good, "source_url": ""}, {**good, "source_url": "", "source": source},
        {**good, "source_url": "ftp://example.test"}, {**good, "source_url": "https://"},
        {**good, "source_url": "https://u@example.test"}, {**good, "source_url": "https://u:p@example.test"},
        {**good, "source_url": "https://:p@example.test"}, {**good, "source_url": "http://["},
        {**good, "source_url": "http://[::1]/x"}, {**good, "source_url": "http://[1.2.3.4]/x"},
        {**good, "source_url": "http://[v1.a]/x"}, {**good, "source_url": "http://[vz.a]/x"},
        {**good, "source_url": "http://a[::1]/x"}, {**good, "source_url": "http://[::1]a/x"},
        {**good, "source_url": "HTTPS://EXAMPLE.test:abc/"}, {**good, "source_url": "http://exa℀mple.test/"},
        {**good, "source_url": "https:/example.test"}, {**good, "source_url": "example.test"},
        {**good, "source": None}, {**good, "source": source}, {**good, "source": {**source, "extra": 1}},
        {**good, "source": "x"}, {**good, "source": {**source, "kind": "other"}}, {**good, "source": {**source, "kind": []}},
        {**good, "source": {**source, "resource_id": "-a"}}, {**good, "source": {**source, "resource_id": "a" * 200}},
        {**good, "source": {**source, "resource_id": "a" * 201}}, {**good, "source": {**source, "revision_id": 1}},
        {**good, "source": {**source, "revision_id": "rev\n"}},
        {**good, "source": {**source, "content_hash": "a" * 64}},
        {**good, "source": {**source, "content_hash": "sha256:" + "A" * 64}},
    ]
    return [{"input": case, **outcome(lambda case=case: normalize_attribution(copy.deepcopy(case)))} for case in cases]


def gen_server_urls() -> list[dict[str, Any]]:
    path = "/api/material-registry/v1"
    cases = [
        None, "", "   ", "https://example.test" + path, " https://example.test" + path + "/// ",
        "http://example.test" + path, "http://localhost:8018/materials" + path, "http://127.0.0.1:1" + path,
        "http://[::1]:1" + path, "http://LOCALHOST" + path, "https://u@example.test" + path,
        "https://u:p@example.test" + path, "https://example.test" + path + "?a=1", "https://example.test" + path + "#a",
        "https://example.test/api/material-registry/v2", "ftp://example.test" + path, "https://" + path, "off", "http://[",
        "http://127.0.0.2" + path, "https://@example.test" + path, "//example.test" + path,
    ]
    result = []
    for case in cases:
        if case is None:
            os.environ.pop("LUMINA_CONTRIBUTION_REGISTRY_URL", None)
        else:
            os.environ["LUMINA_CONTRIBUTION_REGISTRY_URL"] = case
        result.append({"input": case, **outcome(remote.configured_contribution_server)})
    os.environ["LUMINA_CONTRIBUTION_REGISTRY_URL"] = BASE
    return result


def describe(prepared: PreparedContribution) -> dict[str, Any]:
    # JSON text keeps the difference between 1 and 1.0.
    return {
        "kind": prepared.kind, "key": prepared.key, "fingerprint": prepared.fingerprint,
        "display": json.dumps(prepared.display), "compatibility": json.dumps(prepared.compatibility),
        "files": [[name, b64(data)] for name, data in prepared.files.items()], "resource_id": prepared.resource_id,
        "bytes": prepared.summary()["bytes"],
    }


def material(**kwargs: Any) -> PreparedContribution:
    values: dict[str, Any] = dict(
        kind="materials", key="Brand/红色", fingerprint="a" * 64,
        display={"brand": "Brand", "material_type": "PLA", "material_name": "红色", "estimated_rgb": [1, 2.0, 2.5]},
        compatibility={"material_schema_version": "1.1", "layer_height_mm": 0.08},
        files={"material.json": b'{"kind":"x","n":1.0,"big":123456789012345678901,"e":1e-7}',
               "stage_A_parameters.json": b'{"parameters":{"k":1.50}}'},
    )
    values.update(kwargs)
    return PreparedContribution(**values)


def gen_packages() -> list[dict[str, Any]]:
    lut = PreparedContribution("luts", "BW", "b" * 64, {"name": "BW"}, {"layer_height_mm": 0.2, "layer_order": None},
                               {"calibration.npy": bytes(range(256))})
    original = {"relationship": "original"}
    adapted = {"relationship": "adapted", "original_author": "A", "rights_basis": "B", "source_url": "https://e.test"}
    display = {"brand": "Brand", "material_name": "红色 \U0001f600 \"\\\n\x7f", "material_type": "PLA", "attribution": original}
    cases = [
        (material(), display, "user1"), (material(), {**display, "attribution": adapted}, "user1"),
        (material(resource_id="mat_fixed"), display, "用户"),
        (material(display={"license": "CC-BY-4.0"}), display, "user1"),
        (material(display={"license": "  "}), {**display, "license": "MIT"}, "user1"),
        (material(), {**display, "license": ""}, "user1"), (material(), {**display, "attribution": None, "license": 1}, "u"),
        (lut, {"name": "BW", "attribution": original, "filaments": [{"slot": 0, "v": 1.0}, {"slot": 1, "v": -0.0}]}, "user2"),
        (material(files={"material.json": b"[]", "stage_A_parameters.json": b"{}"}), display, "user1"),
        (material(files={"material.json": b"{", "stage_A_parameters.json": b"{}"}), display, "user1"),
        (material(files={"material.json": b"{}"}), display, "user1"),
        (material(), {**display, "value": float("nan")}, "user1"),
        (material(), {**display, "value": "\ud800"}, "user1"),
    ]
    result = []
    for prepared, shown, subject in cases:
        case = {"prepared": describe(prepared), "display": json.dumps(shown), "subject": subject}

        def run(prepared=prepared, shown=shown, subject=subject) -> Any:
            payload, resource_id, revision_id = core.contribution_package(prepared, shown, subject)
            with zipfile.ZipFile(io.BytesIO(payload)) as archive:
                names = archive.namelist()
                manifest = archive.read(names[-1]).decode()
            return {"package": b64(payload), "resource_id": resource_id, "revision_id": revision_id,
                    "names": names, "manifest": manifest}
        result.append({**case, **outcome(run)})
    return result


def make_zip(entries: list[tuple[str, bytes]], compression: int = zipfile.ZIP_DEFLATED) -> bytes:
    buffer = io.BytesIO()
    import warnings
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        with zipfile.ZipFile(buffer, "w", compression=compression) as archive:
            for name, data in entries:
                archive.writestr(name, data)
    return buffer.getvalue()


def gen_revisions() -> list[dict[str, Any]]:
    package, resource_id, revision_id = core.contribution_package(
        material(), {"brand": "Brand", "material_name": "Red", "attribution": {"relationship": "original"}}, "u")
    with zipfile.ZipFile(io.BytesIO(package)) as archive:
        entries = [(name, archive.read(name)) for name in archive.namelist()]
    manifest = json.loads(entries[-1][1])

    def changed(edit: Any, extra: list[tuple[str, bytes]] | None = None) -> bytes:
        document = copy.deepcopy(manifest)
        document = edit(document) or document
        return make_zip([*entries[:-1], *(extra or []), (entries[-1][0], json.dumps(document).encode())])

    def item(document: Any) -> Any:
        return document["packages"][0]

    lut = PreparedContribution("luts", "BW", "b" * 64, {}, {"layer_height_mm": 0.2}, {"calibration.NPY".lower(): b"lut"})
    lut_package, lut_id, lut_revision = core.contribution_package(lut, {"name": "BW"}, "u")
    with zipfile.ZipFile(io.BytesIO(lut_package)) as archive:
        lut_manifest = json.loads(archive.read("lumina_lut_bundle.json"))
    upper = copy.deepcopy(lut_manifest)
    upper["files"][0]["path"] = "data/LUT.V2.NPZ"
    upper["files"][0]["sha256"] = "sha256:" + upper["files"][0]["sha256"]
    upper["files"][0]["bytes"] = 3.0
    two = copy.deepcopy(lut_manifest)
    two["files"].append({**two["files"][0], "path": "other.txt"})
    broken = bytearray(package)
    position = broken.find(b'"kind"')
    broken[position] ^= 1
    display = {"brand": "Brand", "estimated_rgb": [1.0, 2]}
    materials: list[tuple[bytes, str, str]] = [
        (package, resource_id, revision_id), (make_zip(entries), resource_id, revision_id),
        (package, "mat_other", revision_id), (package, resource_id, "rev_other"), (b"", resource_id, revision_id),
        (b"not a zip", resource_id, revision_id), (package[:-40], resource_id, revision_id),
        (bytes(broken), resource_id, revision_id), (make_zip([("a", b"")]), resource_id, revision_id),
        (make_zip([(f"f{index}", b"") for index in range(21)]), resource_id, revision_id),
        (make_zip([entries[0], *entries]), resource_id, revision_id),
        (make_zip([*entries, ("large", b"\0" * (core.MAX_FILE_BYTES + 1))]), resource_id, revision_id),
        (make_zip([(entries[-1][0], b"[]")]), resource_id, revision_id),
        (make_zip([(entries[-1][0], b"{bad")]), resource_id, revision_id),
        (make_zip([(entries[-1][0], b"\xff\xfe\xfd")]), resource_id, revision_id),
        (make_zip([*entries[:-1], (entries[-1][0], b"\xef\xbb\xbf" + entries[-1][1])]), resource_id, revision_id),
        (changed(lambda d: {**d, "packages": []}), resource_id, revision_id),
        (changed(lambda d: {**d, "packages": ["x"]}), resource_id, revision_id),
        (changed(lambda d: item(d).update(files={})), resource_id, revision_id),
        (changed(lambda d: item(d)["files"].__setitem__(0, "x")), resource_id, revision_id),
        (changed(lambda d: item(d)["files"][0].update(path=1)), resource_id, revision_id),
        (changed(lambda d: item(d)["files"][0].update(path="/etc/x")), resource_id, revision_id),
        (changed(lambda d: item(d)["files"][0].update(path="a/../b")), resource_id, revision_id),
        (changed(lambda d: item(d)["files"][0].update(path="missing")), resource_id, revision_id),
        (changed(lambda d: item(d)["files"][0].pop("bytes") and None), resource_id, revision_id),
        (changed(lambda d: item(d)["files"][0].update(bytes=1)), resource_id, revision_id),
        (changed(lambda d: item(d)["files"][0].update(sha256="0" * 64)), resource_id, revision_id),
        (changed(lambda d: item(d)["files"][0].update(role="other")), resource_id, revision_id),
        (changed(lambda d: item(d)["files"][0].update(role=["other"])), resource_id, revision_id),
        (changed(lambda d: item(d)["files"][0].pop("role") and None), resource_id, revision_id),
        (changed(lambda d: item(d)["files"].append(item(d)["files"][0])), resource_id, revision_id),
        (changed(lambda d: item(d)["files"].pop() and None), resource_id, revision_id),
        (changed(lambda d: item(d).update(compatibility=[])), resource_id, revision_id),
    ]
    luts: list[tuple[bytes, str, str]] = [
        (lut_package, lut_id, lut_revision),
        (make_zip([("data/LUT.V2.NPZ", b"lut"), ("lumina_lut_bundle.json", json.dumps(upper).encode())]), lut_id, lut_revision),
        (make_zip([("calibration.npy", b"lut"), ("other.txt", b"lut"),
                   ("lumina_lut_bundle.json", json.dumps(two).encode())]), lut_id, lut_revision),
        (make_zip([("lumina_lut_bundle.json", json.dumps({**lut_manifest, "files": []}).encode())]), lut_id, lut_revision),
        (package, lut_id, lut_revision),
    ]
    result = []
    for kind, cases in (("materials", materials), ("luts", luts)):
        for payload, resource, revision in cases:
            shown = outcome(lambda: describe(core.prepare_owned_revision(kind, resource, revision, payload, display)))
            result.append({"kind": kind, "resource_id": resource, "revision_id": revision, "payload": b64(payload),
                           "display": json.dumps(display), **shown})
    return result


# --- The local library and the registry functions it needs ----------------------------------------------

class Library:
    """Records what the registry modules return, so that the web test can return the same values."""

    def __init__(self) -> None:
        self.calls: dict[str, Any] = {}
        self.installed: list[dict[str, Any]] = []
        self.lut_index: dict[str, Any] = {"luts": {}}
        self.luts: dict[str, Path] = {}
        self.hashes: dict[str, str] = {}


library = Library()


def dumps(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False)


def record(owner: Any, name: str, label: str, key: Any) -> None:
    original = getattr(owner, name)

    def wrapper(*args: Any, **kwargs: Any) -> Any:
        result = original(*args, **kwargs)
        library.calls[label] = dumps(result)
        return result
    setattr(owner, name, wrapper)


def make_library() -> list[dict[str, Any]]:
    """Create materials and LUTs, and record `prepare_contribution` for each of them."""
    def write_material(key: str, archive: Any, params: Any, params_name: str = "stage_A_parameters.json") -> None:
        directory = MATERIALS / key
        directory.mkdir(parents=True)
        (directory / params_name).write_text(params if isinstance(params, str) else json.dumps(params))
        (directory / "material.json").write_text(archive if isinstance(archive, str) else json.dumps(archive, indent=2))

    params = {"param_type": "stage_A", "parameters": {"channels": [
        {"color_name": "Red", "E": [1, .2, .3], "k": [2, 3.0, 4]}],
        "substrates": [{"substrate_id": "white", "C0": [.9, .9, .9]}, {"substrate_id": "black", "C0": [.025, .025, .025]}]},
        "validation": {"delta_e": 1.0},
        "meta": {"schema_version": "1", "workflow": "gradient", "source_image": "/private/photo.jpg"},
        "source": {"spec": {"layer_height_mm": .08}, "image_path": "/private/photo.jpg"}}
    archive = {"kind": "lumina_stage_a_material", "schema_version": "1.1", "brand": "Brand", "material_name": "Red",
               "material_type": "PLA", "created_at": "2026-01-01", "stage_a_params_file": "stage_A_parameters.json",
               "fit_summary": {"mean_delta_e": 2.0}, "material_summary": {"layer_height_mm": 0.08},
               "source": {"image_path": "/private/photo.jpg"}, "verification_runs": [{"secret": "private"}],
               "verification_count": 1}
    write_material("Brand/Red", archive, params)
    write_material("Brand/红色", {**archive, "material_name": "红色", "material_summary": {}, "schema_version": 1.0}, params)
    write_material("Bare", {"material_name": "Bare", "stage_a_params_file": "stage_A_parameters.json"},
                   {"parameters": {}})
    write_material("List", "[]", {"parameters": {}})
    write_material("NoParameters", archive, {"parameters": []})
    write_material("BadSummary", {**archive, "fit_summary": []}, params)
    write_material("BadMeta", archive, {**params, "source": "x"})
    write_material("BadJson", "{", params)

    folder = ROOT / "luts"
    folder.mkdir()
    common = FIXTURES / "common" / "luts"
    for name in ("rybw4.npy", "rybw4_keyed.json", "merged.npz"):
        shutil.copy(common / name, folder / name)
    colors = np.arange(96, dtype=np.uint8).reshape(32, 3)
    stacks = np.array([[index >> bit & 1 for bit in range(5)] for index in range(32)], dtype=np.int32)

    def keyed(name: str, filaments: list[dict[str, Any]]) -> None:
        metadata = LUTMetadata(color_mode="BW (Black & White)", palette=[
            PaletteEntry(color="White"), PaletteEntry(color="Black")])
        path = folder / name
        LUTManager.save_keyed_json(str(path), colors, stacks, metadata)
        document = json.loads(path.read_text())
        document["filaments"] = filaments
        path.write_text(json.dumps(document))

    keyed("named.json", [{"slot": 1, "brand": "Black Brand", "color_code": "B1"},
                         {"slot": 0, "brand": "White Brand", "color_code": "W1", "color_name": "Snow"}])
    keyed("ambiguous.json", [{"slot": 0, "brand": "Black Brand"}, {"slot": 0, "brand": "White Brand"}])
    (folder / "broken.npy").write_bytes(b"broken")
    for path in sorted(folder.iterdir()):
        library.luts[path.stem] = path

    material_files.MATERIALS_DIR = str(MATERIALS)
    LUTManager.get_lut_path = staticmethod(lambda key: str(library.luts[key]) if key in library.luts else None)
    LUTManager.get_all_lut_files = staticmethod(lambda: {key: str(path) for key, path in library.luts.items()})

    record(material_package, "_display_payload_from_material_archive", "display_payload", None)
    record(core.material_runs, "measured_gradient_preview", "gradient_preview", None)
    record(material_files, "_picker_metadata_from_archive", "picker_metadata", None)
    record(core, "filament_display", "filament_display", None)
    record(core, "lut_board_preview", "lut_board_preview", None)
    original_parse = core.LutParser.parse

    def parse(self: Any, *, name: str, path: Path) -> Any:
        try:
            parsed = original_parse(self, name=name, path=path)
        except Exception as exc:
            library.calls["parse_error"] = [type(exc).__name__, str(exc)]
            raise
        metadata = parsed.metadata
        library.calls["parsed"] = dumps({
            "color_mode": parsed.color_mode, "raw_metadata": None,
            "metadata": {
                "manufacturer": metadata.manufacturer, "type": metadata.type,
                "palette": [{"color": entry.color, "color_name": entry.color_name, "hex_color": entry.hex_color}
                            for entry in metadata.palette],
                "layer_height_mm": metadata.layer_height_mm, "max_color_layers": metadata.max_color_layers,
                "base_channel_idx": metadata.base_channel_idx, "layer_order": metadata.layer_order,
            },
        })
        return parsed
    core.LutParser.parse = parse

    cases = []
    for kind, key in [
        ("materials", "Brand/Red"), ("materials", "Brand/红色"), ("materials", "Bare"), ("materials", "List"),
        ("materials", "NoParameters"), ("materials", "BadSummary"), ("materials", "BadMeta"), ("materials", "BadJson"),
        ("materials", "Missing"), *(("luts", name) for name in library.luts), ("luts", "missing"),
    ]:
        library.calls = {}
        result = outcome(lambda: describe(core.prepare_contribution(kind, key)))
        if result.get("error") == "FileNotFoundError" and kind == "materials":
            result["message"] = result["message"].replace(str(MATERIALS), "materials")
        directory = MATERIALS / key
        files = {}
        if kind == "materials" and directory.is_dir():
            files = {path.name: b64(path.read_bytes()) for path in sorted(directory.iterdir()) if path.is_file()}
        elif key in library.luts and kind == "luts":
            files = {library.luts[key].name: b64(library.luts[key].read_bytes())}
        cases.append({"kind": kind, "key": key, "files": files, "calls": dict(library.calls), **result})
    return cases


def install_activity_doubles() -> None:
    import api.services.lut_registry_sync as sync

    material_sync.get_material_sync_status = lambda: {"installed": copy.deepcopy(library.installed)}
    material_sync.catalog_material_source = lambda row: row.get("test_source")
    material_package._local_material_content_hash = (
        lambda directory, metadata: library.hashes[str(Path(directory).relative_to(MATERIALS))])
    sync.read_installed_index = lambda: copy.deepcopy(library.lut_index)
    sync._safe_index_installed_path = lambda row: (
        (ROOT / "luts" / row["installed_path"]).resolve() if row.get("installed_path") else None)


def gen_activity() -> list[dict[str, Any]]:
    hash_a, hash_b = "sha256:" + "a" * 64, "sha256:" + "b" * 64
    lut_hash = "sha256:" + hashlib.sha256(library.luts["rybw4"].read_bytes()).hexdigest()
    row = {"material_id": "mat_a", "revision_id": "rev_a", "content_hash": hash_a, "local_directory": "Brand/Red",
           "material_file_exists": True, "test_source": "catalog"}
    lut = {"lut_id": "lut_a", "revision_id": "rev_a", "content_hash": lut_hash, "installed_at": "2026-01-01"}
    worlds: list[dict[str, Any]] = [
        {"installed": [], "luts": {}},
        {"installed": [row], "luts": {"a": lut}},
        {"installed": [{**row, "display": {"attribution": {"original_author": "原作者" * 100}, "license": "CC-BY-4.0" * 200}}],
         "luts": {"a": {**lut, "content_hash": lut_hash[7:], "display": {"contributor_name": " ", "author": "Author", "license": 3}}}},
        {"installed": [{**row, "content_hash": hash_b}], "luts": {"a": {**lut, "content_hash": hash_b, "installed_path": "rybw4.npy"}}},
        {"installed": [{**row, "test_source": "other"}], "luts": {"a": lut, "b": {**lut, "lut_id": "lut_b"}}},
        {"installed": [{**row, "test_source": None}], "luts": {"a": {**lut, "revision_id": ""}, "b": "x"}},
        {"installed": [{**row, "material_id": None}], "luts": {
            "a": {**lut, "content_hash": hash_b, "installed_path": "rybw4.npy", "installed_at": "2026-03-01"},
            "b": {**lut, "lut_id": "lut_b", "installed_path": "rybw4.npy", "installed_at": None},
            "c": {**lut, "lut_id": "lut_c", "installed_path": "rybw4.npy"}}},
        {"installed": [{**row, "material_file_exists": False}], "luts": {
            "a": {**lut, "content_hash": hash_b, "installed_path": "rybw4.npy", "installed_at": "2026-01-01"},
            "b": {**lut, "content_hash": hash_a, "lut_id": "lut_b", "installed_path": "rybw4.npy", "installed_at": "2026-02-01"}}},
    ]
    result = []
    for world in worlds:
        library.installed = world["installed"]
        library.lut_index = {"luts": world["luts"]}
        library.hashes = {"Brand/Red": hash_a}
        calls: dict[str, Any] = {}
        for kind, key in (("materials", "Brand/Red"), ("materials", "Other"), ("luts", "rybw4"), ("luts", "none")):
            calls[f"origin:{kind}:{key}"] = outcome(lambda: resource_activity.local_resource_origin(kind, key))
        for kind in ("materials", "luts"):
            calls[f"references:{kind}"] = outcome(lambda: resource_activity.local_resource_references(kind))
        result.append({"world": {**world, "hashes": library.hashes}, "calls": calls})
    library.installed, library.lut_index = [], {"luts": {}}
    return result


# --- Print photos ---------------------------------------------------------------------------------------

def photo(fmt: str, size: tuple[int, int] = (4, 4), **kwargs: Any) -> bytes:
    buffer = io.BytesIO()
    Image.new("RGB", size, (210, 48, 48)).save(buffer, format=fmt, **kwargs)
    return buffer.getvalue()


def gen_photos() -> dict[str, dict[str, Any]]:
    """Sample images and what Pillow reports for them. The web tests use these reports as the decoder."""
    import warnings

    frames = [Image.new("RGB", (4, 4), (index * 40, 0, 0)) for index in range(3)]
    animated = io.BytesIO()
    frames[0].save(animated, format="PNG", save_all=True, append_images=frames[1:])
    png = photo("PNG")
    samples = {
        "png": png, "jpeg": photo("JPEG"), "webp": photo("WEBP"), "gif": photo("GIF"), "animated": animated.getvalue(),
        "large": photo("PNG", (5000, 3300)), "limit": photo("PNG", (4000, 4000)), "bomb": photo("PNG", (10000, 9000)),
        "truncated": photo("JPEG", (64, 64))[:400], "text": b"not an image",
    }
    result: dict[str, dict[str, Any]] = {}
    for name, data in samples.items():
        info: dict[str, Any] = {"data": b64(data)}
        with warnings.catch_warnings():
            warnings.simplefilter("error", Image.DecompressionBombWarning)
            try:
                with Image.open(io.BytesIO(data)) as image:
                    info.update(format=image.format, is_animated=bool(getattr(image, "is_animated", False)),
                                width=image.width, height=image.height)
                    if image.width * image.height <= 16_000_000:
                        image.load()
            except Exception as exc:
                info["load_error" if "format" in info else "open_error"] = [
                    type(exc).__name__, str(exc).split(" <_io")[0]]
        result[name] = info
    result["oversized"] = {"data": b64(bytes(1024 * 1024 + 2))}
    return result


# --- Scenarios ------------------------------------------------------------------------------------------

class Remote:
    script: list[Any] = []
    sent: list[dict[str, Any]] = []


def parse_multipart(content_type: str, body: bytes) -> list[dict[str, Any]]:
    boundary = b"--" + content_type.split("boundary=", 1)[1].encode()
    parts = []
    for chunk in body.split(boundary)[1:-1]:
        head, data = chunk[2:-2].split(b"\r\n\r\n", 1)
        lines = dict(line.split(": ", 1) for line in head.decode().split("\r\n"))
        lowered = {key.lower(): value for key, value in lines.items()}
        part: dict[str, Any] = {"disposition": lowered["content-disposition"], "type": lowered.get("content-type")}
        if part["type"] is None:
            part["text"] = data.decode()
        else:
            part.update(bytes=len(data), sha256=hashlib.sha256(data).hexdigest())
        parts.append(part)
    return parts


def reply(request: httpx.Request) -> httpx.Response:
    body = request.read()
    content_type = request.headers.get("content-type", "")
    entry: dict[str, Any] = {
        "method": request.method, "path": request.url.path, "query": parse_qsl(request.url.query.decode()),
        "authorization": request.headers.get("authorization"), "csrf": request.headers.get("x-csrf-token"),
    }
    if content_type.startswith("multipart/"):
        entry["form"] = parse_multipart(content_type, body)
    elif body:
        entry["content_type"], entry["json"] = content_type, json.loads(body)
    Remote.sent.append(entry)
    assert Remote.script, f"no scripted reply for {request.method} {request.url}"
    step = Remote.script.pop(0)
    if step.get("fault") == "connect":
        raise httpx.ConnectError("refused", request=request)
    if step.get("fault") == "timeout":
        raise httpx.ReadTimeout("slow", request=request)
    content = base64.b64decode(step["base64"]) if "base64" in step else step["text"].encode()
    return httpx.Response(step.get("status", 200), content=content, headers={"content-type": "application/json"})


real_client = httpx.Client


def scripted_client(**kwargs: Any) -> httpx.Client:
    kwargs.pop("transport", None)
    return real_client(transport=httpx.MockTransport(reply), **kwargs)


def ok(value: Any, status: int = 200) -> dict[str, Any]:
    return {"status": status, "text": value if isinstance(value, str) else json.dumps(value)}


CONNECTED = {"state": "connected", "subject": "maker", "display_name": "Maker", "email_verified": True}
HEADERS = {"X-Lumina-Contribution": "1"}


class Scenario:
    """Each step is an API request or a queue call, with the replies of the scripted server."""

    def __init__(self, client: TestClient, name: str, *, login: bool = False, library_state: dict[str, Any] | None = None) -> None:
        self.client, self.name, self.steps = client, name, []
        remote.connection.__init__()
        database = MATERIALS / "_sync"
        shutil.rmtree(database, ignore_errors=True)
        Clock.now, Clock.ids = 1_800_000_000.0, 0
        state = library_state or {}
        library.installed = state.get("installed", [])
        library.lut_index = {"luts": state.get("luts", {})}
        library.hashes = state.get("hashes", {})
        self.library = {"installed": library.installed, "luts": library.lut_index["luts"], "hashes": library.hashes}
        if login:
            self.api("POST", "/api/contributions/connection", {},
                     [ok({"token": "studio_token", "code": "CODE"}), ok(CONNECTED)])

    def finish_step(self, step: dict[str, Any], server: list[Any]) -> None:
        assert not Remote.script, f"{self.name}: unused replies {Remote.script} after {step}"
        step["server"], step["sent"], step["time"] = server, Remote.sent, Clock.now
        self.steps.append(step)

    def api(self, method: str, path: str, body: Any = None, server: list[Any] | None = None,
            headers: dict[str, str] | None = None) -> Any:
        server = server or []
        Remote.script, Remote.sent = list(server), []
        response = self.client.request(method, path, json=body, headers=HEADERS if headers is None else headers)
        step: dict[str, Any] = {
            "request": {"method": method, "path": path, "body": body, "headers": HEADERS if headers is None else headers},
            "response": {"status": response.status_code, "body": response.json(),
                         "cache_control": response.headers.get("cache-control")},
        }
        self.finish_step(step, server)
        return response.json()

    def call(self, name: str, *args: Any, server: list[Any] | None = None) -> Any:
        server = server or []
        Remote.script, Remote.sent = list(server), []
        function = {
            "process_one": service.process_one,
            "owns_calibration": service.owns_calibration,
            "capture": lambda kind, key, new, photos: service.capture_calibration(
                kind, key, new_calibration=new, print_images=photos),
        }[name]
        step = {"call": name, "args": list(args), **outcome(lambda: function(*args))}
        self.finish_step(step, server)
        return step.get("value")

    def wait(self, seconds: float) -> None:
        Clock.now += seconds


def gen_scenarios(photos: dict[str, dict[str, Any]]) -> list[dict[str, Any]]:
    client = TestClient(create_app(), raise_server_exceptions=False)
    httpx.Client = scripted_client  # type: ignore[misc,assignment]
    remote.httpx = types.SimpleNamespace(**{**vars(httpx), "Client": scripted_client})  # type: ignore[assignment]
    scenarios: list[Scenario] = []

    def scenario(name: str, **kwargs: Any) -> Scenario:
        scenarios.append(Scenario(client, name, **kwargs))
        return scenarios[-1]

    api = "/api/contributions"
    png = photos["png"]["data"]
    roles = lambda *names: [{"role": name, "data": png} for name in names]
    full_material = roles("white_card", "black_card", "finished_print")
    full_lut = roles("calibration_board", "finished_print")
    connected = ok(CONNECTED)

    # Login and logout.
    s = scenario("login")
    s.api("GET", f"{api}/connection")
    s.api("GET", f"{api}/connection/server")
    s.api("GET", f"{api}/connection", headers={})
    s.api("GET", f"{api}/connection", headers={"X-Lumina-Contribution": "0"})
    pending = ok({"state": "pending"})
    start = ok({"token": "studio_token", "code": "AB CD"})
    s.api("POST", f"{api}/connection", {}, [start, pending])
    s.api("POST", f"{api}/connection", {}, [pending])
    s.api("GET", f"{api}/connection", None, [pending])
    s.api("GET", f"{api}/connection", None, [connected])
    s.api("POST", f"{api}/connection", {}, [connected])
    s.api("DELETE", f"{api}/connection", None, [ok({"state": "disconnected"})])
    s.api("GET", f"{api}/connection")
    s.api("DELETE", f"{api}/connection")

    s = scenario("login-errors")
    for step in (ok({"detail": "Too many attempts"}, 429), ok({"detail": "x" * 600}, 400), ok({"detail": [1]}, 400),
                 ok("not json", 400), ok("[]", 409), ok({"detail": "down"}, 500), ok({"detail": "down"}, 503),
                 ok("{}", 404), ok("{}", 401), ok("{}", 403), {"fault": "connect"}, {"fault": "timeout"},
                 ok("not json"), ok("[]"), ok("{}"), ok('"text"'), ok("null"), ok({"token": "only"}), ok({"code": "only"}),
                 {"status": 200, "base64": b64(b"\xff\xfe")}, ok("")):
        s.api("POST", f"{api}/connection", {}, [step])
        s.api("GET", f"{api}/connection")
    s.api("POST", f"{api}/connection", {}, [start, ok("[]")])
    s.api("GET", f"{api}/connection")
    s.api("POST", f"{api}/connection", {}, [start, pending])
    for step in (ok("5"), ok("null"), ok('"text"'), ok({"state": "connected"}), ok({"state": "other", "extra": 1.0})):
        s.api("GET", f"{api}/connection", None, [step])
    s.api("GET", f"{api}/connection", None, [ok({"detail": "busy"}, 429)])
    s.api("GET", f"{api}/connection", None, [ok({"state": "disconnected"})])
    s.api("GET", f"{api}/connection")
    for end in (ok("{}", 401), {"fault": "connect"}, ok({"detail": "x"}, 500)):
        s.api("POST", f"{api}/connection", {}, [start, pending])
        s.api("DELETE", f"{api}/connection", None, [end])
        s.api("GET", f"{api}/connection")
    s.api("POST", f"{api}/connection", {}, [start, pending])
    s.api("GET", f"{api}/connection", None, [ok("{}", 403)])
    s.api("GET", f"{api}/connection")

    # History, revisions and reviews.
    package, resource_id, revision_id = core.contribution_package(
        material(), {"brand": "Brand", "material_name": "Red", "attribution": {"relationship": "original"}}, "maker")
    row = {"material_id": resource_id, "revision_id": revision_id, "submission_id": "sub/1 ~'é", "status": "withdrawn",
           "display": {"brand": "Brand", "estimated_rgb": [1.0, 2, 3]}}
    lut_row = {"lut_id": "lut_x", "revision_id": "rev_x", "status": "pending", "kind": "ignored"}
    history = [ok([row]), ok({"items": [lut_row]})]
    reference = {"kind": "materials", "resource_id": resource_id, "revision_id": revision_id}
    s = scenario("history")
    s.api("GET", f"{api}/history")
    s.api("POST", f"{api}/review-action", {**reference, "action": "submit", "account_id": "maker"})
    s = scenario("history-connected", login=True)
    s.api("GET", f"{api}/history", None, [connected, *history])
    for bad in ([ok("{}"), ok({"items": []})], [ok('{"a":1}'), ok({"items": []})], [ok("null"), ok({"items": []})],
                [ok("[1]"), ok({"items": []})], [ok("[]"), ok("[]")], [ok("[]"), ok("{}")], [ok("[]"), ok({"items": None})],
                [ok("{}", 404)], [ok("[]"), ok({"detail": "later"}, 429)]):
        s.api("GET", f"{api}/history", None, [connected, *bad])
    owned = [connected, connected, *history]
    for body, server in (
        ({**reference, "account_id": "other"}, [connected]),
        ({**reference, "revision_id": "rev_other", "account_id": "maker"}, owned),
        ({**reference, "account_id": "maker"}, [*owned, {"base64": b64(package)}]),
        ({**reference, "account_id": "maker"}, [*owned, {"base64": b64(b"no zip")}]),
        ({**reference, "account_id": "maker"}, [*owned, ok({"detail": "gone"}, 410)]),
        ({**reference, "account_id": "maker"}, [*owned, {"fault": "connect"}]),
        ({**reference}, []), ({**reference, "kind": "other", "account_id": " "}, []),
    ):
        s.api("POST", f"{api}/prepare-revision", body, server)
    for body, server in (
        ({**reference, "account_id": "maker", "action": "withdraw"}, [*owned, ok({"status": "withdrawn", "kind": "x"})]),
        ({"kind": "luts", "resource_id": "lut_x", "revision_id": "rev_x", "account_id": "maker", "action": "submit"},
         [*owned, ok({"status": "pending"})]),
        ({**reference, "account_id": "maker", "action": "submit"}, [*owned, ok({"detail": "conflict"}, 409)]),
        ({**reference, "account_id": "maker", "action": "delete"}, []),
        ({**reference, "account_id": "maker", "action": "submit"},
         [connected, connected, ok([{**row, "submission_id": None}]), ok({"items": []})]),
        ({**reference, "account_id": "maker", "action": "submit"},
         [connected, connected, ok([{key: value for key, value in row.items() if key != "submission_id"}]), ok({"items": []})]),
    ):
        s.api("POST", f"{api}/review-action", body, server)
    content_hash = "sha256:" + "c" * 64
    contributor = ok({"contributor": {"id": "u", "display_name": "U", "email": "private@example.test"}})
    original = {**reference, "content_hash": content_hash, "account_id": "maker"}
    for body, server in (
        (original, [*owned, contributor]), (original, [*owned, ok({"detail": "x"}, 404)]),
        (original, [*owned, ok({"detail": "x"}, 403)]), (original, [*owned, ok({"detail": "x"}, 409)]),
        (original, [*owned, ok({"detail": "x"}, 429)]), ({**original, "account_id": "other"}, [connected]),
        (original, [connected, connected, ok([{**row, "display": {"attribution": {"relationship": "adapted"}}}]), ok({"items": []})]),
        (original, [connected, connected, ok([{**row, "display": {"attribution": "x"}}]), ok({"items": []})]),
        (original, [connected, connected, ok([{**row, "display": None}]), ok({"items": []}), ok({"contributor": None})]),
        ({**original, "content_hash": "c" * 63}, []), ({**original, "content_hash": "c" * 64}, [connected, ok("{}", 401)]),
    ):
        s.api("POST", f"{api}/original-source", body, server)
        if server and server[-1].get("status") == 401:
            s.api("POST", f"{api}/connection", {}, [ok({"token": "studio_token2", "code": "CODE"}), connected])

    # Likes, saves and reports.
    ref = {"resource_id": "mat a", "revision_id": "rev_1", "content_hash": "c" * 64}
    community = "/api/community/materials"
    s = scenario("community-disconnected")
    s.api("GET", f"{community}/mine")
    s.api("GET", "/api/community/reports")
    s.api("POST", f"{community}/contributor", ref, [contributor])
    s.api("POST", f"{community}/contributor", ref, [ok({"contributor": None})])
    s.api("POST", f"{community}/contributor", ref, [ok("{}")])
    s.api("POST", f"{community}/contributor", ref, [ok({"contributor": {"id": "u"}})])
    s.api("POST", f"{community}/contributor", ref, [ok("[]")])
    s.api("POST", f"{community}/contributor", ref, [ok({"detail": "unknown revision"}, 404)])
    s.api("POST", f"{community}/contributor", ref, [ok({"detail": "forbidden"}, 403)])
    s.api("POST", f"{community}/reports/mine", ref)
    s.api("GET", f"{community}/mine", headers={})
    s = scenario("community", login=True)
    item = {"resource_id": "mat a", "liked": True, "saved": False, "downloaded": False}
    s.api("GET", f"{community}/mine", None, [connected, ok({"items": [item], "has_more": True, "subject": "maker"}),
                                              ok({"items": [item, item], "has_more": False, "subject": "maker"})])
    s.api("GET", f"{community}/mine", None, [connected, ok({"items": [], "has_more": True, "subject": "maker"})])
    s.api("GET", f"{community}/mine", None, [connected, ok({"items": []})])
    update = {**ref, "action": "liked", "enabled": True, "account_id": "maker"}
    s.api("PUT", f"{community}/activity", update, [connected, ok({"item": {**item, "likes": 2}, "subject": "maker"})])
    s.api("PUT", f"{community}/activity", update, [connected, ok("[]")])
    s.api("PUT", f"{community}/activity", update, [connected, ok({"detail": "slow down"}, 429)])
    s.api("PUT", f"{community}/activity", {**update, "account_id": "other"}, [connected])
    for bad in ({**update, "action": "downloaded"}, {**update, "enabled": "maybe"}, {**update, "extra": 1}, {}, [], "x",
                {**update, "resource_id": ""}, {**update, "resource_id": "a" * 201}):
        s.api("PUT", f"{community}/activity", bad)
    s.api("PUT", "/api/community/other/activity", update)
    s.api("GET", f"{community}/activity")
    report = {**ref, "account_id": "maker", "request_id": "0" * 32, "category": "other", "message": "  ten characters "}
    s.api("POST", f"{community}/reports", report, [connected, ok({"item": {"report_id": "r"}, "subject": "maker"})])
    s.api("POST", f"{community}/reports", {**report, "images": [png], "evidence_url": " https://e.test "},
          [connected, ok({"detail": "Verify your email"}, 403)])
    s.api("POST", f"{community}/reports", {**report, "account_id": "other"}, [connected])
    s.api("POST", f"{community}/reports", report, [connected, ok({"detail": "missing"}, 404)])
    for bad in ({**report, "request_id": "g" * 32}, {**report, "message": "  short  "}, {**report, "message": "m" * 2001},
                {**report, "images": ["a"] * 4}, {**report, "images": ["a" * 1_398_105]}, {**report, "category": "spam"},
                {**report, "content_hash": "sha1:" + "c" * 64}, {**report, "evidence_url": "u" * 2049}):
        s.api("POST", f"{community}/reports", bad)
    s.api("POST", f"{community}/reports/mine", ref, [connected, ok({"items": [], "subject": "maker"})])
    s.api("GET", "/api/community/reports", None, [connected, ok({"items": [], "subject": "maker", "has_more": False})])
    s.api("GET", "/api/community/reports?offset=50", None, [connected, ok({"items": []})])
    s.api("GET", "/api/community/reports?offset=-1")
    s.api("GET", "/api/community/reports?offset=x")
    image = {"account_id": "maker", "image_id": "1" * 32}
    s.api("POST", "/api/community/reports/report~1/image", image, [connected, ok({"data_url": "data:", "subject": "maker"})])
    s.api("POST", "/api/community/reports/r/image", image, [connected, ok({"data_url": "data:", "subject": "other"})])
    s.api("POST", "/api/community/reports/r/image", image, [connected, ok({"detail": "gone"}, 404)])
    s.api("POST", "/api/community/reports/r/image", {**image, "account_id": "other"}, [connected])
    s.api("POST", "/api/community/reports/r/image", {**image, "image_id": "x"})
    s.api("GET", f"{community}/local-references")
    s.api("GET", f"{community}/mine", None, [ok("{}", 401)])
    s.api("GET", f"{community}/mine")

    # Preparing and submitting.
    s = scenario("prepare")
    for body in ({"kind": "materials", "key": "Brand/Red"}, {"kind": "luts", "key": " named "},
                 {"kind": "materials", "key": "Missing"}, {"kind": "luts", "key": "missing"},
                 {"kind": "materials", "key": "BadJson"},
                 {"kind": "other", "key": ""}, {"kind": "luts", "key": "k" * 1025}, {"kind": "luts", "key": "a", "x": 1},
                 None, []):
        s.api("POST", f"{api}/prepare", body)
    prepared = s.api("POST", f"{api}/prepare", {"kind": "materials", "key": "Brand/Red"})
    prepared_lut = s.api("POST", f"{api}/prepare", {"kind": "luts", "key": "named"})
    product = {"brand": "Brand", "material_type": "PLA", "color_name": "Red"}
    request = {"kind": "materials", "key": "Brand/Red", "fingerprint": prepared["fingerprint"], "name": " Red ",
               "description": " About ", "product": product, "consent": True, "account_id": "maker",
               "attribution": {"relationship": "original"}, "print_images": full_material}
    lut_request = {**request, "kind": "luts", "key": "named", "fingerprint": prepared_lut["fingerprint"],
                   "filaments": [product, {**product, "brand": "Other", "color_name": "Black"}], "print_images": full_lut}

    s = scenario("submit-validation", login=True)
    links = [{"url": "https://shop.test/a", "market": "CN", "label": " Shop "}]
    for change in (
        {"consent": False}, {"consent": None}, {"consent": "true"}, {"fingerprint": "A" * 64}, {"name": "  "}, {"name": "n" * 201},
        {"description": "d" * 2001}, {"account_id": ""}, {"queue_id": "x"}, {"product": None}, {"product": {"unknown": 1}},
        {"product": {**product, "market": "EU"}}, {"product": {**product, "purchase_url": "ftp://shop.test"}},
        {"product": {**product, "purchase_url": "https://u:p@shop.test"}},
        {"product": {**product, "purchase_url": "https://shop.test:abc"}},
        {"product": {**product, "purchase_url": "https://shop.test:99999"}},
        {"product": {**product, "purchase_url": "http://[::1"}}, {"product": {**product, "purchase_url": "http://[zz]/"}},
        {"product": {**product, "purchase_url": "http://[1.2.3.4]/"}}, {"product": {**product, "purchase_url": "http://[v1]/"}},
        {"product": {**product, "purchase_url": "https://exa℀mple.test/"}},
        {"product": {**product, "purchase_links": links * 8}}, {"product": {**product, "purchase_links": [{"url": ""}]}},
        {"product": {**product, "purchase_links": [{"url": "nope", "market": "X", "label": "l" * 101}]}},
        {"product": {**product, "market_names": {"EU": "x"}}}, {"product": {**product, "market_names": {"CN": "x" * 201}}},
        {"product": {**product, "market_names": []}}, {"product": {**product, "brand": "b" * 201}},
        {"filaments": [product] * 17}, {"attribution": {}}, {"attribution": []}, {"attribution": {"relationship": "x"}},
        {"attribution": {"relationship": "adapted", "source": {}}}, {"revision": {}}, {"updates_resource_id": ""},
        {"print_images": "x"}, {"print_images": [png] * 5}, {"print_images": [""]}, {"print_images": [1]},
        {"print_images": ["a" * 1_500_001]}, {"print_images": [png, full_material[0]]},
        {"print_images": [{"role": "other", "data": png}]}, {"print_images": [{"role": "white_card"}]},
        {"print_images": [{"role": "white_card", "data": png, "extra": 1}]},
        {"print_images": ["####"]}, {"print_images": ["QUJ"]}, {"print_images": ["QUJD="]}, {"print_images": ["QUI=QUI="]},
        {"print_images": ["QUJ\nD"]}, {"print_images": ["éaaa"]}, {"print_images": ["data:image/png;base64,"]},
        {"print_images": ["data:image/png;base64"]}, {"print_images": ["data:text/plain;base64," + png]},
        *({"print_images": [photos[name]["data"]]} for name in
          ("gif", "animated", "large", "bomb", "truncated", "text", "oversized")),
    ):
        s.api("POST", f"{api}/submit", {**request, **change})
    s.api("POST", f"{api}/submit", {**request, "consent": 1}, [pending])
    for change in (
        {"queue_id": "0" * 32, "updates_resource_id": "mat"},
        {"queue_id": "0" * 32, "revision": reference}, {"revision": {**reference, "kind": "luts"}},
        {"fingerprint": "0" * 64}, {"product": {"brand": "Brand"}}, {"print_images": []},
        {"print_images": full_lut}, {"print_images": roles("white_card", "white_card")},
        {"print_images": roles("white_card", "finished_print")}, {"key": "Missing"}, {"queue_id": "0" * 32},
        {"attribution": {"relationship": "adapted"}}, {"attribution": {"relationship": "adapted", "original_author": "A",
                                                                       "rights_basis": "B", "source_url": "ftp://x"}},
    ):
        s.api("POST", f"{api}/submit", {**request, **change})
    for change in ({"filaments": []}, {"filaments": [product]}, {"filaments": [product, {"brand": "x"}]},
                   {"print_images": full_material}, {"print_images": roles("calibration_board")},
                   {"print_images": roles("calibration_board", "calibration_board", "calibration_board", "finished_print")}):
        s.api("POST", f"{api}/submit", {**lut_request, **change})
    s.api("POST", f"{api}/submit", request, headers={})

    s = scenario("submit", login=True)
    receipt = {"submission_id": "sub-1", "status": "draft"}
    fresh = [connected, connected, ok("[]"), ok({"items": []})]
    s.api("POST", f"{api}/submit", request, [*fresh, ok(receipt), ok({**receipt, "status": "pending", "score": 1.0})])
    rich = {**product, "purchase_url": "https://shop.test", "purchase_links": links, "material_id": "m", "revision_id": "r",
            "market_names": {"CN": " 红 ", "INTL": "  "}, "market": "CN"}
    s.api("POST", f"{api}/submit", {**request, "product": rich, "print_images": ["data:image/png;base64," + png,
                                                                                photos["jpeg"]["data"], photos["webp"]["data"],
                                                                                photos["limit"]["data"]]},
          [*fresh, ok(receipt), ok({"status": "pending"})])
    adapted = {"relationship": "adapted", "original_author": " A ", "rights_basis": "B", "source_url": "https://e.test/"}
    s.api("POST", f"{api}/submit", {**lut_request, "attribution": adapted}, [*fresh, ok({"status": "pending", "lut_id": "l"})])
    s.api("POST", f"{api}/submit", {**lut_request, "filaments": [product, product]}, [*fresh, ok({"status": "pending"})])
    s.api("POST", f"{api}/submit", {**request, "account_id": "other"}, [connected])
    s.api("POST", f"{api}/submit", request, [ok({"state": "pending"})])
    for step in ({"fault": "connect"}, {"fault": "timeout"}, ok({"detail": "Too many submissions"}, 429),
                 ok({"detail": "The archive is too large."}, 413), ok("broken"), ok("[]"), ok("{}")):
        s.api("POST", f"{api}/submit", request, [*fresh, step])
    s.api("POST", f"{api}/submit", request, [*fresh, ok(receipt), ok({"detail": "Photos required"}, 422)])
    s.api("POST", f"{api}/submit", request, [*fresh, ok("{}", 401)])
    s.api("POST", f"{api}/submit", request)

    def saved_row(kind: str, body: dict[str, Any], status: str) -> list[Any]:
        """The account's history when the server already has this revision."""
        captured: dict[str, Any] = {}
        package_function = remote.contribution_package

        def capture(*args: Any) -> Any:
            captured["value"] = package_function(*args)
            return captured["value"]
        remote.contribution_package = capture
        Remote.script, Remote.sent = [*fresh, ok({"detail": "stop"}, 400)], []
        client.post(f"{api}/submit", json=body, headers=HEADERS)
        Remote.script = []
        remote.contribution_package = package_function
        _, resource, revision = captured["value"]
        saved = {"revision_id": revision, "status": status, "submission_id": "sub-2",
                 ("material_id" if kind == "materials" else "lut_id"): resource}
        return [ok([saved] if kind == "materials" else []), ok({"items": [saved] if kind == "luts" else []})]

    s = scenario("submit-again", login=True)
    for status in ("draft", "withdrawn", "pending", "needs_changes", "rejected", "unpublished", "published"):
        for kind, body in (("materials", request), ("luts", lut_request)):
            server = [connected, connected, *saved_row(kind, body, status)]
            if status in ("draft", "withdrawn"):
                server.append(ok({"status": "pending"}))
            s.api("POST", f"{api}/submit", body, server)
    s.api("POST", f"{api}/submit", {**request, "updates_resource_id": "mat_mine"},
          [connected, *[ok([]), ok({"items": []})]])
    mine = [ok([{"material_id": "mat_mine", "revision_id": "rev_old", "submission_id": "s"}]), ok({"items": []})]
    s.api("POST", f"{api}/submit", {**request, "updates_resource_id": "mat_mine", "print_images": []},
          [connected, *mine, connected, connected, *mine, connected, connected, *mine, ok(receipt), ok({"status": "pending"})])
    revision_request = {**request, "key": f"revision:{resource_id}:{revision_id}", "revision": reference, "print_images": [],
                        "fingerprint": hashlib.sha256(package).hexdigest()}
    archive_reply = {"base64": b64(package)}
    s.api("POST", f"{api}/submit", {**revision_request, "key": "other"}, [*owned, archive_reply])
    s.api("POST", f"{api}/submit", {**revision_request, "updates_resource_id": resource_id}, [*owned, archive_reply])
    s.api("POST", f"{api}/submit", revision_request,
          [*owned, archive_reply, connected, connected, *history, ok(receipt), ok({"status": "pending"})])
    adapted_row = {**row, "display": {"attribution": {"relationship": "adapted", "original_author": "A", "rights_basis": "B",
                                                        "source": {"kind": "materials", "resource_id": "mat_s",
                                                                   "revision_id": "rev_s", "content_hash": content_hash}}}}
    adapted_history = [connected, connected, ok([adapted_row]), ok({"items": []})]
    s.api("POST", f"{api}/prepare-revision", {**reference, "account_id": "maker"}, [*adapted_history, archive_reply])
    s.api("POST", f"{api}/submit", revision_request, [*adapted_history, archive_reply])
    s.api("POST", f"{api}/submit", {**revision_request, "attribution": {**adapted, "source_url": ""}},
          [*adapted_history, archive_reply, connected, connected, ok([adapted_row]), ok({"items": []}), ok(receipt),
           ok({"status": "pending"})])

    # A resource that was installed from the public catalog.
    installed = [{"material_id": "mat_public", "revision_id": "rev_public", "content_hash": content_hash,
                  "local_directory": "Brand/Red", "material_file_exists": True, "test_source": "catalog",
                  "display": {"license": "CC-BY-4.0", "author": "Public author"}}]
    public = {"installed": installed, "hashes": {"Brand/Red": content_hash}}
    s = scenario("submit-public", login=True, library_state=public)
    s.api("POST", f"{api}/prepare", {"kind": "materials", "key": "Brand/Red"})
    s.api("GET", f"{community}/local-references")
    s.api("POST", f"{api}/submit", {**request, "attribution": {**adapted, "source_url": ""}},
          [*fresh, ok(receipt), ok({"status": "pending"})])
    not_mine = [connected, connected, ok([]), ok({"items": []})]
    s.api("POST", f"{api}/submit", request, not_mine)
    my_public = [connected, connected, ok([{"material_id": "mat_public", "revision_id": "rev_public"}]), ok({"items": []})]
    s.api("POST", f"{api}/submit", {**request, "updates_resource_id": "mat_x"}, [*my_public, contributor])
    s.api("POST", f"{api}/submit", {**request, "print_images": []},
          [*my_public, contributor, *my_public, ok(receipt), ok({"status": "pending"})])

    # The automatic queue.
    automatic = {"account_id": "maker", "enabled": True, "consent": True}
    s = scenario("queue-automatic")
    s.api("GET", f"{api}/queue")
    s.api("PUT", f"{api}/automatic", automatic)
    s.api("PUT", f"{api}/automatic", {**automatic, "enabled": False})
    s.api("GET", f"{api}/queue", headers={})
    s.call("process_one")
    s.call("owns_calibration", "materials", "Brand/Red")
    s.call("capture", "materials", "Brand/Red", True, None)
    s.api("POST", f"{api}/connection", {}, [start, connected])
    s.api("PUT", f"{api}/automatic", {**automatic, "account_id": "other"}, [connected])
    s.api("PUT", f"{api}/automatic", automatic, [ok({**CONNECTED, "email_verified": False})])
    s.api("PUT", f"{api}/automatic", {**automatic, "consent": False}, [connected])
    s.api("PUT", f"{api}/automatic", {**automatic, "extra": 1})
    s.api("PUT", f"{api}/automatic", automatic, [connected])
    s.api("GET", f"{api}/queue")
    s.call("process_one")
    s.wait(1)
    first = s.call("capture", "materials", "Brand/Red", True, [png])["id"]
    s.call("capture", "materials", "Brand/Red", True, [png])
    s.call("owns_calibration", "materials", "Brand/Red")
    s.call("owns_calibration", "luts", "named")
    s.wait(1)
    second = s.call("capture", "luts", "named", True, full_lut)["id"]
    s.call("capture", "luts", "rybw4", False, [png])
    s.wait(1)
    s.call("capture", "materials", "Brand/红色", True, full_material[:2])
    s.call("capture", "materials", "Bare", True, [png, full_material[0]])
    s.call("capture", "materials", "Missing", True, None)
    s.call("capture", "luts", "broken", True, None)
    items = s.api("GET", f"{api}/queue")["items"]
    s.api("GET", f"{api}/queue/{second}/prepare")
    s.api("GET", f"{api}/queue/{'0' * 32}/prepare")
    third = next(item["id"] for item in items if item["resource_key"] == "Brand/红色")
    for body in ({"action": "retry"}, {"action": "retry", "account_id": "maker"}):
        s.api("POST", f"{api}/queue/{third}", body, [connected])
    s.api("POST", f"{api}/queue/{third}", {"action": "pause"})
    s.api("POST", f"{api}/queue/{third}", {"action": "delete"})
    s.api("POST", f"{api}/queue/{'0' * 32}", {"action": "cancel"})
    s.call("process_one", server=[ok({"state": "pending"})])
    s.call("process_one", server=[ok({**CONNECTED, "email_verified": False})])
    s.call("process_one", server=[ok("{}", 429)])
    upload = [connected, *fresh]
    s.call("process_one", server=[*upload, {"fault": "connect"}])
    s.api("GET", f"{api}/queue")
    s.call("process_one")
    s.api("POST", f"{api}/queue/{first}", {"action": "pause"})
    s.api("POST", f"{api}/queue/{first}", {"action": "retry", "account_id": "other"}, [connected])
    s.api("POST", f"{api}/queue/{first}", {"action": "retry", "account_id": "maker"}, [connected])
    s.call("process_one", server=[*upload, ok(receipt), ok({"status": "pending", "score": 1.0, "说明": "é"})])
    s.api("GET", f"{api}/queue")
    s.api("POST", f"{api}/queue/{first}", {"action": "cancel"})
    s.api("GET", f"{api}/queue/{first}/prepare")
    lut_job = [item for item in s.api("GET", f"{api}/queue")["items"] if item["id"] == second][0]
    queued_request = {**lut_request, "queue_id": second}
    s.api("POST", f"{api}/submit", {**queued_request, "account_id": "other"})
    s.api("POST", f"{api}/submit", {**queued_request, "kind": "materials"})
    s.api("POST", f"{api}/submit", queued_request, [ok({**CONNECTED, "subject": "other"})])
    s.api("POST", f"{api}/submit", queued_request, [ok({**CONNECTED, "email_verified": False})])
    s.api("POST", f"{api}/submit", {**queued_request, "print_images": []}, [connected])
    s.api("POST", f"{api}/submit", queued_request, [connected])
    s.api("GET", f"{api}/queue/{second}/prepare")
    s.wait(2)
    for step in (ok({"detail": "later"}, 429), ok({"detail": "down"}, 503), ok({"detail": "early"}, 425),
                 {"fault": "timeout"}):
        s.call("process_one", server=[*upload, step])
        s.api("GET", f"{api}/queue")
        s.wait(10_000)
    s.call("process_one", server=[*upload, ok({"detail": "bad"}, 422)])
    s.api("GET", f"{api}/queue")
    s.api("POST", f"{api}/queue/{second}", {"action": "retry", "account_id": "maker"}, [connected])
    s.call("process_one", server=[*upload, ok("[]")])
    s.api("GET", f"{api}/queue")
    s.api("POST", f"{api}/queue/{second}", {"action": "retry", "account_id": "maker"}, [connected])
    s.call("process_one", server=[*upload, ok("{}", 401)])
    s.api("GET", f"{api}/queue")
    s.api("POST", f"{api}/queue/{second}", {"action": "retry", "account_id": "maker"})
    s.api("POST", f"{api}/queue/{second}", {"action": "cancel"})
    s.api("PUT", f"{api}/automatic", {**automatic, "enabled": False})
    s.call("capture", "luts", "ambiguous", True, None)
    s.api("POST", f"{api}/connection", {}, [start, connected])
    s.api("PUT", f"{api}/automatic", automatic, [connected])
    s.api("DELETE", f"{api}/connection", None, [ok({"state": "disconnected"})])
    s.api("GET", f"{api}/queue")
    assert lut_job["state"] in ("queued", "needs_review")

    s = scenario("queue-other-account", login=True)
    s.api("PUT", f"{api}/automatic", automatic, [connected])
    s.call("capture", "materials", "Brand/Red", True, [png])
    s.api("GET", f"{api}/connection", None, [ok({**CONNECTED, "subject": "other"})])
    s.call("owns_calibration", "materials", "Brand/Red")
    s.call("process_one", server=[ok({**CONNECTED, "subject": "other"})])
    s.call("capture", "luts", "named", True, None)
    s.api("GET", f"{api}/queue")
    s.api("PUT", f"{api}/automatic", {**automatic, "account_id": "other"}, [ok({**CONNECTED, "subject": "other"})])
    s.api("GET", f"{api}/queue")

    s = scenario("queue-public", login=True, library_state=public)
    s.api("PUT", f"{api}/automatic", automatic, [connected])
    job = s.call("capture", "materials", "Brand/Red", True, full_material)["id"]
    s.call("owns_calibration", "materials", "Brand/Red")
    s.api("GET", f"{api}/queue/{job}/prepare")
    s.api("POST", f"{api}/submit", {**request, "queue_id": job})
    s.api("POST", f"{api}/submit", {**request, "queue_id": job, "attribution": {**adapted, "source_url": ""}}, [connected])
    s.call("process_one", server=[*upload, ok(receipt), ok({"status": "pending"})])
    s.api("GET", f"{api}/queue")
    return [{"name": item.name, "library": item.library, "steps": item.steps} for item in scenarios]


# --- Queue operations -----------------------------------------------------------------------------------

def gen_queue() -> list[dict[str, Any]]:
    """Direct calls of `ContributionQueue`, including several workspaces, limits and equal times."""
    server = "https://community.example/api/material-registry/v1"
    result = []

    def run(name: str, steps: list[tuple[Any, ...]]) -> None:
        path = ROOT / f"queue-{name}.sqlite3"
        Clock.now, Clock.ids = 1_800_000_000.0, 0
        jobs: list[str] = []
        recorded = []
        for step in steps:
            if step[0] == "time":
                Clock.now = step[1]
                recorded.append({"op": "time", "args": [step[1]], "value": None})
                continue
            workspace, op, *args = step
            queue = ContributionQueue(path, workspace)
            # "$0" is the first job that was added.
            values = [jobs[int(value[1:])] if isinstance(value, str) and value.startswith("$") else value for value in args]

            def execute() -> Any:
                if op == "add":
                    account, changes, display, origin, ready, reason, images = values
                    job = queue.add(server, account, material(**changes), display, origin, ready=ready, reason=reason,
                                    print_images=images)
                    if job:
                        jobs.append(job)
                    return job
                if op == "snapshot":
                    row, prepared, origin = queue.snapshot(server, values[0])
                    return {"digest": row["digest"], "bytes": len(row["snapshot"]), "row": {
                        key: value for key, value in row.items() if key not in ("snapshot",)},
                        "prepared": describe(prepared), "origin": origin}
                if op == "owns":
                    return queue.owns_snapshot(server, values[0], material(**values[1]))
                if op == "review":
                    return queue.review(server, values[0], values[1], values[2], print_images=values[3])
                if op == "finish":
                    return queue.finish(values[0], **values[1])
                if op == "consent":
                    with queue.transaction() as db:
                        db.execute("UPDATE contribution_grants SET consent_version=?", (values[0],))
                    return None
                return getattr(queue, {"images": "print_images"}.get(op, op))(server, *values)
            recorded.append({"workspace": workspace, "op": op, "args": values, **outcome(execute)})
        result.append({"name": name, "server": server, "steps": recorded})

    shown = {"material_name": "Red", "attribution": {"relationship": "original"}}

    def add(account: str = "maker", changes: dict[str, Any] | None = None, display: Any = shown, origin: Any = None,
            ready: bool = True, reason: str = "", images: Any = None, workspace: str = "one") -> tuple[Any, ...]:
        return (workspace, "add", account, changes or {}, display, origin, ready, reason, images)

    run("states", [
        ("one", "grant"), ("one", "items"), add(), ("one", "configure", "maker", True), ("one", "grant"),
        add(), add(), ("one", "items"), ("one", "snapshot", "$0"), ("one", "images", "$0"),
        ("one", "owns", "maker", {}), ("one", "owns", "maker", {"fingerprint": "f" * 64}), ("one", "owns", "other", {}),
        ("two", "owns", "maker", {}), ("two", "snapshot", "$0"), ("two", "items"), ("two", "grant"),
        ("one", "review", "$0", "other", shown, None), ("one", "pause"), ("one", "items"), ("one", "claim", "maker"),
        ("one", "configure", "maker", True), ("one", "claim", "maker"), ("one", "action", "$0", "retry"),
        ("one", "configure", "maker", True), ("one", "items"), ("one", "claim", "maker"), ("one", "action", "$0", "cancel"),
        ("one", "review", "$0", "maker", shown, None), ("one", "finish", "$0", {"reason": "upload", "retryable": True}),
        ("one", "items"), ("one", "claim", "maker"), ("time", 1_800_000_060.0), ("one", "claim", "maker"),
        ("one", "pause"), ("one", "finish", "$0", {"reason": "r" * 600, "retryable": True}), ("one", "items"),
        ("one", "configure", "maker", True), ("one", "action", "$0", "retry"), ("one", "claim", "maker"),
        ("one", "claim", "maker"), ("one", "finish", "$0", {"reason": "snapshot"}), ("one", "items"),
        ("one", "review", "$0", "maker", {"name": "New", "attribution": {"relationship": "adapted"}}, ["photo"]),
        ("one", "images", "$0"), ("one", "owns", "maker", {}), ("one", "snapshot", "$0"), ("one", "items"),
        ("one", "claim", "maker"), ("two", "finish", "$0", {"receipt": {"status": "x"}}),
        ("one", "finish", "$0", {"receipt": {"status": "pending", "名": 1.5}}), ("one", "items"),
        ("one", "images", "$0"), ("one", "action", "$0", "retry"), ("one", "claim", "maker"), add(),
        add(changes={"fingerprint": "c" * 64}, ready=False, reason="details", images=[{"role": "a", "data": "b", "x": 1}, 5, "p", {"role": 1}]),
        ("one", "images", "$1"), ("one", "action", "$1", "retry"), ("one", "action", "$1", "pause"),
        ("one", "action", "$1", "cancel"), ("one", "action", "$1", "cancel"), ("one", "items"),
        ("one", "configure", "other", True), ("one", "grant"), ("one", "configure", "other", False), ("one", "grant"),
        add(account="other", changes={"fingerprint": "d" * 64}),
    ])
    run("consent", [
        ("one", "configure", "maker", True), add(), ("one", "consent", "public-calibration-v1"), ("one", "grant"),
        add(changes={"fingerprint": "c" * 64}), ("one", "claim", "maker"), ("one", "items"),
        ("one", "configure", "maker", True), ("one", "grant"), ("one", "items"), ("one", "action", "$0", "retry"),
        ("one", "consent", "older"), ("one", "configure", "maker", True), ("one", "items"),
    ])
    # Equal times, so the order comes from the index that SQLite uses.
    ties: list[tuple[Any, ...]] = [("one", "configure", "b", True), add(account="b", changes={"key": "z"})]
    ties += [add(account="b", changes={"key": key, "fingerprint": mark * 64})
             for key, mark in (("a", "2"), ("a", "1"), ("\U0001f600", "1"), ("＀", "1"), ("B", "1"))]
    ties += [("one", "claim", "b"), ("one", "configure", "a", True), add(account="a", changes={"key": "q"}), ("one", "items"),
             ("one", "action", "$2", "cancel"), ("one", "action", "$6", "cancel"), ("time", 1_799_999_999.0),
             add(account="a", changes={"key": "early"}), ("one", "items"), ("one", "claim", "a")]
    run("ties", ties)
    limit: list[tuple[Any, ...]] = [("one", "configure", "maker", True), ("two", "configure", "maker", True)]
    limit += [add(changes={"key": f"k{index}"}, workspace="one" if index % 2 else "two") for index in range(100)]
    limit += [add(changes={"key": "full"}), ("one", "action", "$1", "cancel"), add(changes={"key": "full"}),
              add(changes={"key": "again"}, workspace="two")]
    run("limit", limit)
    many: list[tuple[Any, ...]] = [("one", "configure", "maker", True)]
    for index in range(203):
        many += [("time", 1_800_000_000.0 + index), add(changes={"key": f"k{index}"})]
        if index != 100:
            many.append(("one", "action", f"${index}", "cancel"))
    many.append(("one", "items"))
    run("many", many)
    return result


def shorten(value: Any, tokens: dict[str, str]) -> Any:
    """Replace sample images and long repeated characters, which would make the file very large."""
    if isinstance(value, dict):
        return {key: shorten(entry, tokens) for key, entry in value.items()}
    if isinstance(value, list):
        return [shorten(entry, tokens) for entry in value]
    if isinstance(value, str):
        if value in tokens:
            return tokens[value]
        if len(value) > 1000 and len(set(value)) == 1:
            return f"@repeat:{value[0]}:{len(value)}@"
    return value


def main() -> None:
    prepare = make_library()
    install_activity_doubles()
    photos = gen_photos()
    save_json(OUT / "functions.json", {
        "clock": Clock.now, "attribution": gen_attribution(), "server_urls": gen_server_urls(),
        "packages": gen_packages(), "prepare": prepare, "activity": gen_activity(),
    })
    # The large archive compresses well, so it stays small here.
    save_json(OUT / "revisions.json", gen_revisions())
    save_json(OUT / "queue.json", gen_queue())
    tokens = {info["data"]: f"@photo:{name}@" for name, info in photos.items()}
    save_json(OUT / "photos.json", {
        name: {**info, "data": shorten(info["data"], {})} for name, info in photos.items()})
    save_json(OUT / "scenarios.json", shorten(gen_scenarios(photos), tokens))
    write_manifest(OUT, source="Made by this script with the original Lumina Studio code @ ec3df716",
                   license="AGPL-3.0-only")


main()
