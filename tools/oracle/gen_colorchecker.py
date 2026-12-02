# SPDX-License-Identifier: AGPL-3.0-only
"""References for the ColorChecker calibration (rules: tests/fixtures/colorchecker/rules.json).

    tools/oracle/run.sh python tools/oracle/gen_colorchecker.py

Makes synthetic chart photos (no outside images) and writes tests/fixtures/colorchecker/cases.json
and arrays.npz (inputs and image results).
"""
import types

import cv2
import numpy as np

from oracle_common import FIXTURES, deterministic, save_json, save_npz

deterministic()
from core import colorchecker_adapter as adapter  # noqa: E402
from core.colorchecker import (  # noqa: E402
    color_metrics,
    color_models,
    detection,
    gray_normalization,
    pipeline,
    reference,
    sampling,
    strict_pipeline,
)
from core.colorchecker import calibration_core  # noqa: E402

OUT = FIXTURES / "colorchecker"
rng = np.random.default_rng(20261202)
arrays: dict[str, np.ndarray] = {}


def attempt(function):
    try:
        return function()
    except Exception as exc:  # noqa: BLE001 - the error is the result
        return {"error": type(exc).__name__, "message": str(exc)}


def physical_index(row, col, rows, cols, orientation):
    if orientation == "rotate_180":
        return (rows - 1 - row) * cols + (cols - 1 - col)
    if orientation == "flip_horizontal":
        return row * cols + (cols - 1 - col)
    if orientation == "flip_vertical":
        return (rows - 1 - row) * cols + col
    return row * cols + col


def chart_canvas(layout, orientation, cell=60, margin=20, inset=7):
    rows, cols = (4, 6) if layout == "4x6" else (3, 8)
    patches = reference.get_brand("dafan")["patches"]
    canvas = np.full((rows * cell + 2 * margin, cols * cell + 2 * margin, 3), 28, dtype=np.uint8)
    for ref_row in range(rows):
        for ref_col in range(cols):
            srgb = patches[ref_row * cols + ref_col]["sRGB"]
            p = physical_index(ref_row, ref_col, rows, cols, orientation)
            prow, pcol = divmod(p, cols)
            y0 = margin + prow * cell + inset
            x0 = margin + pcol * cell + inset
            canvas[y0 : y0 + cell - 2 * inset, x0 : x0 + cell - 2 * inset] = (srgb[2], srgb[1], srgb[0])
    return canvas


def scene(width, height, layout, orientation, corners, *, noise_sigma, cast, seed):
    local = np.random.default_rng(seed)
    canvas = chart_canvas(layout, orientation)
    ch, cw = canvas.shape[:2]
    src = np.array([[0, 0], [cw - 1, 0], [cw - 1, ch - 1], [0, ch - 1]], dtype=np.float32)
    dst = np.asarray(corners, dtype=np.float32)
    homography = cv2.getPerspectiveTransform(src, dst)
    warped = cv2.warpPerspective(canvas, homography, (width, height))
    inside = cv2.warpPerspective(np.full((ch, cw), 255, np.uint8), homography, (width, height)) > 0
    yy, xx = np.mgrid[0:height, 0:width].astype(np.float64)
    background = 150.0 + 25.0 * np.sin(xx / 37.0) * np.cos(yy / 53.0) + 20.0 * (xx / width)
    image = np.where(inside[..., None], warped.astype(np.float64), background[..., None])
    light = 0.82 + 0.3 * (xx / width) + 0.08 * (yy / height)
    image = image * light[..., None] * np.asarray(cast, dtype=np.float64)
    image = image + local.normal(0.0, noise_sigma, image.shape)
    return np.clip(np.rint(image), 0, 255).astype(np.uint8)


SCENES = {
    "a": dict(width=800, height=560, layout="4x6", orientation="normal",
              corners=[[150, 110], [640, 140], [620, 470], [170, 450]],
              noise_sigma=1.2, cast=(0.92, 1.0, 1.06), seed=1),
    "b": dict(width=1280, height=820, layout="4x6", orientation="rotate_180",
              corners=[[330, 180], [1010, 230], [960, 690], [300, 640]],
              noise_sigma=0.0, cast=(1.05, 1.0, 0.9), seed=2),
    "c": dict(width=720, height=480, layout="3x8", orientation="normal",
              corners=[[90, 120], [640, 100], [650, 330], [80, 350]],
              noise_sigma=1.0, cast=(1.0, 1.0, 1.0), seed=3),
}


def as_points(corners):
    return [{"x": float(x), "y": float(y)} for x, y in corners]


def detection_cases(images):
    patches = reference.get_brand("dafan")["patches"]
    out = []
    for name, spec in SCENES.items():
        image = images[name]
        result = detection.detect_colorchecker_chart(image, patches, patch_layout=spec["layout"])
        out.append({"scene": name, "layout": spec["layout"], "assist": None, "result": result.to_dict()})
        # Assist on the centre of the first physical patch.
        cx, cy = np.mean(np.asarray(spec["corners"], dtype=np.float64), axis=0)
        assist = {"x": float(cx), "y": float(cy)}
        result = detection.detect_colorchecker_chart(
            image, patches, patch_layout=spec["layout"], assist_point=assist
        )
        out.append({"scene": name, "layout": spec["layout"], "assist": assist, "result": result.to_dict()})
    blank = np.clip(rng.normal(128, 30, (150, 210, 3)), 0, 255).astype(np.uint8)
    arrays["blank"] = blank
    result = detection.detect_colorchecker_chart(blank, patches, patch_layout="4x6")
    out.append({"scene": "blank", "layout": "4x6", "assist": None, "result": result.to_dict()})
    # Through the adapter, with a custom reference (Lab D65 only).
    custom = [{"index": p["index"], "label": p["label"], "Lab_d65": p["Lab_d65"]} for p in patches]
    result = adapter.detect_colorchecker_chart(
        images["a"], patch_layout="4x6", reference_patches=custom, reference_source={"name": "lab only"}
    )
    out.append({"scene": "a", "layout": "4x6", "assist": None, "adapter_custom": True,
                "result": result.to_response()})
    return out


def warp_cases(images):
    out = []
    for name, spec in SCENES.items():
        result = adapter.warp_colorchecker_preview(
            images[name], as_points(spec["corners"]), patch_layout=spec["layout"],
            patch_orientation=spec["orientation"],
        )
        decoded = cv2.imdecode(np.frombuffer(result.preview_png, np.uint8), cv2.IMREAD_UNCHANGED)
        if name != "a":
            arrays[f"warp_{name}"] = decoded
        out.append({
            "scene": name,
            "preview_width": result.preview_width,
            "preview_height": result.preview_height,
            "auto_patch_points": result.auto_patch_points,
        })
    return out


CALIBRATIONS = [
    ("a", dict(), False),
    ("a", dict(calibration_mode="matrix_3x4"), False),
    ("a", dict(calibration_mode="root_polynomial", blur_radius=1.5), True),
    ("a", dict(calibration_mode="auto", gray_affine_mode="enabled"), False),
    ("a", dict(gray_affine_mode="fallback", method="median", sample_radius=8), False),
    ("b", dict(), True),
    ("c", dict(calibration_mode="root_polynomial"), False),
]


def calibration_cases(images):
    out = []
    for number, (name, options, keep) in enumerate(CALIBRATIONS):
        spec = SCENES[name]
        result = adapter.apply_colorchecker_calibration(
            images[name], as_points(spec["corners"]), patch_layout=spec["layout"],
            patch_orientation=spec["orientation"], **options,
        )
        if keep:
            arrays[f"calibrated_{number}"] = result.calibrated_image
            arrays[f"overlay_{number}"] = result.overlay_image
        out.append({
            "scene": name,
            "options": options,
            "patch_points": result.patch_points,
            "report": result.report,
            "display_summary": result.display_summary,
            "calibrated_shape": list(result.calibrated_image.shape),
            "keep_images": keep,
        })
    return out


def calibration_errors(images):
    spec = SCENES["a"]
    corners = as_points(spec["corners"])
    board = [{"x": 4.0 + (i % 6), "y": 4.0} for i in range(24)]  # all on the dark border
    dark = np.zeros_like(images["a"])  # every patch black-clipped
    cases = {
        "insufficient_patches": (dark, dict()),
        "board_points": (images["a"], dict(patch_points=board)),
        "bad_mode": (images["a"], dict(calibration_mode="cubic")),
        "bad_radius": (images["a"], dict(sample_radius=1)),
        "bad_blur": (images["a"], dict(blur_radius=11.0)),
        "bad_layout": (images["a"], dict(patch_layout="5x5")),
        "bad_orientation": (images["a"], dict(patch_orientation="sideways")),
    }
    out = {}
    for key, (image, options) in cases.items():
        def run(image=image, options=options):
            result = adapter.apply_colorchecker_calibration(image, corners, **options)
            return {"ok": True, "display_summary": result.display_summary}
        out[key] = attempt(run)
    # The core error before the adapter wraps it.
    patches = reference.get_brand("dafan")["patches"]
    color_map = reference.get_brand("dafan")["color_map"]
    points = pipeline.generate_patch_points(720, 480)
    try:
        pipeline.calibrate_image_bgr(dark, corners, points, patches, color_map)
    except Exception as exc:  # noqa: BLE001
        out["core_insufficient"] = {"error": type(exc).__name__, "message": str(exc),
                                    "diagnostics": getattr(exc, "diagnostics", None)}
    return out


def strict_case(images):
    spec = SCENES["c"]
    u8 = images["c"][..., ::-1]
    gains = np.asarray([0.71, 0.93, 0.64], dtype=np.float32)
    linear = (u8.astype(np.float32) / np.float32(255.0)) * gains
    fake = types.SimpleNamespace(
        linear_rgb=linear,
        metadata={"decoder": "synthetic", "black_level_per_channel": [0, 0, 0, 0], "white_level": 1,
                  "clipping": {"black_ratio": 0.0, "white_ratio": 0.0, "pixel_count": int(u8.shape[0] * u8.shape[1])}},
    )
    original = strict_pipeline.decode_strict_raw_bytes
    strict_pipeline.decode_strict_raw_bytes = lambda raw, file_name="": fake
    out = []
    try:
        patches = reference.get_brand("dafan")["patches"]
        source = reference.get_brand("dafan")["reference_source"]
        points = pipeline.generate_patch_points(720, 480, patch_layout="3x8")
        for number, options in enumerate([
            dict(),
            dict(calibration_mode="matrix_3x4", sampling_filter="trimmed_mean"),
            dict(calibration_mode="auto", gray_affine_mode="enabled", blur_radius=1.0),
        ]):
            run = strict_pipeline.calibrate_strict_raw(
                b"", file_name="synthetic.dng", corners=as_points(spec["corners"]), patch_points=points,
                reference_patches=patches, reference_source=source, **options,
            )
            if number == 0:
                arrays["strict_calibrated_0"] = run.calibrated_image
            out.append({"options": options, "report": run.report, "model": run.model,
                        "calibrated_shape": list(run.calibrated_image.shape)})
    finally:
        strict_pipeline.decode_strict_raw_bytes = original
    return {"gains": gains.tolist(), "runs": out}


def reference_cases():
    patches = reference.get_brand("dafan")["patches"]
    srgb_only = [{"index": p["index"], "name": p["label"], "rgb": p["sRGB"]} for p in patches]
    d50_only = [{"no": p["index"], "label": p["label"], "labD50": p["Lab_d50"]} for p in reversed(patches)]
    saturated = [dict(p) for p in d50_only]
    saturated[0] = {"no": saturated[0]["no"], "label": "Out", "lab_d50": [50.0, 140.0, -140.0]}
    bad = {
        "count": patches[:23],
        "duplicate_index": [*patches[:23], dict(patches[0])],
        "missing_index": [*patches[:23], {**patches[0], "index": 25}],
        "no_index": [*patches[:23], {"label": "x", "sRGB": [1, 2, 3]}],
        "no_color": [*patches[:23], {"index": 24, "label": "y"}],
        "partial": [*patches[:23], {"index": 24, "sRGB": [1, None, 3]}],
        "text": [*patches[:23], {"index": 24, "sRGB": [1, "a", 3]}],
        "range_srgb": [*patches[:23], {"index": 24, "sRGB": [1, 2, 300]}],
        "range_l": [*patches[:23], {"index": 24, "Lab_d65": [120, 0, 0]}],
        "range_ab": [*patches[:23], {"index": 24, "Lab_d65": [50, 0, 200]}],
        "short": [*patches[:23], {"index": 24, "sRGB": [1, 2]}],
        "string_triplet": [*patches[:23], {"index": 24, "sRGB": "1,2,3"}],
        "duplicate_label": [*patches[:23], {**patches[23], "label": patches[0]["label"]}],
        "not_object": [*patches[:23], [1, 2, 3]],
    }
    out = {
        "default_id": reference.DEFAULT_REFERENCE_ID,
        "summaries": reference.list_brand_summaries(),
        "dafan": reference.get_brand("dafan"),
        "unknown_brand": attempt(lambda: reference.get_brand("nope")),
        "normalize": {
            "srgb_only": attempt(lambda: reference.normalize_reference(srgb_only, {"sourceName": "S", "serialNumber": " 12 "})),
            "d50_only": attempt(lambda: reference.normalize_reference(d50_only, None)),
            "saturated": attempt(lambda: reference.normalize_reference(saturated, {"labWhitePoint": "D65"})),
        },
        "errors": {key: attempt(lambda value=value: reference.normalize_reference(value)) for key, value in bad.items()},
        "anchor": [attempt(lambda raw=raw: reference.sanitize_exposure_anchor_target(raw))
                   for raw in [None, "", 1, 254, "100", 0, 255, "x"]],
    }
    return out


def unit_cases():
    out = {}
    out["patch_points"] = {
        layout: {
            orientation: pipeline.orient_patch_points(
                pipeline.generate_patch_points(720, 480, patch_layout=layout),
                patch_layout=layout, orientation=orientation,
            )
            for orientation in detection.ORIENTATIONS
        }
        for layout in ("4x6", "3x8")
    }
    out["patch_points_odd"] = pipeline.generate_patch_points(701, 467, patch_layout="3x8", patch_count=20)
    measured = rng.uniform(0.02, 0.9, (24, 3))
    target = np.clip(measured @ np.array([[1.1, 0.05, -0.02], [-0.1, 0.95, 0.08], [0.03, -0.04, 1.2]]) + 0.01, 0, 1)
    arrays["fit_measured"] = measured
    arrays["fit_target"] = target
    fits = {}
    for mode in ("matrix_3x3", "matrix_3x4", "root_polynomial"):
        for weights in ("perceptual", "uniform"):
            for reg in (0.0, 1e-3):
                fits[f"{mode}|{weights}|{reg}"] = color_models.fit_color_model(
                    measured, target, model_type=mode, weights=weights, regularization=reg)
    out["fits"] = fits
    model = fits["root_polynomial|perceptual|0.001"]
    out["exposure_invariance"] = color_models.check_exposure_invariance(measured, model, threshold=0.0001)
    out["bias_gate"] = color_models.check_affine_bias_gate(fits["matrix_3x4|perceptual|0.0"], threshold=0.001)
    rank_deficient = np.tile(rng.uniform(0, 1, (1, 3)), (5, 1)) * np.arange(1, 6)[:, None]
    arrays["rank_deficient"] = rank_deficient
    out["lstsq_rank_deficient"] = np.linalg.lstsq(rank_deficient, rank_deficient[:, :2] * 2.0, rcond=None)[0]
    lab1 = rng.uniform([0, -100, -100], [100, 100, 100], (40, 3))
    lab2 = lab1 + rng.normal(0, 6, (40, 3))
    lab2[0, 1:] = 0.0
    lab1[0, 1:] = 0.0
    arrays["lab1"] = lab1
    arrays["lab2"] = lab2
    linear = rng.uniform(-0.05, 1.05, (40, 3))
    arrays["linear"] = linear
    out["metrics"] = {
        "de76": color_metrics.delta_e_76(lab1, lab2),
        "de94": color_metrics.delta_e_94(lab1, lab2),
        "de00": color_metrics.delta_e_2000(lab1, lab2),
        "lch": color_metrics.delta_lch(lab1, lab2),
        "lab_d65": color_metrics.linear_srgb_to_lab(linear, "D65"),
        "lab_d50": color_metrics.linear_srgb_to_lab(linear, "D50"),
        "back_d50": color_metrics.lab_to_linear_srgb(lab1, "D50"),
        "srgb_to_linear": color_metrics.srgb_to_linear(linear),
        "linear_to_srgb": color_metrics.linear_to_srgb(linear),
        "summary": color_metrics.summarize_values(lab1[:, 0].tolist()),
        "summary_empty": color_metrics.summarize_values([]),
        "gray": color_metrics.gray_patch_metrics(lab1[:6], [19, 20, 21, 22, 23, 24]),
    }
    values32 = np.concatenate([np.linspace(-0.1, 1.1, 241), linear.reshape(-1)]).astype(np.float32)
    arrays["values32"] = values32
    out["core32"] = {
        "srgb_to_linear": calibration_core.srgb_to_linear(values32).astype(np.float32),
        "linear_to_srgb": calibration_core.linear_to_srgb(values32).astype(np.float32),
        "anchor": [calibration_core.EXPOSURE_ANCHOR_PATCH_INDEX, calibration_core.EXPOSURE_ANCHOR_TARGET_SRGB],
    }
    patch_image = np.clip(rng.normal(0.5, 0.15, (40, 50, 3)), 0, 1).astype(np.float32)
    patch_image[10:14, 10:14] = 1.0
    arrays["patch_image"] = patch_image
    samples = {}
    for strategy in ("none", "median", "trimmed_mean", "sigma_clipping", {"strategy": "gaussian", "radius": 2.0}):
        for point, radius in (({"x": 12.4, "y": 11.6}, 6), ({"x": 1.5, "y": 38.5}, 5)):
            key = f"{strategy if isinstance(strategy, str) else 'gaussian'}|{point['x']}|{radius}"
            samples[key] = sampling.sample_patch(patch_image, point, radius, strategy)
    out["samples"] = samples
    out["sampling_filters"] = [attempt(lambda c=c: sampling.normalize_sampling_filter(c)) for c in
                               [None, "median", {"trim_fraction": 0.9, "sigma": 0.1, "radius": -1}, "bad", 3]]
    gray_measured = rng.uniform(0.02, 0.8, (24, 3))
    gray_reference = gray_measured * 1.3 - 0.01
    arrays["gray_measured"] = gray_measured
    arrays["gray_reference"] = gray_reference
    details = [{"index": i + 1, "exclude_reasons": ["x"] if i == 20 else []} for i in range(24)]
    estimated = gray_normalization.estimate_gray_affine_normalization(
        gray_measured, gray_reference, patch_details=details)
    out["gray_affine"] = {
        "estimate": estimated,
        "few": gray_normalization.estimate_gray_affine_normalization(
            gray_measured, gray_reference, used_gray_rows=[18, 19]),
        "none": gray_normalization.estimate_gray_affine_normalization(
            gray_measured, gray_reference, used_gray_rows=[]),
        "modes": {mode: gray_normalization.apply_gray_affine_mode(estimated, mode)
                  for mode in ("auto", "enabled", "fallback")},
        "aliases": [attempt(lambda m=m: gray_normalization.normalize_gray_affine_mode(m))
                    for m in [None, "on", "回退", "Force-Fallback", "bad"]],
        "calibration_modes": [attempt(lambda m=m: color_models.normalize_calibration_mode(m))
                              for m in [None, "3x4", "Root-Poly", "AUTO", "bad"]],
    }
    return out


def main():
    images = {name: scene(**spec) for name, spec in SCENES.items()}
    for name, image in images.items():
        arrays[f"scene_{name}"] = image
    cases = {
        "scenes": {name: {k: v for k, v in spec.items()} for name, spec in SCENES.items()},
        "references": reference_cases(),
        "units": unit_cases(),
        "detection": detection_cases(images),
        "warp": warp_cases(images),
        "calibration": calibration_cases(images),
        "calibration_errors": calibration_errors(images),
        "strict": strict_case(images),
    }
    save_json(OUT / "cases.json", cases)
    save_npz(OUT / "arrays.npz", **arrays)


main()
