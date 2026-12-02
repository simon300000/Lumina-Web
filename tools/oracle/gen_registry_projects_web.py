# SPDX-License-Identifier: AGPL-3.0-only
"""The original opens `.lum` packages saved by the Web (tests/fixtures/registry_projects/web_saved/*.lum).

The Web keeps session values as plain numbers, so a float such as 1.0 restored from a checkpoint is written again
as 1. For each package this script, with the original code only:
- reads it (core.projects.container.read_project) and restores its workflow checkpoint
  (api.project_workflows.unpack_workflow_session), and its LUT source (core.projects.dependencies.unpack_lut_source);
- builds what the original itself would have: the same inputs (web_saved/inputs.json, floats kept) packed by
  pack_workflow_session, restored, packed and restored again (the reopen-and-save path the Web took), and the LUT
  source packed by pack_lut_source;
- compares the two: values with ==, and every place where only the Python type differs (int against float);
- runs the code that uses the restored values after a restore: for single-stage, the save-material route's
  save_stage_a_material_archive() and the loader the converter uses (load_multiple_materials); for the extractor,
  install-lut's LUTManager.save_keyed_json() of the session metadata (its bytes name and de-duplicate the installed
  file) and the LUT itself; and documents and checkpoints through canonical_json_bytes and SHA-256.

Run with ``tools/oracle/run.sh python tools/oracle/gen_registry_projects_web.py``.
Output: tests/fixtures/registry_projects/web_saved/oracle.json (machine paths are written relative to their root).
"""
from __future__ import annotations

import hashlib
import io
import json
import shutil
import uuid
import zipfile
from pathlib import Path
from typing import Any

from oracle_common import DATA, FIXTURES, deterministic, save_json

deterministic()

import numpy as np

from config import LUTMetadata
from core.projects.container import canonical_json_bytes, read_project
from core.projects.dependencies import pack_lut_source, unpack_lut_source
from api.project_workflows import pack_workflow_session, unpack_workflow_session
from utils.lut_manager import LUTManager
from core.single_stage import material_files, material_library
from core.material_lut_synthesis import load_multiple_materials

DIR = FIXTURES / "registry_projects" / "web_saved"
WORK = DATA / "registry_projects_web"
if WORK.exists():
    shutil.rmtree(WORK)
WORK.mkdir(parents=True)

inputs = json.loads((DIR / "inputs.json").read_text(encoding="utf-8"))
SOURCES: dict[str, str] = inputs["files"]
NOW = "2026-12-02T00:00:00+00:00"


def type_name(value: Any) -> str:
    return "null" if value is None else type(value).__name__


def relative(value: Any, root: Path) -> Any:
    if isinstance(value, str) and value.startswith(str(root)):
        return "<root>" + value[len(str(root)):]
    if isinstance(value, dict):
        return {key: relative(item, root) for key, item in value.items()}
    if isinstance(value, list):
        return [relative(item, root) for item in value]
    return value


def compare(original: Any, web: Any, path: str = "") -> dict[str, list]:
    """Walks both values. `types`: equal values (==) whose Python type differs; `values`: anything else that differs."""
    out: dict[str, list] = {"types": [], "values": []}

    def walk(a: Any, b: Any, where: str) -> None:
        if isinstance(a, dict) and isinstance(b, dict):
            # Key order is not compared: the original fills checkpoints from sets (hash-seed order).
            if set(a) != set(b):
                out["values"].append({"path": where, "original": sorted(a), "web": sorted(b), "what": "keys"})
            for key in a:
                if key in b:
                    walk(a[key], b[key], f"{where}/{key}")
            return
        if isinstance(a, (list, tuple)) and isinstance(b, (list, tuple)):
            if len(a) != len(b):
                out["values"].append({"path": where, "what": "length", "original": len(a), "web": len(b)})
            for index, (x, y) in enumerate(zip(a, b)):
                walk(x, y, f"{where}/{index}")
            return
        if type(a) is not type(b):
            (out["types"] if a == b else out["values"]).append(
                {"path": where, "original": type_name(a), "web": type_name(b), "value": a if a == b else [a, b]})
        elif a != b:
            out["values"].append({"path": where, "original": a, "web": b})

    walk(original, web, path)
    return out


def types_of(value: Any, path: str = "") -> dict[str, str]:
    """Python type of every number in a JSON value, by path (bools are left out)."""
    out: dict[str, str] = {}
    if isinstance(value, dict):
        for key, item in value.items():
            out.update(types_of(item, f"{path}/{key}"))
    elif isinstance(value, list):
        for index, item in enumerate(value):
            out.update(types_of(item, f"{path}/{index}"))
    elif isinstance(value, (int, float)) and not isinstance(value, bool):
        out[path] = type_name(value)
    return out


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def plain_session(state: dict, root: Path) -> dict:
    return {key: ({"lut_metadata": value.to_dict()} if isinstance(value, LUTMetadata) else value)
            for key, value in relative(state, root).items()}


def session_files(state: dict, root: Path) -> dict[str, str]:
    """SHA-256 of every file a restored session points to, and of the pages."""
    out = {}
    for key, value in state.items():
        if isinstance(value, str) and value.startswith(str(root)) and Path(value).is_file():
            out[key] = sha(Path(value).read_bytes())
    pages = state.get("project_extractor_pages_dir")
    if pages:
        for page in sorted(Path(pages).iterdir()):
            out["pages/" + page.name] = sha(page.read_bytes())
    return out


def checkpoint_json(data: bytes) -> dict:
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        return {"text": archive.read("checkpoint.json"), "members": sorted(archive.namelist()),
                "bytes": {name: sha(archive.read(name)) for name in archive.namelist() if name != "checkpoint.json"}}


def source_session(case: dict, root: Path) -> dict:
    """The session the original held before its first save: inputs.json fields, files on disk."""
    root.mkdir(parents=True)
    session = json.loads(json.dumps(case["fields"]))
    metadata = session.get("lut_metadata")
    if isinstance(metadata, dict):
        session["lut_metadata"] = LUTMetadata.from_dict(metadata)
    for key, source in case["files"].items():
        path = root / f"{key}.json"
        path.write_text(SOURCES[source], encoding="utf-8")
        session[key] = str(path)
    if case["pages"]:
        pages = root / "pages"
        pages.mkdir()
        for name, source in case["pages"]:
            (pages / name).write_text(SOURCES[source], encoding="utf-8")
        session["project_extractor_pages_dir"] = str(pages)
    return session


class FixedMaterialTime:
    """Fixed clock and identities so two saves differ only by their inputs."""

    def __enter__(self):
        self.now, self.uuid4 = material_files._now_iso, material_library.uuid.uuid4
        counter = iter(range(1, 1000))
        material_files._now_iso = lambda: NOW
        material_library.uuid.uuid4 = lambda: uuid.UUID(int=next(counter))
        return self

    def __exit__(self, *exc):
        material_files._now_iso, material_library.uuid.uuid4 = self.now, self.uuid4


def save_material(state: dict, root: Path) -> dict:
    """POST /api/extractor/save-gradient-card-material with the session's values, as a new material and then
    merged into it, and the material as the converter loads it."""
    materials = root / "materials"
    with FixedMaterialTime():
        result = material_library.save_stage_a_material_archive(
            material_name="Cyan Test",
            params_payload=state["gradient_card_stage_a_params"],
            fit_summary=state["gradient_card_fit_summary"],
            source_summary=state["gradient_card_source_summary"],
            material_summary=state["gradient_card_material_summary"],
            materials_dir=str(materials),
        )
        archive = Path(result.archive_path)
        first_material_json = archive.read_text(encoding="utf-8")
        # Saving the same result again into that material (merge) reads the stored verification run back.
        merged = material_library.save_stage_a_material_archive(
            material_name="Cyan Test",
            params_payload=state["gradient_card_stage_a_params"],
            fit_summary=state["gradient_card_fit_summary"],
            source_summary=state["gradient_card_source_summary"],
            material_summary=state["gradient_card_material_summary"],
            materials_dir=str(materials),
            existing_directory_name=archive.parent.name,
            save_mode="merge",
        )
    params = Path(merged.stage_a_params_path)
    loaded = load_multiple_materials([archive.parent.name], materials_dir=str(materials))
    return {
        "first_material_json": first_material_json,
        "material_json": archive.read_text(encoding="utf-8"),
        "stage_a_parameters_json": params.read_text(encoding="utf-8"),
        "response_summary": relative(merged.material_summary, root),
        "loaded": [{
            "name": item.name, "directory_name": item.directory_name, "material_type": item.material_type,
            **{field: {"dtype": str(getattr(item, field).dtype), "shape": list(getattr(item, field).shape),
                       "values": getattr(item, field).tolist()}
               for field in ("E", "k", "C0_white", "estimated_rgb")},
        } for item in loaded],
    }


def install_lut(state: dict, root: Path) -> dict:
    """POST /api/extractor/{id}/install-lut up to the bytes it installs (named by their SHA-256)."""
    rgb, stacks, _ = LUTManager.load_lut_with_metadata(state["lut_path"])
    if stacks is None:
        stacks = np.zeros((len(rgb), 0), dtype=np.int32)
    target = root / "confirmed.json"
    LUTManager.save_keyed_json(str(target), rgb, stacks, state["lut_metadata"])
    payload = target.read_bytes()
    return {"sha256": sha(payload), "filename": f"Calibration-{sha(payload)[:16]}.json", "text": payload.decode("utf-8")}


def describe_lut(path: str) -> dict:
    rgb, stacks, metadata = LUTManager.load_lut_with_metadata(path)
    with np.load(path, allow_pickle=False) as npz:
        metadata_json = str(npz["metadata_json"]) if "metadata_json" in npz.files else None
    return {
        "rgb": {"dtype": str(rgb.dtype), "values": rgb.tolist()},
        "stacks": None if stacks is None else {"dtype": str(stacks.dtype), "values": stacks.tolist()},
        "metadata": metadata.to_dict(),
        "metadata_json": metadata_json,
    }


out_cases = []
for case in inputs["cases"]:
    name, kind = case["name"], case["kind"]
    work = WORK / name
    data = (DIR / f"{name}.lum").read_bytes()
    entry: dict[str, Any] = {"name": name, "kind": kind, "lum_sha256": sha(data)}

    # ------------------------------------------------------------ the package
    snapshot = read_project(data)
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        members = {item: archive.read(item) for item in archive.namelist()}
    documents = []
    for document in snapshot.documents:
        written = members[f"documents/{document.document_id}.json"]
        intended = {**document.to_dict(), "payload": case["document"]}
        documents.append({
            "document_id": document.document_id, "kind": document.kind, "schema_version": document.schema_version,
            "payload": document.payload, "payload_types": types_of(document.payload),
            "resource_refs": list(document.resource_refs), "required_capabilities": list(document.required_capabilities),
            # The package keeps the bytes canonical_json_bytes() writes for what was read.
            "canonical_same_as_member": canonical_json_bytes(document.to_dict()) == written,
            "member_sha256": sha(written),
            # The same document with the inputs' floats (1.0): another text, so another SHA-256.
            "float_payload_sha256": sha(canonical_json_bytes(intended)),
            "float_payload_compare": compare(case["document"], document.payload),
        })
    entry["read"] = {
        "project_id": snapshot.project_id, "revision_id": snapshot.revision_id, "name": snapshot.name,
        "workflow_kinds": list(snapshot.workflow_kinds), "entry_document_id": snapshot.entry_document_id,
        "created_at": snapshot.created_at, "modified_at": snapshot.modified_at,
        "required_capabilities": list(snapshot.required_capabilities),
        "documents": documents,
        "assets": [{"asset_id": asset.asset_id, "sha256": asset.sha256, "byte_size": len(asset.data),
                    "media_type": asset.media_type, "filename": asset.filename, "role": asset.role,
                    "member_sha256": sha(members[f"{'resources' if asset.role == 'resource' else 'assets'}/{asset.sha256}"])}
                   for asset in snapshot.assets.values()],
        "manifest": json.loads(members["manifest.json"]),
        "manifest_canonical": canonical_json_bytes(json.loads(members["manifest.json"])) == members["manifest.json"],
    }

    # ------------------------------------------------------------ the checkpoint
    web_checkpoint = snapshot.assets[f"{kind}.0"].data
    first = pack_workflow_session(kind, source_session(case, work / "source"))
    reopened = unpack_workflow_session(kind, first, work / "reopened")
    original_checkpoint = pack_workflow_session(kind, reopened)
    web_state = unpack_workflow_session(kind, web_checkpoint, work / "web")
    original_state = unpack_workflow_session(kind, original_checkpoint, work / "original")
    web_json, original_json = checkpoint_json(web_checkpoint), checkpoint_json(original_checkpoint)
    web_header, original_header = json.loads(web_json["text"]), json.loads(original_json["text"])
    entry["checkpoint"] = {
        "members": web_json["members"],
        "same_members": web_json["members"] == original_json["members"],
        "same_file_bytes": web_json["bytes"] == original_json["bytes"],
        "web_text_sha256": sha(web_json["text"]),
        "original_text_sha256": sha(original_json["text"]),
        "web_fields_types": types_of(web_header["fields"]),
        "original_fields_types": types_of(original_header["fields"]),
        "compare": compare(original_header, web_header),
    }
    web_plain = plain_session(web_state, work / "web")
    original_plain = plain_session(original_state, work / "original")
    entry["session"] = {
        "web": web_plain,
        "web_types": types_of(web_plain),
        "original_types": types_of(original_plain),
        "compare": compare(original_plain, web_plain),
        "web_files": session_files(web_state, work / "web"),
        "same_files": session_files(web_state, work / "web") == session_files(original_state, work / "original"),
    }

    # ------------------------------------------------------------ what uses the restored values
    downstream: dict[str, Any] = {}
    if kind == "single-stage":
        web_saved = save_material(web_state, work / "web-material")
        original_saved = save_material(original_state, work / "original-material")
        downstream["save_material"] = {
            "web": web_saved,
            "first_material_json_compare": compare(json.loads(original_saved["first_material_json"]),
                                                   json.loads(web_saved["first_material_json"])),
            "material_json_same_text": web_saved["material_json"] == original_saved["material_json"],
            "stage_a_parameters_json_same_text": web_saved["stage_a_parameters_json"] == original_saved["stage_a_parameters_json"],
            "material_json_compare": compare(json.loads(original_saved["material_json"]), json.loads(web_saved["material_json"])),
            "stage_a_parameters_compare": compare(json.loads(original_saved["stage_a_parameters_json"]),
                                                  json.loads(web_saved["stage_a_parameters_json"])),
            "response_compare": compare(original_saved["response_summary"], web_saved["response_summary"]),
            "loaded_same": web_saved["loaded"] == original_saved["loaded"],
        }
    if kind == "extractor":
        web_install, original_install = install_lut(web_state, work / "web"), install_lut(original_state, work / "original")
        downstream["install_lut"] = {
            "web": web_install, "same_bytes": web_install["sha256"] == original_install["sha256"],
        }
        downstream["lut_metadata_compare"] = compare(original_state["lut_metadata"].to_dict(), web_state["lut_metadata"].to_dict())
        luts = []
        for label, source in case["luts"].items():
            asset_id = case["document"]["luts"][label]
            source_path = work / "lut-source" / f"{label}.json"
            source_path.parent.mkdir(parents=True, exist_ok=True)
            source_path.write_text(SOURCES[source], encoding="utf-8")
            web_lut = describe_lut(unpack_lut_source(snapshot.assets[asset_id].data, work / "lut-web" / asset_id))
            original_lut = describe_lut(unpack_lut_source(pack_lut_source(str(source_path)), work / "lut-original" / asset_id))
            luts.append({
                "label": label, "asset_id": asset_id, "web": web_lut,
                "metadata_types": types_of(web_lut["metadata"]),
                "same": web_lut == original_lut,
                "compare": compare(original_lut, web_lut),
            })
        downstream["lut_sources"] = luts
    entry["downstream"] = downstream
    out_cases.append(entry)

OUT = DIR / "oracle.json"
save_json(OUT, {
    "generator": "gen_registry_projects_web.py",
    "source": "upstream ec3df716 reading web_saved/*.lum (made by web/test/registry_projects_web_saved_gen.test.ts)",
    "cases": out_cases,
})
text = OUT.read_bytes()
for marker in (b"/Users/", b"/private/", b"/var/folders/", str(WORK).encode()):
    assert marker not in text, marker
print("ok", [case["name"] for case in out_cases])
