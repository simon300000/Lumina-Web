# SPDX-License-Identifier: AGPL-3.0-only
"""Reference results of core/single_stage/material_runs.py.

    ORACLE_DATA=material-runs tools/oracle/run.sh python tools/oracle/gen_material_runs.py

Writes tests/fixtures/material_runs/materials (a small material library made here) and
tests/fixtures/material_runs/expected.json. The comparison rules are in web/test/material_runs.test.ts.

- The current time (material_files._now_iso) is fixed to NOW; the Web test fixes Date.now() to the same instant.
- material_calibration._fit_component is wrapped: every call records its inputs and result, so the Web test can
  replay them while _fit_component (scipy least_squares) is not ported.
- Inputs and results are JSON text written by json.dumps, which keeps 1 and 1.0 apart and allows NaN.
- Paths in the library are relative to the materials directory ("materials/..." in the Web test).
"""
from __future__ import annotations

import json

from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

import numpy as np

from oracle_common import FIXTURES, deterministic, save_json

deterministic()

from core.single_stage import material_calibration, material_files
from core.single_stage import material_runs as m

OUT = FIXTURES / "material_runs"
LIBRARY = OUT / "materials"
NOW = "2026-03-04T05:06:07.123000+00:00"

material_files._now_iso = lambda: NOW

_original_fit = material_calibration._fit_component
FIT_CALLS: list[dict[str, Any]] = []


def _recording_fit(thickness_mm, white_obs, black_obs):
    result = _original_fit(thickness_mm, white_obs, black_obs)
    FIT_CALLS.append({
        "thickness_mm": np.asarray(thickness_mm, dtype=np.float64).tolist(),
        "white_obs": np.asarray(white_obs, dtype=np.float64).tolist(),
        "black_obs": np.asarray(black_obs, dtype=np.float64).tolist(),
        "result": [float(v) for v in result],
    })
    return result


material_calibration._fit_component = _recording_fit


def dumps(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False)


def run_case(name: str, args: Any, fn: Callable[[], Any]) -> dict[str, Any]:
    FIT_CALLS.clear()
    case: dict[str, Any] = {"name": name, "input": dumps(args)}
    try:
        value = fn()
    except Exception as exc:  # noqa: BLE001 - the error is part of the reference
        case["error"] = [type(exc).__name__, str(exc)]
    else:
        if isinstance(value, set):
            value = sorted(value)
        if isinstance(value, tuple):
            value = list(value)
        case["output"] = dumps(value)
    if FIT_CALLS:
        case["fit_calls"] = dumps(FIT_CALLS)
    return case


# ---------------------------------------------------------------------------- inputs


def params(E, k, w, b, *, name="Old PLA", meta=True) -> dict[str, Any]:
    payload: dict[str, Any] = {}
    if meta:
        payload["meta"] = {"material_name": name, "schema_version": "1.0"}
    payload["parameters"] = {
        "channels": [{"color_name": name, "E": E, "k": k}],
        "substrates": [{"substrate_id": "white", "C0": w}, {"substrate_id": "black", "C0": b}],
    }
    payload["validation"] = {"overall": {"mean_delta_e": 1.0}}
    return payload


THICKNESS = (np.array(list(range(17)) + [25], dtype=np.float64) * 0.04).tolist()


def samples(E, k, w, b, noise: float, seed: int, thickness=None) -> dict[str, Any]:
    t = np.asarray(THICKNESS if thickness is None else thickness, dtype=np.float64)
    rng = np.random.default_rng(seed)
    E, k, w, b = (np.asarray(v, dtype=np.float64) for v in (E, k, w, b))
    decay = np.exp(-np.outer(t, k))
    white = np.clip(E + (w - E) * decay + rng.normal(0, noise, (t.size, 3)), 0, 1)
    black = np.clip(E + (b - E) * decay + rng.normal(0, noise, (t.size, 3)), 0, 1)
    return {"schema_version": "1.0", "thickness_mm": t.tolist(), "white_linear": white.tolist(),
            "black_linear": black.tolist()}


def fit_summary(mean_de=1.2, *, warnings=None, ranking=None, extra=None) -> dict[str, Any]:
    ov: dict[str, Any] = {"mean_delta_e": mean_de, "max_delta_e": mean_de * 2, "rmse_linear": 0.01,
                          "channel_rmse": [0.01, 0.02, 0.03]}
    out: dict[str, Any] = {"colors": ["x"], "warnings": warnings or [], "overall_validation": ov}
    if ranking is not None:
        out["orientation_ranking"] = ranking
    if extra:
        out.update(extra)
    return out


def make_run(captured, E, k, w, b, *, image_source="raw", fit=None, smp=None, source_extra=None) -> dict[str, Any]:
    source: dict[str, Any] = {"white_detected_orientation": "up", "black_detected_orientation": "down"}
    if image_source is not None:
        source["image_source"] = image_source
    if source_extra:
        source.update(source_extra)
    material_summary: dict[str, Any] = {"estimated_rgb": [200, 30, 40], "layer_height_mm": 0.04}
    if smp is not None:
        material_summary["fit_samples"] = smp
    return m._build_verification_run(
        params_payload=params(E, k, w, b),
        fit_summary=fit if fit is not None else fit_summary(),
        material_summary=material_summary,
        source_summary=source,
        captured_at=captured,
    )


E0, K0, W0, B0 = [0.6, 0.1, 0.12], [3.0, 5.0, 4.0], [0.86, 0.88, 0.9], [0.02, 0.025, 0.03]


# ---------------------------------------------------------------------------- material library


def write(path: Path, data: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    if isinstance(data, bytes):
        path.write_bytes(data)
    elif isinstance(data, str):
        path.write_text(data, encoding="utf-8")
    else:
        path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")


def archive(runs: Any, *, aggregation=None, **fields) -> dict[str, Any]:
    payload: dict[str, Any] = {"schema_version": "1.1", "kind": "lumina_stage_a_material", **fields}
    payload["verification_runs"] = runs
    if aggregation is not None:
        payload["aggregation"] = aggregation
    return payload


def build_library() -> None:
    if OUT.exists():
        raise SystemExit(f"{OUT.name} already exists; the reference is generated once")
    lib = LIBRARY
    t0 = "2026-03-04T05:00:00+00:00"
    write(lib / "A1" / "material.json", archive([
        make_run(t0, E0, K0, [0.86, 0.88, 0.9], B0),
        make_run("2026-03-04T01:00:00Z", E0, K0, [0.84, 0.86, 0.91], B0),
        make_run("2026-03-04 06:30:00.5", E0, K0, [0.8, 0.9, 0.95], B0, image_source="RAW"),
    ]))
    write(lib / "A2" / "material.json", archive([
        make_run("2026-03-04T03:00:00+02:00", E0, K0, [0.87, 0.87, 0.87], B0, image_source=None),
        make_run("2026-03-03T05:06:07.123+00:00", E0, K0, [0.9, 0.9, 0.9], B0, image_source=None),
    ], aggregation={"image_source": "raw"}))
    write(lib / "brand" / "A3" / "material.json", archive([
        make_run("2026-03-04T04:00:00+00:00", E0, K0, [0.97, 0.98, 0.99], B0, image_source="restored"),
        make_run("2026-03-04T04:30:00+00:00", E0, K0, [0.5, 0.55, 0.6], B0, image_source=None),
    ], aggregation={"image_source": "restored"}))
    # Exactly 24 h away from the anchor, one microsecond more, and far outside.
    write(lib / "A4" / "material.json", archive([
        make_run("2026-03-03T05:06:07.123000+00:00", E0, K0, [0.7, 0.72, 0.74], B0),
        make_run("2026-03-03T05:06:07.122999+00:00", E0, K0, [0.1, 0.1, 0.1], B0),
        make_run("2026-03-05T05:06:07.123001+00:00", E0, K0, [0.1, 0.1, 0.1], B0),
        make_run("2025-01-01T00:00:00+00:00", E0, K0, [0.1, 0.1, 0.1], B0),
    ]))
    bad_runs: list[Any] = [
        {"captured_at": "not a date", "params": {"white_C0": [0.5, 0.5, 0.5]}, "source": {"image_source": "raw"}},
        {"params": {"white_C0": [0.5, 0.5, 0.5]}, "source": {"image_source": "raw"}},
        {"captured_at": t0, "params": {"white_C0": [0.5, 0.5]}, "source": {"image_source": "raw"}},
        {"captured_at": t0, "params": {"white_C0": ["0.83", 0.85, True]}, "source": {"image_source": "raw"}},
        {"captured_at": t0, "params": {"white_C0": [None, 0.85, 0.8]}, "source": {"image_source": "raw"}},
        {"captured_at": t0, "params": {"white_C0": ["x", 0.85, 0.8]}, "source": {"image_source": "raw"}},
        {"captured_at": t0, "params": [0.5], "source": {"image_source": "raw"}},
        {"captured_at": t0, "params": {"white_C0": [0.81, 0.82, 0.83]}, "source": {"image_source": 5}},
        {"captured_at": "2026-W10-3T05:00", "params": {"white_C0": [0.79, 0.8, 0.81]}, "source": ["raw"]},
        "not a run",
        {"captured_at": "  2026-03-04T05:00:00Z  ", "params": {"white_C0": [0.88, 0.8, 0.81]},
         "source": {"image_source": "raw"}},
    ]
    write(lib / "A5" / "material.json", archive(bad_runs))
    write(lib / "A6" / "material.json", archive({"a": 1}))
    write(lib / "deep" / "x" / "y" / "material.json", archive([
        make_run("2026-03-04T08:00:00+08:00", E0, K0, [0.85, 0.86, 0.95], B0)]))
    write(lib / "self" / "material.json", archive([make_run(t0, E0, K0, [0.2, 0.2, 0.2], B0)]))
    write(lib / "bad_json" / "material.json", "{not json")
    write(lib / "bad_utf8" / "material.json", b'{"verification_runs": ["\xff"]}')
    write(lib / "dir_named" / "material.json" / "readme.txt", "a directory called material.json")
    write(lib / "aggregation_list" / "material.json", archive([
        {"captured_at": t0, "params": {"white_C0": [0.6, 0.6, 0.6]}}], aggregation=["raw"]))
    write(lib / "root_level_file.json", {"x": 1})

    # Stage A parameter files for _load_existing_verification_runs.
    write(lib / "L1" / "stage_A_parameters.json", params(E0, K0, W0, B0))
    write(lib / "L2" / "params" / "custom.json", params([0.5, 0.5, 0.5], [1, 2, 3], W0, B0))
    write(lib / "L3" / "stage_A_parameters.json", "{broken")
    write(lib / "L4" / "stage_A_parameters.json", params([0.5, 0.5], [1, 2], W0, B0))
    write(lib / "L5" / "stage_A_parameters.json", [1, 2, 3])
    write(lib / "L7" / "stage_A_parameters.json", b"\xfe\xff")

    # A library whose only archive is a JSON list.
    write(OUT / "materials_list" / "M" / "material.json", [1, 2])


# ---------------------------------------------------------------------------- cases


def tree_cases() -> dict[str, list[dict[str, Any]]]:
    load = []
    summary_full = {"fit_summary": fit_summary(), "material_summary": {"estimated_rgb": [1, 2, 3],
                    "fit_samples": samples(E0, K0, W0, B0, 0.0, 1)}, "source": {"image_source": "raw"}}
    for name, directory, payload in [
        ("stored runs", "L1", {"verification_runs": [{"a": 1}, 5, {"b": [1.0]}]}),
        ("stored runs, none are dicts", "L1", {"verification_runs": [5, "x"]}),
        ("empty stored runs use the stage file", "L1", {"verification_runs": [], **summary_full,
                                                         "updated_at": "2026-01-01T00:00:00+00:00"}),
        ("created_at", "L1", {"created_at": "2025-12-01", "fit_summary": [1]}),
        ("no time", "L1", {"updated_at": "", "created_at": 0}),
        ("time is not a string", "L1", {"updated_at": 12.5}),
        ("custom file", "L2", {"stage_a_params_file": "params/custom.json"}),
        ("custom file is empty", "L1", {"stage_a_params_file": ""}),
        ("custom file is a directory", "L2", {"stage_a_params_file": "params"}),
        ("custom file is the directory", "L1", {"stage_a_params_file": "."}),
        ("custom file in another directory", "L1", {"stage_a_params_file": "../L2/params/custom.json"}),
        ("broken json", "L3", {}),
        ("bad vectors", "L4", {}),
        ("list payload", "L5", {}),
        ("bad utf-8", "L7", {}),
        ("missing", "L6", {}),
        ("material_summary is a list", "L1", {"material_summary": [1]}),
    ]:
        material_dir = LIBRARY / directory

        def call(material_dir=material_dir, payload=payload):
            return m._load_existing_verification_runs(material_dir, payload)

        case = run_case(name, {"directory": directory, "archive": payload}, call)
        load.append(case)

    session = []
    for name, root, image_source, anchor, exclude in [
        ("raw", "materials", "raw", NOW, "self"),
        ("raw, without self excluded", "materials", "raw", NOW, "A1"),
        ("no image source, no anchor", "materials", None, None, "self"),
        ("restored", "materials", "restored", "2026-03-04T04:00:00", "self"),
        ("invalid anchor", "materials", "raw", "yesterday", "self"),
        ("anchor with offset", "materials", "raw", "2026-03-04T13:06:07.123+08:00", "self"),
        ("week date anchor", "materials", "raw", "2026-W10-3", "self"),
        ("unknown source", "materials", "scan", NOW, "self"),
        ("no root", "missing_root", "raw", NOW, "self"),
        ("archive is a list", "materials_list", "raw", NOW, "self"),
    ]:
        root_path = LIBRARY if root == "materials" else OUT / root

        def call(root_path=root_path, image_source=image_source, anchor=anchor, exclude=exclude):
            return m._compute_session_white_c0_reference(
                root_path, image_source=image_source, captured_at_iso=anchor,
                exclude_directory=root_path / exclude)

        session.append(run_case(name, {"root": root, "image_source": image_source, "anchor": anchor,
                                       "exclude": exclude}, call))
    return {"load_existing_verification_runs": load, "compute_session_white_c0_reference": session}


DATE_STRINGS = [
    "2026-03-04T05:06:07.123000+00:00", "2026-03-04T05:06:07Z", "2026-03-04", "20260304", "2026-03-04T05",
    "2026-03-04T0506", "2026-03-04T05:06", "2026-03-04 05:06:07,5", "2026-03-04T05:06:07.1234567",
    "2026-03-04T05:06:07.123456789+01:00", "2026-03-04T05:06:07+0530", "2026-03-04T05:06:07-08",
    "2026-03-04T05:06:07+05:30:15.5", "2026-W10", "2026W10", "2026W103", "2026-W10-3", "2026-W53-1",
    "2020-W53-7", "2026-03-04T24:00:00", "2026-02-29", "2024-02-29T23:59:59.999999-23:59",
    "2026-03-04T05:06:60", "2026-03-04T", "2026-03-04x05:06", "2026-03-04T5:06", "2026-03-04T05:6",
    "0000-01-01", "0001-01-01T00:00:00+01:00", "9999-12-31T23:59:59.999999-01:00", "2026-03-04T05:06:07+24:00",
    "2026-03-04T05:06:07+", "2026-03-04T05:06:07Z+01:00", "2026-03-04T05:06:07ZZ", "2026-3-4", "2026-0304",
    "202603-04", "  2026-03-04T05:06:07Z ", "", "Z", "２０２６-03-04", "2026-03-04T05:06:07.", "2026-03-04T05:06:07.+01:00",
    "2026-03-04T05:06:07-00:00", "2026-03-04T05:06:07+00:00:00.000001", "2026-03-04é05:06", "2026-03-04T05:06:07 ",
    "2026-03-04T05:06:07.5Z", "2026-W01-0", "2026-W00", "2026-03-04T05:06:07+05:3", 5,
]


def parse_case(value: Any) -> Any:
    dt = m._parse_iso_datetime(value)
    if dt is None:
        return None
    epoch = datetime(1970, 1, 1, tzinfo=timezone.utc)
    return str((dt - epoch) // __import__("datetime").timedelta(microseconds=1))


def pure_cases() -> dict[str, list[dict[str, Any]]]:
    cases: dict[str, list[dict[str, Any]]] = {}

    cases["coerce_image_source"] = [
        run_case(repr(v), v, lambda v=v: m._coerce_image_source(v))
        for v in ["raw", " Restored\n", "RAW", "scan", "", None, 1, ["raw"], "　raw　", "restored "]
    ]

    run_lists = [
        [{"source": {"image_source": "raw"}}, {"source": {"image_source": "RESTORED "}}, {"source": None},
         {"source": {"image_source": "x"}}, {}],
        [],
        [{"source": "raw"}],
        [5],
    ]
    cases["collect_run_image_sources"] = [
        run_case(f"runs {i}", runs, lambda runs=runs: m._collect_run_image_sources(runs))
        for i, runs in enumerate(run_lists)
    ]

    stage = params(E0, K0, W0, B0)
    build_inputs: list[tuple[str, dict[str, Any]]] = [
        ("valid", {"params_payload": stage, "fit_summary": fit_summary(), "material_summary": {
            "fit_samples": samples(E0, K0, W0, B0, 0.01, 2), "estimated_rgb": [1, 2, 3]},
            "source_summary": {"image_source": "raw"}}),
        ("no samples", {"params_payload": params([1, 0, 0.5], ["1", 2.0, True], [0.1234567891, 1e-7, 2], B0),
                        "fit_summary": {}, "material_summary": {}, "source_summary": {}}),
        ("bad samples", {"params_payload": stage, "fit_summary": {}, "material_summary": {"fit_samples": {
            "thickness_mm": [0, 1], "white_linear": [[1, 2, 3]], "black_linear": [[1, 2, 3], [4, 5, 6]]}},
            "source_summary": {}}),
        ("samples with strings", {"params_payload": stage, "fit_summary": {}, "material_summary": {"fit_samples": {
            "schema_version": 2, "thickness_mm": ["0", 1], "white_linear": [[1, "2", 3], [0, 0, 0]],
            "black_linear": [[1, 2, 3], [4, 5, True]]}}, "source_summary": {}}),
        ("samples with a bad row", {"params_payload": stage, "fit_summary": {}, "material_summary": {"fit_samples": {
            "thickness_mm": [0], "white_linear": [[1, None, 3]], "black_linear": [[1, 2, 3]]}},
            "source_summary": {}}),
        ("empty thickness", {"params_payload": stage, "fit_summary": {}, "material_summary": {"fit_samples": {
            "thickness_mm": [], "white_linear": [], "black_linear": []}}, "source_summary": {}}),
        ("two channels", {"params_payload": params([1, 2], K0, W0, B0), "fit_summary": {},
                          "material_summary": {}, "source_summary": {}}),
        ("non-numeric", {"params_payload": params(["a", 1, 2], K0, W0, B0), "fit_summary": {},
                         "material_summary": {}, "source_summary": {}}),
        ("E is a string", {"params_payload": params("123", K0, W0, B0), "fit_summary": {},
                           "material_summary": {}, "source_summary": {}}),
        ("E is a number", {"params_payload": params(5, K0, W0, B0), "fit_summary": {},
                           "material_summary": {}, "source_summary": {}}),
        ("no channels", {"params_payload": {"parameters": {"channels": []}}, "fit_summary": {},
                         "material_summary": {}, "source_summary": {}}),
        ("channels is a dict", {"params_payload": {"parameters": {"channels": {"a": 1}}}, "fit_summary": {},
                                "material_summary": {}, "source_summary": {}}),
        ("channels is a string", {"params_payload": {"parameters": {"channels": "abc"}}, "fit_summary": {},
                                  "material_summary": {}, "source_summary": {}}),
        ("channels is a number", {"params_payload": {"parameters": {"channels": 7}}, "fit_summary": {},
                                  "material_summary": {}, "source_summary": {}}),
        ("parameters is a list", {"params_payload": {"parameters": [1]}, "fit_summary": {},
                                  "material_summary": {}, "source_summary": {}}),
        ("no black substrate", {"params_payload": {"parameters": {"channels": [{"E": E0, "k": K0}], "substrates": [
            {"substrate_id": "white", "C0": W0}, "black"]}}, "fit_summary": {}, "material_summary": {},
            "source_summary": {}}),
        ("substrates is a number", {"params_payload": {"parameters": {"channels": [{"E": E0}], "substrates": 3}},
                                    "fit_summary": {}, "material_summary": {}, "source_summary": {}}),
        ("material_summary is a list", {"params_payload": stage, "fit_summary": {}, "material_summary": [1],
                                        "source_summary": {}}),
        ("huge integer", {"params_payload": params([10**400, 1, 2], K0, W0, B0), "fit_summary": {},
                          "material_summary": {}, "source_summary": {}}),
    ]
    cases["build_verification_run"] = [
        run_case(name, args, lambda args=args: m._build_verification_run(**args)) for name, args in build_inputs
    ]

    cases["update_stage_a_payload_material_name"] = [
        run_case(name, [payload, "New 名"], lambda payload=payload: m._update_stage_a_payload_material_name(
            payload, "New 名"))
        for name, payload in [
            ("full", params(E0, K0, W0, B0)),
            ("no meta name", {"meta": {"x": 1}, "parameters": {"channels": [{"E": [1]}, {}]}}),
            ("channels not dicts", {"meta": [], "parameters": {"channels": ["a"]}}),
            ("parameters list", {"parameters": [1], "meta": {"material_name": None}}),
            ("empty", {}),
        ]
    ]

    run_lists = [
        [make_run("2026-01-01T00:00:00+00:00", E0, K0, W0, B0),
         {"captured_at": 5, "fit_summary": {"overall_validation": {"mean_delta_e": "2.5", "rmse_linear": "x"}},
          "material_summary": {"estimated_rgb": ["1", 2.7, True, 9], "estimated_k": []},
          "params": {"k": [1, "2"], "E": "abc", "white_C0": [None], "black_C0": {"a": 1}},
          "source": {"white_detected_orientation": 3}},
         {"fit_summary": [1], "material_summary": "x", "params": 0, "source": []},
         {"fit_summary": {"overall_validation": [1]}},
         {"fit_summary": {"overall_validation": {"mean_delta_e": None, "rmse_linear": 0.5}}},
         {"fit_summary": {"overall_validation": {"mean_delta_e": 1, "rmse_linear": None}},
          "material_summary": {"estimated_rgb": [1.5, float("nan")]}}],
        [],
        [5],
        [{"material_summary": {"estimated_rgb": [float("inf")]}}],
    ]
    cases["summarize_verification_runs"] = [
        run_case(f"runs {i}", runs, lambda runs=runs: m._summarize_verification_runs(runs))
        for i, runs in enumerate(run_lists)
    ]

    cases["measured_gradient_preview"] = preview_cases()
    cases["aggregate_stage_a_runs"] = aggregate_cases()
    cases["parse_iso_datetime"] = [run_case(repr(v), v, lambda v=v: parse_case(v)) for v in DATE_STRINGS]
    return cases


def preview_cases() -> list[dict[str, Any]]:
    good = samples(E0, K0, W0, B0, 0.01, 3)
    many_t = (np.arange(30) * 0.04).tolist() + [0.04, 0.0]
    many = samples(E0, K0, W0, B0, 0.01, 4, thickness=many_t)
    spec = {"layer_height_mm": 0.04, "base_mm": 1.0, "max_step_layers": 25}

    def kit(spec_value):
        return {"kit_manifest": {"spec": spec_value}}

    archives: list[tuple[str, Any]] = [
        ("summary samples", {"material_summary": {"fit_samples": good}}),
        ("summary samples with kit", {"material_summary": {"fit_samples": good}, "source": kit(spec)}),
        ("many thicknesses", {"material_summary": {"fit_samples": many}, "source": kit(
            {"layer_height_mm": 0.08, "base_mm": 0.6, "max_step_layers": 25})}),
        ("runs reversed", {"material_summary": {}, "verification_runs": [
            {"samples": good}, {"samples": many}, 5, {"samples": None}]}),
        ("summary not a dict", {"material_summary": [1], "verification_runs": [{"samples": good}]}),
        ("negative thickness", {"material_summary": {"fit_samples": {**good, "thickness_mm": [-0.1] + good[
            "thickness_mm"][1:]}}, "verification_runs": [{"samples": many}]}),
        ("value above 1", {"material_summary": {"fit_samples": {**good, "white_linear": [[1.5, 0, 0]] + good[
            "white_linear"][1:]}}}),
        ("nan", {"material_summary": {"fit_samples": {**good, "black_linear": [[float("nan"), 0, 0]] + good[
            "black_linear"][1:]}}}),
        ("one thickness", {"material_summary": {"fit_samples": {"thickness_mm": [0.5, 0.5], "white_linear": [
            [0.5, 0.5, 0.5], [0.4, 0.4, 0.4]], "black_linear": [[0.1, 0.1, 0.1], [0.2, 0.2, 0.2]]}}}),
        ("negative zero", {"material_summary": {"fit_samples": {"thickness_mm": [0.0, -0.0, 0.2],
            "white_linear": [[0.5, 0.5, 0.5], [0.4, 0.4, 0.4], [0.3, 0.3, 0.3]],
            "black_linear": [[0.1, 0.1, 0.1], [0.2, 0.2, 0.2], [0.0, 0.0031308, 0.0031309]]}}}),
        ("nothing", {}),
        ("integer kit", {"material_summary": {"fit_samples": good}, "source": kit(
            {"layer_height_mm": 1, "base_mm": 1, "max_step_layers": 5})}),
        ("kit too thick", {"material_summary": {"fit_samples": good}, "source": kit(
            {"layer_height_mm": 1, "base_mm": 1, "max_step_layers": 40})}),
        ("kit with bool", {"material_summary": {"fit_samples": good}, "source": kit(
            {"layer_height_mm": True, "base_mm": 1, "max_step_layers": 5})}),
        ("kit steps float", {"material_summary": {"fit_samples": good}, "source": kit(
            {"layer_height_mm": 0.04, "base_mm": 1, "max_step_layers": 5.0})}),
        ("kit tiny height", {"material_summary": {"fit_samples": good}, "source": kit(
            {"layer_height_mm": 5e-324, "base_mm": 1, "max_step_layers": 5})}),
        ("kit tiny height, no base", {"material_summary": {"fit_samples": good}, "source": kit(
            {"layer_height_mm": 5e-324, "base_mm": 0, "max_step_layers": 5})}),
        ("kit huge steps", {"material_summary": {"fit_samples": good}, "source": kit(
            {"layer_height_mm": 0.04, "base_mm": 1, "max_step_layers": 10**400})}),
        ("kit base above edge", {"material_summary": {"fit_samples": good}, "source": kit(
            {"layer_height_mm": 0.04, "base_mm": 35, "max_step_layers": 5})}),
        ("kit half layer", {"material_summary": {"fit_samples": good}, "source": kit(
            {"layer_height_mm": 0.4, "base_mm": 1.0, "max_step_layers": 3})}),
        ("kit spec list", {"material_summary": {"fit_samples": good}, "source": kit([1])}),
        ("source list", {"material_summary": {"fit_samples": good}, "source": [1]}),
    ]
    return [run_case(name, a, lambda a=a: m.measured_gradient_preview(a)) for name, a in archives]


def aggregate_cases() -> list[dict[str, Any]]:
    out = []
    stage = params(E0, K0, W0, B0, name="Old")
    t = "2026-03-04T05:00:00+00:00"
    flat = {"white_orientation_info": {"flat": True}, "black_orientation_info": {"flat": 1},
            "orientation_reliable": False}

    def add(name, runs, *, ref=None, payload=None, fit=None, summary=None):
        args = {"material_name": "Agg 名", "params_payload": payload if payload is not None else stage,
                "fit_summary": fit if fit is not None else fit_summary(0.9, warnings=["top"]),
                "material_summary": summary if summary is not None else {
                    "estimated_rgb": [1, 2, 3], "fit_samples": {"x": 1}, "layer_height_mm": 0.04},
                "verification_runs": runs, "session_white_c0_reference": ref}
        out.append(run_case(name, args, lambda: m._aggregate_stage_a_runs(**args)))

    r_fresh = make_run(t, E0, K0, W0, B0, fit=fit_summary(1.1, warnings=["b", " ", "a"]))
    add("single run, mean", [r_fresh])
    r_restored = make_run(t, [0.5, 0.2, 0.1], [2, 3, 4], [0.97, 0.96, 0.99], B0, image_source="restored",
                          fit=fit_summary(3.5, warnings=["a", "c"], ranking=flat))
    add("bias filter", [r_restored, r_fresh])
    r_dark = make_run(t, [0.5, 0.2, 0.1], [2, 3, 4], [0.5, 0.52, 0.55], B0)
    r_dim = make_run(t, [0.55, 0.15, 0.1], [2.5, 3, 4], [0.61, 0.6, 0.62], B0)
    add("pairwise mismatch", [r_dim, make_run(t, E0, K0, W0, B0, fit=fit_summary(1.0, ranking={
        "orientation_reliable": False})), make_run(t, E0, K0, [0.95, 0.96, 0.97], B0)])
    add("low white keeps equally flagged", [r_dark, make_run(t, E0, K0, [0.55, 0.56, 0.57], B0)])
    ref = {"median": [0.86, 0.88, 0.9], "sample_count": 4.7, "abs_threshold": 0.05, "rel_threshold": 0.05}
    add("session reference keeps", [r_fresh], ref=ref)
    add("session outlier drops fresh", [make_run(t, E0, K0, [0.86, 0.88, 0.97], B0)], ref=ref)
    add("session outlier, relative", [make_run(t, E0, K0, W0, B0),
                                      make_run(t, E0, K0, [0.86, 0.88, 0.9], [0.02, 0.025, 0.03])],
        ref={"median": [0.86, 0.88, 0.001], "sample_count": None})
    add("session reference strings", [r_fresh], ref={"median": ["0.8", 0.88, 0.9], "abs_threshold": "0.1",
                                                     "rel_threshold": 1})
    add("session reference bad median", [r_fresh], ref={"median": [0.8, 0.9]})
    add("session reference threshold None", [r_fresh], ref={"median": [0.8, 0.88, 0.9], "abs_threshold": None})

    s = [samples(E0, K0, W0, B0, 0.005, seed) for seed in (10, 11, 12, 13, 14)]
    with_samples = [make_run(t, E0, K0, W0, B0, smp=s[i], fit=fit_summary(1.0 + i / 10)) for i in range(5)]
    add("refit two runs", with_samples[:2])
    biased_samples = samples([0.3, 0.3, 0.3], [9, 9, 9], W0, B0, 0.005, 20)
    add("cross validation", with_samples[:3] + [make_run(t, E0, K0, W0, B0, smp=biased_samples)] + [with_samples[3]])
    add("cross validation, one without samples", [with_samples[0], make_run(t, E0, K0, W0, B0), with_samples[1],
                                                  with_samples[2], with_samples[4]])
    add("refit fresh only", [r_restored, with_samples[0]])
    add("mean with partial samples", [with_samples[0], r_fresh])
    no_ov = make_run(t, E0, K0, W0, B0, fit={"overall_validation": {"mean_delta_e": "x", "max_delta_e": 2,
                                                                     "channel_rmse": ["a"]}})
    add("mean, odd validation", [no_ov, {"params": {"E": "abc", "k": [1, 2, 3], "white_C0": None},
                                         "fit_summary": [1]},
                                 {"params": {"E": [0.1, 0.2, 0.3]}, "fit_summary": {"overall_validation": [2]}},
                                 make_run(t, E0, K0, W0, B0)])
    add("mean, ragged channel rmse", [make_run(t, E0, K0, W0, B0, fit={"overall_validation": {
        "channel_rmse": [1, 2]}}), make_run(t, E0, K0, W0, B0)])
    add("overall validation is a list", [r_fresh], fit={"overall_validation": [1]})
    add("missing substrates", [r_fresh], payload={"parameters": {"channels": [{"E": E0, "k": K0}]}})
    add("meta is a list", [r_fresh], payload={**stage, "meta": [1]})
    add("no meta, fitted substrates", [r_fresh], payload={k: v for k, v in stage.items() if k != "meta"})
    add("material summary list", [r_fresh], summary=[1])
    add("run is not a dict", [5, r_fresh])
    add("params is a list", [{"params": [1]}, r_fresh])
    add("integer averages", [make_run(t, [1, 0, 1], [2, 2, 2], [1, 1, 1], [0, 0, 0])],
        payload=params([1, 0, 1], [2, 2, 2], [1, 1, 1], [0, 0, 0]))
    add("nan white", [make_run(t, E0, K0, [float("nan"), 0.9, 0.9], B0), make_run(t, E0, K0, W0, B0)])
    return out


def main() -> None:
    build_library()
    result = {**pure_cases(), **tree_cases(), "now": NOW, "numpy": np.__version__}
    text = json.dumps(result, ensure_ascii=False)
    for bad in ("/Users/", "/private/", "/var/folders/", str(OUT)):
        if bad in text:
            raise RuntimeError(f"local path in the reference: {bad}")
    save_json(OUT / "expected.json", result)


main()
