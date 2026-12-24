# SPDX-License-Identifier: AGPL-3.0-only
"""Reference results of core/material_lut_provider.py load_materials.

    ORACLE_DATA=material-provider tools/oracle/run.sh python tools/oracle/gen_material_lut_provider.py

Reads the material archives of tests/fixtures/material_solver/materials (written by gen_material_solver_basics.py;
read only here) as the materials root. Writes tests/fixtures/material_solver/provider.json. The comparison rules are
in web/test/material_lut_provider.test.ts.
"""
from __future__ import annotations

import json
from typing import Any

import numpy as np

from oracle_common import FIXTURES, deterministic, save_json

deterministic()

from core import material_lut_provider as provider
from core import material_lut_synthesis as synthesis

OUT = FIXTURES / "material_solver"
MATERIALS = OUT / "materials"


def params_json(p: Any) -> dict[str, Any]:
    return {
        "name": p.name, "directory_name": p.directory_name, "E": [float(x) for x in p.E],
        "k": [float(x) for x in p.k], "C0_white": [float(x) for x in p.C0_white],
        "estimated_rgb": [int(x) for x in p.estimated_rgb], "material_type": p.material_type,
        "backing_only": p.backing_only, "material_id": p.material_id, "revision_id": p.revision_id,
        "content_hash": p.content_hash,
    }


def call(names: list[str], materials_dir: str | None) -> dict[str, Any]:
    try:
        loaded = provider.load_materials(names, materials_dir=materials_dir)
    except Exception as exc:  # noqa: BLE001 - every error is part of the reference
        text = str(exc)
        if str(MATERIALS) in text:
            raise RuntimeError(f"local path in an error message: {text}") from exc
        fields = {"error_type": getattr(exc, "error_type", None)}
        return {"error": [type(exc).__name__, text], **fields}
    return {"value": [params_json(p) for p in loaded]}


def main() -> None:
    synthesis.MATERIALS_DIR = str(MATERIALS)
    provider.MATERIALS_DIR = str(MATERIALS)
    cases = []
    for names, materials_dir in [
        (["PLA White", "PLA Red", "Brand/PLA Blue"], None),
        (["PLA Red", "PLA Red"], None),
        ([], None),
        (["missing dir"], None),
        (["no archive"], None),
        (["PLA Red", "bad E"], None),
        (["PLA Red", "synced"], None),
        (["archive broken"], None),
        (["_sync/PLA Synced"], None),
        (["_sync/PLA Synced"], "materials"),
        (["rgb overflow"], None),
        (["rgb none"], None),
        (["params missing"], None),
        (["Brand/../PLA Red"], None),
    ]:
        root = str(MATERIALS) if materials_dir else None
        cases.append({"names": names, "materials_dir": materials_dir, **call(names, root)})
    text = json.dumps(cases, ensure_ascii=False)
    for bad in ("/Users/", "/private/", "/var/folders/"):
        if bad in text:
            raise RuntimeError(f"local path in the reference: {bad}")
    save_json(OUT / "provider.json", {"load_materials": cases, "numpy": np.__version__})


main()
