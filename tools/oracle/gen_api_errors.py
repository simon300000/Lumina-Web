# SPDX-License-Identifier: AGPL-3.0-only
"""Generate references for ``web/src/core/errors.ts`` and ``web/src/api/errors.ts``.

Run with ``tools/oracle/run.sh python tools/oracle/gen_api_errors.py``.
Every case is ``[class, positional arguments, keyword arguments]``. A class with a dot is a class method.
"""
from __future__ import annotations

import ast
import errno
import inspect
import re
from concurrent.futures.process import BrokenProcessPool
from subprocess import CalledProcessError
from typing import Any

from fastapi import HTTPException
from oracle_common import FIXTURES, UPSTREAM, deterministic, save_json

deterministic()

import core.errors as core_errors
from api import errors as api_errors
from core.material_dynamic_solver import DynamicMaterialCandidateError, DynamicMaterialSolverError
from core.workshop.errors import WorkshopBackendError
from core.zip_budget import ZipBudgetError

SELECTION = {"device_profile_id": "BambuStudio:x", "issues": [{"message": "Choose a plate."}]}

CORE: list[tuple[str, list[Any], dict[str, Any]]] = [
    ("CoreError", ["x"], {}),
    ("CoreError", ["x", "custom_type"], {}),
    *[("ExportStorageError", [code, "/out/a.3mf", "write", "disk", available, number, None], {})
      for code, available, number in (
          ("export_insufficient_storage", 1024, 28), ("export_permission_denied", None, 13),
          ("export_file_in_use", None, 16), ("export_write_failed", None, 5))],
    ("CoreValidationError", ["x"], {}),
    ("SourceImageTooLargeError", [], {}),
    ("SourceImageTooLargeError", ["x"], {}),
    ("CloisonneChamberError", ["x"], {}),
    ("CloisonneSolidError", ["x"], {}),
    ("CloisonneBudgetError", ["x"], {}),
    ("InvalidWireMapError", [], {}),
    ("WireMapRequiredError", [], {}),
    ("CloisonneHoleCompensationError", [], {}),
    ("InvalidSavedTemplateError", ["x"], {}),
    ("MaterialSyncBusyError", [], {}),
    ("MaterialRegistryNetworkError", [], {}),
    ("MaterialRegistryProxyError", ["x"], {}),
    ("MaterialRegistryTimeoutError", [], {}),
    ("MaterialRegistryPackageError", [], {}),
    ("CoatingLayerHeightError", ["x"], {}),
    ("LoopMaterialError", ["x"], {}),
    ("LoopMaterialError.unresolved", [3, "loop_color_missing"], {}),
    ("KeychainPlacementError.detached", [], {}),
    ("KeychainPlacementError.blocked", [], {}),
    ("MaterialArchiveUnavailableError", ["x"], {}),
    ("TemplateSlotCapacityError", [5, 4], {}),
    ("TemplateSlotCapacityError", [5, 4, {"source_slicer": "BambuStudio", "source_version": "2.4"}], {}),
    ("TemplateMaterialMappingError", ["filament_map", 4, 2, "Manual"], {}),
    ("TemplateMaterialMappingError", ["filament_map", 4, 2, "Manual", {"target_slots": 6}], {}),
    ("TemplateLayoutError", [{"field": "f", "other": 1}], {}),
    ("TemplateLayoutError", [{}], {}),
    ("TemplateLayoutError", [{"field": "f", "domain": "hardware", "source_slicer": "OrcaSlicer",
                              "source_version": "2.3"}], {}),
    ("TemplateLayoutError", [{"field": "f", "material_position": 2, "source_slicer": "OrcaSlicer"}], {}),
    ("TemplateHardwareMismatchError", [{"field": "f", "domain": "hardware"}], {}),
    ("NativeMaterialSelectionError", [SELECTION], {}),
    ("ExternalSpoolSelectionError", ["x"], {}),
    ("WipeTowerLayoutError", ["x"], {}),
    ("PuzzleLayoutError", ["x"], {}),
    ("PuzzleLayoutError", ["x", "too_many_plates"], {"plates": 40, "limit": 36}),
    ("CoreDependencyError", ["x"], {}),
    ("CoreProcessingError", ["x"], {}),
    ("PreviewCacheStorageError", ["mask", 10, 5], {}),
    ("PreviewCacheShortWriteError", ["mask", 10, None], {}),
    ("NativeSvgInvalidError", ["x"], {"reason_code": "r"}),
    ("NativeSvgInternalError", ["x"], {"reason_code": "r"}),
    ("CachedPreviewAnalysisError", ["x"], {}),
]

PATHS = [
    "/api/convert/preview", "/api/convert/generate", "/api/convert/generate-large-format",
    "/api/convert/generate-puzzle", "/api/convert/puzzle-layout-preview", "/api/convert/crop",
    "/api/convert/bed-preview", "/api/convert/batch", "/api/convert/glb-status/abc",
    "/api/convert/layer-images/abc", "/api/convert/export-materials", "/api/convert/project-export-materials",
    "/api/convert/color-card", "/api/convert/model-surface/upload", "/api/convert/model-surface-x",
    "/api/convert/replace-color", "/api/convert", "/api/convert/", "/api/system/settings",
    "/api/system/user-settings", "/api/system/bed-model-preview", "/api/system/clear-cache",
    "/api/material-sync/catalog", "/api/preview-resources/x", "/api/extractor/extract", "/api/calibration/generate",
    "/api/lut/list", "/api/vectorize", "/api/vectorizer/x", "/api/workshop/v1/modules", "/api/five-color/query",
    "/api/slicer/detect", "/api/feedback", "/api/projects/open", "/api/single-stage/x", "/api/health", "/api", "/", "",
]


def http(exc: BaseException, context: str) -> dict[str, Any]:
    mapped = api_errors.to_http_exception(exc, context)
    return {"context": context, "status": mapped.status_code, "detail": mapped.detail}


def core_case(name: str, args: list[Any], kwargs: dict[str, Any]) -> dict[str, Any]:
    target: Any = core_errors
    for part in name.split("."):
        target = getattr(target, part)
    exc = target(*args, **kwargs)
    return {
        "class": name, "args": args, "kwargs": kwargs, "name": type(exc).__name__, "message": str(exc),
        "error_type": exc.error_type, "fields": vars(exc),
        "bases": [item.__name__ for item in type(exc).__mro__[1:-1]],
        "http": http(exc, "export"),
    }


def other_cases() -> list[dict[str, Any]]:
    """Errors that are not in core/errors.py."""
    cases: list[tuple[str, BaseException, list[str]]] = [
        ("MemoryError", MemoryError("x"), ["export"]),
        ("ENOMEM", OSError(errno.ENOMEM, "Cannot allocate memory"), ["export"]),
        ("ENOSPC", OSError(errno.ENOSPC, "No space left on device"), ["export", "material_sync"]),
        ("EBUSY", OSError(errno.EBUSY, "Resource busy"), ["project"]),
        ("PermissionError", PermissionError(errno.EACCES, "Permission denied"), ["project"]),
        ("PermissionErrorText", PermissionError("x"), ["project"]),
        ("OSError", OSError("x"), ["project"]),
        ("FileNotFoundError", FileNotFoundError(errno.ENOENT, "No such file or directory"), ["project"]),
        ("TimeoutError", TimeoutError("x"), ["export", "material_sync"]),
        ("ConnectionError", ConnectionError("x"), ["export", "material_sync"]),
        ("BrokenProcessPool", BrokenProcessPool("x"), ["preview", "export"]),
        ("CalledProcessError", CalledProcessError(1, "x"), ["preview", "export"]),
        ("ValueError", ValueError("x"), ["export", "api"]),
        ("ZipBudgetError", ZipBudgetError("too large", "zip_archive_too_large"), ["export"]),
        ("WorkshopNotFound", WorkshopBackendError("task-not-found", "x"), ["workshop"]),
        ("WorkshopOther", WorkshopBackendError("other", "x"), ["workshop"]),
        ("DynamicMaterialSolverError", DynamicMaterialSolverError("x"), ["preview"]),
        ("DynamicNoCandidate", DynamicMaterialCandidateError(
            "x", layer_count=3, phase="exact_search", target_srgb=(1, 2, 3)), ["preview"]),
        ("DynamicUnavailable", DynamicMaterialCandidateError("x", layer_count=3, phase="catalog"), ["preview"]),
    ]
    return [{"case": name, **http(exc, context)} for name, exc, contexts in cases for context in contexts]


def expired_messages() -> list[str]:
    """Patterns of every text that upstream passes to ``preview_session_expired``, found in its source.

    The tests use them to convert references of older routes (``web/test/support/old_errors.ts``).
    """
    trees = [ast.parse(path.read_text("utf-8")) for path in sorted((UPSTREAM / "api").rglob("*.py"))]
    constants: dict[str, list[str]] = {}
    for tree in trees:
        for node in tree.body:
            if isinstance(node, ast.Assign) and isinstance(node.targets[0], ast.Name):
                constants.setdefault(node.targets[0].id, []).extend(patterns(node.value, {}))
            elif isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name) and node.value is not None:
                constants.setdefault(node.target.id, []).extend(patterns(node.value, {}))
    found: set[str] = set()
    for tree in trees:
        for node in ast.walk(tree):
            if isinstance(node, ast.Call) and getattr(node.func, "id", "") == "preview_session_expired" and node.args:
                found.update(patterns(node.args[0], constants))
    return sorted(found)


def patterns(node: ast.expr, constants: dict[str, list[str]]) -> list[str]:
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return [f"^{re.escape(node.value)}$"]
    if isinstance(node, ast.JoinedStr):
        return ["^" + "".join(re.escape(str(part.value)) if isinstance(part, ast.Constant) else ".+"
                               for part in node.values) + "$"]
    if isinstance(node, ast.IfExp):
        return patterns(node.body, constants) + patterns(node.orelse, constants)
    if isinstance(node, ast.Name):
        return constants.get(node.id, [])
    return []


def detail(exc: HTTPException) -> dict[str, Any]:
    return {"status": exc.status_code, "detail": exc.detail}


defined = {name for name, item in vars(core_errors).items()
           if inspect.isclass(item) and issubclass(item, core_errors.CoreError)}
missing = defined - {name.split(".")[0] for name, _, _ in CORE}
if missing:
    raise SystemExit(f"no case for {sorted(missing)}")

save_json(FIXTURES / "engine" / "api_errors.json", {
    "core": [core_case(*case) for case in CORE],
    "other": other_cases(),
    "expired_messages": expired_messages(),
    "stages": {path: api_errors.processing_stage(path) for path in PATHS},
    "preview_session_expired": detail(api_errors.preview_session_expired()),
    "preview_session_expired_message": detail(api_errors.preview_session_expired("m")),
    "internal_processing_error": detail(api_errors.internal_processing_error("export")),
    "editor_project_error": [
        detail(api_errors.editor_project_error(ValueError("bad"))),
        detail(api_errors.editor_project_error(ValueError("bad"), exporting=True)),
        detail(api_errors.editor_project_error(OSError(errno.ENOSPC, "full"))),
    ],
})
