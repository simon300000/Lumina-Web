# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for the converter request/response schemas (api/schemas/converter.py,
dynamic_material.py, the converter classes of responses.py, dynamic_material_settings.py and
dynamic_material_response.py).

Run: tools/oracle/run.sh python tools/oracle/gen_converter_schemas.py

Only the original Pydantic classes and functions are called, with inputs made here. Requests are
validated like FastAPI does (``model_validate(value, from_attributes=True)``, as in gen_engine.py).
The result of a model is recorded as the fields that differ from the model's defaults (the
output of its minimal valid input) plus ``model_fields_set``; errors keep ``type``, ``loc`` and
``msg`` in the original order (the 422 body of web/src/api/app.ts has no ``input``).

JSON cannot carry what Python values can, so the files use these encodings:
  {"$float": "nan"|"inf"|"-inf"}  non-finite float
  {"$set": [...]}                 Python set, sorted
  {"$model": name, "fields_set": [...], "fields": {...}}  a validated model, nested ones included
JavaScript cannot tell 1 from 1.0. Inputs therefore never contain integral floats (checked below),
and the type of an integral output number (int or float) is not recorded.
"""
from __future__ import annotations

import json
import math
import types
import typing
from enum import Enum
from typing import Annotated, Any, Literal, Union, get_args, get_origin

from pydantic import BaseModel, TypeAdapter, ValidationError

import api.schemas.converter as C
import api.schemas.dynamic_material as D
import api.schemas.responses as R
from api.dynamic_material_response import dynamic_material_result_from_cache
from api.dynamic_material_settings import normalize_dynamic_material_settings
from config import normalize_svg_pixels_per_mm
from oracle_common import FIXTURES, deterministic, save_json, write_manifest

OUT = FIXTURES / "converter-schemas"
NAN, INF = float("nan"), float("inf")

# Classes that inherit LutSourceSelection (api/schemas/lut.py, ported by lutcore).
LUT_CLASSES = [
    "ConvertPreviewRequest", "ConvertGenerateRequest", "LargeFormatConvertGenerateRequest",
    "LargeFormatGenerateRequest", "PuzzleGenerateRequest", "ConvertBatchRequest",
]
LUT_FIELDS = ["source_kind", "lut_name", "lut_names", "material_type", "vendor", "db_names"]

MODEL_NAMES = [
    # converter.py, in file order
    "ColorReplacementItem", "VirtualMaterial", "FridgeMagnetItem", "SvgHoleCompensationOptions",
    "CloisonneOptions", "ConvertPreviewRequest", "RecipeOverrideItem", "CoatingMaterialReference", "ConvertGenerateRequest",
    "LargeFormatGenerateRequest", "LargeFormatConvertGenerateRequest", "PuzzleLayoutPreviewRequest",
    "PuzzleGenerateRequest", "ConvertBatchRequest", "ColorReplaceRequest", "ColorReplacePair",
    "ColorReplaceBatchRequest", "FreeColorMutationRequest", "FreeColorMutationResponse",
    "EditorCommitResult", "EditorCommitStatusResponse", "ResetReplacementsRequest", "RecipePredictRequest",
    "SimilarRecipesRequest", "RecipeOverrideApplyRequest", "RegionRecipeRequest", "ColorMergePreviewRequest",
    "ColorHighlightRequest", "ColorHighlightResponse", "SourceColorPickRequest", "SourceColorPickResponse",
    "SelectionPoint", "SelectionMutationRequest", "SelectionComponentItem", "SelectionDocumentResponse",
    "RegionDetectRequest", "RegionDetectResponse", "RegionReplaceRequest", "RegionReplaceBatchItem",
    "RegionReplaceBatchRequest", "RegionRequantizeTarget", "RegionRequantizeRequest",
    "ReplacementHistoryRequest", "ReplacementHistoryResponse", "RegionReplaceResponse",
    "CleanupSessionFilesRequest", "CleanupSessionFilesResponse", "KeychainAnchorRequest",
    "KeychainAnchorResponse", "VectorPreviewRendererRequest", "VectorPreviewRendererResponse",
    "OutlineFrameRequest", "BedSizeItem", "BedSizeListResponse", "GradientMaterialColour", "GradientRegionItem",
    "GradientGroupItem", "GradientGroupsResponse",
    # dynamic_material.py
    "DynamicMaterialLayerCapOptionResponse", "DynamicMaterialRecipeResponse",
    "MaterialLayerBenefitPointResponse", "DynamicMaterialResultResponse",
    # responses.py (only the classes used by the converter routes)
    "RecipePredictResponse", "SimilarRecipeItem", "SimilarRecipesResponse", "RecipeOverrideApplyResponse",
    "RegionRecipeEntry", "RegionRecipeResponse", "PerformanceTimingResponse", "PreviewResponse",
    "ColorReplaceResponse", "MergePreviewResponse", "GenerateResponse", "PuzzleLayoutPreviewResponse",
    "PuzzleGenerateResponse", "LargeFormatGenerateResponse", "BatchItemResult", "WarningEntry",
    "BatchPreviewItem", "BatchResponse", "WireMapUploadResponse", "HeightmapUploadResponse", "CropResponse",
    "AutoDetectColorsResponse", "ResetReplacementsResponse",
]


def find_model(name: str) -> type[BaseModel]:
    for module in (C, D, R):
        if hasattr(module, name):
            return getattr(module, name)
    raise KeyError(name)


MODELS = {name: find_model(name) for name in MODEL_NAMES}

# ---------------------------------------------------------------- minimal valid inputs

HEX = "#00ff00"
OPTION = {
    "max_effective_layer_count": 5, "actual_layer_count": 5, "matched_srgb": [1, 2, 3],
    "actual_recipe_top_to_bottom": [0, 1, 0, 1, 0], "print_recipe_top_to_bottom": [0, 1, 0, 1, 0], "delta_e00": 0.5,
}


def recipe_response(**changes: Any) -> dict[str, Any]:
    """A valid DynamicMaterialRecipeResponse: five actual layers, one padding layer, caps 5 and 6."""
    option5 = {**OPTION, "print_recipe_top_to_bottom": [0, 1, 0, 1, 0, 2]}
    option6 = {**option5, "max_effective_layer_count": 6}
    value = {
        "target_srgb": [4, 5, 6], "matched_srgb": [1, 2, 3], "actual_layer_count": 5, "padding_layer_count": 1,
        "actual_recipe_top_to_bottom": [0, 1, 0, 1, 0], "print_recipe_top_to_bottom": [0, 1, 0, 1, 0, 2],
        "selected_delta_e00": 0.5, "best_range_delta_e00": 0.25, "fixed_max_delta_e00": 0.75,
        "delta_e00_sacrifice": 0.125, "layer_cap_options": [option5, option6],
    }
    return {**value, **changes}


def curve_point(cap: int) -> dict[str, Any]:
    return {"max_effective_layer_count": cap, "weighted_mean_delta_e00": 0.5, "marginal_delta_e00_reduction": 0.25}


GRADIENT_COLOUR = {"hex": HEX, "rgb": [0, 255, 0], "pixel_count": 3}
GRADIENT_REGION = {
    "region_index": 1, "pixel_count": 2, "bbox": [0, 0, 2, 2], "centroid": [0.5, 0.5],
    "material_breakdown": [GRADIENT_COLOUR],
}
GRADIENT_GROUP = {
    "group_index": 1, "total_pixel_count": 5, "material_colour_count": 2,
    "material_colours": [GRADIENT_COLOUR, GRADIENT_COLOUR], "representative_hex": HEX,
    "representative_rgb": [0, 255, 0], "boundary_pair_count": 1, "regions": [GRADIENT_REGION],
}
SELECTION_DOCUMENT = {
    "selection_revision": 1, "content_revision": 2, "selected_pixel_count": 3, "selected_component_count": 1,
}
RECIPE_OVERRIDE = {"region_id": "r1", "recipe": [0, 1]}
LUT = {"lut_name": "x"}
PREDICT = {"session_id": "s", "recipe": [0, 1], "color_layers": 2, "layer_height_mm": 0.08}
FRIDGE = {
    "id": "m1", "shape": "round", "preset_key": "p", "diameter_mm": 5, "thickness_mm": 2,
    "center_x_mm": 0, "center_y_mm": 0,
}
HEADLINE = {"status": "ok", "message": "m"}

BASES: dict[str, dict[str, Any]] = {
    "ColorReplacementItem": {"quantized_hex": "#000000", "matched_hex": "#111111", "replacement_hex": "#222222"},
    "VirtualMaterial": {"name": "Black", "hex": "#000000"},
    "FridgeMagnetItem": FRIDGE,
    "SvgHoleCompensationOptions": {},
    "CloisonneOptions": {},
    "ConvertPreviewRequest": LUT,
    "RecipeOverrideItem": RECIPE_OVERRIDE,
    "CoatingMaterialReference": {"source": "palette", "key": "k"},
    "ConvertGenerateRequest": LUT,
    "LargeFormatConvertGenerateRequest": LUT,
    "LargeFormatGenerateRequest": {"params": LUT},
    "PuzzleLayoutPreviewRequest": {"target_height_mm": 100},
    "PuzzleGenerateRequest": {"target_height_mm": 100, "params": LUT},
    "ConvertBatchRequest": {"params": LUT},
    "ColorReplaceRequest": {"session_id": "s", "selected_color": "#000000", "replacement_color": "#ffffff"},
    "ColorReplacePair": {"selected_color": "#000000", "replacement_color": "#ffffff"},
    "ColorReplaceBatchRequest": {"session_id": "s"},
    "FreeColorMutationRequest": {"session_id": "s", "action": "toggle"},
    "FreeColorMutationResponse": {},
    "EditorCommitResult": {},
    "EditorCommitStatusResponse": {"status": "pending", "operation_id": "o"},
    "ResetReplacementsRequest": {"session_id": "s"},
    "RecipePredictRequest": PREDICT,
    "SimilarRecipesRequest": {"session_id": "s", "target_color": "#aabbcc"},
    "RecipeOverrideApplyRequest": PREDICT,
    "RegionRecipeRequest": {"session_id": "s"},
    "ColorMergePreviewRequest": {"session_id": "s"},
    "ColorHighlightRequest": {"session_id": "s", "color_hexes": [HEX]},
    "ColorHighlightResponse": {"preview_url": "u"},
    "SourceColorPickRequest": {"session_id": "s", "x": 0, "y": 0},
    "SourceColorPickResponse": {"source_matched_hex": HEX, "quantized_hex": HEX},
    "SelectionPoint": {"x": 0, "y": 0},
    "SelectionMutationRequest": {
        "session_id": "s", "operation": "clear", "base_selection_revision": 0, "content_revision": 0,
    },
    "SelectionComponentItem": {
        "label": 1, "region_id": "r", "color_hex": HEX, "pixel_count": 2, "bbox": [0, 0, 1, 1], "anchor": [0, 0],
    },
    "SelectionDocumentResponse": SELECTION_DOCUMENT,
    "RegionDetectRequest": {"session_id": "s", "x": 0, "y": 0},
    "RegionDetectResponse": {"region_id": "r", "color_hex": HEX, "pixel_count": 1},
    "RegionReplaceRequest": {"session_id": "s", "replacement_color": HEX},
    "RegionReplaceBatchItem": {"replacement_color": HEX},
    "RegionReplaceBatchRequest": {"session_id": "s", "items": [{"replacement_color": HEX}]},
    "RegionRequantizeTarget": {"gradient_group_index": 1, "gradient_region_index": 1},
    "RegionRequantizeRequest": {
        "session_id": "s", "targets": [{"gradient_group_index": 1, "gradient_region_index": 1}],
        "local_quantize_colors": 12,
    },
    "ReplacementHistoryRequest": {"session_id": "s", "action": "undo"},
    "ReplacementHistoryResponse": {"action": "undo", "preview_url": "u"},
    "RegionReplaceResponse": {"preview_url": "u"},
    "CleanupSessionFilesRequest": {"session_id": "s"},
    "CleanupSessionFilesResponse": {},
    "KeychainAnchorRequest": {
        "session_id": "s", "width": 4, "length": 8, "hole": 2, "angle": 0, "preset": "top-center",
    },
    "KeychainAnchorResponse": {"x": 0.5, "y": 0.5},
    "VectorPreviewRendererRequest": {"session_id": "s"},
    "VectorPreviewRendererResponse": {"session_id": "s", "job_token": "j", "requested_renderer": "segmented"},
    "OutlineFrameRequest": {
        "editor_content_revision": 0, "width": 2, "pitch": 0.08, "backing": 1.6, "optical": 0.4, "face": "down",
        "scale_x": 1, "scale_y": 1,
    },
    "BedSizeItem": {"label": "b", "width_mm": 256, "height_mm": 256},
    "BedSizeListResponse": {"beds": []},
    "GradientMaterialColour": GRADIENT_COLOUR,
    "GradientRegionItem": GRADIENT_REGION,
    "GradientGroupItem": GRADIENT_GROUP,
    "GradientGroupsResponse": {"session_id": "s"},
    "DynamicMaterialLayerCapOptionResponse": OPTION,
    "DynamicMaterialRecipeResponse": recipe_response(),
    "MaterialLayerBenefitPointResponse": curve_point(5),
    "DynamicMaterialResultResponse": {},
    "RecipePredictResponse": {**HEADLINE, "source": "lut"},
    "SimilarRecipeItem": {"hex": HEX, "rgb": [0, 255, 0], "delta_e00": 0.5, "recipe": [0], "source": "lut"},
    "SimilarRecipesResponse": {"target_color": HEX},
    "RecipeOverrideApplyResponse": {**HEADLINE, "preview_url": "u", "source": "lut"},
    "RegionRecipeEntry": {"region_id": "r"},
    "RegionRecipeResponse": HEADLINE,
    "PerformanceTimingResponse": {},
    "PreviewResponse": {
        "session_id": "s", **HEADLINE, "preview_url": "u", "palette": [], "dimensions": {},
    },
    "ColorReplaceResponse": {**HEADLINE, "preview_url": "u", "replacement_count": 0},
    "MergePreviewResponse": {
        **HEADLINE, "preview_url": "u", "merge_map": {}, "quality_metric": 0.5, "colors_before": 2,
        "colors_after": 1,
    },
    "GenerateResponse": {**HEADLINE, "download_url": "d"},
    "PuzzleLayoutPreviewResponse": {
        **HEADLINE, "overlay_url": "o", "piece_count": 1, "grid_cols": 1, "grid_rows": 1,
    },
    "PuzzleGenerateResponse": {**HEADLINE, "download_url": "d", "piece_count": 1, "grid_cols": 1, "grid_rows": 1},
    "LargeFormatGenerateResponse": {
        **HEADLINE, "download_url": "d", "tile_count": 1, "grid_cols": 1, "grid_rows": 1,
    },
    "BatchItemResult": {"filename": "f", "status": "ok"},
    "WarningEntry": {"code": "plate-overflow", "message": "m"},
    "BatchPreviewItem": {"url": "u", "filename": "f", "tx_mm": 0.5, "ty_mm": 0.5, "width_mm": 1, "depth_mm": 1},
    "BatchResponse": {**HEADLINE, "results": []},
    "WireMapUploadResponse": {"thumbnail_url": "t", "original_size": [2, 3], "kind": "raster", "warnings": []},
    "HeightmapUploadResponse": {
        **HEADLINE, "thumbnail_url": "t", "original_size": [2, 3], "color_height_map": {}, "warnings": [],
    },
    "CropResponse": {**HEADLINE, "cropped_url": "c", "width": 1, "height": 1},
    "AutoDetectColorsResponse": {"recommended": 1, "max_safe": 2, "unique_colors": 3, "complexity_score": 4},
    "ResetReplacementsResponse": {**HEADLINE, "preview_url": "u"},
}
assert set(BASES) == set(MODEL_NAMES), set(BASES) ^ set(MODEL_NAMES)

# ---------------------------------------------------------------- encoding


def enc(value: Any) -> Any:
    if isinstance(value, BaseModel):
        return {
            "$model": type(value).__name__,
            "fields_set": sorted(value.model_fields_set),
            "fields": {name: enc(value.__dict__[name]) for name in type(value).model_fields},
        }
    if isinstance(value, Enum):
        return enc(value.value)
    if isinstance(value, float):
        if math.isnan(value):
            return {"$float": "nan"}
        if math.isinf(value):
            return {"$float": "inf" if value > 0 else "-inf"}
        assert not (value == 0 and math.copysign(1, value) < 0), "negative zero"
        return value
    if isinstance(value, (set, frozenset)):
        return {"$set": sorted(enc(item) for item in value)}
    if isinstance(value, (list, tuple)):
        return [enc(item) for item in value]
    if isinstance(value, dict):
        assert all(isinstance(key, str) for key in value)
        return {key: enc(item) for key, item in value.items()}
    assert value is None or isinstance(value, (bool, int, str)), type(value)
    return value


def enc_input(value: Any) -> Any:
    """Like enc, and rejects values JavaScript could not tell apart."""
    if isinstance(value, float) and math.isfinite(value):
        assert abs(value) >= 2**53 or value != int(value), f"integral float in input: {value}"
    if isinstance(value, int) and not isinstance(value, bool):
        assert abs(value) <= 2**53, f"integer beyond 2**53: {value}"
    if isinstance(value, dict):
        return {key: enc_input(item) for key, item in value.items()}
    if isinstance(value, list):
        items = [enc_input(item) for item in value]
        if len(items) > 100 and all(item == items[0] for item in items):
            return {"$repeat": [items[0], len(items)]}  # a list of identical items, see the header
        return items
    return enc(value)


def error_list(error: ValidationError) -> list[dict[str, Any]]:
    return [{"type": item["type"], "loc": list(item["loc"]), "msg": item["msg"]} for item in error.errors()]


def raised(error: Exception) -> dict[str, str]:
    return {"type": type(error).__name__, "message": str(error)}


# ---------------------------------------------------------------- model cases

DEFAULTS: dict[str, Any] = {}
cases: list[dict[str, Any]] = []
lut_cases: list[dict[str, Any]] = []


def run_model(name: str, value: Any) -> dict[str, Any]:
    try:
        model = MODELS[name].model_validate(value, from_attributes=True)
    except ValidationError as error:
        return {"errors": error_list(error)}
    except Exception as error:  # a validator that raises something else than ValueError
        return {"raises": raised(error)}
    out = enc(model)
    defaults = DEFAULTS[name]["fields"]
    changed = {
        key: item for key, item in out["fields"].items()
        if json.dumps(item, sort_keys=False) != json.dumps(defaults[key], sort_keys=False)
    }
    return {"fields_set": out["fields_set"], "changed": changed}


def add(name: str, value: Any, *, pending: bool = False) -> dict[str, Any]:
    case = {"model": name, "input": enc_input(value), **run_model(name, value)}
    (lut_cases if pending else cases).append(case)
    return case


def init_defaults() -> None:
    for name in MODEL_NAMES:
        model = MODELS[name].model_validate(BASES[name], from_attributes=True)
        DEFAULTS[name] = enc(model)


# ---------------------------------------------------------------- generic per-field probes


def strip_bounds(metadata: Any) -> dict[str, Any]:
    found: dict[str, Any] = {}
    for item in metadata:
        for key in ("ge", "gt", "le", "lt", "min_length", "max_length", "pattern"):
            value = getattr(item, key, None)
            if value is not None:
                found[key] = value
        inner = getattr(item, "metadata", None)
        if inner:
            found.update(strip_bounds(inner))
    return found


def analyze(annotation: Any, metadata: tuple = ()) -> dict[str, Any]:
    while get_origin(annotation) is Annotated:
        arguments = get_args(annotation)
        annotation, metadata = arguments[0], (*metadata, *arguments[1:])
    origin, arguments = get_origin(annotation), get_args(annotation)
    if origin in (Union, types.UnionType):
        rest = [item for item in arguments if item is not type(None)]
        if len(rest) == 1:
            return {**analyze(rest[0], metadata), "nullable": True}
        return {"kind": "union", "nullable": len(rest) != len(arguments), "bounds": {},
                "choices": [analyze(i) for i in rest]}
    info: dict[str, Any] = {"nullable": False, "bounds": strip_bounds(metadata)}
    if annotation is bool:
        info["kind"] = "bool"
    elif annotation is int:
        info["kind"] = "int"
    elif annotation is float:
        info["kind"] = "float"
    elif annotation is str:
        info["kind"] = "str"
    elif annotation in (Any, object):
        info["kind"] = "any"
    elif origin is Literal:
        info.update(kind="literal", values=list(arguments))
    elif isinstance(annotation, type) and issubclass(annotation, Enum):
        info.update(kind="literal", values=[member.value for member in annotation])
    elif isinstance(annotation, type) and issubclass(annotation, BaseModel):
        info.update(kind="model", model=annotation.__name__)
    elif origin is list:
        info.update(kind="list", item=analyze(arguments[0]))
    elif origin is set:
        info.update(kind="set", item=analyze(arguments[0]))
    elif origin is tuple:
        if len(arguments) == 2 and arguments[1] is Ellipsis:
            info.update(kind="tuple_of", item=analyze(arguments[0]))
        else:
            info.update(kind="tuple", items=[analyze(item) for item in arguments])
    elif origin is dict:
        info.update(kind="dict", item=analyze(arguments[1]))
    elif annotation is dict:
        info.update(kind="dict", item={"kind": "any", "nullable": False, "bounds": {}})
    else:
        raise TypeError(f"unsupported annotation {annotation!r}")
    return info


def number_bounds(info: dict[str, Any]) -> tuple[float | None, float | None]:
    bounds = info["bounds"]
    low = bounds.get("ge", bounds.get("gt"))
    high = bounds.get("le", bounds.get("lt"))
    return low, high


def plain(value: float) -> float | int:
    return int(value) if value == int(value) else value


def sample(info: dict[str, Any]) -> Any:
    """A valid JSON value for the type."""
    kind, bounds = info["kind"], info["bounds"]
    if kind in ("int", "float"):
        low, high = number_bounds(info)
        value = 1 if kind == "int" else 1.5
        if low is not None and (value < low or ("gt" in bounds and value <= low)):
            value = (low + 1 if kind == "int" else low + 0.5) if "gt" in bounds else low
        if high is not None and (value > high or ("lt" in bounds and value >= high)):
            value = high - 1 if "lt" in bounds else high
        return plain(value) if kind == "int" else (plain(value) if value == int(value) else value)
    if kind == "bool":
        return True
    if kind == "str":
        if "pattern" in bounds:
            return HEX if "#" in bounds["pattern"] and "?" not in bounds["pattern"] else "aabbcc"
        return "a" * max(1, bounds.get("min_length", 1))
    if kind == "literal":
        return info["values"][0]
    if kind == "model":
        return BASES[info["model"]]
    if kind in ("list", "set", "tuple_of"):
        count = max(1, bounds.get("min_length", 1))
        return [sample(info["item"]) for _ in range(count)]
    if kind == "tuple":
        return [sample(item) for item in info["items"]]
    if kind == "dict":
        return {"a": sample(info["item"])}
    if kind == "union":
        return sample(info["choices"][0])
    return 1


def cheap_item(info: dict[str, Any]) -> Any:
    """A valid element that is small even when repeated 10000 times."""
    item = info["item"]
    if item["kind"] == "model":
        return {"x": 0, "y": 0} if item["model"] == "SelectionPoint" else BASES[item["model"]]
    if item["kind"] == "list":
        return []
    return sample(item)


def wrong(info: dict[str, Any]) -> Any:
    kind = info["kind"]
    if kind in ("list", "set", "tuple", "tuple_of", "dict", "model"):
        return "x"
    return [] if kind != "any" else None


def number_probes(info: dict[str, Any]) -> list[Any]:
    kind, bounds = info["kind"], info["bounds"]
    values: list[Any] = [None, "x", "5", True, [], NAN, INF]
    if kind == "int":
        values += [1.5, 2**40]
    else:
        values += [1.5, 0.25, " 1.5 "]
    for key in ("ge", "gt", "le", "lt"):
        if key not in bounds:
            continue
        limit = bounds[key]
        if kind == "int":
            values += [limit - 1, limit, limit + 1]
        else:
            values += [plain(limit), plain(math.nextafter(limit, -INF)), plain(math.nextafter(limit, INF))]
    out, seen = [], set()
    for value in values:
        key = (type(value).__name__, repr(value))
        if key not in seen:
            seen.add(key)
            out.append(value)
    return out


def str_probes(info: dict[str, Any]) -> list[Any]:
    bounds = info["bounds"]
    values: list[Any] = [None, 1, [], "", " ", "x", "  x  ", "é中\U0001f600"]
    if "min_length" in bounds:
        values += ["a" * max(0, bounds["min_length"] - 1), "a" * bounds["min_length"]]
    if "max_length" in bounds:
        values += ["a" * bounds["max_length"], "a" * (bounds["max_length"] + 1)]
        if bounds["max_length"] <= 64:
            values += ["\U0001f600" * bounds["max_length"], "\U0001f600" * (bounds["max_length"] + 1)]
    if "pattern" in bounds:
        values += [
            HEX, "00ff00", "#00ff0", "#00ff00\n", "#00gg00", "#0Aa0Bb", "#00ff00 ", "abcdef", "ABCDEF", "#0000000",
            "aabbcc", "#AABBCC", "#００００００",
        ]
    return values


def literal_probes(info: dict[str, Any]) -> list[Any]:
    values = list(info["values"])
    first = values[0]
    extra: list[Any] = [None, 1, True, [], "nope", ""]
    if isinstance(first, str):
        extra += [first + " ", " " + first, first.upper(), first.title()]
    return values + [v for v in extra if v not in values]


def probes(info: dict[str, Any]) -> list[Any]:
    kind, bounds = info["kind"], info["bounds"]
    if kind in ("int", "float"):
        return number_probes(info)
    if kind == "bool":
        return [None, 0, 1, 2, -1, "0", "1", "yes", "no", "True", "off", "maybe", "", [], 1.5, "T"]
    if kind == "str":
        return str_probes(info)
    if kind == "literal":
        return literal_probes(info)
    if kind == "any":
        return [None, 1, "x", [], {"a": 1}]
    if kind == "union":
        return [None, 1, "x", "plate-overflow", [], True, 1.5, {}]
    if kind in ("list", "set", "tuple_of"):
        item = info["item"]
        good = sample(item)
        values: list[Any] = [None, "x", {}, True, [], [None], [good], [good, good], [wrong(item)]]
        if kind == "set":
            values += [["a", "a"], ["a", "b", "a"], [1], ["a", 1], {"a": 1}]
        if item["kind"] == "model":
            values += [[{}], [{"unknown": 1}]]
        if item["kind"] == "list":
            values += [[[good]]]
        if item["kind"] == "float":
            values += [[0.5, 1.5, 2.5], [0.5, 1.5, 2.5, 3.5], [0.5], ["1.5"], [NAN]]
        if "min_length" in bounds:
            low = bounds["min_length"]
            values += [[good] * (low - 1), [good] * low]
        if "max_length" in bounds:
            high = bounds["max_length"]
            cheap = cheap_item(info)
            if high <= 50:
                values += [[good] * high, [good] * (high + 1), [cheap] * (high + 2)]
            else:
                values += [[cheap] * (high + 1)]
        return values
    if kind == "tuple":
        good = sample(info)
        return [None, "x", {}, [], good, good[:-1], good + [good[0]], [None] * len(good), ["x"] * len(good),
                good + [good[0], good[0]], [NAN] * len(good), [INF] * len(good)]
    if kind == "dict":
        item = info["item"]
        good = sample(item)
        return [None, "x", [], 1, {}, {"a": good}, {"a": good, "b": good}, {"a": None}, {"a": "x"}, {"a": []},
                {"a": NAN}, {"a": INF}, {"": good}, {"#00ff00": good}]
    if kind == "model":
        base = BASES[info["model"]]
        values = [None, "x", [], 1, True, {}, base, {**base, "unknown": 1}]
        if info["model"] in LUT_CLASSES:
            values = [v for v in values if v not in ({}, )]
        return values
    return []


def short_probes(info: dict[str, Any]) -> list[Any]:
    """For a field whose type was probed completely before: its own limits and a few wrong values."""
    kind, bounds = info["kind"], info["bounds"]
    full = probes(info)
    if kind in ("int", "float"):
        limits = number_probes(info)[7 + (2 if kind == "int" else 3):]  # after the fixed first values
        return [None, "x", *([NAN] if kind == "float" else []), *limits]
    if kind == "str":
        return [None, "", "x", *str_probes(info)[8:]]
    if kind == "literal":
        return full
    if kind == "bool":
        return [None, 1, "maybe"]
    if kind in ("list", "set", "tuple_of"):
        item = info["item"]
        good = sample(item)
        values: list[Any] = [None, [good], [wrong(item)]]
        extra = [value for value in full if isinstance(value, list) and len(value) > 2 and value != [good, good]]
        return values + extra
    return full[:3] + [sample(info)]


def signature(info: dict[str, Any]) -> str:
    return json.dumps(info, sort_keys=True, default=repr)


def field_cases(name: str) -> None:
    model = MODELS[name]
    base = BASES[name]
    skip = set(LUT_FIELDS) if name in LUT_CLASSES else set()
    parents = [parent for parent in model.__mro__[1:] if parent.__name__ in MODEL_NAMES]
    for field_name, field in model.model_fields.items():
        if field_name in skip:
            continue
        if parents and field_name not in model.__dict__.get("__annotations__", {}):
            continue  # inherited unchanged: probed in the parent class
        info = analyze(field.annotation, tuple(field.metadata))
        key = signature(info) + ("|required" if field.is_required() else "")
        if field.is_required() and field_name in base:
            rest = {k: v for k, v in base.items() if k != field_name}
            add(name, rest)
        seen = SEEN.get(key, 0)
        SEEN[key] = seen + 1
        # The first field of a type gets every probe, later fields of the same type only their own limits.
        for value in probes(info) if seen == 0 else short_probes(info):
            add(name, {**base, field_name: value})


SEEN: dict[str, int] = {}


def generic_cases() -> None:
    for name in MODEL_NAMES:
        base = BASES[name]
        add(name, base)
        for value in (None, "x", 1, [], True, 1.5):
            add(name, value)
        add(name, {}, pending=name in DIRECT_LUT)
        add(name, {**base, "unknown_field": 1, "zzz": {"a": [1]}})
        model = MODELS[name]
        skip = set(LUT_FIELDS) if name in LUT_CLASSES else set()
        # Every field is wrong at once: the errors must come in field order.
        value = dict(base)
        for field_name, field in model.model_fields.items():
            if field_name in skip:
                continue
            info = analyze(field.annotation, tuple(field.metadata))
            if info["kind"] != "any":
                value[field_name] = wrong(info)
        add(name, value)
        field_cases(name)


# ---------------------------------------------------------------- hand-written cases

DIRECT_LUT = ["ConvertPreviewRequest", "ConvertGenerateRequest", "LargeFormatConvertGenerateRequest"]
GENERATE = ["ConvertGenerateRequest", "LargeFormatConvertGenerateRequest"]
SINGLE = {"separate_backing": True, "structure_mode": "Single-sided"}


def gen(**changes: Any) -> dict[str, Any]:
    return {**LUT, **changes}


def magnets(*thickness: Any) -> list[dict[str, Any]]:
    return [{**FRIDGE, "id": f"m{index}", "thickness_mm": value} for index, value in enumerate(thickness)]


def fridge_thickness_values() -> list[Any]:
    values: list[Any] = [0.04, 0.08, 0.4, 0.5, 0.68, 0.72, 1, 1.2, 1.3, 2, 2.6, 3, 3.6, 3.64, 5.6, 7.7, 9, 9.6]
    for step in range(6, 121, 5):
        edge = 0.08 * step - 0.4
        values += [plain(edge), plain(math.nextafter(edge, -INF)), plain(math.nextafter(edge, INF))]
    return [value for value in values if 0 < value <= 9.6]


def direct_special() -> None:
    # Dynamic material validators, shared by the three classes.
    dynamic = [
        {"material_dynamic_layer_count_enabled": True},
        {"material_dynamic_layer_count_enabled": True, "hue_weight": 0.5},
        {"material_dynamic_layer_count_enabled": True, "hue_weight": 1e-12},
        {"material_dynamic_layer_count_enabled": True, "hue_weight": 2e-12},
        {"material_dynamic_layer_count_enabled": True, "hue_weight": 1e-13},
        {"material_dynamic_layer_count_enabled": True, "hue_weight": 1},
        {"material_dynamic_layer_count_enabled": False, "hue_weight": 0.5},
        {"material_min_layer_count": 10, "material_max_layer_count": 5},
        {"material_min_layer_count": 7, "material_max_layer_count": 7},
        {"material_min_layer_count": 30, "material_max_layer_count": 30},
        {"material_min_layer_count": 31}, {"material_max_layer_count": 4},
        {"material_dynamic_layer_count_enabled": True, "material_min_layer_count": 10,
         "material_max_layer_count": 5, "hue_weight": 0.5},
        {"material_min_layer_count": "7", "material_max_layer_count": "8"},
        {"material_min_layer_count": True}, {"material_max_layer_count": 7.5},
        {"material_delta_e00_tolerance": 5}, {"material_delta_e00_tolerance": 0},
        {"material_delta_e00_tolerance": "2.5"}, {"material_delta_e00_tolerance": 5.000000000000001},
        {"material_dynamic_layer_count_enabled": "yes", "material_min_layer_count": 6},
        {"material_dynamic_layer_count_enabled": 0},
    ]
    modes = [
        "8-Color", " 8-Color ", "8-Color ", "　8-Color", "8-color", "8-Color Max", "8-Color\n", "\xa08-Color\xa0",
        "\x1c8-Color", "\x858-Color", "᠎8-Color", " 8-Color ", "8-Color\x00", "8 -Color", "Merged",
        "5-Color Extended", 8, ["8-Color"], None,
    ]
    pixels = [
        2, 50, 2.5, 10.5, 10.25, 2.05, 49.9, 49.95, 33.3, 10.1, 20.3, 2.2, 4.4, 9.9, 5.55, 12.349999999999999,
        10.000000000000002, 49.99999999999999, 1.9999999999999998, 2.0000000000000004, 50.00000000000001,
        0.1, 100, -3, "10.5", " 10.5 ", "1e1", "10.25", "2", "50.0", "abc", "inf", "nan", "1_0", ".5e1",
    ]
    for name in DIRECT_LUT:
        # The subclass shares every validator with its parent: fewer cases.
        step = {"LargeFormatConvertGenerateRequest": 6, "ConvertPreviewRequest": 2}.get(name, 1)
        for changes in dynamic[::step]:
            add(name, gen(**changes))
        for mode in modes[::step]:
            add(name, gen(color_mode=mode))
        for value in pixels[::step]:
            add(name, gen(svg_pixels_per_mm=value))
        # Several errors at once, and the validators that must not run after a field error.
        add(name, gen(target_width_mm=0, color_mode="x", svg_pixels_per_mm=1, quantize_colors=3))
        add(name, gen(material_min_layer_count=10, material_max_layer_count=5, target_width_mm=0))
        add(name, gen(svg_hole_max_area_mm2=-1, svg_hole_max_width_mm=NAN, svg_hole_compensation_enabled="maybe"))
        add(name, gen(svg_hole_compensation_enabled=True, svg_hole_max_area_mm2=0, svg_hole_max_width_mm=0))
    for name in GENERATE:
        separate = {"backing_output": "separate_project", **SINGLE}
        variants = [
            separate, {**separate, "enable_relief": True}, {**separate, "color_mode": "5-Color Extended"},
            {**separate, "separate_backing": False}, {**separate, "structure_mode": "Double-sided"},
            {"backing_output": "separate_project"},
            {"backing_output": "separate_project", "enable_relief": True, "color_mode": "5-Color Extended"},
            {"backing_output": "same_project", "enable_relief": True}, {"backing_output": "other"},
            {"backing_output": None}, {"backing_output": 1},
            {**separate, "material_min_layer_count": 10, "material_max_layer_count": 5},
            {**separate, "enable_relief": True, "backing_infill_density_percent": 50},
            {"enable_relief": True, "backing_infill_density_percent": 99},
            {"enable_relief": True, "backing_infill_density_percent": 100},
            {"enable_relief": True, "backing_infill_density_percent": 5},
            {"enable_relief": True},
            {"enable_relief": False, "backing_infill_density_percent": 5},
            {"enable_relief": True, "backing_infill_density_percent": 99, "material_min_layer_count": 10,
             "material_max_layer_count": 5},
            {"enable_relief": True, "backing_infill_density_percent": 4},
            {"enable_fridge_magnet": True, "fridge_magnets": magnets(3), "enable_relief": True,
             "backing_infill_density_percent": 99},
            {"backing_output": "separate_project", "spacer_thick": 99},
        ]
        for changes in variants:
            add(name, gen(**changes))
        # Fridge magnets raise spacer_thick (and add it to model_fields_set).
        large = name == "LargeFormatConvertGenerateRequest"
        for value in fridge_thickness_values()[::4 if large else 1]:
            add(name, gen(enable_fridge_magnet=True, fridge_magnets=magnets(value)))
        for value in (3, 9.6) if large else (3, 3.6, 5.6, 9.6):
            for spacer in (0.2, 5.6) if large else (0.2, 1.2, 4, 5.6, 10):
                add(name, gen(enable_fridge_magnet=True, fridge_magnets=magnets(value), spacer_thick=spacer))
        for changes in () if large else (
            {"enable_fridge_magnet": True, "fridge_magnets": magnets(2, 5, 3)},
            {"enable_fridge_magnet": True, "fridge_magnets": magnets(5, 2)},
            {"enable_fridge_magnet": True, "fridge_magnets": []},
            {"enable_fridge_magnet": True},
            {"enable_fridge_magnet": False, "fridge_magnets": magnets(9)},
            {"fridge_magnets": magnets(9)},
            {"enable_fridge_magnet": True, "fridge_magnets": magnets(9.6000000001)},
            {"enable_fridge_magnet": True, "fridge_magnets": magnets(3, 0)},
            {"enable_fridge_magnet": "true", "fridge_magnets": magnets(3), "spacer_thick": "2.5"},
            {"enable_fridge_magnet": True, "fridge_magnets": magnets(3), "material_min_layer_count": 10,
             "material_max_layer_count": 5},
            {"enable_fridge_magnet": True, "fridge_magnets": magnets(3), "backing_output": "separate_project"},
            {"enable_fridge_magnet": True, "fridge_magnets": [{**FRIDGE, "diameter_mm": None}]},
            {"enable_fridge_magnet": True, "fridge_magnets": [{**FRIDGE, "width_mm": 3, "height_mm": 3}]},
            {"loop_pos": [1.5, 2.5]}, {"loop_pos": [1.5]}, {"loop_pos": [1.5, 2.5, 3.5]}, {"loop_pos": []},
            {"loop_pos": ["1.5", "2.5"]}, {"loop_pos": [NAN, 1.5]}, {"loop_pos": [1.5, None]},
            {"free_color_set": ["a", "b", "a"]}, {"free_color_set": []}, {"free_color_set": "ab"},
            {"free_color_set": ["a", 1]}, {"free_color_set": [["a"]]}, {"free_color_set": {"a": 1}},
            {"free_color_set": None}, {"free_color_set": ["b", "a", "c", "a"]},
            {"color_height_map": {"#fff": 1.5, "#000": 0.5}}, {"color_height_map": {"#fff": "x"}},
            {"color_height_map": {"#fff": NAN}}, {"color_height_map": {"": 1.5}}, {"color_height_map": []},
            {"native_filament_profiles": {"PLA": "p", "PETG": "q"}}, {"native_filament_profiles": {"PLA": 1}},
            {"native_filament_profiles": {"PLA": None}}, {"native_filament_profiles": []},
            {"coating_material": {"source": "palette", "key": "k"}},
            {"coating_material": {"source": "palette", "key": ""}},
            {"coating_material": {"source": "x", "key": "k", "extra": 1}},
            {"recipe_overrides": [RECIPE_OVERRIDE]}, {"recipe_overrides": [{"region_id": "r", "recipe": []}]},
            {"replacement_regions": [BASES["ColorReplacementItem"]]},
            {"replacement_regions": [{**BASES["ColorReplacementItem"], "source_scope": {"a": [1]}}]},
            {"replacement_regions": [{"quantized_hex": "a"}]},
            {"external_spool_material": ""}, {"external_spool_material": "PLA"},
            {"custom_3mf_template_id": 5}, {"custom_3mf_template_id": ""},
            {"project_revision_file_id": "a" * 128}, {"project_revision_file_id": "a" * 129},
            {"editor_content_revision": 0, "selection_revision": 3}, {"editor_content_revision": -1},
            {"model_threshold": -1, "model_margin": 0.5}, {"model_threshold": "x"}, {"model_threshold": INF},
            {"color_layers": 30, "layer_height_mm": 1}, {"color_layers": 31, "layer_height_mm": 1.0000001},
            {"color_layers": 0, "layer_height_mm": 0},
            {"loop_width": 2, "loop_length": 4, "loop_hole": 1, "loop_angle": -180, "loop_offset_x": 200,
             "loop_offset_y": -200},
            {"loop_width": 10.5, "loop_length": 3.9, "loop_hole": 5.1, "loop_angle": 181, "loop_offset_x": 201},
            {"heightmap_max_height": 0.08}, {"heightmap_max_height": 15 + 10},
            {"heightmap_max_height": 25.000000000000004}, {"heightmap_max_height": 0.07},
            {"loop_position_preset": None}, {"loop_position_preset": ""}, {"height_mode": None},
            {"printer_id": 1}, {"slicer": None}, {"nozzle_size": 0.4}, {"nozzle_size": "0.6"},
        ):
            add(name, gen(**changes))
    # LargeFormatConvertGenerateRequest: target_width_mm may be None and has no upper limit.
    for value in (None, 0.5, 0.4999999999999999, 99999, 1e30, "x", NAN, INF, -INF, "60", 1.5):
        add("LargeFormatConvertGenerateRequest", gen(target_width_mm=value))
    for value in (0.5, 0.49, 10000, 9999.5):
        add("ConvertGenerateRequest", gen(target_width_mm=value))
        add("ConvertPreviewRequest", gen(target_width_mm=value))
    add("LargeFormatConvertGenerateRequest", gen(backing_output="separate_project", **SINGLE))
    add("LargeFormatConvertGenerateRequest", gen(backing_output="separate_project", enable_relief=True, **SINGLE))
    add("LargeFormatConvertGenerateRequest", gen(backing_output="other"))
    add("LargeFormatConvertGenerateRequest", gen(
        backing_output="separate_project", material_min_layer_count=10, material_max_layer_count=5, **SINGLE))
    add("ConvertPreviewRequest", gen(surface_model_file_id="f", surface_selection_json="{}", auto_dynamic_range=True))
    add("ConvertPreviewRequest", gen(color_layers=3, layer_height_mm=0.08, outline_width=0.5, quantize_colors=8192))
    # The same item twice keeps the lists independent (checked in the test as well).


def cloisonne_special() -> None:
    """The nozzle validator reads other fields, also when they are wrong and when the nozzle is not given."""
    on = {"enable_cloisonne": True}
    nozzles = ["0.4", "0.2", "0.6", "0.8", "1", "4", "0.4mm", " 0.4 MM ", "0.4 mm", "0.4mmmm", "mm", "", "x", "0", "-1",
               "nan", "inf", "1e-1", "1_0", ".4", "4e-1mm", 0.4, None]
    variants = [
        *({**on, "nozzle_size": value} for value in nozzles),
        *({**on, "nozzle_size": nozzle, "wire_width_mm": width}
          for nozzle in ("0.4", "0.6", "0.8", "1.2") for width in (0.2, 0.25, 0.4, 0.5, 1.2)),
        on, {**on, "wire_width_mm": 0.2}, {**on, "wire_width_mm": 5, "nozzle_size": "4"},
        {**on, "wire_width_mm": 5, "nozzle_size": "x"}, {"enable_cloisonne": "maybe", "nozzle_size": "x"},
        {"enable_cloisonne": "yes", "nozzle_size": "0.6mm"}, {"nozzle_size": "x"}, {"nozzle_size": "0.4mm"},
        {**on, "nozzle_size": "0.4mm", "svg_hole_compensation_enabled": True, "cloisonne_wire_source": "svg"},
        {**on, "wire_height_mm": 0.03, "nozzle_size": "0"},
    ]
    for changes in variants:
        add("CloisonneOptions", changes)
    for name in GENERATE:
        for changes in variants[::5]:
            add(name, gen(**changes))
        add(name, gen(**on, nozzle_size="x", target_width_mm=0, project_revision_file_id="a" * 129))
        add(name, gen(**on, nozzle_size="0.4mm", backing_output="separate_project"))


def outline_and_source_special() -> None:
    separate = {"backing_output": "separate_project", **SINGLE}
    five = ["5-Color Extended", "5-Color Extended (1444)", " 5-Color Extended", "5-color extended", "5-Color",
            "5-Color (Standard)", "8-Color 5-Color Extended"]
    variants = [
        {**separate, "outline_through_backing": True}, {"outline_through_backing": True},
        {**separate, "outline_through_backing": True, "enable_relief": True},
        {**separate, "enable_fridge_magnet": True, "fridge_magnets": magnets(3), "structure_mode": "Double-sided"},
        {"enable_fridge_magnet": True, "structure_mode": "Double-sided"},
        {"enable_fridge_magnet": True, "fridge_magnets": magnets(3), "enable_relief": True,
         "backing_infill_density_percent": 50},
        *({"color_mode": mode} for mode in five), *({**separate, "color_mode": mode} for mode in five),
        {**separate, "color_mode": "5-Color Extended", "material_source": "material_archive"},
        {**separate, "color_mode": "5-Color Extended", "material_source": "lut"},
        # The colour layer height sets the magnet backing, under either name.
        *({"enable_fridge_magnet": True, "fridge_magnets": magnets(3), key: value}
          for key in ("layer_height_mm", "material_layer_height_mm") for value in (0.04, 0.08, 0.1, 0.12, 0.2, 0.28)),
        {"layer_height_mm": 0.1, "material_layer_height_mm": 0.2}, {"layer_height_mm": None},
        {"layer_height_mm": None, "material_layer_height_mm": 0.2}, {"material_layer_height_mm": None},
        {"material_layer_height_mm": 0}, {"material_layer_height_mm": "x"}, {"material_layer_height_mm": 2},
        {"layer_height_mm": 0, "material_layer_height_mm": 0.2},
        {"workshop_form_plan": {"a": [1, None]}}, {"face_orientation": "up"}, {"material_source": "other"},
        {"enable_inner_outline": True, "inner_outline_width": 10}, {"enable_inner_outline": False},
        {"inner_outline_width": INF},
    ]
    for name in GENERATE:
        for changes in variants[::4] if name == "LargeFormatConvertGenerateRequest" else variants:
            add(name, gen(**changes))
        # Reads lut_name, which the test's model without the LUT fields does not have.
        add(name, {**separate, "color_mode": "5-Color Extended", "lut_name": "__material_archive__"},
            pending=True)
    for mode in five:
        add("ConvertPreviewRequest", gen(color_mode=mode))


def wrapper_special() -> None:
    separate = {"backing_output": "separate_project", **SINGLE}
    params_variants = [
        {}, {"target_width_mm": 0}, separate, {**separate, "enable_relief": True},
        {"material_min_layer_count": 10, "material_max_layer_count": 5},
        {"enable_fridge_magnet": True, "fridge_magnets": magnets(3)},
    ]
    for params in params_variants:
        value = gen(**params)
        add("ConvertBatchRequest", {"params": value})
        add("LargeFormatGenerateRequest", {"params": value})
        add("PuzzleGenerateRequest", {"target_height_mm": 100, "params": value})
    add("LargeFormatGenerateRequest", {"params": gen(**separate), "target_height_mm": 0, "tile_width_mm": -1})
    add("PuzzleGenerateRequest", {"target_height_mm": 0, "rows": 0, "params": gen(**separate)})
    add("PuzzleGenerateRequest", {"target_height_mm": 0, "params": gen(target_width_mm=0)})
    add("LargeFormatGenerateRequest", {"params": gen(target_width_mm=None)})
    add("LargeFormatGenerateRequest", {"params": gen(target_width_mm=60)})
    add("LargeFormatGenerateRequest", {"params": gen(), "target_height_mm": 1e30, "tile_width_mm": 0.001})
    add("LargeFormatGenerateRequest", {"params": gen(), "target_height_mm": INF})
    add("PuzzleGenerateRequest", {"target_height_mm": 10, "puzzle_style": "irregular", "sizing_mode": "grid",
                                  "connector_style": "easy_cut", "seed": 999999, "params": gen()})


def pending_lut() -> None:
    """Cases that depend on LutSourceSelection (api/schemas/lut.py); compared once lutcore ports it."""
    separate = {"backing_output": "separate_project", **SINGLE}
    sources = [
        {}, {"source_kind": "legacy_single"}, {"source_kind": "legacy_single", "lut_name": ""},
        {"source_kind": "legacy_multi"}, {"source_kind": "legacy_multi", "lut_names": ["a", "b"]},
        {"source_kind": "legacy_multi", "lut_names": " a , b,, a "},
        {"source_kind": "legacy_multi", "lut_name": "z", "lut_names": ["a", "z", " b "]},
        {"source_kind": "legacy_multi", "lut_names": "[\"a\", \"b\"]"}, {"source_kind": "legacy_multi", "lut_names": [1]},
        {"source_kind": "native_bundle"}, {"source_kind": "native_bundle", "material_type": "PLA", "vendor": "v"},
        {"source_kind": "native_bundle", "material_type": "PLA", "vendor": "v", "db_names": ["a.db"]},
        {"source_kind": "other", "lut_name": "x"}, {"lut_name": "x", "lut_names": 5},
    ]
    for name in DIRECT_LUT:
        for source in sources:
            add(name, source, pending=True)
        # Field errors hide the model validators; the LUT validator runs before the others.
        add(name, {"target_width_mm": 0}, pending=True)
        add(name, {"material_min_layer_count": 10, "material_max_layer_count": 5}, pending=True)
        add(name, {"source_kind": "legacy_multi", "lut_names": ["a"], "material_min_layer_count": 10,
                   "material_max_layer_count": 5}, pending=True)
        add(name, {"source_kind": "native_bundle", "material_min_layer_count": 10,
                   "material_max_layer_count": 5}, pending=True)
    for name in GENERATE:
        add(name, separate, pending=True)
        add(name, {**separate, "source_kind": "legacy_multi", "lut_names": ["a", "b"]}, pending=True)
        add(name, {"source_kind": "legacy_multi", "lut_names": ["a"], "enable_fridge_magnet": True,
                   "fridge_magnets": magnets(3)}, pending=True)
        add(name, {"source_kind": "native_bundle", "material_type": "PLA", "vendor": "v", "db_names": ["a"],
                   "enable_relief": True, "backing_infill_density_percent": 50}, pending=True)
    for params in ({}, {"source_kind": "legacy_multi", "lut_names": ["a", "b"]}, {"source_kind": "native_bundle"}):
        add("ConvertBatchRequest", {"params": params}, pending=True)
        add("LargeFormatGenerateRequest", {"params": params}, pending=True)
        add("PuzzleGenerateRequest", {"target_height_mm": 100, "params": params}, pending=True)
    add("ConvertBatchRequest", {}, pending=True)


def dynamic_special() -> None:
    option = OPTION
    for name, changes in {
        "DynamicMaterialLayerCapOptionResponse": [
            {"actual_recipe_top_to_bottom": [0, 1]}, {"actual_layer_count": 6, "max_effective_layer_count": 5,
                                                      "actual_recipe_top_to_bottom": [0, 1, 0, 1, 0, 1],
                                                      "print_recipe_top_to_bottom": [0, 1, 0, 1, 0, 1]},
            {"actual_layer_count": 5, "print_recipe_top_to_bottom": [0, 1, 0, 1]},
            {"print_recipe_top_to_bottom": [1, 1, 0, 1, 0]},
            {"print_recipe_top_to_bottom": [0, 1, 0, 1, 0, 2, 3]},
            {"print_recipe_top_to_bottom": [0, 1, 0, 1, 0, 2, 2, 2]},
            {"print_recipe_top_to_bottom": [0, 1, 0, 1, 0, 2, 2]},
            {"max_effective_layer_count": 4}, {"max_effective_layer_count": 31}, {"actual_layer_count": 30},
            {"matched_srgb": [0, 0, 255]}, {"matched_srgb": [0, 0, 256]}, {"matched_srgb": [0, 0, -1]},
            {"matched_srgb": [0, 0]}, {"matched_srgb": [0, 0, 0, 0]}, {"matched_srgb": [0, 0, 0.5]},
            {"matched_srgb": ["1", "2", "3"]}, {"matched_srgb": [0, NAN, 0]},
            {"delta_e00": -0.5}, {"delta_e00": 0}, {"delta_e00": NAN}, {"delta_e00": INF}, {"delta_e00": "0.25"},
            {"actual_recipe_top_to_bottom": [0, 1, 0, 1, -1]}, {"print_recipe_top_to_bottom": [0, 1, 0, 1, -1]},
            {"unknown": 1},
            {"actual_recipe_top_to_bottom": [0], "max_effective_layer_count": 4, "actual_layer_count": 5},
        ],
        "MaterialLayerBenefitPointResponse": [
            {"max_effective_layer_count": 30}, {"max_effective_layer_count": 31},
            {"weighted_mean_delta_e00": -0.1}, {"marginal_delta_e00_reduction": -0.1}, {"unknown": 1},
            {"weighted_mean_delta_e00": NAN},
        ],
    }.items():
        for change in changes:
            add(name, {**BASES[name], **change})
    option5 = recipe_response()["layer_cap_options"][0]
    option6 = recipe_response()["layer_cap_options"][1]
    longer = {**option5, "print_recipe_top_to_bottom": [0, 1, 0, 1, 0, 2, 2]}
    recipe_changes: list[dict[str, Any]] = [
        {"actual_recipe_top_to_bottom": [0, 1]},
        {"print_recipe_top_to_bottom": [0, 1, 0, 1, 0]},
        {"padding_layer_count": 0},
        {"padding_layer_count": 2},
        {"print_recipe_top_to_bottom": [1, 1, 0, 1, 0, 2]},
        {"actual_layer_count": 6, "actual_recipe_top_to_bottom": [0, 1, 0, 1, 0, 1], "padding_layer_count": 0,
         "print_recipe_top_to_bottom": [0, 1, 0, 1, 0, 1]},
        {"padding_layer_count": 2, "print_recipe_top_to_bottom": [0, 1, 0, 1, 0, 2, 3]},
        {"padding_layer_count": 2, "print_recipe_top_to_bottom": [0, 1, 0, 1, 0, 2, 2],
         "layer_cap_options": [{**option5, "print_recipe_top_to_bottom": [0, 1, 0, 1, 0, 2, 2]},
                               {**option6, "print_recipe_top_to_bottom": [0, 1, 0, 1, 0, 2, 2]},
                               {**option6, "max_effective_layer_count": 7,
                                "print_recipe_top_to_bottom": [0, 1, 0, 1, 0, 2, 2]}]},
        {"layer_cap_options": [option5, longer]},
        {"layer_cap_options": []},
        {"layer_cap_options": [option6]},
        {"layer_cap_options": [option5]},
        {"layer_cap_options": [option5, {**option6, "max_effective_layer_count": 7}]},
        {"layer_cap_options": [option6, option5]},
        {"layer_cap_options": [option5, option5, option6]},
        {"layer_cap_options": [option5, {**option6, "print_recipe_top_to_bottom": [0, 1, 0, 1, 0, 3]}]},
        {"layer_cap_options": [{**option5, "print_recipe_top_to_bottom": [0, 1, 0, 1, 0, 3]}, option6]},
        {"padding_layer_count": 0, "print_recipe_top_to_bottom": [0, 1, 0, 1, 0],
         "layer_cap_options": [{**OPTION, "max_effective_layer_count": 5}]},
        {"padding_layer_count": 0, "print_recipe_top_to_bottom": [0, 1, 0, 1, 0],
         "layer_cap_options": [{**OPTION, "max_effective_layer_count": 5},
                               {**OPTION, "max_effective_layer_count": 6, "actual_layer_count": 5}]},
        {"layer_cap_options": [{**option5, "matched_srgb": [9, 9, 9]}, {**option6, "matched_srgb": [9, 9, 9]}]},
        {"layer_cap_options": [{**option5, "actual_recipe_top_to_bottom": [0, 1, 0, 1, 1],
                                "print_recipe_top_to_bottom": [0, 1, 0, 1, 1, 2]},
                               {**option6, "actual_recipe_top_to_bottom": [0, 1, 0, 1, 1],
                                "print_recipe_top_to_bottom": [0, 1, 0, 1, 1, 2]}]},
        {"layer_cap_options": [{**option5, "delta_e00": 0.6}, {**option6, "delta_e00": 0.6}]},
        {"layer_cap_options": [{**option5, "delta_e00": 0.6}, option6]},
        {"selected_delta_e00": 0.6},
        {"layer_cap_options": [{**option5, "actual_layer_count": 6}, option6]},
        {"layer_cap_options": [{**option5, "actual_layer_count": 6,
                                "actual_recipe_top_to_bottom": [0, 1, 0, 1, 0, 2]}, option6]},
        {"layer_cap_options": [{**option5, "unknown": 1}, option6]},
        {"layer_cap_options": ["x"]}, {"layer_cap_options": None},
        {"target_srgb": [0, 0, 256]}, {"selected_delta_e00": -1}, {"best_range_delta_e00": NAN},
        {"fixed_max_delta_e00": INF}, {"delta_e00_sacrifice": "x"}, {"padding_layer_count": -1},
        {"actual_layer_count": 4}, {"actual_layer_count": 31}, {"unknown": 1},
    ]
    for change in recipe_changes:
        add("DynamicMaterialRecipeResponse", recipe_response(**change))
    recipe = recipe_response()
    other_caps = recipe_response(
        layer_cap_options=[recipe["layer_cap_options"][0]],
        print_recipe_top_to_bottom=[0, 1, 0, 1, 0, 2],
    )
    curve56 = [curve_point(5), curve_point(6)]
    result_changes: list[dict[str, Any]] = [
        {"material_layer_benefit_scope": "automatic_pixels"},
        {"material_layer_benefit_pixel_count": 0},
        {"material_layer_benefit_scope": "automatic_pixels", "material_layer_benefit_pixel_count": 0},
        {"material_layer_benefit_scope": "all_printable_pixels", "material_layer_benefit_pixel_count": 5},
        {"material_layer_benefit_scope": "x", "material_layer_benefit_pixel_count": 5},
        {"material_layer_benefit_scope": None, "material_layer_benefit_pixel_count": None},
        {"material_layer_benefit_scope": "automatic_pixels", "material_layer_benefit_pixel_count": None},
        {"material_layer_benefit_pixel_count": -1, "material_layer_benefit_scope": "automatic_pixels"},
        {"material_dynamic_recipes": [recipe], "material_layer_benefit_curve": curve56},
        {"material_dynamic_recipes": [recipe]},
        {"material_layer_benefit_curve": curve56},
        {"material_dynamic_recipes": [], "material_layer_benefit_curve": curve56},
        {"material_dynamic_recipes": [recipe], "material_layer_benefit_curve": []},
        {"material_dynamic_recipes": [recipe, other_caps], "material_layer_benefit_curve": curve56},
        {"material_dynamic_recipes": [other_caps, recipe], "material_layer_benefit_curve": [curve_point(5)]},
        {"material_dynamic_recipes": [recipe], "material_layer_benefit_curve": [curve_point(5)]},
        {"material_dynamic_recipes": [recipe], "material_layer_benefit_curve": [curve_point(6), curve_point(5)]},
        {"material_dynamic_recipes": [recipe, recipe], "material_layer_benefit_curve": curve56,
         "material_layer_benefit_scope": "automatic_pixels"},
        {"material_dynamic_recipes": [recipe, recipe], "material_layer_benefit_curve": curve56,
         "material_layer_benefit_scope": "automatic_pixels", "material_layer_benefit_pixel_count": 9,
         "operation_id": "o", "editor_content_revision": 4},
        {"material_dynamic_recipes": [{**recipe, "actual_layer_count": 4}]},
        {"material_dynamic_recipes": ["x"]}, {"material_dynamic_recipes": {}},
        {"material_layer_benefit_curve": [{"max_effective_layer_count": 4}]},
        {"operation_id": 5}, {"operation_id": None}, {"editor_content_revision": -1}, {"editor_content_revision": "3"},
        {"unknown": 1}, {"material_layer_benefit_curve": [curve_point(5), {**curve_point(6), "extra": 1}]},
        {"material_layer_benefit_curve": [{**curve_point(6), "weighted_mean_delta_e00": NAN}]},
    ]
    subclasses = [
        "DynamicMaterialResultResponse", "PreviewResponse", "ColorReplaceResponse", "RecipeOverrideApplyResponse",
        "ResetReplacementsResponse", "RegionReplaceResponse",
    ]
    for name in subclasses:
        # The subclasses inherit the validator and the config: a third of the cases is enough.
        for change in result_changes if name == subclasses[0] else result_changes[::3]:
            add(name, {**BASES[name], **change})


def response_special() -> None:
    for name in ("GenerateResponse", "PuzzleGenerateResponse", "BatchResponse"):
        for value in ("/tmp/a.3mf", "", None, 5, [], {"a": 1}, NAN, True, "x" * 3):
            add(name, {**BASES[name], "threemf_disk_path": value})
        add(name, {**BASES[name], "threemf_disk_path": "/x", "download_url": 3})
    for value in ("plate-overflow", "other", "", None, 5, [], ["plate-overflow"], True):
        add("WarningEntry", {"code": value, "message": "m"})
    add("WarningEntry", {"message": "m"})
    for key, value in {
        "contours": [{"a": [[[0.5, 1.5]]]}, {"a": [[[NAN]]]}, {"a": [[[INF]]]}, {"a": [[[1, 2, 3]]]}, {"a": [[1.5]]},
                     {"a": [[[0.5]]], "b": []}, {"a": "x"}, {"a": [[["1.5"]]]}, {"a": [[[True]]]}],
        "lut_match_info": [{"a": NAN}, {"a": [1, {"b": INF}]}, {}, {"a": None}, [], "x"],
        "dimensions": [{"w": NAN}, {"w": 1}, {}, [], "x", None],
        "palette": [[{"a": 1}], [{"a": NAN}], [1], [[]], [{}, {}], []],
        "performance_timing": [{"total_ms": NAN}, {"total_ms": 1.5, "unknown": 2}, {"total_ms": "x"}, {}, "x", None],
        "warnings": [["a", "b"], [1], "a", None],
        "lut_match_mode": [None, "m", 1],
        "preview_glb_url": [None, "g", 1],
    }.items():
        for item in value:
            try:
                add("PreviewResponse", {**BASES["PreviewResponse"], key: item})
            except AssertionError:
                pass  # non-string dict keys cannot be written as JSON
    for value in ({"a": "b"}, {"a": 1}, {"a": None}, {}, [], {"a": NAN}):
        add("MergePreviewResponse", {**BASES["MergePreviewResponse"], "merge_map": value})
    for value in ([1, 2], [1], [1, 2, 3], [1.5, 2], ["1", "2"], [0, 0], [-1, 5], [NAN, 1], "ab", None):
        add("HeightmapUploadResponse", {**BASES["HeightmapUploadResponse"], "original_size": value})
    for value in ({"#fff": 1.5}, {"#fff": "x"}, {"#fff": NAN}, {"#fff": None}, {}, [], None):
        add("HeightmapUploadResponse", {**BASES["HeightmapUploadResponse"], "color_height_map": value})
    add("HeightmapUploadResponse", {"status": "s"})
    for value in ("lut", "predictive", "image", "other", None, 1):
        add("SimilarRecipeItem", {**BASES["SimilarRecipeItem"], "source": value})
    for value in ({}, {"a": 1}, {"selection": SELECTION_DOCUMENT}, {"selection": {}}):
        add("RegionReplaceResponse", {**BASES["RegionReplaceResponse"], **value})
        add("ReplacementHistoryResponse", {**BASES["ReplacementHistoryResponse"], **value})
    add("RegionReplaceResponse", {**BASES["RegionReplaceResponse"], "gradient_groups": [GRADIENT_GROUP]})
    add("RegionReplaceResponse", {**BASES["RegionReplaceResponse"], "gradient_groups": [{**GRADIENT_GROUP,
                                                                                         "material_colour_count": 1}]})
    add("RegionReplaceResponse", {**BASES["RegionReplaceResponse"], "color_contours": {"a": NAN}})
    add("RegionReplaceResponse", {**BASES["RegionReplaceResponse"], "color_contours": []})
    add("ReplacementHistoryResponse", {**BASES["ReplacementHistoryResponse"], "action": "redo", "entry_kind": "selection",
                                       "selection": SELECTION_DOCUMENT, "gradient_groups": [GRADIENT_GROUP],
                                       "replacement_regions": [{"a": 1}], "recipe_overrides": [{}], "label": "l",
                                       "free_color_set": ["a"], "layer_height_mm": 0.08, "color_layers": 3})
    add("ReplacementHistoryResponse", {**BASES["ReplacementHistoryResponse"], "entry_kind": "other"})
    add("ReplacementHistoryResponse", {**BASES["ReplacementHistoryResponse"], "replacement_regions": ["x"]})
    add("EditorCommitResult", {"replacement_regions": [BASES["ColorReplacementItem"]],
                               "recipe_overrides": [RECIPE_OVERRIDE], "gradient_groups": [GRADIENT_GROUP],
                               "material_dynamic_recipes": [{"a": NAN}], "material_layer_benefit_curve": [{}],
                               "color_layers": 1, "layer_height_mm": 0.08, "free_color_set": [], "can_undo": True})
    add("EditorCommitResult", {"color_layers": 0, "layer_height_mm": 0, "recipe_override_count": -1})
    add("EditorCommitStatusResponse", {"status": "committed", "operation_id": "o", "selection_revision": 3,
                                       "result": {"preview_url": "u"}, "operation": "x"})
    add("EditorCommitStatusResponse", {"status": "committed", "operation_id": "o", "result": {"color_layers": 0}})
    add("EditorCommitStatusResponse", {"status": "other", "operation_id": "o", "result": 5})
    add("SelectionMutationRequest", {**BASES["SelectionMutationRequest"], "brush_points": [{"x": 1.5, "y": 2.5}],
                                     "brush_strokes": [[{"x": 1.5, "y": 2.5}], []], "color_tolerance": 100})
    add("SelectionMutationRequest", {**BASES["SelectionMutationRequest"], "brush_points": [{"x": -1.5, "y": 2.5}, {}],
                                     "brush_strokes": [[{"x": -1.5}]], "brush_radius": 0})
    add("SelectionMutationRequest", {**BASES["SelectionMutationRequest"], "brush_radius": 4096.5})
    for operation in ("point-toggle", "point-remove", "same-color-toggle", "same-color-remove", "colors-set",
                      "gradient-region-set", "color-range-toggle", "brush-add", "clear", "other"):
        add("SelectionMutationRequest", {**BASES["SelectionMutationRequest"], "operation": operation})
    add("ColorHighlightRequest", {**BASES["ColorHighlightRequest"], "region_bbox": [0, 0, 5, 5],
                                  "gradient_group_index": 1, "gradient_region_index": 2})
    add("ColorHighlightRequest", {**BASES["ColorHighlightRequest"], "region_bbox": [0, 0, 5]})
    add("ColorHighlightRequest", {**BASES["ColorHighlightRequest"], "region_bbox": [0, 0, 5, 5, 6]})
    add("ColorHighlightRequest", {**BASES["ColorHighlightRequest"], "region_bbox": [0, 0, "x", 5]})
    add("ColorHighlightRequest", {"session_id": 1, "color_hexes": []})
    add("RegionDetectResponse", {**BASES["RegionDetectResponse"], "bbox": [1, 2, 3, 4], "contours": [[[0.5, 1.5]]],
                                 "preview_url": "u"})
    add("RegionDetectResponse", {**BASES["RegionDetectResponse"], "bbox": [1, 2, 3]})
    add("RegionDetectResponse", {**BASES["RegionDetectResponse"], "bbox": [1, 2, 3, 4, 5]})
    add("RegionDetectResponse", {**BASES["RegionDetectResponse"], "bbox": ["1", 2, 3, 4]})
    add("RegionDetectResponse", {**BASES["RegionDetectResponse"], "contours": [[[0.5]]]})
    add("RegionDetectResponse", {**BASES["RegionDetectResponse"], "contours": [[["x"]]]})
    add("RecipeOverrideItem", {**RECIPE_OVERRIDE, "virtual_materials": [BASES["VirtualMaterial"]],
                               "actual_recipe_top_to_bottom": [0], "print_recipe_top_to_bottom": [0, 1],
                               "actual_layer_count": 1, "padding_layer_count": 0, "color_layers": 2,
                               "layer_order": "Bottom2Top"})
    add("RecipeOverrideItem", {**RECIPE_OVERRIDE, "virtual_materials": [{"name": "", "hex": "#12345"}]})
    add("RecipeOverrideItem", {**RECIPE_OVERRIDE, "virtual_materials": [{"name": "x" * 65, "hex": "#12345g"}]})
    add("RecipeOverrideItem", {"region_id": 1, "recipe": [31]})
    add("RecipeOverrideItem", {"region_id": "r", "recipe": [0] * 30})
    add("RecipeOverrideItem", {"region_id": "r", "recipe": [0] * 31})
    add("RecipeOverrideItem", {"region_id": "r", "recipe": [-1, 1.5, "x", None]})
    add("FridgeMagnetItem", {**FRIDGE, "shape": "rect", "diameter_mm": None, "width_mm": 4, "height_mm": 3})
    for changes in (
        {"shape": "round", "diameter_mm": None}, {"shape": "round", "width_mm": 4}, {"shape": "round", "height_mm": 3},
        {"shape": "round", "width_mm": 4, "height_mm": 3}, {"shape": "rect", "diameter_mm": 5},
        {"shape": "rect", "diameter_mm": None}, {"shape": "rect", "diameter_mm": None, "width_mm": 4},
        {"shape": "rect", "diameter_mm": None, "height_mm": 3},
        {"shape": "rect", "diameter_mm": None, "width_mm": 4, "height_mm": 3},
        {"shape": "rect", "width_mm": 4, "height_mm": 3}, {"shape": "square"},
        {"diameter_mm": 0}, {"diameter_mm": NAN}, {"diameter_mm": INF}, {"thickness_mm": 9.6},
        {"thickness_mm": 9.600000000000001}, {"thickness_mm": 0}, {"center_x_mm": NAN}, {"center_y_mm": -INF},
        {"center_x_mm": -3.5, "center_y_mm": 1e30}, {"diameter_mm": 0.000001},
        {"shape": "round", "diameter_mm": None, "thickness_mm": 0},
    ):
        add("FridgeMagnetItem", {**FRIDGE, **changes})
    add("FridgeMagnetItem", {"shape": "rect", "thickness_mm": 0})


# ---------------------------------------------------------------- function cases


def call(function: Any, *args: Any, **kwargs: Any) -> dict[str, Any]:
    try:
        value = function(*args, **kwargs)
    except ValidationError as error:
        return {"errors": error_list(error)}
    except Exception as error:
        return {"raises": raised(error)}
    return {"value": enc(value)}


def function_cases() -> dict[str, list[dict[str, Any]]]:
    deterministic()
    out: dict[str, list[dict[str, Any]]] = {}
    out["normalize_svg_pixels_per_mm"] = [
        {"input": enc_input(value), **call(normalize_svg_pixels_per_mm, value)}
        for value in (
            None, 2, 50, 10, 3, 2.5, 10.5, 10.25, 2.05, 49.9, 49.95, 33.3, 10.1, 20.3, 2.2, 4.4, 9.9, 5.55,
            12.349999999999999, 10.000000000000002, 49.99999999999999, 1.9999999999999998, 2.0000000000000004,
            50.00000000000001, 0.1, 100, -3, 0, 1, 51, 2.04, 2.06, 33.35, 7.000000000000001, 1e-5, 1e30, NAN, INF, -INF,
        )
    ]
    values: list[Any] = [None, True, False, 0, 1, 4, 5, 7, 10, 30, 31, -1, 7.5, "7", "x", "", " 7 ", "7.5", [], [7], {},
                         NAN, INF, -INF, 0.5, 1e-12, 1e-11, 2e-12, 5.000001, -0.1]
    base = {
        "material_source": "material_archive", "enabled": False, "min_layer_count": 5, "max_layer_count": 10,
        "delta_e00_tolerance": 0.5, "hue_weight": 0,
    }
    settings = []
    for enabled in (False, True):
        for key in ("enabled", "min_layer_count", "max_layer_count", "delta_e00_tolerance", "hue_weight"):
            for value in values:
                if enabled and key != "hue_weight":
                    continue  # the other settings are checked the same way with and without the switch
                arguments = {**base, "enabled": enabled, key: value} if key != "enabled" else {**base, key: value}
                settings.append({"arguments": enc_input(arguments), **call(normalize_dynamic_material_settings, **arguments)})
    for source in ("material_archive", "palette", "", None):
        for enabled in (False, True, 1, "x"):
            arguments = {**base, "material_source": source, "enabled": enabled}
            settings.append({"arguments": enc_input(arguments), **call(normalize_dynamic_material_settings, **arguments)})
    for pair in ((5, 5), (5, 30), (30, 5), (6, 5), (31, 31), (4, 6), (5.5, 6), ("5", "6")):
        arguments = {**base, "min_layer_count": pair[0], "max_layer_count": pair[1], "enabled": True}
        settings.append({"arguments": enc_input(arguments), **call(normalize_dynamic_material_settings, **arguments)})
    arguments = {**base, "native_svg_vector": True}
    settings.append({"arguments": enc_input(arguments), **call(normalize_dynamic_material_settings, **arguments)})
    out["normalize_dynamic_material_settings"] = settings

    recipe = recipe_response()
    curve = [curve_point(5), curve_point(6)]
    info = {"colors": [recipe], "benefit_curve": curve, "benefit_curve_scope": "automatic_pixels",
            "benefit_curve_pixel_count": 10}
    caches: list[Any] = [
        None, 1, "x", [], {}, {"material_dynamic_layer_info": 1}, {"material_dynamic_layer_info": []},
        {"material_dynamic_layer_info": {}}, {"other": info}, {"material_dynamic_layer_info": info},
        {"material_dynamic_layer_info": {**info, "benefit_curve_scope": "all_printable_pixels"}},
    ]
    for key, options in {
        "benefit_curve_scope": ["bogus", None, "", 5, True, [], {}, ["automatic_pixels"], "ALL_PRINTABLE_PIXELS"],
        "benefit_curve_pixel_count": [None, 0, 3, -1, True, False, "5", " 7 ", "x", "", 2.5, 1e30, NAN, INF, -INF, [],
                                      {}, "5.0", "-2", 2**40],
        "colors": [None, [], "x", {}, [recipe], [{}], ["x"], [recipe, {**recipe, "actual_layer_count": 4}]],
        "benefit_curve": [None, [], "x", {}, curve, [curve_point(5)], [{}], [curve_point(5), curve_point(7)]],
    }.items():
        for option in options:
            caches.append({"material_dynamic_layer_info": {**info, key: option}})
    caches.append({"material_dynamic_layer_info": {k: v for k, v in info.items() if k != "benefit_curve_scope"}})
    caches.append({"material_dynamic_layer_info": {k: v for k, v in info.items() if k != "benefit_curve_pixel_count"}})
    caches.append({"material_dynamic_layer_info": {"benefit_curve": curve, "benefit_curve_pixel_count": 4}})
    caches.append({"material_dynamic_layer_info": {"benefit_curve_pixel_count": 4}})
    caches.append({"material_dynamic_layer_info": {"colors": [recipe]}})
    out["dynamic_material_result_from_cache"] = [
        {"cache": enc_input(cache), **call(dynamic_material_result_from_cache, cache)} for cache in caches
    ]
    return out


def main() -> None:
    deterministic()
    init_defaults()
    generic_cases()
    direct_special()
    cloisonne_special()
    outline_and_source_special()
    wrapper_special()
    pending_lut()
    dynamic_special()
    response_special()
    functions = function_cases()
    import pydantic

    save_json(OUT / "cases.json", {
        "pydantic": pydantic.VERSION,
        "lut_classes": LUT_CLASSES,
        "lut_fields": LUT_FIELDS,
        "models": MODEL_NAMES,
        "defaults": DEFAULTS,
        "cases": cases,
        "pending_lut_cases": lut_cases,
        "functions": functions,
    })
    write_manifest(OUT, source="Pydantic classes and functions of Lumina-Layers api/schemas, run through tools/oracle",
                   license="AGPL-3.0-only", extra={
                       "cases": len(cases), "pending_lut_cases": len(lut_cases),
                       "function_cases": {key: len(value) for key, value in functions.items()},
                   })
    print(len(cases), "cases,", len(lut_cases), "waiting for LutSourceSelection,",
          {key: len(value) for key, value in functions.items()})


if __name__ == "__main__":
    main()
