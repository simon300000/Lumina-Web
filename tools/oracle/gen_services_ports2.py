# SPDX-License-Identifier: AGPL-3.0-only
"""Reference results for the ports that are connected to threemf and lutcore (services "ports2").

- ``templates.json``: custom 3MF templates through the original system router (import, list, delete and their
  errors) with the real ``core.custom_3mf_templates`` and FatCat, then the feedback template snapshot
  (``_capture_custom_3mf_template``) of the stored templates.
- ``luts.json``: the feedback LUT attachment (``feedback_assembler._collect_lut``) with the real
  ``LUTManager.get_lut_path`` on a small preset library.

Run: ``tools/oracle/run.sh python tools/oracle/gen_services_ports2.py``. Output: ``tests/fixtures/services/ports2/``.
Template IDs come from a fixed sequence instead of ``uuid4``. Nothing here uses the network.

Comparison rules (web/test/services_ports2.test.ts, fixed before the web results were seen), all exact:
- templates: every step's status code and body (parsed keeping 1 vs 1.0, compared as Python JSON text); after
  every step the stored document names, and the SHA-256 of each stored document text.
- snapshots: ``json.dumps(snapshot, ensure_ascii=False)`` equals the web snapshot saved in ``ticket.json``, dumped
  the same way.
- luts: the ``_collect_lut`` result and every file written to the ticket directory (name and text).
- The real printers/slicers/bed-model wiring is checked against the existing ``services/system`` references.
"""
from __future__ import annotations

import hashlib
import json
import os
import shutil
from pathlib import Path
from types import SimpleNamespace

from oracle_common import DATA, FIXTURES, deterministic, save_json

deterministic()
OUT = FIXTURES / "services" / "ports2"
WORK = DATA / "services_ports2"
shutil.rmtree(WORK, ignore_errors=True)
WORK.mkdir(parents=True)
TEMPLATE_FILES = FIXTURES / "threemf" / "templates"

import config  # noqa: E402
from fastapi import FastAPI  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

import api.feedback_assembler as assembler  # noqa: E402
import api.routers.feedback as feedback_router  # noqa: E402
import core.custom_3mf_templates as templates  # noqa: E402
import utils.lut_manager as lut_manager  # noqa: E402
from api.local_origin_guard import require_local_app_origin  # noqa: E402
from api.routers import system as system_module  # noqa: E402
from utils.lut_manager import LUTManager  # noqa: E402

app = FastAPI()
app.include_router(system_module.router)
app.dependency_overrides[require_local_app_origin] = lambda: None
client = TestClient(app, base_url="http://127.0.0.1:8000")


def answer(response):
    try:
        body = response.json()
    except ValueError:
        body = {"_text": response.text}
    return {"status": response.status_code, "body": body}


# ---------------------------------------------------------------------------------------------- templates
USER_ROOT = WORK / "3mf-templates"
templates._root = lambda: USER_ROOT  # noqa: E731
config.TEMP_DIR = str(WORK / "temp")
ids = (f"{n:032x}" for n in range(1, 1000))
templates.uuid4 = lambda: SimpleNamespace(hex=next(ids))


documents: dict[str, str] = {}


def stored() -> dict[str, str]:
    """The template documents: file name -> SHA-256 of the text (the texts are in `documents`)."""
    if not USER_ROOT.exists():
        return {}
    result = {}
    for path in sorted(USER_ROOT.iterdir()):
        text = path.read_text(encoding="utf-8")
        digest = hashlib.sha256(text.encode()).hexdigest()
        documents[digest] = text
        result[path.name] = digest
    return result


steps: list[dict] = []


def step(kind: str, **request) -> dict:
    if kind == "list":
        result = answer(client.get("/api/system/3mf-templates"))
    elif kind == "import":
        source = request["source"]
        payload = (TEMPLATE_FILES / source).read_bytes() if source.endswith(".3mf") else source.encode()
        form = {key: request[key] for key in ("name", "slicer") if key in request}
        result = answer(client.post(
            "/api/system/3mf-templates", files={"file": (request["filename"], payload, "application/octet-stream")},
            data=form,
        ))
    else:
        result = answer(client.delete(f"/api/system/3mf-templates/{request['template_id']}"))
    entry = {"kind": kind, **request, **result, "stored": stored()}
    steps.append(entry)
    return entry


step("list")
for file in sorted(path.name for path in TEMPLATE_FILES.glob("*.3mf")):
    step("import", source=file, filename=file)
step("import", source="BambuStudio.3mf", filename="x.3mf", name="  Named  ")
step("import", source="OrcaSlicer.3mf", filename="My.Model.3mf", name="   ", slicer="OrcaSlicer")
step("import", source="BambuStudio.3mf", filename="hint.3mf", slicer="bambu_studio")
step("import", source="BambuStudio.3mf", filename="cura.3mf", slicer="Cura")
step("import", source="BambuStudio.3mf", filename="prusa.3mf", slicer="PrusaSlicer")
step("import", source="PrusaSlicer.3mf", filename="bambu.3mf", slicer="BambuStudio")
step("import", source="not a zip", filename="bad.3mf")
step("import", source="", filename="empty.3mf")
step("list")
first = f"{1:032x}"
step("delete", template_id=first)
step("delete", template_id=first)
step("delete", template_id="00000000-0000-0000-0000-00000000000" + "2".upper())
step("delete", template_id="{" + f"{3:032X}" + "}")
step("delete", template_id="not-an-id")
step("delete", template_id="project:" + f"{4:032x}")
step("delete", template_id="project:bad")
step("list")

# The feedback snapshot of a template, by ID (core.custom_3mf_templates.load_template).
snapshots = []
for template_id in [f"{5:032x}", f"{8:032x}", f"{1:032x}", "tpl", f"project:{5:032x}", "urn:uuid:" + f"{6:032x}",
                    f"{999:032x}"]:
    snapshot = feedback_router._capture_custom_3mf_template(template_id)
    snapshots.append({"template_id": template_id, "snapshot": json.dumps(snapshot, ensure_ascii=False)})

save_json(OUT / "templates.json", {"steps": steps, "documents": documents, "snapshots": snapshots})

# ---------------------------------------------------------------------------------------------- LUTs
preset = WORK / "lut-preset"
library = ["a.npy", "a.json", "Bambu/b.npz", "Custom/mine.npy", "Custom/Sub/deep.json", "My Custom LUTs/c.msgpack",
           "Sub/CaSe.JSON", "Cloud/cloud.npy", "notes.txt", "Custom x.npy", "_sync/luts/s.npy", ".hidden/h.npy",
           "Sub/.dot.npy", "z.npz", "z.msgpack"]
for item in library:
    (preset / item).parent.mkdir(parents=True, exist_ok=True)
    (preset / item).write_text(item)
LUTManager.LUT_PRESET_DIR = str(preset)
for name in ("LUMINA_CUSTOM_LUT_DIR", "LUMINA_CLOUD_LUT_DIR"):
    os.environ.pop(name, None)
lut_manager._lut_preset_cache_value = None
lut_manager._lut_preset_cache_at = None
legacy_name = json.loads((Path(os.environ["ORACLE_UPSTREAM"]) / "assets" / "legacy-lut-migration.json")
                         .read_text(encoding="utf-8"))["luts"][0]["name"]
all_files = {name: Path(path).relative_to(preset).as_posix() for name, path in LUTManager.get_all_lut_files().items()}
contexts = [
    {"lut_name": "a"}, {"lut_name": " Bambu - b "}, {"lut_name": "Bambu - b"}, {"lut_name": "Custom - mine"},
    {"lut_name": "Custom - Sub - deep"}, {"lut_name": "My Custom LUTs - c"}, {"lut_name": "Sub - CaSe"},
    {"lut_name": "Cloud - cloud"}, {"lut_name": "notes"}, {"lut_name": "Custom x"}, {"lut_name": "z"},
    {"lut_name": "_sync - luts - s"}, {"lut_name": "luts - s"}, {"lut_name": "h"}, {"lut_name": ".hidden - h"},
    {"lut_name": "Sub - .dot"}, {"lut_name": "missing"}, {"lut_name": legacy_name}, {"lut_name": "../a"},
    {"lut_name": "a", "lut_names": ["a", "Custom - mine", "missing", "z"]},
    {"lut_names": ["Bambu - b", "Cloud - cloud"], "source_lut_names": ["a", "My Custom LUTs - c"]},
    {"source_version": "material", "lut_name": "a", "lut_names": ["z"], "source_lut_names": ["Custom x"]},
]
luts = []
for index, context in enumerate(contexts):
    directory = WORK / f"lut_{index}"
    directory.mkdir()
    luts.append({"context": context, "result": assembler._collect_lut(directory, context),
                 "files": {path.name: path.read_text() for path in sorted(directory.iterdir())}})
save_json(OUT / "luts.json", {"library": library, "all_lut_files": all_files, "luts": luts})
