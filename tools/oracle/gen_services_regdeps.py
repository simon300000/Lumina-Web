# SPDX-License-Identifier: AGPL-3.0-only
"""Reference results: ``/api/system/printers`` and the bed model when the machine registry cannot be loaded.

The original ``_try_load_machine_registry()`` returns None when ``registry.json`` is missing or cannot be read
or parsed (``OSError``, ``JSONDecodeError``, ``KeyError``, ``TypeError``, ``ValueError``); ``/printers`` then
answers 200 with the base printer list and ``/machine-registry/bed-model`` 404 "Machine registry not found".

Every case uses a copy of the bundled ``machine_registry/`` folder (so the images exist, as on the site, where
the images are published even when ``registry.json`` cannot be read) with one change:
- ``missing``: ``registry.json`` removed;
- ``broken_json``, ``missing_keys``, ``slicer_missing_id``, ``slicers_not_list``, ``slicer_not_object``: its text
  replaced (the text is in the case);
- ``read_oserror``: reading ``registry.json`` raises ``OSError`` (injected into ``Path.read_text``), like a download
  failure on the site;
- ``picker_assets_oserror``: reading FatCat's PrusaSlicer ``picker-assets.json`` raises ``OSError``.
``default`` is the unchanged copy.

Run: ``tools/oracle/run.sh python tools/oracle/gen_services_regdeps.py``. Output:
``tests/fixtures/services/regdeps/printers.json``. Nothing here uses the network.

Comparison rules (web/test/services_regdeps.test.ts and tests/e2e/services_regdeps.spec.ts, fixed before any web
result): status code and JSON body of every answer exactly equal.
"""
from __future__ import annotations

import os
import shutil
from pathlib import Path

from oracle_common import DATA, FIXTURES, UPSTREAM, deterministic, save_json

deterministic()
OUT = FIXTURES / "services" / "regdeps"
WORK = DATA / "services_regdeps"
shutil.rmtree(WORK, ignore_errors=True)
WORK.mkdir(parents=True)

from fastapi import FastAPI  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from api.local_origin_guard import require_local_app_origin  # noqa: E402
from api.routers import system as system_module  # noqa: E402

app = FastAPI()
app.include_router(system_module.router)
app.dependency_overrides[require_local_app_origin] = lambda: None
client = TestClient(app, base_url="http://127.0.0.1:8000")
BED_QUERY = "device_profile_id=BambuStudio:bbl:bambu-lab-h2d:0.4"


def answer(response):
    try:
        body = response.json()
    except ValueError:
        body = {"_text": response.text}
    return {"status": response.status_code, "body": body}


def failing_read(suffix: str):
    """``Path.read_text`` that raises OSError for paths ending with ``suffix``."""
    original = Path.read_text

    def read_text(self, *args, **kwargs):
        if self.as_posix().endswith(suffix):
            raise OSError(5, "Input/output error", str(self))
        return original(self, *args, **kwargs)

    return original, read_text


def case(name: str, registry_text: str | None = None, *, remove=False, fail_suffix: str | None = None):
    root = WORK / name
    shutil.copytree(UPSTREAM / "machine_registry", root)
    if remove:
        (root / "registry.json").unlink()
    if registry_text is not None:
        (root / "registry.json").write_text(registry_text, encoding="utf-8")
    os.environ["LUMINA_MACHINE_REGISTRY_DIR"] = str(root)
    patched = None
    if fail_suffix is not None:
        patched = failing_read(fail_suffix)
        Path.read_text = patched[1]
    try:
        printers = answer(client.get("/api/system/printers"))
        bed = answer(client.get("/api/system/machine-registry/bed-model?" + BED_QUERY))
    finally:
        if patched is not None:
            Path.read_text = patched[0]
        os.environ.pop("LUMINA_MACHINE_REGISTRY_DIR", None)
    return {"name": name, "registry_text": registry_text, "removed": remove, "fail": fail_suffix,
            "printers": printers, "bed_model": bed}


cases = [
    case("default"),
    case("missing", remove=True),
    case("broken_json", "{broken"),
    case("missing_keys", '{"schema_version": 1}'),
    case("slicer_missing_id", '{"slicers": [{"machines": []}]}'),
    case("slicers_not_list", '{"slicers": 5}'),
    case("slicer_not_object", '{"slicers": [1]}'),
    case("read_oserror", fail_suffix="/registry.json"),
    case("picker_assets_oserror", fail_suffix="/picker-assets.json"),
]
base = cases[1]["printers"]
for c in cases[2:]:
    c["same_as_missing"] = c["printers"] == base
save_json(OUT / "printers.json", {"bed_query": BED_QUERY, "cases": cases})
