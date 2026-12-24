# SPDX-License-Identifier: AGPL-3.0-only
"""Reference results of core/pipeline/_input_validation_common.py _apply_material_archive_branch, and of S01/P01
run() with material_source="material_archive".

    ORACLE_DATA=material-archive-validation tools/oracle/run.sh python tools/oracle/gen_material_archive_validation.py

Reads the material archives of tests/fixtures/material_solver/materials (written by gen_material_solver_basics.py;
read only here) as the materials root. Writes tests/fixtures/material_archive_validation/cases.json.

Rules for the comparison (written before the Web results were seen; level E):
  - the outcome ("error" or "validated") and the value of every ctx key that the call adds or changes here are
    equal in the Web ctx; the loaded MaterialParams list (_material_params) is compared by directory_name, name,
    material_type and backing_only; timing keys (_hifi_timings, _preview_timings) by their key names only;
  - branch: the records of the logger passed in, at DEBUG and above, are equal: level, message and the extra
    fields, in order. S01/P01 log through their module loggers, whose DEBUG records the Web logger does not emit
    (its minimum level is INFO): only the WARNING records are compared there.
  - an exception (not ctx.error) is equal by type and message.
"""
from __future__ import annotations

import json
import logging
from typing import Any

from oracle_common import FIXTURES, deterministic, save_json

deterministic()

from config import ModelingMode  # noqa: E402
from core import material_lut_provider as provider  # noqa: E402
from core import material_lut_synthesis as synthesis  # noqa: E402
from core.pipeline import _input_validation_common as common  # noqa: E402
from core.pipeline import p01_preview_validation as p01  # noqa: E402
from core.pipeline import s01_input_validation as s01  # noqa: E402

MATERIALS = FIXTURES / "material_solver" / "materials"
OUT = FIXTURES / "material_archive_validation"
STANDARD = set(vars(logging.LogRecord("", 0, "", 0, "", (), None))) | {"message", "asctime", "taskName"}


class Capture(logging.Handler):
    def __init__(self) -> None:
        super().__init__(logging.DEBUG)
        self.records: list[dict[str, Any]] = []

    def emit(self, record: logging.LogRecord) -> None:
        extra = {k: v for k, v in vars(record).items() if k not in STANDARD and not k.startswith("_")}
        self.records.append({"level": record.levelname, "message": record.getMessage(), "extra": extra})


def plain(value: Any) -> Any:
    if isinstance(value, dict):
        if any(not isinstance(k, str) for k in value):
            return {"$int_keys": [[k, plain(v)] for k, v in value.items()]}
        return {k: plain(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        if value and all(hasattr(item, "E") and hasattr(item, "directory_name") for item in value):
            return {"$materials": [[p.directory_name, p.name, p.material_type, p.backing_only] for p in value]}
        return [plain(v) for v in value]
    return value


def changed(before: dict[str, Any], after: dict[str, Any]) -> dict[str, Any]:
    out = {}
    for key, value in after.items():
        if key in ("_hifi_timings", "_preview_timings"):
            out[key] = {"$keys": sorted(value)}
        elif key not in before or before[key] is not value:
            out[key] = plain(value)
    return out


def run(kind: str, ctx: dict[str, Any]) -> dict[str, Any]:
    logger = {"branch": logging.getLogger("oracle.material_archive"), "s01": s01._log, "p01": p01._log}[kind]
    capture = Capture()
    logger.addHandler(capture)
    previous = logger.level
    logger.setLevel(logging.DEBUG)
    before = dict(ctx)
    try:
        if kind == "branch":
            outcome: Any = common._apply_material_archive_branch(ctx, log=logger, event_prefix="s01")
        else:
            outcome = "returned" if (s01.run if kind == "s01" else p01.run)(ctx) is ctx else "other"
        result: dict[str, Any] = {"outcome": outcome, "ctx": changed(before, ctx)}
    except Exception as exc:  # noqa: BLE001 - errors are part of the reference
        result = {"exception": [type(exc).__name__, str(exc)]}
    finally:
        logger.removeHandler(capture)
        logger.setLevel(previous)
    records = capture.records
    if kind != "branch":
        records = [r for r in records if r["level"] == "WARNING"]
    result["log"] = records
    return result


BASE = {"selected_materials": ["PLA White", "PLA Red", "Brand/PLA Blue"]}
BRANCH_CASES: list[tuple[str, dict[str, Any]]] = [
    ("three", dict(BASE)),
    ("none_selected", {"selected_materials": []}),
    ("missing_key", {}),
    ("selected_none", {"selected_materials": None}),
    ("missing_dir", {"selected_materials": ["missing dir"]}),
    ("bad_E", {"selected_materials": ["PLA Red", "bad E"]}),
    ("layers", {**BASE, "material_layer_count": 7, "material_layer_height_mm": 0.12}),
    ("layers_strings", {**BASE, "material_layer_count": "6", "material_layer_height_mm": "0.1"}),
    ("layers_zero", {**BASE, "material_layer_count": 0, "material_layer_height_mm": 0}),
    ("dynamic", {**BASE, "material_dynamic_layer_count_enabled": True, "material_max_layer_count": 12}),
    ("dynamic_default", {**BASE, "material_dynamic_layer_count_enabled": 1}),
    ("grid_128", {**BASE, "material_grid_resolution": 128}),
    ("grid_string", {**BASE, "material_grid_resolution": "512"}),
    ("grid_float", {**BASE, "material_grid_resolution": 256.9}),
    ("grid_bad", {**BASE, "material_grid_resolution": 100}),
    ("grid_text", {**BASE, "material_grid_resolution": "big"}),
    ("grid_list", {**BASE, "material_grid_resolution": [64]}),
    ("materials_dir", {**BASE, "materials_dir": "materials"}),
    ("white_second", {"selected_materials": ["PLA Red", "PLA White"]}),
    ("backing", {**BASE, "material_backing_material_dir_name": "custom params"}),
    ("backing_dynamic", {**BASE, "material_backing_material_dir_name": "custom params", "material_dynamic_layer_count_enabled": True}),
    ("backing_selected", {**BASE, "material_backing_material_dir_name": "PLA Red"}),
    ("backing_missing", {**BASE, "material_backing_material_dir_name": "missing dir"}),
    ("revisions", {**BASE, "selected_material_revisions": "captured"}),
    ("revisions_empty", {**BASE, "selected_material_revisions": []}),
    ("revisions_changed", {**BASE, "selected_material_revisions": "changed"}),
    ("revisions_count", {**BASE, "selected_material_revisions": "captured", "material_backing_material_dir_name": "custom params"}),
]
REVISIONS = "selected_material_revisions"


def saved_revisions(kind: str) -> list[dict[str, Any]]:
    """The revisions that a preview of BASE saves; "changed": the second archive had other content."""
    materials = synthesis.load_multiple_materials(BASE["selected_materials"], materials_dir=str(MATERIALS))
    saved = synthesis.capture_locked_material_revisions(materials)
    if kind == "changed":
        saved[1]["content_hash"] = "0" * 64
    return saved


STAGE_CTX = {
    "image_path": "picture.png", "lut_path": None, "color_mode": "4-Color (RYBW)", "modeling_mode": "high-fidelity",
    "material_source": "material_archive",
}
STAGE_CASES: list[tuple[str, dict[str, Any]]] = [
    ("ok", {**STAGE_CTX, **BASE}),
    ("error", {**STAGE_CTX, "selected_materials": []}),
    ("backing_index", {**STAGE_CTX, **BASE, "material_backing_material_index": 2, "backing_color_id": 1}),
    ("separate_backing", {**STAGE_CTX, **BASE, "separate_backing": True}),
    ("quantize", {**STAGE_CTX, **BASE, "quantize_colors": 3, "modeling_mode": None}),
]


def main() -> None:
    synthesis.MATERIALS_DIR = str(MATERIALS)
    provider.MATERIALS_DIR = str(MATERIALS)
    cases: list[dict[str, Any]] = []
    for _name, ctx in BRANCH_CASES:
        if isinstance(ctx.get(REVISIONS), str):
            ctx[REVISIONS] = saved_revisions(ctx[REVISIONS])
    for name, ctx in BRANCH_CASES:
        if ctx.get("materials_dir") == "materials":
            ctx = {**ctx, "materials_dir": str(MATERIALS)}
        result = run("branch", dict(ctx))
        cases.append({"kind": "branch", "name": name, **result})
    for kind in ("s01", "p01"):
        for name, ctx in STAGE_CASES:
            ctx = dict(ctx)
            if kind == "s01":
                # The coordinator gives S01 a ModelingMode (the Web port: its string value).
                ctx["modeling_mode"] = ModelingMode(ctx["modeling_mode"] or "high-fidelity")
            cases.append({"kind": kind, "name": name, **run(kind, ctx)})
    text = json.dumps(cases, ensure_ascii=False, default=str)
    text = text.replace(json.dumps(str(MATERIALS))[1:-1], "materials")
    for bad in ("/Users/", "/private/", "/var/folders/"):
        if bad in text:
            raise RuntimeError(f"local path in the reference: {bad}")
    inputs = {"branch": [[n, c] for n, c in BRANCH_CASES], "stage": [[n, c] for n, c in STAGE_CASES]}
    save_json(OUT / "cases.json", {"inputs": inputs, "cases": json.loads(text)})
    print(len(cases), "cases")


main()
