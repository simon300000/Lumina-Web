# SPDX-License-Identifier: AGPL-3.0-only
"""Reference responses of the material-workbench routes of api/routers/single_stage.py.

    ORACLE_DATA=single-stage-material-routes tools/oracle/run.sh python tools/oracle/gen_single_stage_material_routes.py

Routes: /material-recipe-preview, /generate-material-swatch, /material-solver-caches,
/material-solver-cache/{status,build,delete,details,suggest-colors}, /material-solver-runtime/{status,build,delete,
details}, /material-gamut/{coverage,contributions}, /material-cache/overview and /material-dynamic-cache/{prepare,
delete}. The requests run in order through an in-process FastAPI client on 127.0.0.1, so later requests see the
caches earlier ones built. The material library is tests/fixtures/material_solver/materials (three materials,
small layer counts and budgets keep the run short). Caches go to a new directory below the oracle data directory
(LUMINA_RUNTIME_CACHE_DIR), not committed. The process pool of the gamut and dynamic-cache routes is replaced by a
pool that runs the same worker function in this process.

Values that differ on every run are masked here and by the Web test in the same way (see mask()). Writes
tests/fixtures/single_stage_material_routes/routes.json; the comparison rules are in
web/test/single_stage_material_routes.test.ts.
"""
from __future__ import annotations

import json
import os
import re
import tempfile
from pathlib import Path
from typing import Any

from oracle_common import DATA, FIXTURES, deterministic, write_manifest

deterministic()
os.environ["LUMINA_RUNTIME_CACHE_DIR"] = tempfile.mkdtemp(prefix="cache-", dir=DATA)

from fastapi import FastAPI  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from api.routers import single_stage as single_stage_router  # noqa: E402
from core import material_lut_synthesis  # noqa: E402
from core.single_stage import material_files  # noqa: E402

OUT = FIXTURES / "single_stage_material_routes"
MATERIALS = FIXTURES / "material_solver" / "materials"
NAMES = ["PLA White", "PLA Red", "Brand/PLA Blue"]
API = "/api/extractor"

MASKED_KEYS = {"built_at", "build_time_seconds", "cache_file_size_bytes"}


def mask(value: Any, key: str | None = None) -> Any:
    """Mask run-dependent values: cache ids, times, file sizes and file ids."""
    if isinstance(value, dict):
        out = {k: mask(v, k) for k, v in value.items()}
        if out.get("built") is True and "elapsed_seconds" in out:
            out["elapsed_seconds"] = "<varies>"
            out["message"] = re.sub(r"in [0-9.]+s$", "in <varies>s", out["message"])
        if isinstance(out.get("catalog"), dict):
            out["catalog"] = "<saved file>"
        return out
    if isinstance(value, list):
        return [mask(item) for item in value]
    if key in MASKED_KEYS and value is not None:
        return "<varies>"
    if key == "palette_hash" and isinstance(value, str) and not value.startswith("["):
        return "<cache id>"
    if key in ("download_url", "preview_url") and isinstance(value, str):
        return re.sub(r"/api/files/[0-9a-f-]+$", "/api/files/<id>", value)
    return value


class InlinePool:
    """get_worker_pool() for this process: runs the worker function here."""

    async def submit(self, fn, *args):
        return fn(*args)


records: list[dict[str, Any]] = []


def call(label: str, method: str, route: str, *, form: dict[str, str] | None = None, body: Any = None) -> dict:
    if method == "GET":
        response = client.get(API + route)
    elif body is not None:
        response = client.post(API + route, json=body)
    else:
        response = client.post(API + route, data=form or {})
    text = response.text
    if "/Users/" in text or "/private/" in text or "/var/folders/" in text:
        raise RuntimeError(f"{label}: local path in a response")
    result = mask(json.loads(text))
    record = {"label": label, "method": method, "route": route, "status": response.status_code, "body": result}
    if form is not None:
        record["form"] = form
    if body is not None:
        record["json"] = body
    records.append(record)
    print(label, response.status_code)
    return record


def names(*items: str) -> str:
    return json.dumps(list(items))


def combo(**changes: str) -> dict[str, str]:
    form = {"material_directory_names": names(*NAMES), "layer_count": "5", "layer_height_mm": "0.08",
            "substrate": "white"}
    form.update(changes)
    return {k: v for k, v in form.items() if v is not None}


material_files.MATERIALS_DIR = str(MATERIALS)
material_lut_synthesis.MATERIALS_DIR = str(MATERIALS)
single_stage_router.MATERIALS_DIR = str(MATERIALS)
single_stage_router.get_worker_pool = lambda: InlinePool()
app = FastAPI()
app.include_router(single_stage_router.router)
client = TestClient(app, base_url="http://127.0.0.1:8000")

# ---- /material-recipe-preview (JSON body)
call("preview", "POST", "/material-recipe-preview",
     body={"directory_names": NAMES, "layer_height_mm": 0.08, "substrate": "white"})
call("preview black stripped", "POST", "/material-recipe-preview",
     body={"directory_names": [" PLA Red ", "PLA White"], "layer_height_mm": 0.04, "substrate": " Black "})
call("preview one layer default", "POST", "/material-recipe-preview", body={"directory_names": ["Brand/PLA Blue"]})
call("preview empty list", "POST", "/material-recipe-preview", body={"directory_names": []})
call("preview blank name", "POST", "/material-recipe-preview", body={"directory_names": ["PLA Red", " "]})
call("preview bad substrate", "POST", "/material-recipe-preview",
     body={"directory_names": ["PLA Red"], "substrate": "gray"})
call("preview zero height", "POST", "/material-recipe-preview",
     body={"directory_names": ["PLA Red"], "layer_height_mm": 0})
call("preview missing material", "POST", "/material-recipe-preview", body={"directory_names": ["No Such"]})
call("preview internal material", "POST", "/material-recipe-preview", body={"directory_names": ["_sync/x"]})

# ---- /generate-material-swatch (JSON body)
swatch_recipes = [
    {"directory_names": ["PLA White", "PLA Red"], "result_hex": "#C04040"},
    {"directory_names": ["PLA White", "Brand/PLA Blue", "PLA Red"], "result_hex": "#603070", "layer_height_mm": 0.08},
]
call("swatch", "POST", "/generate-material-swatch", body={"recipes": swatch_recipes})
call("swatch double cols", "POST", "/generate-material-swatch",
     body={"recipes": swatch_recipes, "cols": 1, "structure_mode": "Double-sided", "block_size_mm": 10, "gap_mm": 1})
call("swatch no recipes", "POST", "/generate-material-swatch", body={"recipes": []})
call("swatch small block", "POST", "/generate-material-swatch", body={"recipes": swatch_recipes, "block_size_mm": 4})
call("swatch custom template", "POST", "/generate-material-swatch",
     body={"recipes": swatch_recipes, "custom_3mf_template_id": "t1"})
call("swatch missing material", "POST", "/generate-material-swatch",
     body={"recipes": [{"directory_names": ["No Such"], "result_hex": "#000000"}]})

# ---- parameter checks (status route)
call("names not json", "POST", "/material-solver-cache/status", form=combo(material_directory_names="[oops"))
call("names not list", "POST", "/material-solver-cache/status", form=combo(material_directory_names='{"a": 1}'))
call("names blank entry", "POST", "/material-solver-cache/status", form=combo(material_directory_names='["a", " "]'))
call("names empty", "POST", "/material-solver-cache/status", form=combo(material_directory_names="[]"))
call("names missing", "POST", "/material-solver-cache/status", form=combo(material_directory_names=None))
call("layer count low", "POST", "/material-solver-cache/status", form=combo(layer_count="4"))
call("layer count text", "POST", "/material-solver-cache/status", form=combo(layer_count="five"))
call("layer height", "POST", "/material-solver-cache/status", form=combo(layer_height_mm="0.05"))
call("substrate", "POST", "/material-solver-cache/status", form=combo(substrate="gray"))
call("grid", "POST", "/material-solver-cache/status", form=combo(grid_resolution="100"))
call("missing material", "POST", "/material-solver-cache/status",
     form=combo(material_directory_names=names("PLA Red", "No Such")))

# ---- exhaustive cache
call("caches empty", "GET", "/material-solver-caches")
call("cache status cold", "POST", "/material-solver-cache/status", form=combo())
call("cache details cold", "POST", "/material-solver-cache/details", form=combo())
call("cache build too large", "POST", "/material-solver-cache/build", form=combo(layer_count="30"))
call("cache build", "POST", "/material-solver-cache/build", form=combo())
call("caches one", "GET", "/material-solver-caches")
call("cache status warm", "POST", "/material-solver-cache/status", form=combo())
call("cache status other grid", "POST", "/material-solver-cache/status", form=combo(grid_resolution="256"))
call("cache details", "POST", "/material-solver-cache/details", form=combo(max_points="128"))
call("cache details max points low", "POST", "/material-solver-cache/details", form=combo(max_points="100"))

# ---- suggestions
suggest = {"target_hex": "#C04040", "top_k": "4", "min_spacing": "1.5"}
call("suggest cache", "POST", "/material-solver-cache/suggest-colors", form=combo(**suggest))
call("suggest short hex", "POST", "/material-solver-cache/suggest-colors",
     form=combo(target_hex="fA0", top_k="3", min_spacing="0"))
call("suggest bad hex", "POST", "/material-solver-cache/suggest-colors", form=combo(target_hex="#12345"))
call("suggest top k", "POST", "/material-solver-cache/suggest-colors", form=combo(target_hex="#123456", top_k="0"))
call("suggest spacing", "POST", "/material-solver-cache/suggest-colors",
     form=combo(target_hex="#123456", min_spacing="50.5"))
call("suggest expired session", "POST", "/material-solver-cache/suggest-colors",
     form=combo(target_hex="#123456", session_id="missing"))
call("suggest mitm", "POST", "/material-solver-cache/suggest-colors", form=combo(layer_count="7", **suggest))

# ---- candidate runtime (default budget: 3 ** 6 recipes, so it holds every recipe)
call("runtime status cold", "POST", "/material-solver-runtime/status", form=combo(layer_count="6"))
call("runtime budget", "POST", "/material-solver-runtime/status",
     form=combo(layer_count="6", candidate_budget="0"))
call("runtime details cold", "POST", "/material-solver-runtime/details", form=combo(layer_count="6"))
call("runtime build", "POST", "/material-solver-runtime/build", form=combo(layer_count="6"))
call("runtime build again", "POST", "/material-solver-runtime/build", form=combo(layer_count="6"))
call("runtime status warm", "POST", "/material-solver-runtime/status", form=combo(layer_count="6"))
call("runtime details", "POST", "/material-solver-runtime/details", form=combo(layer_count="6", max_points="128"))
call("suggest runtime", "POST", "/material-solver-cache/suggest-colors", form=combo(layer_count="6", **suggest))
call("runtime build small budget", "POST", "/material-solver-runtime/build",
     form=combo(layer_count="5", substrate="black", candidate_budget="64"))
call("runtime delete", "POST", "/material-solver-runtime/delete", form=combo(layer_count="6"))
call("runtime delete again", "POST", "/material-solver-runtime/delete", form=combo(layer_count="6"))

# ---- gamut, overview and dynamic cache
dynamic = {"layer_mode": "dynamic", "layer_count": None, "min_layer_count": "5", "max_layer_count": "6",
           "backing_material_directory_name": "PLA White"}
call("combo duplicate", "POST", "/material-cache/overview",
     form=combo(material_directory_names=names("PLA Red", "PLA Red")))
call("combo fixed no count", "POST", "/material-cache/overview", form=combo(layer_count=None))
call("combo bad mode", "POST", "/material-cache/overview", form=combo(layer_mode="auto"))
call("combo dynamic no range", "POST", "/material-cache/overview", form=combo(**{**dynamic, "max_layer_count": None}))
call("combo dynamic min", "POST", "/material-cache/overview", form=combo(**{**dynamic, "min_layer_count": "7"}))
call("combo dynamic backing", "POST", "/material-cache/overview",
     form=combo(**{**dynamic, "backing_material_directory_name": "PLA Black"}))
call("overview fixed", "POST", "/material-cache/overview", form=combo())
call("overview dynamic cold", "POST", "/material-cache/overview", form=combo(**dynamic))
call("gamut fixed", "POST", "/material-gamut/coverage", form=combo(max_points="128"))
call("gamut fixed quick sample", "POST", "/material-gamut/coverage", form=combo(layer_count="7", max_points="128"))
call("gamut max points", "POST", "/material-gamut/coverage", form=combo(max_points="60000"))
call("contributions", "POST", "/material-gamut/contributions", form=combo())
call("prepare fixed mode", "POST", "/material-dynamic-cache/prepare", form=combo(layer_mode="fixed"))
call("prepare", "POST", "/material-dynamic-cache/prepare", form=combo(**dynamic))
call("prepare again", "POST", "/material-dynamic-cache/prepare", form=combo(**dynamic))
call("overview dynamic warm", "POST", "/material-cache/overview", form=combo(**dynamic))
call("gamut dynamic", "POST", "/material-gamut/coverage", form=combo(**dynamic, max_points="128"))
call("contributions dynamic", "POST", "/material-gamut/contributions", form=combo(**dynamic))
call("dynamic delete", "POST", "/material-dynamic-cache/delete", form=combo(**dynamic))
call("dynamic delete again", "POST", "/material-dynamic-cache/delete", form=combo(**dynamic))

# ---- deleting the exhaustive cache
call("cache delete", "POST", "/material-solver-cache/delete", form=combo())
call("cache delete again", "POST", "/material-solver-cache/delete", form=combo())

OUT.mkdir(parents=True, exist_ok=True)
(OUT / "routes.json").write_text(json.dumps({"records": records}, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
write_manifest(OUT, source="Synthetic requests; responses of the original routes (upstream ec3df716, TestClient)",
               license="AGPL-3.0-only")
