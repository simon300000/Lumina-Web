# SPDX-License-Identifier: AGPL-3.0-only
"""Runs the upstream raster and preview pipelines step by step and records what changed.

Used by gen_raster.py; other generators can call capture_generate()/capture_preview() with
their own parameters (same names as convert_image_to_3d / generate_preview_cached).

A recording is (index, arrays). ``arrays`` is keyed by digest prefix, so equal arrays are
stored once. ``index["steps"][n]`` lists the values a step added or changed, where an array
is written as {"array": <key in npz>, "dtype", "shape", "sha256"}.
"""
from __future__ import annotations

import dataclasses
import enum
import inspect
import time
from pathlib import Path
from typing import Any
from unittest import mock

from oracle_common import FIXTURES, LOCAL, UPSTREAM, array_digest, deterministic

import numpy as np
import trimesh
from PIL import Image

from config import LUTMetadata
import core.converter as converter
import core.image_processing as image_processing
from core.pipeline import coordinator, s01_input_validation, p01_preview_validation, s09_export_3mf
from core.pipeline.processing_ops.lut_loader import clear_lut_runtime_cache

# Not data: runtime objects and timings.
SKIP = {"processor", "mesher", "progress", "boundary_geometry", "result_tuple"}
_MISSING = object()


class Recorder:
    def __init__(self) -> None:
        self.arrays: dict[str, np.ndarray] = {}
        self.steps: list[dict] = []
        self.timings: dict[str, float] = {}
        self._last: dict[str, Any] = {}

    def encode(self, value: Any) -> Any:
        if isinstance(value, np.ndarray) and not value.dtype.hasobject:
            digest = array_digest(value)
            key = digest[:16]
            self.arrays.setdefault(key, np.array(value))
            return {"array": key, "dtype": value.dtype.str, "shape": list(value.shape), "sha256": digest}
        if isinstance(value, trimesh.Trimesh):
            return {
                "vertices": self.encode(np.asarray(value.vertices)),
                "faces": self.encode(np.asarray(value.faces)),
                "face_color": np.asarray(value.visual.face_colors)[:1].tolist(),
                "metadata": self.encode({k: v for k, v in value.metadata.items() if not str(k).startswith("_")}),
                "watertight": bool(value.is_watertight),
            }
        if isinstance(value, trimesh.Scene):
            return {"scene": [{"name": k, "mesh": self.encode(v)} for k, v in value.geometry.items()]}
        if isinstance(value, Image.Image):
            return {"mode": value.mode, "pixels": self.encode(np.asarray(value))}
        if isinstance(value, enum.Enum):
            return value.value
        if isinstance(value, LUTMetadata):
            return value.to_dict()
        if isinstance(value, np.generic):
            return value.item()
        if dataclasses.is_dataclass(value) and not isinstance(value, type):
            return self.encode({f.name: getattr(value, f.name) for f in dataclasses.fields(value)})
        if isinstance(value, dict):
            return {str(k): self.encode(v) for k, v in value.items()}
        if isinstance(value, (list, tuple)):
            return [self.encode(v) for v in value]
        if isinstance(value, (set, frozenset)):
            return [self.encode(v) for v in sorted(value)]
        if isinstance(value, Path):
            value = str(value)
        if isinstance(value, str):
            for prefix, name in ((FIXTURES, "<fixtures>"), (LOCAL, "<local>"), (UPSTREAM, "<upstream>")):
                value = value.replace(str(prefix), name)
            return value
        if value is None or isinstance(value, (bool, int, float)):
            return value
        return {"object": type(value).__name__}

    def add(self, name: str, values: dict[str, Any]) -> None:
        self.steps.append({"step": name, "values": {k: self.encode(v) for k, v in values.items()}})

    def add_ctx(self, name: str, ctx: dict) -> None:
        changed = {}
        for key, value in ctx.items():
            if key in SKIP or key.startswith("_"):
                continue
            encoded = self.encode(value)
            if self._last.get(key, _MISSING) != encoded:
                self._last[key] = changed[key] = encoded
        self.steps.append({"step": name, "changed": changed})


def _hooked(recorder: Recorder):
    """Records the inputs/outputs of the image processing operations inside S02/P03."""
    patches = []

    def wrap(owner: Any, attr: str, values) -> None:
        original = getattr(owner, attr)

        def wrapper(*args, **kwargs):
            result = original(*args, **kwargs)
            recorder.add(f"op:{attr}", values(result))
            return result
        patches.append(mock.patch.object(owner, attr, wrapper))

    def resized(result):
        image, width, height, scale, blur, sigma = result
        return {"rgba": np.array(image), "target_w": width, "target_h": height, "pixel_scale": scale,
                "blur_kernel": blur, "smooth_sigma": sigma}

    wrap(image_processing.LuminaImageProcessor, "_load_and_resize_image", resized)
    for op in ("apply_bilateral_filter", "apply_median_filter", "kmeans_quantize"):
        wrap(image_processing, op, lambda result: {"rgb": result})
    wrap(image_processing, "_unique_rgb_rows_fast", lambda result: {"unique_colors": result})
    wrap(image_processing, "match_colors_to_lut",
         lambda result: result if isinstance(result, dict) else {"indices": result})
    return patches


def _run_steps(recorder: Recorder, ctx: dict, first, steps, until: str | None = None) -> dict:
    for module, label in [(first, first.__name__.rsplit(".", 1)[1][:3].upper())] + [(s[0], s[1]) for s in steps]:
        start = time.perf_counter()
        ctx = module.run(ctx)
        recorder.timings[label] = time.perf_counter() - start
        recorder.add_ctx(label, ctx)
        if ctx.get("error") or ctx.get("is_svg_vector") or label == until:
            break
    return ctx


def _context(function, overrides: dict) -> dict:
    """Collects the ctx that the public function would build, without running the pipeline."""
    captured: dict = {}
    target = "run_raster_pipeline" if function is converter.convert_image_to_3d else "run_preview_pipeline"

    def stop(ctx):
        captured.update(ctx)
        return {"error": "captured"}
    with mock.patch.object(converter, target, stop):
        unknown = set(overrides) - set(inspect.signature(function).parameters)
        if unknown:
            raise TypeError(f"unknown parameters: {sorted(unknown)}")
        function(**overrides)
    return captured


def _record(body, hooks: bool) -> tuple[dict, dict[str, np.ndarray], dict[str, float]]:
    deterministic()
    clear_lut_runtime_cache()
    recorder = Recorder()
    patches = _hooked(recorder) if hooks else []
    for patch in patches:
        patch.start()
    try:
        ctx = body(recorder)
    finally:
        for patch in reversed(patches):
            patch.stop()
    return {"error": recorder.encode(ctx.get("error")), "steps": recorder.steps}, recorder.arrays, recorder.timings


def capture_generate(*, hooks: bool = True, **params):
    """Runs S01-S08, then S09 up to (not including) the 3MF writer and records its arguments."""
    def body(recorder: Recorder) -> dict:
        ctx = _context(converter.convert_image_to_3d, params)
        recorder.add_ctx("input", ctx)
        ctx = _run_steps(recorder, ctx, s01_input_validation, coordinator._RASTER_STEPS, until="S08")
        if ctx.get("error") or ctx.get("is_svg_vector"):
            return ctx

        def writer(**kwargs):
            kwargs.pop("output_path")  # contains a timestamp
            recorder.add("S09:writer_input", kwargs)
            return ctx["image_path"]
        with mock.patch.object(s09_export_3mf, "export_scene_with_bambu_metadata", writer):
            return s09_export_3mf.run(ctx)
    return _record(body, hooks)


def capture_preview(*, hooks: bool = False, **params):
    """Runs P01-P06. The cache appears under P04/P05, the display image under P06."""
    def body(recorder: Recorder) -> dict:
        ctx = _context(converter.generate_preview_cached, params)
        recorder.add_ctx("input", ctx)
        return _run_steps(recorder, ctx, p01_preview_validation, coordinator._PREVIEW_STEPS)
    return _record(body, hooks)
