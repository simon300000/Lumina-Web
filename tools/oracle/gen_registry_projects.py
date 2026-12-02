# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for editable `.lum` projects: core/projects/{container,schema,migrations,dependencies}.py
and api/project_workflows.py.

Every input is made here (no user data). Run with
``tools/oracle/run.sh python tools/oracle/gen_registry_projects.py``.

Output: tests/fixtures/registry_projects/
- container.json + lum/*.lum: read_project() of valid and broken packages (paths, `..`, duplicates, symlinks,
  ZIP bombs, hashes, schema, thumbnails, limits), with the error type and text, or the canonical manifest,
  project and documents and the members that build_project_bytes() writes again.
- build.json: build_project_bytes()/validate() of snapshots described in JSON.
- canonical.json: canonical_json_bytes() of JSON texts.
- migrations.json: migrate_legacy_recipe() (identities and times are random upstream, so they are left out).
- dependencies.json + lut/*: validate_npz_budget(), pack_lut_source() and unpack_lut_source() (object dtype,
  huge arrays, bad paths, legacy direct NPZ, classic NPY recipes, native model and database rebinding).
- workflows.json + workflow/*: pack_workflow_session() and unpack_workflow_session().
Machine paths never enter the files: paths are written relative to the directory they were made in.
"""
from __future__ import annotations

import base64
import copy
import hashlib
import io
import json
import shutil
import struct
import zipfile
import zlib
from pathlib import Path
from typing import Any

from oracle_common import DATA, FIXTURES, deterministic, save_json, write_manifest

deterministic()

import msgpack
import numpy as np

from config import LUTMetadata, PaletteEntry
from core.projects import container as container_module
from core.projects.container import ProjectLimits, build_project_bytes, canonical_json_bytes, read_project
from core.projects.dependencies import pack_lut_source, unpack_lut_source, validate_npz_budget
from core.projects.migrations import migrate_legacy_recipe
from core.projects.schema import AssetBlob, ProjectSnapshot, WorkflowDocument
from core.pipeline.processing_ops.lut_loader import load_lut
from api.project_workflows import pack_workflow_session, unpack_workflow_session
from utils.lut_manager import LUTManager

OUT = FIXTURES / "registry_projects"
WORK = DATA / "registry_projects"
if OUT.exists():
    # web_saved/ is made by the Web (registry_projects_web_saved_gen.test.ts) and gen_registry_projects_web.py.
    for child in OUT.iterdir():
        if child.name != "web_saved":
            shutil.rmtree(child) if child.is_dir() else child.unlink()
if WORK.exists():
    shutil.rmtree(WORK)
(OUT / "lum").mkdir(parents=True)
(OUT / "lut").mkdir()
(OUT / "workflow").mkdir()
WORK.mkdir(parents=True)


def b64(data: bytes) -> str:
    return base64.b64encode(data).decode("ascii")


def error_of(exc: BaseException) -> dict[str, Any]:
    cause = exc.__cause__
    return {
        "error": type(exc).__name__,
        "message": str(exc).replace(str(WORK.resolve()), "<work>"),
        "cause": None if cause is None else type(cause).__name__,
    }


def png(width: int, height: int) -> bytes:
    """A real PNG (grey pixels), built by hand so the bytes do not depend on a library version."""
    def chunk(kind: bytes, payload: bytes) -> bytes:
        return struct.pack(">I", len(payload)) + kind + payload + struct.pack(">I", zlib.crc32(kind + payload))
    raw = b"".join(b"\x00" + bytes([128]) * width for _ in range(height))
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 0, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(raw, 9)) + chunk(b"IEND", b""))


def fake_png_header(width: int, height: int) -> bytes:
    return b"\x89PNG\r\n\x1a\n" + struct.pack(">I", 13) + b"IHDR" + struct.pack(">II", width, height) + b"\x08\x02\x00\x00\x00"


# ---------------------------------------------------------------- container

THUMB = png(4, 3)
PAYLOAD = {
    "legacyRecipe": {"size_mm": 60.0, "ratio": 0.1, "count": 3, "big": 12345678901234567890, "name": "测试 ✓"},
    "spatialEdits": None,
    "list": [1, 2.5, True, False, None, "x", {"b": 1, "a": [1.0, -0.0]}],
    "1": "integer-like key", "z": {"10": 1, "9": 2},
}


def base_snapshot() -> ProjectSnapshot:
    documents = (
        WorkflowDocument(
            document_id="converter.main", kind="converter", schema_version=2, payload=copy.deepcopy(PAYLOAD),
            input_revision_ids=("rev-0",), resource_refs=("image", "lut"), required_capabilities=("converter.v1",),
        ),
        WorkflowDocument(document_id="notes", kind="notes", schema_version=1, payload={}),
    )
    assets = {
        "image": AssetBlob(asset_id="image", data=b"image bytes", media_type="image/png", filename="photo.png"),
        "lut": AssetBlob(asset_id="lut", data=b"lut bytes", media_type="application/zip", filename="source.lut.zip",
                         role="resource"),
        "copy": AssetBlob(asset_id="copy", data=b"image bytes", media_type="image/png"),
    }
    return ProjectSnapshot(
        project_id="11111111-2222-3333-4444-555555555555", revision_id="r1", name="Demo 工程",
        workflow_kinds=("converter", "notes"), entry_document_id="converter.main", documents=documents,
        assets=assets, thumbnail=AssetBlob(asset_id="thumbnail", data=THUMB, media_type="image/png", role="resource"),
        created_at="2026-12-01T08:30:00.123Z", modified_at="2026-12-02T09:00:00.000Z",
        source_project_id="src-project", source_revision_id="src-rev", required_capabilities=("converter.v1",),
        degraded_fields=("converter.model_surface",), warnings=("a warning",),
    )


def members_of(snapshot: ProjectSnapshot) -> dict[str, Any]:
    """What build_project_bytes() writes, as JSON text or SHA-256 per member, in order."""
    with zipfile.ZipFile(io.BytesIO(build_project_bytes(snapshot))) as archive:
        out = []
        for info in archive.infolist():
            data = archive.read(info)
            entry: dict[str, Any] = {"name": info.filename, "compress_type": info.compress_type}
            if info.filename.endswith(".json"):
                entry["text"] = data.decode("utf-8")
            else:
                entry["sha256"] = hashlib.sha256(data).hexdigest()
                entry["size"] = len(data)
            out.append(entry)
    return {"members": out}


def summary(snapshot: ProjectSnapshot) -> dict[str, Any]:
    return {
        "manifest": canonical_json_bytes(snapshot.manifest_dict()).decode("utf-8"),
        "project": canonical_json_bytes(snapshot.project_dict()).decode("utf-8"),
        "documents": [canonical_json_bytes(document.to_dict()).decode("utf-8") for document in snapshot.documents],
        "assets": [
            {"asset_id": asset.asset_id, "sha256": asset.sha256, "media_type": asset.media_type,
             "filename": asset.filename, "role": asset.role}
            for asset in snapshot.assets.values()
        ],
        "thumbnail": None if snapshot.thumbnail is None else snapshot.thumbnail.sha256,
        "rebuilt": members_of(snapshot),
    }


def json_bytes(value: Any) -> bytes:
    return json.dumps(value, ensure_ascii=False, allow_nan=True).encode("utf-8")


def parts_of(snapshot: ProjectSnapshot) -> list[tuple[Any, bytes]]:
    with zipfile.ZipFile(io.BytesIO(build_project_bytes(snapshot))) as archive:
        return [(info.filename, archive.read(info)) for info in archive.infolist()]


def make_zip(parts: list[tuple[Any, bytes]], compression: int = zipfile.ZIP_DEFLATED) -> bytes:
    stream = io.BytesIO()
    with zipfile.ZipFile(stream, "w", compression=compression) as archive:
        for name, data in parts:
            if isinstance(name, zipfile.ZipInfo):
                archive.writestr(name, data)
            else:
                info = zipfile.ZipInfo(name, date_time=(2026, 12, 2, 0, 0, 0))
                info.compress_type = compression
                info.external_attr = 0o600 << 16
                archive.writestr(info, data)
    return stream.getvalue()


def edit_json(member: str, change) -> list[tuple[Any, bytes]]:
    parts = []
    for name, data in parts_of(base_snapshot()):
        if name == member:
            value = json.loads(data)
            result = change(value)
            data = result if isinstance(result, bytes) else json_bytes(value if result is None else result)
        parts.append((name, data))
    return parts


def manifest_edit(change) -> list[tuple[Any, bytes]]:
    return edit_json("manifest.json", change)


def set_key(key, value):
    def change(obj):
        obj[key] = value
    return change


def del_key(key):
    def change(obj):
        del obj[key]
    return change


def resource_edit(index: int, key: str, value: Any, *, delete: bool = False):
    def change(manifest):
        if delete:
            del manifest["resources"][index][key]
        else:
            manifest["resources"][index][key] = value
    return change


def doc_descriptor_edit(index: int, key: str, value: Any, *, delete: bool = False):
    def change(manifest):
        if delete:
            del manifest["documents"][index][key]
        else:
            manifest["documents"][index][key] = value
    return change


def thumb_edit(key: str, value: Any):
    def change(manifest):
        manifest["thumbnail"][key] = value
    return change


def replace_member(parts, member, data):
    return [(name, data if name == member else old) for name, old in parts]


def drop_member(parts, member):
    return [(name, data) for name, data in parts if name != member]


DOC = "documents/converter.main.json"
LUT_PATH = "resources/" + hashlib.sha256(b"lut bytes").hexdigest()
IMAGE_PATH = "assets/" + hashlib.sha256(b"image bytes").hexdigest()
base_parts = parts_of(base_snapshot())


def symlink_info(name: str) -> zipfile.ZipInfo:
    info = zipfile.ZipInfo(name, date_time=(2026, 12, 2, 0, 0, 0))
    info.create_system = 3
    info.external_attr = (0o120777 << 16)
    return info


def dir_info(name: str) -> zipfile.ZipInfo:
    info = zipfile.ZipInfo(name, date_time=(2026, 12, 2, 0, 0, 0))
    info.external_attr = (0o40755 << 16) | 0x10
    return info


def lying_size(data: bytes, member: str, declared: int) -> bytes:
    """Patch the uncompressed size of one member in its local header and the central directory."""
    out = bytearray(data)
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        info = archive.getinfo(member)
        struct.pack_into("<I", out, info.header_offset + 22, declared)
    name = member.encode()
    position = 0
    while True:
        position = out.find(b"PK\x01\x02", position)
        if position < 0:
            break
        length = struct.unpack_from("<H", out, position + 28)[0]
        if bytes(out[position + 46:position + 46 + length]) == name:
            struct.pack_into("<I", out, position + 24, declared)
        position += 4
    return bytes(out)


def deep(depth: int) -> Any:
    value: Any = 1
    for _ in range(depth):
        value = [value]
    return value


def doc_payload(value: Any):
    def change(document):
        document["payload"] = value
    return change


BOMB = b"\x00" * (1 << 20)
container_cases: list[tuple[str, bytes, dict | None]] = [
    ("valid_full", build_project_bytes(base_snapshot()), None),
    ("valid_minimal", build_project_bytes(ProjectSnapshot(
        project_id="p", revision_id="r", name="x", workflow_kinds=("converter",), entry_document_id="d",
        documents=(WorkflowDocument(document_id="d", kind="converter", schema_version=1, payload={}),),
        created_at="t0", modified_at="t1")), None),
    ("valid_stored", make_zip(base_parts, zipfile.ZIP_STORED), None),
    ("valid_extra_member", make_zip(base_parts + [("unused/extra.bin", b"ignored")]), None),
    ("not_zip", b"not a project", None),
    ("truncated", b"PK\x03\x04truncated", None),
    ("empty_zip", make_zip([]), None),
    ("dotdot", make_zip(base_parts + [("../outside", b"x")]), None),
    ("dotdot_inner", make_zip(base_parts + [("assets/../x", b"x")]), None),
    ("absolute", make_zip(base_parts + [("/abs", b"x")]), None),
    ("backslash", make_zip(base_parts + [("a\\b", b"x")]), None),
    ("drive", make_zip(base_parts + [("C:x", b"x")]), None),
    ("dot_segment", make_zip(base_parts + [("./manifest2.json", b"x")]), None),
    ("double_slash", make_zip(base_parts + [("a//b", b"x")]), None),
    ("directory", make_zip(base_parts + [(dir_info("folder/"), b"")]), None),
    ("symlink", make_zip(base_parts + [(symlink_info("link"), b"manifest.json")]), None),
    ("duplicate_exact", make_zip(base_parts + [("manifest.json", b"{}")]), None),
    ("duplicate_case", make_zip(base_parts + [("Manifest.JSON", b"{}")]), None),
    ("duplicate_nfc", make_zip(base_parts + [("café", b"1"), ("café", b"2")]), None),
    ("duplicate_casefold_sharp_s", make_zip(base_parts + [("straße", b"1"), ("STRASSE", b"2")]), None),
    ("too_many_entries", build_project_bytes(base_snapshot()), {"max_entries": 3}),
    ("archive_too_large", build_project_bytes(base_snapshot()), {"max_archive_bytes": 100}),
    ("member_too_large", build_project_bytes(base_snapshot()), {"max_member_bytes": 100}),
    ("total_too_large", build_project_bytes(base_snapshot()), {"max_total_uncompressed_bytes": 1000}),
    ("json_too_large", build_project_bytes(base_snapshot()), {"max_json_bytes": 200}),
    ("zip_bomb_member", make_zip(base_parts + [("bomb.bin", BOMB)]), {"max_member_bytes": 65536}),
    ("zip_bomb_total", make_zip(base_parts + [(f"bomb{i}.bin", BOMB) for i in range(3)]),
     {"max_total_uncompressed_bytes": 2 * (1 << 20)}),
    ("zip_bomb_lying_size", lying_size(make_zip(base_parts), DOC, 10), None),
    ("thumbnail_pixels_limit", build_project_bytes(base_snapshot()), {"max_thumbnail_pixels": 11}),
    ("missing_manifest", make_zip(drop_member(base_parts, "manifest.json")), None),
    ("missing_project", make_zip(drop_member(base_parts, "project.json")), None),
    ("manifest_not_utf8", make_zip(replace_member(base_parts, "manifest.json", b"\xff\xfe{}")), None),
    ("manifest_bad_json", make_zip(replace_member(base_parts, "manifest.json", b"{\"format\": ")), None),
    ("manifest_list", make_zip(replace_member(base_parts, "manifest.json", b"[]")), None),
    ("manifest_bom", make_zip(replace_member(base_parts, "manifest.json", b"\xef\xbb\xbf{}")), None),
    ("format_wrong", make_zip(manifest_edit(set_key("format", "lumina-recipe"))), None),
    ("container_version_2", make_zip(manifest_edit(set_key("containerVersion", 2))), None),
    ("container_version_float", make_zip(manifest_edit(set_key("containerVersion", 1.0))), None),
    ("container_version_true", make_zip(manifest_edit(set_key("containerVersion", True))), None),
    ("schema_version_string", make_zip(manifest_edit(set_key("schemaVersion", "1"))), None),
    ("identity_disagree", make_zip(manifest_edit(set_key("revisionId", "other"))), None),
    ("documents_missing", make_zip(manifest_edit(del_key("documents"))), None),
    ("documents_empty", make_zip(manifest_edit(set_key("documents", []))), None),
    ("documents_object", make_zip(manifest_edit(set_key("documents", {"a": 1}))), None),
    ("document_descriptor_string", make_zip(manifest_edit(set_key("documents", ["x"]))), None),
    ("document_descriptor_no_path", make_zip(manifest_edit(doc_descriptor_edit(0, "path", None, delete=True))), None),
    ("document_schema_bool", make_zip(manifest_edit(doc_descriptor_edit(0, "schemaVersion", True))), None),
    ("document_schema_zero", make_zip(manifest_edit(doc_descriptor_edit(0, "schemaVersion", 0))), None),
    ("document_schema_float", make_zip(manifest_edit(doc_descriptor_edit(0, "schemaVersion", 2.0))), None),
    ("document_duplicate", make_zip(manifest_edit(lambda m: m["documents"].append(m["documents"][0]))), None),
    ("document_path_traversal", make_zip(manifest_edit(doc_descriptor_edit(0, "path", "documents/../manifest.json"))), None),
    ("document_path_other", make_zip(manifest_edit(doc_descriptor_edit(0, "path", "documents/notes.json"))), None),
    ("document_member_missing", make_zip(drop_member(base_parts, DOC)), None),
    ("document_kind_mismatch", make_zip(edit_json(DOC, set_key("kind", "other"))), None),
    ("document_id_mismatch", make_zip(edit_json(DOC, set_key("documentId", "other"))), None),
    ("document_schema_payload_float", make_zip(edit_json(DOC, set_key("schemaVersion", 2.0))), None),
    ("document_schema_payload_true", make_zip(manifest_edit(doc_descriptor_edit(1, "schemaVersion", 1))
                                                + []), None),
    ("document_no_payload", make_zip(edit_json(DOC, del_key("payload"))), None),
    ("document_payload_list", make_zip(edit_json(DOC, doc_payload([1]))), None),
    ("document_payload_runtime_key", make_zip(edit_json(DOC, doc_payload({"a": {"sessionId": "x"}}))), None),
    ("document_payload_runtime_key_command", make_zip(edit_json(DOC, doc_payload({"command": 1}))), None),
    ("document_payload_nan", make_zip(edit_json(DOC, doc_payload({"a": float("nan")}))), None),
    ("document_payload_infinity", make_zip(edit_json(DOC, doc_payload({"a": [float("inf")]}))), None),
    ("document_payload_depth_32", make_zip(edit_json(DOC, doc_payload({"a": deep(31)}))), None),
    ("document_payload_depth_33", make_zip(edit_json(DOC, doc_payload({"a": deep(32)}))), None),
    ("document_input_revisions_string", make_zip(edit_json(DOC, set_key("inputRevisionIds", "rev"))), None),
    ("document_input_revision_invalid", make_zip(edit_json(DOC, set_key("inputRevisionIds", ["bad id"]))), None),
    ("document_resource_refs_object", make_zip(edit_json(DOC, set_key("resourceRefs", {}))), None),
    ("document_resource_ref_missing", make_zip(edit_json(DOC, set_key("resourceRefs", ["image", "nothing"]))), None),
    ("document_capabilities_number", make_zip(edit_json(DOC, set_key("requiredCapabilities", 5))), None),
    ("document_capability_empty", make_zip(edit_json(DOC, set_key("requiredCapabilities", [""]))), None),
    ("resources_missing", make_zip(manifest_edit(del_key("resources"))), None),
    ("resources_object", make_zip(manifest_edit(set_key("resources", {}))), None),
    ("resource_descriptor_list", make_zip(manifest_edit(lambda m: m["resources"].__setitem__(0, []))), None),
    ("resource_no_role", make_zip(manifest_edit(resource_edit(0, "role", None, delete=True))), None),
    ("resource_role_number", make_zip(manifest_edit(resource_edit(0, "role", 1))), None),
    ("resource_role_unknown", make_zip(manifest_edit(resource_edit(0, "role", "script"))), None),
    ("resource_id_empty", make_zip(manifest_edit(resource_edit(0, "assetId", ""))), None),
    ("resource_id_duplicate", make_zip(manifest_edit(resource_edit(1, "assetId", "image"))), None),
    ("resource_id_invalid", make_zip(manifest_edit(resource_edit(0, "assetId", "bad id"))), None),
    ("resource_sha_short", make_zip(manifest_edit(resource_edit(0, "sha256", "abc"))), None),
    ("resource_sha_not_hex", make_zip(manifest_edit(resource_edit(0, "sha256", "g" * 64))), None),
    ("resource_sha_upper", make_zip(manifest_edit(resource_edit(0, "sha256", IMAGE_PATH[7:].upper()))), None),
    ("resource_sha_wrong", make_zip(manifest_edit(lambda m: m["resources"][0].update(
        {"sha256": "0" * 64, "path": "assets/" + "0" * 64})) + [("assets/" + "0" * 64, b"image bytes")]), None),
    ("resource_path_other", make_zip(manifest_edit(resource_edit(0, "path", "resources/" + IMAGE_PATH[7:]))), None),
    ("resource_path_traversal", make_zip(manifest_edit(resource_edit(0, "path", "../" + IMAGE_PATH))), None),
    ("resource_size_bool", make_zip(manifest_edit(resource_edit(0, "byteSize", True))), None),
    ("resource_size_negative", make_zip(manifest_edit(resource_edit(0, "byteSize", -1))), None),
    ("resource_size_wrong", make_zip(manifest_edit(resource_edit(0, "byteSize", 5))), None),
    ("resource_size_float", make_zip(manifest_edit(resource_edit(0, "byteSize", 11.0))), None),
    ("resource_media_empty", make_zip(manifest_edit(resource_edit(0, "mediaType", ""))), None),
    ("resource_media_no_slash", make_zip(manifest_edit(resource_edit(0, "mediaType", "png"))), None),
    ("resource_filename_slash", make_zip(manifest_edit(resource_edit(0, "filename", "a/b.png"))), None),
    ("resource_filename_backslash", make_zip(manifest_edit(resource_edit(0, "filename", "a\\b.png"))), None),
    ("resource_filename_empty", make_zip(manifest_edit(resource_edit(0, "filename", ""))), None),
    ("resource_filename_null", make_zip(manifest_edit(resource_edit(0, "filename", None))), None),
    ("resource_member_missing", make_zip(drop_member(base_parts, LUT_PATH)), None),
    ("resource_checksum_mismatch", make_zip(replace_member(base_parts, LUT_PATH, b"lut bytez")), None),
    ("resource_svg_script", None, None),  # filled below
    ("resource_svg_safe", None, None),
    ("thumbnail_null", make_zip(manifest_edit(set_key("thumbnail", None))), None),
    ("thumbnail_list", make_zip(manifest_edit(set_key("thumbnail", []))), None),
    ("thumbnail_sha_missing", make_zip(manifest_edit(thumb_edit("sha256", None))), None),
    ("thumbnail_path_other", make_zip(manifest_edit(thumb_edit("path", "preview/other.png"))), None),
    ("thumbnail_size_string", make_zip(manifest_edit(thumb_edit("byteSize", "1"))), None),
    ("thumbnail_media_empty", make_zip(manifest_edit(thumb_edit("mediaType", ""))), None),
    ("thumbnail_media_jpeg", make_zip(manifest_edit(thumb_edit("mediaType", "image/jpeg"))), None),
    ("thumbnail_media_upper", make_zip(manifest_edit(thumb_edit("mediaType", "IMAGE/PNG"))), None),
    ("thumbnail_size_wrong", make_zip(manifest_edit(thumb_edit("byteSize", 1))), None),
    ("thumbnail_member_missing", make_zip(drop_member(base_parts, "preview/thumbnail.png")), None),
    ("thumbnail_checksum", make_zip(replace_member(base_parts, "preview/thumbnail.png", THUMB[:-1] + b"\x00")), None),
    ("workflow_kinds_missing", make_zip(manifest_edit(del_key("workflowKinds"))), None),
    ("workflow_kinds_empty_item", make_zip(manifest_edit(set_key("workflowKinds", ["converter", ""]))), None),
    ("workflow_kinds_empty", make_zip(manifest_edit(set_key("workflowKinds", []))), None),
    ("capabilities_string", make_zip(manifest_edit(set_key("requiredCapabilities", "x"))), None),
    ("degraded_number_item", make_zip(manifest_edit(set_key("degradedFields", [1]))), None),
    ("warnings_missing_ok", make_zip(manifest_edit(del_key("warnings"))), None),
    ("project_document_index", make_zip(edit_json("project.json", set_key("documentIds", ["notes", "converter.main"]))), None),
    ("project_resource_index", make_zip(edit_json("project.json", set_key("resourceRefs", ["lut", "image", "copy"]))), None),
    ("name_missing", make_zip(manifest_edit(del_key("name"))), None),
    ("name_empty", make_zip(manifest_edit(set_key("name", ""))), None),
    ("name_500", make_zip(manifest_edit(set_key("name", "\U0001f600" * 500))), None),
    ("name_501", make_zip(manifest_edit(set_key("name", "n" * 501))), None),
    ("name_number", make_zip(manifest_edit(set_key("name", 5))), None),
    ("name_list", make_zip(manifest_edit(set_key("name", ["a"]))), None),
    ("entry_missing", make_zip(manifest_edit(del_key("entryDocumentId"))), None),
    ("entry_unknown", make_zip(manifest_edit(set_key("entryDocumentId", "notes2"))), None),
    ("created_missing", make_zip(manifest_edit(del_key("createdAt"))), None),
    ("created_number", make_zip(manifest_edit(set_key("createdAt", 12.5))), None),
    ("project_id_number", make_zip([
        (name, json_bytes({**json.loads(data), "projectId": 5}) if name in ("manifest.json", "project.json") else data)
        for name, data in base_parts]), None),
    ("source_project_invalid", make_zip(edit_json("project.json", set_key("sourceProjectId", "bad id"))), None),
    ("source_revision_null", make_zip(edit_json("project.json", set_key("sourceRevisionId", None))), None),
]


def svg_case(svg: bytes) -> bytes:
    snapshot = base_snapshot()
    parts = parts_of(snapshot)
    sha = hashlib.sha256(svg).hexdigest()

    def change(manifest):
        manifest["resources"][0].update({"sha256": sha, "path": "assets/" + sha, "byteSize": len(svg),
                                         "mediaType": "image/svg+xml", "filename": "drawing.svg"})
    edited = []
    for name, data in parts:
        if name == "manifest.json":
            value = json.loads(data)
            change(value)
            data = json_bytes(value)
        edited.append((name, data))
    return make_zip(edited + [("assets/" + sha, svg)])


container_cases = [
    (name, svg_case(b"<svg><SCRIPT>alert(1)</SCRIPT></svg>") if name == "resource_svg_script"
     else svg_case(b"<svg><rect width='1'/><a href='#x'/><text>see on = x</text></svg>") if name == "resource_svg_safe"
     else data, limits)
    for name, data, limits in container_cases
]
# The case above whose document descriptor 1 already is 1: make it `true` in the payload instead.
container_cases = [
    (name, make_zip(edit_json("documents/notes.json", set_key("schemaVersion", True)))
     if name == "document_schema_payload_true" else data, limits)
    for name, data, limits in container_cases
]

container_out = []
for name, data, limits in container_cases:
    (OUT / "lum" / f"{name}.lum").write_bytes(data)
    try:
        snapshot = read_project(data, limits=ProjectLimits(**limits) if limits else None)
        result: dict[str, Any] = {"ok": summary(snapshot)}
    except Exception as exc:  # noqa: BLE001 - the reference records every failure
        result = error_of(exc)
    container_out.append({"name": name, "file": f"lum/{name}.lum", "limits": limits, **result})
save_json(OUT / "container.json", container_out)
assert all((len(data) < 200_000) for _, data, _ in container_cases)

# ---------------------------------------------------------------- build / validate


def snapshot_from_spec(spec: dict[str, Any]) -> ProjectSnapshot:
    def asset(item):
        return AssetBlob(asset_id=item["asset_id"], data=base64.b64decode(item["data"]), media_type=item["media_type"],
                         filename=item.get("filename"), role=item.get("role", "asset"))
    documents = tuple(
        WorkflowDocument(document_id=d["document_id"], kind=d["kind"], schema_version=d["schema_version"],
                         payload=d["payload"], input_revision_ids=tuple(d.get("input_revision_ids", [])),
                         resource_refs=tuple(d.get("resource_refs", [])),
                         required_capabilities=tuple(d.get("required_capabilities", [])))
        for d in spec["documents"]
    )
    assets = {}
    for item in spec.get("assets", []):
        assets[item.get("key", item["asset_id"])] = asset(item)
    return ProjectSnapshot(
        project_id=spec.get("project_id", "p1"), revision_id=spec.get("revision_id", "r1"), name=spec.get("name", "N"),
        workflow_kinds=tuple(spec.get("workflow_kinds", ["converter"])),
        entry_document_id=spec.get("entry_document_id", spec["documents"][0]["document_id"] if spec["documents"] else ""),
        documents=documents, assets=assets,
        thumbnail=asset(spec["thumbnail"]) if spec.get("thumbnail") else None,
        created_at="c", modified_at="m", source_project_id=spec.get("source_project_id"),
        source_revision_id=spec.get("source_revision_id"),
        required_capabilities=tuple(spec.get("required_capabilities", [])),
        degraded_fields=tuple(spec.get("degraded_fields", [])), warnings=tuple(spec.get("warnings", [])),
    )


DOC_SPEC = {"document_id": "d", "kind": "converter", "schema_version": 1, "payload": {"k": 1.5, "b": [2.0, "é"]}}


def thumb_spec(data: bytes, role: str = "resource") -> dict[str, Any]:
    return {"asset_id": "thumbnail", "data": b64(data), "media_type": "image/png", "role": role}


build_specs: list[tuple[str, dict[str, Any]]] = [
    ("ok_shared_content", {"documents": [{**DOC_SPEC, "resource_refs": ["a", "b"]}], "assets": [
        {"asset_id": "a", "data": b64(b"same"), "media_type": "text/plain", "filename": "a.txt"},
        {"asset_id": "b", "data": b64(b"same"), "media_type": "text/plain"},
        {"asset_id": "c", "data": b64(b"same"), "media_type": "text/plain", "role": "resource"}],
        "thumbnail": thumb_spec(png(1, 1))}),
    ("ok_unicode_sorting", {"documents": [{**DOC_SPEC, "payload": {"é": 1, "z": 2, "B": 3, "\U0001f600": 4, "￿": 5}}],
                            "name": "名字"}),
    ("no_documents", {"documents": []}),
    ("duplicate_documents", {"documents": [DOC_SPEC, DOC_SPEC]}),
    ("entry_missing", {"documents": [DOC_SPEC], "entry_document_id": "x"}),
    ("asset_key_mismatch", {"documents": [DOC_SPEC], "assets": [
        {"asset_id": "a", "key": "b", "data": b64(b"x"), "media_type": "a/b"}]}),
    ("missing_assets_sorted", {"documents": [{**DOC_SPEC, "resource_refs": ["zz", "aa"]}]}),
    ("thumbnail_wrong_role", {"documents": [DOC_SPEC], "thumbnail": thumb_spec(png(1, 1), "asset")}),
    ("thumbnail_not_png", {"documents": [DOC_SPEC], "thumbnail": thumb_spec(b"GIF89a" + b"\x00" * 30)}),
    ("thumbnail_zero", {"documents": [DOC_SPEC], "thumbnail": thumb_spec(fake_png_header(0, 4))}),
    ("thumbnail_huge", {"documents": [DOC_SPEC], "thumbnail": thumb_spec(fake_png_header(5000, 5000))}),
    ("thumbnail_limit_exact", {"documents": [DOC_SPEC], "thumbnail": thumb_spec(fake_png_header(4096, 4096))}),
    ("name_empty", {"documents": [DOC_SPEC], "name": ""}),
    ("workflow_kind_empty", {"documents": [DOC_SPEC], "workflow_kinds": [""]}),
    ("project_id_invalid", {"documents": [DOC_SPEC], "project_id": "-x"}),
    ("project_id_long", {"documents": [DOC_SPEC], "project_id": "a" * 129}),
    ("project_id_128", {"documents": [DOC_SPEC], "project_id": "a" * 128}),
    ("project_id_newline", {"documents": [DOC_SPEC], "project_id": "abc\n"}),
    ("source_revision_invalid", {"documents": [DOC_SPEC], "source_revision_id": "a b"}),
    ("capability_empty", {"documents": [DOC_SPEC], "required_capabilities": [""]}),
    ("warning_empty", {"documents": [DOC_SPEC], "warnings": [""]}),
    ("payload_runtime_key", {"documents": [{**DOC_SPEC, "payload": {"x": [{"previewUrl": 1}]}}]}),
]
build_out = []
for name, spec in build_specs:
    entry: dict[str, Any] = {"name": name, "spec": spec}
    try:
        entry.update(members_of(snapshot_from_spec(spec)))
    except Exception as exc:  # noqa: BLE001
        entry.update(error_of(exc))
    build_out.append(entry)

# Constructor checks of AssetBlob and WorkflowDocument.
blob_specs = [
    ("ok", {"asset_id": "a", "data": b64(b"x"), "media_type": "image/png", "filename": "x.png"}),
    ("bad_id", {"asset_id": ".a", "data": b64(b"x"), "media_type": "image/png"}),
    ("media_empty", {"asset_id": "a", "data": b64(b"x"), "media_type": ""}),
    ("role_bad", {"asset_id": "a", "data": b64(b"x"), "media_type": "a/b", "role": "other"}),
    ("filename_slash", {"asset_id": "a", "data": b64(b"x"), "media_type": "a/b", "filename": "a/b"}),
    ("svg_by_name", {"asset_id": "a", "data": b64(b"<a HREF = 'https://x'>"), "media_type": "a/b", "filename": "X.SVG"}),
    ("svg_onload", {"asset_id": "a", "data": b64(b"<svg onload=x>"), "media_type": "image/svg+xml"}),
    ("svg_import", {"asset_id": "a", "data": b64(b"<style>@import  url(x)</style>"), "media_type": "image/svg+xml"}),
    ("svg_protocol_relative", {"asset_id": "a", "data": b64(b"<image src=\"//h/x\"/>"), "media_type": "image/svg+xml"}),
    ("svg_data_uri_ok", {"asset_id": "a", "data": b64(b"<image href='data:x'/>"), "media_type": "image/svg+xml"}),
    ("svg_nbsp_ok", {"asset_id": "a", "data": b64(b"<\xa0script>"), "media_type": "image/svg+xml"}),
    ("svg_tab_script", {"asset_id": "a", "data": b64(b"<\t\nscript>"), "media_type": "image/svg+xml"}),
    ("not_svg_with_script", {"asset_id": "a", "data": b64(b"<script>"), "media_type": "text/html"}),
]
blob_out = []
for name, spec in blob_specs:
    try:
        blob = AssetBlob(asset_id=spec["asset_id"], data=base64.b64decode(spec["data"]), media_type=spec["media_type"],
                         filename=spec.get("filename"), role=spec.get("role", "asset"))
        blob_out.append({"name": name, "spec": spec, "sha256": blob.sha256})
    except Exception as exc:  # noqa: BLE001
        blob_out.append({"name": name, "spec": spec, **error_of(exc)})
save_json(OUT / "build.json", {"snapshots": build_out, "blobs": blob_out})

# ---------------------------------------------------------------- canonical JSON
canonical_texts = [
    '{"b": 1, "a": [1.0, 2.5, -0.0, 1e20, 1e-7], "\\u00e9": "\\u2713", "A": null, "t": true}',
    '{"x": NaN}', '[Infinity]', '{"big": 123456789012345678901234567890}', '"\\ud800"',
    '{"\\ud83d\\ude00": 1, "\\uffff": 2, "~": 3}', '{"a": 1, "a": 2}', '0.30000000000000004',
]
canonical_out = []
for text in canonical_texts:
    try:
        canonical_out.append({"input": text, "output": b64(canonical_json_bytes(json.loads(text)))})
    except Exception as exc:  # noqa: BLE001
        canonical_out.append({"input": text, **error_of(exc)})
save_json(OUT / "canonical.json", canonical_out)

# ---------------------------------------------------------------- migrations
legacy_inputs = [
    {"format": "lumina-recipe", "name": "Old", "recipe": {"converter": {"size": 60.0, "lut": "x"}}, "asset": {
        "img": {"encoding": "base64", "payload_b64": b64(b"png"), "mime_type": "image/png", "filename": "a.png"},
        "skip_encoding": {"encoding": "hex", "payload_b64": "00"},
        "skip_payload": {"encoding": "base64", "payload_b64": 5},
        "skip_descriptor": "text",
        "nomime": {"encoding": "base64", "payload_b64": ""}}},
    {"format": "lumina-recipe"},
    {"format": "lumina-recipe", "name": "", "recipe": [1], "asset": []},
    {"format": "lumina-recipe", "name": 12.0, "recipe": {"converter": [1]}},
    {"format": "lumina-recipe", "name": ["x", 1.5, None]},
    {"format": "lumina-recipe", "asset": {"a": {"encoding": "base64", "payload_b64": "!!!"}}},
    {"format": "lumina-recipe", "asset": {"a": {"encoding": "base64", "payload_b64": "YQ"}}},
    {"format": "lumina-recipe", "asset": {"a b": {"encoding": "base64", "payload_b64": "YQ=="}}},
    {"format": "lumina-recipe", "asset": {"a": {"encoding": "base64", "payload_b64": "YQ==", "filename": "x/y"}}},
    {"format": "lumina-recipe", "asset": {"a": {"encoding": "base64", "payload_b64": "YQ==", "mime_type": "x"}}},
    {"format": "lumina-recipe", "asset": {"a": {"encoding": "base64", "payload_b64": "PHNjcmlwdD4=",
                                               "mime_type": "image/svg+xml"}}},
    {"format": "lumina-recipe", "recipe": {"converter": {"sessionId": "abc"}}},
    {"format": "lumina-project"},
    [1, 2],
]
migration_out = []
for raw in legacy_inputs:
    try:
        snapshot = migrate_legacy_recipe(raw)
        snapshot.validate()
        manifest = snapshot.manifest_dict()
        for key in ("projectId", "revisionId", "createdAt", "modifiedAt"):
            manifest.pop(key)
        project = snapshot.project_dict()
        project.pop("projectId")
        project.pop("revisionId")
        migration_out.append({
            "input": raw,
            "manifest": canonical_json_bytes(manifest).decode("utf-8"),
            "project": canonical_json_bytes(project).decode("utf-8"),
            "documents": [canonical_json_bytes(d.to_dict()).decode("utf-8") for d in snapshot.documents],
            "assets": [{"asset_id": a.asset_id, "data": b64(a.data), "media_type": a.media_type,
                        "filename": a.filename, "role": a.role} for a in snapshot.assets.values()],
        })
    except Exception as exc:  # noqa: BLE001
        migration_out.append({"input": raw, **error_of(exc)})
save_json(OUT / "migrations.json", migration_out)

# ---------------------------------------------------------------- dependencies (LUT sources)


def npy_bytes(array: np.ndarray) -> bytes:
    stream = io.BytesIO()
    np.save(stream, array, allow_pickle=False)
    return stream.getvalue()


def header_only(descr: str, shape: tuple, version=(1, 0)) -> bytes:
    stream = io.BytesIO()
    header = {"descr": descr, "fortran_order": False, "shape": shape}
    if version == (1, 0):
        np.lib.format.write_array_header_1_0(stream, header)
    else:
        np.lib.format.write_array_header_2_0(stream, header)
    return stream.getvalue()


def npz_of(entries: list[tuple[str, bytes]]) -> bytes:
    return make_zip(entries, zipfile.ZIP_STORED)


object_npy = (b"\x93NUMPY\x01\x00" + (lambda h: struct.pack("<H", len(h)) + h)(
    (b"{'descr': '|O', 'fortran_order': False, 'shape': (1,), }").ljust(117) + b"\n"))
budget_cases = [
    ("ok", npz_of([("rgb.npy", npy_bytes(np.zeros((2, 3), np.uint8))), ("stacks.npy", npy_bytes(np.ones((2, 5), np.int32)))])),
    ("ok_v2", npz_of([("rgb.npy", header_only("<f8", (1,), (2, 0)) + b"\x00" * 8)])),
    ("huge_shape", npz_of([("rgb.npy", header_only("<f8", (2 ** 40,)))])),
    ("short_data", npz_of([("rgb.npy", header_only("<i4", (3,)) + b"\x00" * 8)])),
    ("object_dtype", npz_of([("rgb.npy", object_npy + b"\x00" * 16)])),
    ("not_npy_name", npz_of([("rgb.bin", npy_bytes(np.zeros(1)))])),
    ("bad_magic", npz_of([("rgb.npy", b"NOTNUMPY" + b"\x00" * 64)])),
    ("version_3", npz_of([("rgb.npy", b"\x93NUMPY\x03\x00" + struct.pack("<I", 0))])),
    ("duplicate_names", npz_of([("rgb.npy", npy_bytes(np.zeros(1))), ("rgb.npy", npy_bytes(np.zeros(1)))])),
    ("too_many", npz_of([(f"a{i}.npy", npy_bytes(np.zeros(1, np.uint8))) for i in range(257)])),
    ("not_zip", b"plain"),
    ("negative_shape_text", npz_of([("rgb.npy", b"\x93NUMPY\x01\x00" + (lambda h: struct.pack("<H", len(h)) + h)(
        (b"{'descr': '<f8', 'fortran_order': False, 'shape': (-1,), }").ljust(117) + b"\n"))])),
    ("unicode_dtype", npz_of([("metadata_json.npy", npy_bytes(np.array("{}")))])),
]
budget_out = []
for name, data in budget_cases:
    (OUT / "lut" / f"budget_{name}.npz").write_bytes(data)
    try:
        validate_npz_budget(data)
        budget_out.append({"name": name, "file": f"lut/budget_{name}.npz", "ok": True})
    except Exception as exc:  # noqa: BLE001
        budget_out.append({"name": name, "file": f"lut/budget_{name}.npz", **error_of(exc)})


def array_record(array: np.ndarray) -> dict[str, Any]:
    a = np.ascontiguousarray(array)
    return {"dtype": a.dtype.str, "shape": list(a.shape), "data": b64(a.tobytes())}


def describe_npz(data: bytes) -> dict[str, Any]:
    with np.load(io.BytesIO(data), allow_pickle=False) as source:
        out = {}
        for key in source.files:
            value = source[key]
            out[key] = str(value.item()) if value.dtype.kind == "U" else array_record(value)
    return out


def relative(value: Any, root: Path) -> Any:
    """Paths below root, written relative to it (as the browser keeps them relative to its own root)."""
    if isinstance(value, str) and value.startswith(str(root.resolve()) + "/"):
        return "<root>/" + value[len(str(root.resolve())) + 1:]
    if isinstance(value, dict):
        return {key: relative(item, root) for key, item in value.items()}
    if isinstance(value, list):
        return [relative(item, root) for item in value]
    return value


def describe_lut(path: str, root: Path) -> dict[str, Any]:
    rgb, stacks, metadata = LUTManager.load_lut_with_metadata(path)
    return {
        "path": relative(str(Path(path).resolve()), root),
        "rgb": array_record(np.asarray(rgb)),
        "stacks": None if stacks is None else array_record(np.asarray(stacks)),
        "metadata": json.dumps(relative(metadata.to_dict(), root), ensure_ascii=False),
    }


def describe_package(data: bytes) -> list[dict[str, Any]]:
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        out = []
        for info in archive.infolist():
            content = archive.read(info)
            item: dict[str, Any] = {"name": info.filename, "compress_type": info.compress_type}
            if info.filename.endswith(".npz"):
                item["npz"] = describe_npz(content)
            else:
                item["data"] = b64(content)
            out.append(item)
    return out


def files_below(root: Path) -> list[str]:
    return sorted(p.relative_to(root).as_posix() for p in root.rglob("*") if p.is_file())


rng = np.random.default_rng(9)
classic_32 = rng.integers(0, 256, (32, 3), dtype=np.uint8)
classic_1024 = np.random.default_rng(10).integers(0, 256, (1024, 3), dtype=np.uint8)
merged_rgb = np.array([[20, 120, 220], [250, 240, 230]], dtype=np.uint8)
merged_stacks = np.array([[0, 1, 0, 1, 0], [1, 1, 1, 1, 1]], dtype=np.int32)
merged_metadata = LUTMetadata(
    palette=[PaletteEntry(color="青", material="PETG"), PaletteEntry(color="暖白", material="PETG")],
    base_channel_idx=1, layer_order="Bottom2Top", color_mode="Merged", max_color_layers=5,
)
merged_metadata.extensions = {"source_references": ["x"], "note_path": "/somewhere/else", "kept": {"path_hint": 1, "v": 2}}

# Native model + exact database. The model refers to the database by an absolute path, which is machine
# specific: the fixture keeps the model without `selected_db_paths`; both sides add their own path.
native_db = {"palette": [{"color": "White", "material": "PLA"}], "layer_height_mm": 0.08, "max_color_layers": 5,
             "entries": [{"rgb": [255, 255, 255], "recipe": [0] * 5}], "source_path": "/x/y"}
native_model = {
    "version": 2, "channel_keys": ["White|PLA"], "scope": {"vendor": "Portable", "material_type": "PLA"},
    "modes": [{"color_layers": 5, "layer_height_mm": 0.08, "num_candidates": 1, "candidate_recipes": bytes([0] * 5),
               "pred_lab": np.array([[100, 0, 0]], dtype="<f4").tobytes()}],
}
(OUT / "lut" / "native_db.json").write_text(json.dumps(native_db), encoding="utf-8")
(OUT / "lut" / "native_model_without_db.msgpack").write_bytes(msgpack.packb(native_model, use_bin_type=True))
(OUT / "lut" / "classic_32.npy").write_bytes(npy_bytes(classic_32))
(OUT / "lut" / "classic_1024.npy").write_bytes(npy_bytes(classic_1024))

pack_out = []


def pack_case(name: str, make_source) -> None:
    work = WORK / "pack" / name
    work.mkdir(parents=True)
    source = make_source(work)
    entry: dict[str, Any] = {"name": name}
    try:
        data = pack_lut_source(str(source))
    except Exception as exc:  # noqa: BLE001
        pack_out.append({**entry, **error_of(exc)})
        return
    assert str(WORK) .encode() not in data and b"/Users/" not in data
    (OUT / "lut" / f"packed_{name}.zip").write_bytes(data)
    entry["members"] = describe_package(data)
    entry["file"] = f"lut/packed_{name}.zip"
    restore = WORK / "unpack-of-pack" / name
    path = unpack_lut_source(data, restore)
    entry["unpacked"] = describe_lut(path, restore)
    entry["unpacked_files"] = files_below(restore)
    mode = LUTManager.load_lut_with_metadata(path)[2].color_mode
    if mode:
        try:
            runtime = load_lut(path, mode)
            entry["runtime"] = {"color_mode": mode, "lut_rgb": array_record(runtime["lut_rgb"]),
                                "ref_stacks": array_record(runtime["ref_stacks"]), "layer_order": runtime["layer_order"]}
        except Exception as exc:  # noqa: BLE001
            entry["runtime"] = {"color_mode": mode, **error_of(exc)}
            entry["runtime"]["message"] = str(exc).replace(str(restore.resolve()), "<root>")
    pack_out.append(entry)


def write_npy(work: Path, array: np.ndarray) -> Path:
    path = work / "classic.npy"
    np.save(path, array, allow_pickle=False)
    return path


def write_merged(work: Path) -> Path:
    path = work / "source.npz"
    LUTManager.save_npz_with_metadata(str(path), merged_rgb, merged_stacks, merged_metadata)
    return path


def write_native(work: Path) -> Path:
    db = work / "db.json"
    db.write_text(json.dumps(native_db), encoding="utf-8")
    model = msgpack.unpackb((OUT / "lut" / "native_model_without_db.msgpack").read_bytes(), raw=False)
    model["selected_db_paths"] = [str(db)]
    path = work / "model.msgpack"
    path.write_bytes(msgpack.packb(model, use_bin_type=True))
    return path


pack_case("classic_32", lambda work: write_npy(work, classic_32))
pack_case("classic_1024", lambda work: write_npy(work, classic_1024))
pack_case("merged_npz", write_merged)
pack_case("native_model", write_native)
pack_case("missing_file", lambda work: work / "absent.npz")

unpack_inputs: list[tuple[str, bytes]] = []
for name in ("../escape", "/outside", "dependencies/../../escape", "dependencies\\outside", "folder/",
             "dependencies/a/b.json", "dependencies/x.txt", "other.json", "dependencies/.json"):
    unpack_inputs.append(("path_" + name.replace("/", "_").replace("\\", "_").replace(".", "d"),
                          make_zip([("source.json", b'{"format":"lumina-lut-source","version":1}'), (name, b"{}")])))
merged_npz_bytes = (OUT / "lut" / "packed_merged_npz.zip").read_bytes()
with zipfile.ZipFile(io.BytesIO(merged_npz_bytes)) as archive:
    merged_lut_npz = archive.read("lut.npz")
legacy_rgb_npz = io.BytesIO()
np.savez_compressed(legacy_rgb_npz, rgb=classic_1024,
                    metadata_json=np.array(json.dumps(LUTManager.load_lut_with_metadata(
                        str(write_npy(Path(WORK / "pack" / "classic_1024"), classic_1024)))[2].to_dict())))
direct_npz = io.BytesIO()
LUTManager.save_npz_with_metadata(str(WORK / "direct.npz"), merged_rgb, merged_stacks, LUTMetadata())
direct_bytes = (WORK / "direct.npz").read_bytes()
direct_with_path = io.BytesIO()
md = LUTMetadata()
md.extensions = {"native_db_paths": ["/elsewhere/db.json"]}
LUTManager.save_npz_with_metadata(str(WORK / "direct_path.npz"), merged_rgb, merged_stacks, md)
SOURCE = ("source.json", b'{"format":"lumina-lut-source","version":1}')
unpack_inputs += [
    ("source_version_2", make_zip([("source.json", b'{"format":"lumina-lut-source","version":2}'), ("lut.npz", merged_lut_npz)])),
    ("source_version_float", make_zip([("source.json", b'{"format":"lumina-lut-source","version":1.0}'), ("lut.npz", merged_lut_npz)])),
    ("source_missing_json", make_zip([("lut.npz", merged_lut_npz)])),
    ("lut_missing", make_zip([SOURCE])),
    ("duplicate_member", make_zip([SOURCE, SOURCE, ("lut.npz", merged_lut_npz)])),
    ("too_many_members", make_zip([SOURCE, ("lut.npz", merged_lut_npz)] + [(f"dependencies/{i}.json", b"{}") for i in range(255)])),
    ("ok_merged", make_zip([SOURCE, ("lut.npz", merged_lut_npz)])),
    ("ok_older_classic_without_recipes", make_zip([SOURCE, ("lut.npz", legacy_rgb_npz.getvalue())])),
    ("legacy_direct_npz", direct_bytes),
    ("legacy_direct_classic", legacy_rgb_npz.getvalue()),
    ("legacy_direct_with_native_path", (WORK / "direct_path.npz").read_bytes()),
    ("dependency_bad_npy", make_zip([SOURCE, ("lut.npz", merged_lut_npz), ("dependencies/0.npy", header_only("<f8", (2 ** 40,)))])),
    ("dependency_object_npz", make_zip([SOURCE, ("lut.npz", merged_lut_npz),
                                        ("dependencies/0.npz", npz_of([("a.npy", object_npy + b"\x00" * 16)]))])),
    ("dependency_json_with_paths", make_zip([SOURCE, ("lut.npz", merged_lut_npz),
                                             ("dependencies/0.json", b'{"a_path": "/x", "keep": [1.5, NaN]}')])),
    ("dependency_json_paths_ok", make_zip([SOURCE, ("lut.npz", merged_lut_npz),
                                           ("dependencies/0.json", b'{"a_path": "/x", "keep": [1.5, 2.0, "\\u00e9"]}')])),
    ("lut_npz_object", make_zip([SOURCE, ("lut.npz", npz_of([("rgb.npy", object_npy + b"\x00" * 16)]))])),
    ("not_zip", b"not a zip"),
]
# A rebinding that names a member that is not in the archive, and one that names an external path.
for label, field_value in (("rebind_missing", "dependencies/9.json"), ("rebind_external", "/etc/db.json"),
                           ("rebind_not_dependency", "lut.npz")):
    meta = LUTMetadata()
    meta.extensions = {"native_recipe_path": field_value}
    LUTManager.save_npz_with_metadata(str(WORK / f"{label}.npz"), merged_rgb, merged_stacks, meta)
    unpack_inputs.append((label, make_zip([SOURCE, ("lut.npz", (WORK / f"{label}.npz").read_bytes())])))
for name, data in [("native_model", (OUT / "lut" / "packed_native_model.zip").read_bytes())]:
    unpack_inputs.append(("repack_" + name, data))

unpack_out = []
for name, data in unpack_inputs:
    assert b"/Users/" not in data
    (OUT / "lut" / f"unpack_{name}.zip").write_bytes(data)
    root = WORK / "unpack" / name
    entry = {"name": name, "file": f"lut/unpack_{name}.zip"}
    try:
        path = unpack_lut_source(data, root)
        entry["result"] = describe_lut(path, root)
        entry["files"] = files_below(root)
        entry["written"] = {rel: b64((root / rel).read_bytes()) for rel in files_below(root)
                            if not rel.endswith(".npz")}
    except Exception as exc:  # noqa: BLE001
        entry.update(error_of(exc))
        entry["files"] = files_below(root) if root.exists() else None
    unpack_out.append(entry)
save_json(OUT / "dependencies.json", {"budget": budget_out, "pack": pack_out, "unpack": unpack_out})

# ---------------------------------------------------------------- workflow checkpoints


def keyed_lut(path: Path, color=(10, 20, 30)) -> None:
    LUTManager.save_keyed_json(str(path), np.array([color], dtype=np.uint8), np.array([[0, 1, 0, 1, 0]]), LUTMetadata(
        color_mode="5-Color Extended",
        palette=[PaletteEntry(color="White", material="PETG"), PaletteEntry(color="Blue", material="PETG")]))


wf_root = WORK / "workflow-src"
pages = wf_root / "pages"
pages.mkdir(parents=True)
keyed_lut(pages / "temp_5c_ext_page_1.json")
keyed_lut(pages / "temp_5c_ext_page_2.json", (90, 80, 70))
(pages / "ignored.json").write_text("{}")
(pages / "temp_5c_ext_page_x.json").write_text("{}")
keyed_lut(wf_root / "lut.json", (1, 2, 3))
(wf_root / "stage.json").write_text(json.dumps({"stage": 1, "file_path": "/x", "v": 1.0}))
(wf_root / "params.json").write_text(json.dumps({"p": [1, 2], "path_hint": "y"}))
metadata = LUTMetadata(color_mode="5-Color Extended", palette=[PaletteEntry(color="White", material="PETG")])
metadata.extensions = {"source_references": ["a"], "kept": 1}
for source_name in ("temp_5c_ext_page_1.json", "temp_5c_ext_page_2.json", "ignored.json", "temp_5c_ext_page_x.json"):
    shutil.copy(pages / source_name, OUT / "workflow" / source_name)
for source_name in ("lut.json", "stage.json", "params.json"):
    shutil.copy(wf_root / source_name, OUT / "workflow" / source_name)

pack_sessions = {
    "extractor_full": ("extractor", {
        "lut_path": "lut.json", "color_mode": "5-Color Extended", "page": "Page 2", "lut_metadata": "<metadata>",
        "eight_color_full_export": False, "project_extractor_merged": False, "unrelated": 5,
        "project_extractor_pages_dir": "<pages>", "session_path": "/x"}),
    "extractor_metadata_dict": ("extractor", {"lut_metadata": {"a": 1, "b_path": "/x", "c": {"source_references": 1}}}),
    "extractor_metadata_bad": ("extractor", {"lut_metadata": [1]}),
    "single_stage": ("single-stage", {
        "single_stage_stage_json_path": "stage.json", "stage_a_params_path": "params.json",
        "single_stage_dataset_summary": {"n": 3, "data_path": "/q", "items": [{"x_paths": [], "y": 1.5}]},
        "gradient_card_fit_summary": None, "lut_path": "lut.json"}),
    "single_stage_empty": ("single-stage", {}),
    "unknown_kind": ("calibration", {}),
    "missing_file": ("single-stage", {"stage_a_params_path": "absent.json"}),
}
workflow_pack_out = []
for name, (kind, fields) in pack_sessions.items():
    session = {}
    for key, value in fields.items():
        if value == "<metadata>":
            value = metadata
        elif value == "<pages>":
            value = str(pages)
        elif key.endswith("_path") and isinstance(value, str) and not value.startswith("/"):
            value = str(wf_root / value)
        session[key] = value
    entry = {"name": name, "kind": kind, "session": fields}
    try:
        data = pack_workflow_session(kind, session)
        assert str(WORK).encode() not in data
        entry["members"] = describe_package(data)
        (OUT / "workflow" / f"packed_{name}.zip").write_bytes(data)
        entry["file"] = f"workflow/packed_{name}.zip"
    except Exception as exc:  # noqa: BLE001
        entry.update(error_of(exc))
    workflow_pack_out.append(entry)


def checkpoint(kind: str, fields: dict, files: dict, members: list[tuple[str, bytes]], version: Any = 1) -> bytes:
    header = json.dumps({"version": version, "kind": kind, "fields": fields, "files": files}).encode()
    return make_zip([("checkpoint.json", header)] + members)


page1 = (pages / "temp_5c_ext_page_1.json").read_bytes()
page2 = (pages / "temp_5c_ext_page_2.json").read_bytes()
lut_bytes = (wf_root / "lut.json").read_bytes()
unpack_wf_inputs = [
    ("extractor_pages", "extractor", (OUT / "workflow" / "packed_extractor_full.zip").read_bytes()),
    ("single_stage", "single-stage", (OUT / "workflow" / "packed_single_stage.zip").read_bytes()),
    ("kind_mismatch", "single-stage", (OUT / "workflow" / "packed_extractor_full.zip").read_bytes()),
    ("unknown_kind", "calibration", checkpoint("calibration", {}, {}, [])),
    ("version_2", "extractor", checkpoint("extractor", {}, {}, [], version=2)),
    ("version_float", "extractor", checkpoint("extractor", {}, {}, [], version=1.0)),
    ("no_header", "extractor", make_zip([("lut_path.json", lut_bytes)])),
    ("header_list", "extractor", make_zip([("checkpoint.json", b"[]")])),
    ("unknown_field", "extractor", checkpoint("extractor", {"lut_path": "x"}, {}, [])),
    ("unknown_file", "extractor", checkpoint("extractor", {}, {"other": "other.json"}, [("other.json", b"{}")])),
    ("bad_filename", "extractor", checkpoint("extractor", {}, {"lut_path": "../lut_path.json"}, [("../lut_path.json", lut_bytes)])),
    ("file_missing", "extractor", checkpoint("extractor", {}, {"lut_path": "lut_path.json"}, [])),
    ("unexpected_member", "extractor", checkpoint("extractor", {}, {}, [("extra.bin", b"x")])),
    ("unexpected_page_name", "extractor", checkpoint("extractor", {}, {}, [("pages/evil.json", b"{}")])),
    ("page_8c_full", "extractor", checkpoint("extractor", {"color_mode": "8-Color Max", "page": "Page 3",
                                                           "eight_color_full_export": True}, {},
                                             [("pages/temp_8c_full_page_3.json", page1), ("pages/temp_8c_page_3.json", page2)])),
    ("page_merged", "extractor", checkpoint("extractor", {"color_mode": "5-Color Extended", "page": "2",
                                                          "project_extractor_merged": True}, {"lut_path": "lut_path.json"},
                                            [("lut_path.json", lut_bytes), ("pages/temp_5c_ext_page_2.json", page2)])),
    ("page_no_digits", "extractor", checkpoint("extractor", {"color_mode": "5-Color Extended", "page": "first"}, {},
                                               [("pages/temp_5c_ext_page_1.json", page1)])),
    ("metadata_list", "extractor", checkpoint("extractor", {"lut_metadata": [1]}, {}, [])),
    ("metadata_bad_int", "extractor", checkpoint("extractor", {"lut_metadata": {"max_color_layers": "x"}}, {}, [])),
    ("metadata_ok", "extractor", checkpoint("extractor", {"lut_metadata": {"color_mode": "BW", "a_path": "/x"}}, {}, [])),
    ("json_file_invalid", "single-stage", checkpoint("single-stage", {}, {"stage_a_params_path": "stage_a_params_path.json"},
                                                     [("stage_a_params_path.json", b"{bad")])),
    ("npz_file_object", "single-stage", checkpoint("single-stage", {}, {"stage_a_params_path": "stage_a_params_path.npz"},
                                                   [("stage_a_params_path.npz", npz_of([("a.npy", object_npy + b"\x00" * 16)]))])),
    ("lut_bad", "extractor", checkpoint("extractor", {}, {"lut_path": "lut_path.npy"}, [("lut_path.npy", b"garbage")])),
    ("fields_path_scrubbed", "single-stage", checkpoint("single-stage", {
        "single_stage_dataset_summary": {"a_path": 1, "b": {"source_references": 2, "c": 3}}}, {}, [])),
    ("duplicate_member", "extractor", make_zip([("checkpoint.json", json.dumps({"version": 1, "kind": "extractor", "fields": {},
                                                                              "files": {}}).encode())] * 2)),
    ("not_zip", "extractor", b"nope"),
]
workflow_unpack_out = []
for name, kind, data in unpack_wf_inputs:
    (OUT / "workflow" / f"unpack_{name}.zip").write_bytes(data)
    root = WORK / "workflow-unpack" / name
    entry = {"name": name, "kind": kind, "file": f"workflow/unpack_{name}.zip"}
    try:
        state = unpack_workflow_session(kind, data, root)
        out_state = {}
        for key, value in state.items():
            out_state[key] = {"lut_metadata": value.to_dict()} if isinstance(value, LUTMetadata) else value
        entry["state"] = relative(out_state, root)
        entry["files"] = files_below(root)
        entry["dirs"] = sorted(p.relative_to(root).as_posix() for p in root.rglob("*") if p.is_dir())
    except Exception as exc:  # noqa: BLE001
        entry.update(error_of(exc))
    workflow_unpack_out.append(entry)
save_json(OUT / "workflows.json", {"pack": workflow_pack_out, "unpack": workflow_unpack_out})

for path in OUT.rglob("*"):
    if path.is_file():
        content = path.read_bytes()
        for marker in (b"/Users/", b"/private/", b"/var/folders/", str(WORK).encode()):
            assert marker not in content, (path, marker)
write_manifest(OUT, source="generated by tools/oracle/gen_registry_projects.py from upstream ec3df716",
               license="AGPL-3.0-only")
print("ok", len(container_out), len(build_out), len(migration_out), len(budget_out), len(pack_out), len(unpack_out),
      len(workflow_pack_out), len(workflow_unpack_out))
