# SPDX-License-Identifier: AGPL-3.0-only
"""One case of the gradient card workflow in the original app. Started by gen_gradient_fit.mjs.

    tools/oracle/run.sh python tools/oracle/gen_gradient_fit.py <case> <server port> <materials dir> <output dir>

Sends the requests of the original frontend to the original server (run.sh server, empty data
directory) and saves status, response and the files of the material library after each request. The
server runs the unchanged code: no SVD is permuted here.

The choices inside the server are not visible, so the original functions run again in this process on
the same input. Their results must equal those of the server (asserted) and then give the trace: the
samples of each orientation, every _fit_component() call, all scores and the run selection.

Times and URLs are replaced by "<varies>". Ids made by a run are numbered in the order in which they
first appear in the case ("<varies:profile:1>", "<varies:session:1>"), so equal ids keep the same name.
Fixed values from our own input are kept. Blocks that occur more than once are stored once under
"shared" and referred to as {"$shared": name}.

The cases were chosen after their author had seen an exploration of the original with permuted SVDs
(which inputs change). No TypeScript of least_squares or of this workflow existed. All data is
synthetic and says nothing about real photos.
"""
from __future__ import annotations

import copy
import io
import json
import sys
import zipfile
from dataclasses import asdict, replace
from pathlib import Path
from typing import Any

import httpx
import numpy as np
from core.single_stage import material_calibration as mc
from core.single_stage import material_runs as mr
from core.single_stage.kit import SINGLE_STAGE_SPEC
from oracle_common import DATA, FIXTURES, array_digest, deterministic, save_json, save_npz, write_manifest
from PIL import Image

CASE, PORT, LIBRARY, OUT = sys.argv[1], int(sys.argv[2]), Path(sys.argv[3]), Path(sys.argv[4])
API = f"http://127.0.0.1:{PORT}/api/extractor"
FIXED_TIME = "2026-01-01T00:00:00+00:00"
FIXED_PROFILE, NO_SESSION = "profile_0", "missing"  # ids of our own input
TIMES = {"generated_at", "captured_at", "captured_at_anchor", "aggregated_at", "created_at", "updated_at"}
IDS = {"session_id": "session", "material_profile_id": "profile"}
SHARED = {"fit_samples", "samples", "sample_boxes", "kit_manifest", "spec"}

deterministic()
saved = np.load(FIXTURES / "numerics" / "least_squares" / "stability_inputs.npz")
client = httpx.Client(trust_env=False, timeout=300)
shared: dict[str, Any] = {}
arrays: dict[str, np.ndarray] = {}
ids: dict[str, str] = {}  # id of this run -> its name in the references
steps: list[dict[str, Any]] = []
cell_values: dict[bytes, np.ndarray] = {}  # the linear values behind a photo
session: dict[str, Any] = {}  # what the server keeps for the last extraction

# ------------------------------------------------------------------ records


def tidy(value: Any, key: str = "") -> Any:
    if key in TIMES and isinstance(value, str) and value != FIXED_TIME:
        return "<varies>"
    if key in IDS and isinstance(value, str) and value not in (FIXED_PROFILE, NO_SESSION):
        kind = f"<varies:{IDS[key]}:"
        return ids.setdefault(value, f"{kind}{sum(name.startswith(kind) for name in ids.values()) + 1}>")
    if key.endswith("_url") and isinstance(value, str):
        return "<varies>"
    if isinstance(value, float) and not np.isfinite(value):
        return f"<{json.dumps(value)}>"  # <NaN> or <Infinity>
    if key in SHARED and value:
        text = json.dumps(json.loads(json.dumps(value), parse_constant=lambda name: f"<{name}>"))
        for name, block in shared.items():
            if json.dumps(block) == text:
                return {"$shared": name}
        name = f"{key}_{len(shared)}"
        shared[name] = json.loads(text)
        return {"$shared": name}
    if isinstance(value, dict):
        return {k: tidy(v, k) for k, v in value.items()}
    if isinstance(value, list):
        return [tidy(v) for v in value]
    return value


def same(a: Any, b: Any, path: str = "") -> None:
    """Asserts that two JSON values are equal, apart from times and ids made by a run. Fixed ids count."""
    a, b = json.loads(json.dumps(a)), json.loads(json.dumps(b))

    def check(x: Any, y: Any, where: str) -> None:
        if isinstance(x, dict) and isinstance(y, dict):
            assert x.keys() == y.keys(), (where, x.keys() ^ y.keys())
            for k in x:
                if k in TIMES or (k in IDS and not {FIXED_PROFILE, NO_SESSION} & {x[k], y[k]}):
                    continue
                check(x[k], y[k], f"{where}/{k}")
        elif isinstance(x, list) and isinstance(y, list):
            assert len(x) == len(y), where
            for i, (p, q) in enumerate(zip(x, y, strict=True)):
                check(p, q, f"{where}/{i}")
        else:
            assert type(x) is type(y) and x == y, (where, x, y)

    check(a, b, path)


class Fits:
    """Records the _fit_component() calls of a block and stores each distinct input once."""

    def __enter__(self) -> "Fits":
        self.calls: list[int] = []
        self.real = mc._fit_component
        mc._fit_component = self.fit
        return self

    def fit(self, *inputs: np.ndarray) -> Any:
        result = self.real(*inputs)
        stacked = np.stack(inputs)
        for index in range(fit_count()):
            if np.array_equal(arrays[f"fit{index}.in"], stacked):
                assert arrays[f"fit{index}.out"].tolist() == list(result)
                break
        else:
            index = fit_count()
            arrays[f"fit{index}.in"] = stacked  # thickness_mm, white_obs, black_obs
            arrays[f"fit{index}.out"] = np.array(result)  # E, k, C0_white, C0_black, rmse
        self.calls.append(index)
        return result

    def __exit__(self, *_: Any) -> None:
        mc._fit_component = self.real


def fit_count() -> int:
    return sum(name.endswith(".out") for name in arrays)


def library() -> dict[str, Any]:
    """Every JSON file of the material library. "_sync" is the app's own state, not a material."""
    files = sorted(p for p in LIBRARY.rglob("*.json") if p.relative_to(LIBRARY).parts[0] != "_sync")
    return {p.relative_to(LIBRARY).as_posix(): json.loads(p.read_text("utf-8")) for p in files}


def record(request: dict[str, Any], response: httpx.Response, **more: Any) -> None:
    # JSON bodies only. Error texts of the original are part of the reference.
    steps.append({"request": request, "status": response.status_code, "response": tidy(response.json()), **more})


# ------------------------------------------------------------------- inputs


def photo(rgb: np.ndarray) -> bytes:
    """A lossless picture of the whole card: one 8-bit color per cell, and the first one in the gaps."""
    spec, scale = SINGLE_STAGE_SPEC, mc._WARP_PIXELS_PER_MM
    size = [int(round(v * scale)) for v in (spec.board_height_mm, spec.board_width_mm)]
    image = np.empty((*size, 3), np.uint8)
    image[:] = rgb[0]
    for index, color in enumerate(rgb):
        row, col = divmod(index, spec.grid_cols)
        x, y = (spec.margin_mm + i * (spec.block_mm + spec.gap_mm) for i in (col, row))
        image[int(y * scale):int((y + spec.block_mm) * scale), int(x * scale):int((x + spec.block_mm) * scale)] = color
    buffer = io.BytesIO()
    Image.fromarray(image).save(buffer, "PNG", optimize=True)
    return buffer.getvalue()


def card(*channels: str) -> tuple[bytes, bytes]:
    """Photos whose R, G and B cells are the 8-bit colors of three cases of the stability check."""
    photos = []
    for part in ("white", "black"):
        linear = np.stack([saved[f"{name}.{part}"] for name in channels], axis=1)
        colors = mc._linear_to_srgb_uint8(linear)
        assert np.array_equal(mc._srgb_to_linear(colors), linear)  # the fit gets exactly the saved values
        photos.append(photo(colors))
        cell_values[photos[-1]] = linear
    return photos[0], photos[1]


def uniform(white: float, black: float) -> tuple[bytes, bytes]:
    return tuple(photo(mc._linear_to_srgb_uint8(np.full((18, 3), v))) for v in (white, black))  # type: ignore[return-value]


def make_zip(files: dict[str, str]) -> bytes:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, text in files.items():
            archive.writestr(zipfile.ZipInfo(name), text, zipfile.ZIP_DEFLATED)
    return buffer.getvalue()


def kit(**changes: Any) -> bytes:
    """manifest.json as generate_single_stage_kit() writes it, without the printing files."""
    return make_zip({"manifest.json": json.dumps({
        "schema_version": "1.0", "workflow": "single-stage-kit", "substrate_id": "white",
        "substrate_display_name": "White", "material_default": "PLA Basic",
        "dataset_layout": "{substrate_id}/{color_name}/", "spec": {**asdict(SINGLE_STAGE_SPEC), **changes},
        "labelme": {"required_labels": ["ColorChecker", "stage"], "dataset_layout": "{substrate_id}/{color_name}/",
                    "color_source": "folder_name"},
        "shared_model_filename": "single_stage_white.3mf", "jobs": [],
    }, indent=2)})


def use(name: str, content: bytes) -> str:
    """Saves an input file once and returns its name."""
    path = OUT / "inputs" / name
    path.parent.mkdir(parents=True, exist_ok=True)
    assert not path.exists() or path.read_bytes() == content, name
    path.write_bytes(content)
    return name


KIT = kit()
A = ("card_e0.2_k4.0_n0.002", "card_e0.5_k4.0_n0.002", "card_e0.9_k4.0_n0.002")
B = ("card_e0.2_k4.0_n0.02", "card_e0.5_k4.0_n0.02", "card_e0.9_k4.0_n0.02")
D = ("card_e0.2_k4.0_n0.002", "card_e0.5_k4.0_n0.002", "card_e0.9_k4.0_n0.02")
C = ("card_e0.2_k15.0_n0.002", "card_e0.5_k15.0_n0.002", "card_e0.9_k15.0_n0.002")

# ----------------------------------------------------------------- requests


def extract(name: str, photos: tuple[bytes, bytes], *, manual: str | None = None, kit_zip: bytes = KIT,
            kit_name: str = "kit.zip", trace: bool = True, **fields: str) -> None:
    width, height = Image.open(io.BytesIO(photos[0])).size
    corners = [[0, 0], [width - 1, 0], [width - 1, height - 1], [0, height - 1]]
    form = {"white_corner_points": json.dumps(corners), "black_corner_points": json.dumps(corners),
            "image_source": "raw", **fields}
    if manual:
        form |= {"manual_white_orientation": manual, "manual_black_orientation": manual}
    files = {"dataset_zip": use(kit_name, kit_zip), "white_image": use(f"{name}_white.png", photos[0]),
             "black_image": use(f"{name}_black.png", photos[1])}
    response = client.post(f"{API}/extract-gradient-card-stage-a", data=form,
                           files={k: (v, (OUT / "inputs" / v).read_bytes()) for k, v in files.items()})
    request = {"call": "extract-gradient-card-stage-a", "form": form, "files": files}
    if not trace:
        record(request, response)
        return
    assert response.status_code == 200, response.text
    body = response.json()
    previews = {}
    for side in ("white", "black"):
        image = client.get(f"http://127.0.0.1:{PORT}{body[f'{side}_warp_preview_url']}")
        previews[side] = array_digest(np.array(Image.open(io.BytesIO(image.content)).convert("RGB")))

    # The same extraction in this process
    candidates: list[list[Any]] = []
    ranked: list[Any] = []
    real_candidates, real_ranking = mc._build_warp_candidates, mc._build_orientation_ranking

    def warp(*args: Any) -> Any:
        candidates.append(real_candidates(*args))
        return candidates[-1]

    def ranking(results: Any, **kwargs: Any) -> Any:
        ranked.extend(results)
        return real_ranking(results, **kwargs)

    mc._build_warp_candidates, mc._build_orientation_ranking = warp, ranking
    zip_path = DATA / "kit.zip"
    zip_path.write_bytes(kit_zip)
    decoded = [np.array(Image.open(io.BytesIO(p)).convert("RGB")) for p in photos]
    with Fits() as fits:
        result = mc.extract_stage_a_material_from_gradient_cards(
            decoded[0], decoded[1], corners, corners, str(zip_path), str(DATA / "params.json"),
            manual_white_orientation=manual, manual_black_orientation=manual, image_source="raw")
    mc._build_warp_candidates, mc._build_orientation_ranking = real_candidates, real_ranking
    # The response leaves some fields out. The saved archive has all of them.
    for part, full in (("fit_summary", result.fit_summary), ("material_summary", result.material_summary)):
        same(body[part], {k: full[k] for k in body[part]})
    assert body["orientation_ranking"]["top_candidates"] == result.fit_summary["orientation_ranking"]["top_candidates"]
    same(body["warnings"], result.warnings)
    assert previews == {"white": array_digest(result.white_warp_rgb), "black": array_digest(result.black_warp_rgb)}
    session.update(id=body["session_id"], params=result.params_payload, fit=result.fit_summary, material=result.material_summary,
                   source=result.source_summary)

    step = len(steps)
    sides = {}
    for side, options, content in zip(("white", "black"), candidates, photos, strict=True):
        if content in cell_values:  # the sampled values are exactly those of the saved cases (identity)
            assert np.array_equal(options[0].linear_samples, cell_values[content])
        arrays[f"step{step}.{side}_samples"] = np.stack([c.linear_samples for c in options])
        sides[side] = [{"orientation": c.orientation_label, "warp_sha256": array_digest(c.warped_rgb),
                        "samples_sha256": array_digest(c.linear_samples)} for c in options]
    calls = np.array(fits.calls).reshape(-1, 3)
    # Before sorting: white orientations in the outer loop, black ones in the inner loop, three channels each
    record(request, response, trace={
        "source_summary": tidy(result.source_summary), "params_payload": tidy(result.params_payload),
        "preview_sha256": previews,
        # Arrays stepN.white_samples and stepN.black_samples (8, 18, 3) hold the linear samples
        "candidates": sides, "fit_calls": calls.tolist(),
        # All combinations after sorting; score: anchor, mean dE, rmse, max dE (not rounded)
        "sorted": [{"white": r[1].orientation_label, "black": r[2].orientation_label, "score": list(r[0]),
                    "E": r[3]["parameters"]["channels"][0]["E"], "k": r[3]["parameters"]["channels"][0]["k"],
                    "warnings": [w for w in r[6] if "Stage A" in w or "C0_white" in w]} for r in ranked],
    })


def save(name: str, *, target: str | None = None, mode: str | None = None, trace: bool = True) -> None:
    form = {"session_id": session.get("id", NO_SESSION), "material_name": name}
    if target:
        form["target_directory_name"] = target
    if mode:
        form["save_mode"] = mode
    response = client.post(f"{API}/save-gradient-card-material", data=form)
    request = {"call": "save-gradient-card-material", "form": tidy(form)}
    files = library()
    if not trace:
        record(request, response, server_files=tidy(files))
        return
    assert response.status_code == 200, response.text
    directory = response.json()["material_summary"]["directory_name"]
    archive = files[f"{directory}/material.json"]
    runs = archive["verification_runs"]
    reference = mr._compute_session_white_c0_reference(
        LIBRARY, image_source="raw", captured_at_iso=runs[-1]["captured_at"], exclude_directory=LIBRARY / directory)
    if reference:
        reference.pop("captured_at_anchor")
    with Fits() as cross:
        selection = mr._select_runs_for_refit(copy.deepcopy(runs), session_white_c0_reference=reference)
    with Fits() as fits:
        payload, fit_summary, material_summary = mr._aggregate_stage_a_runs(
            material_name=archive["material_name"], params_payload=copy.deepcopy(session["params"]),
            fit_summary=copy.deepcopy(session["fit"]), material_summary=copy.deepcopy(session["material"]),
            verification_runs=copy.deepcopy(runs), session_white_c0_reference=reference)
    same(archive["aggregation"]["selection"], selection)
    same(files[f"{directory}/stage_A_parameters.json"], payload)
    same(archive["fit_summary"], fit_summary)
    same(archive["material_summary"], material_summary)
    assert fits.calls[:len(cross.calls)] == cross.calls
    record(request, response, server_files=tidy(files), trace={
        "session_white_c0_reference": reference,
        # Three calls (R, G, B) for each run, in the order of the runs, then three for the combined fit
        "cross_validation_fits": cross.calls, "refit": fits.calls[len(cross.calls):],
    })


def bulk_import(name: str, content: bytes) -> None:
    use(name, content)
    response = client.post(f"{API}/gradient-card-materials/import", files=[("archives", (name, content))])
    record({"call": "gradient-card-materials/import", "files": {"archives": name}}, response, server_files=tidy(library()))


def material_zip(directory: str, runs: list[dict[str, Any]], params: dict[str, Any]) -> bytes:
    """A material archive in the app's own layout, with runs built by the original code."""
    archive = {
        "schema_version": "1.1", "kind": "lumina_stage_a_material", "material_name": directory, "brand": None,
        "material_profile_id": FIXED_PROFILE, "created_at": FIXED_TIME, "updated_at": FIXED_TIME,
        "stage_a_params_file": "stage_A_parameters.json", "fit_summary": runs[-1]["fit_summary"],
        "material_summary": {k: v for k, v in runs[-1]["material_summary"].items() if k != "fit_samples"},
        "source": runs[-1]["source"], "verification_count": len(runs), "verification_runs": runs,
        "aggregation": {"method": "mean", "aggregated_at": FIXED_TIME, "image_source": "raw", "selection": None},
    }
    return make_zip({f"materials/{directory}/material.json": json.dumps(archive, indent=1),
                     f"materials/{directory}/stage_A_parameters.json": json.dumps(params, indent=1)})


def made_run(*channels: str) -> tuple[dict[str, Any], dict[str, Any]]:
    """A run with exactly the saved values, which need not be 8-bit colors."""
    thickness = saved[f"{channels[0]}.thickness"]
    white, black = (np.stack([saved[f"{n}.{part}"] for n in channels], axis=1) for part in ("white", "black"))
    layers = tuple(int(v) for v in np.round(thickness / SINGLE_STAGE_SPEC.layer_height_mm))
    spec = replace(SINGLE_STAGE_SPEC, step_layers=layers)
    params, fit, material, _ = mc._build_fit_payload(
        material_label="PLA Basic", thickness_mm=thickness, white_linear=white, black_linear=black, sample_boxes=[],
        warp_width_px=1340, warp_height_px=680, manifest={}, spec=spec)
    params["meta"]["generated_at"] = FIXED_TIME
    run = mr._build_verification_run(params_payload=params, fit_summary=fit, material_summary=material,
                                     source_summary={"image_source": "raw"}, captured_at=FIXED_TIME)
    for part, array in (("thickness_mm", thickness), ("white_linear", white), ("black_linear", black)):
        assert np.array_equal(np.array(run["samples"][part]), array)
    return run, params


# -------------------------------------------------------------------- cases


def normal_auto() -> None:
    extract("a", card(*A))
    save("Normal")


def k60() -> None:
    extract("k60", card(*["card_e0.5_k60.0_n0.02"] * 3))
    save("K60")


def uniform_photos() -> None:
    extract("uniform", uniform(0.85, 0.02))
    save("Uniform")


def history() -> None:
    """Manual orientation; first save and combined fits. Run 1 (b) has a mean dE above 3 and is left out
    from the third save on. The fifth save compares runs 0, 2, 3 and 4 by cross-validation. Run 2 (c) has
    another k, so it clearly has the highest score and is left out."""
    extract("a", card(*A), manual="identity")
    save("History")
    for name, photos in (("b", card(*B)), ("c", card(*C)), ("d", card(*D)), ("a", card(*A))):
        extract(name, photos, manual="identity")
        save("History", target="History", mode="merge")


def close_scores() -> None:
    """Runs 0 and 1 swap R and G, and runs 2 and 3 have equal channels, so the scores of runs 0 and 1 are
    equal in exact arithmetic and only rounding could tell them apart. In the reference they are equal, so
    the earlier run is kept. Scores that are close but different are not covered."""
    x, y = "card_e0.2_k4.0_n0.002", "card_e0.5_k4.0_n0.002"
    for index, (name, channels) in enumerate((("xyy", (x, y, y)), ("yxy", (y, x, y)), ("yyy", (y, y, y)), ("yyy", (y, y, y)))):
        extract(name, card(*channels), manual="identity")
        save("Close", target="Close" if index else None, mode="merge" if index else None)


def mean() -> None:
    """An imported run without samples, as in older archives: parameters are averaged."""
    run, params = made_run(*A)
    del run["samples"], run["material_summary"]["fit_samples"]
    bulk_import("without_samples.zip", material_zip("Mean", [run], params))
    extract("b", card(*B), manual="identity")
    save("Mean", target="Mean", mode="merge")


def none_selected() -> None:
    """Another material of the same session has a different white: even the new run is excluded."""
    extract("a", card(*A), manual="identity")
    save("Normal")
    extract("uniform_0.7", uniform(0.7, 0.02), manual="identity")
    save("Other")


def import_merge() -> None:
    """Imports same_thickness and transparent unchanged. The new photos are uniform, because the app
    excludes older runs with more structural flags than the new one or another white. The first merge
    fits all samples together, the second one also fits each run alone (cross-validation)."""
    first, params = made_run(*["same_thickness"] * 3)
    second, _ = made_run(*["transparent"] * 3)
    bulk_import("same_thickness_transparent.zip", material_zip("Imported", [first, second], params))
    for _ in range(2):
        extract("uniform_0.7", uniform(0.7, 0.02), manual="identity")
        save("Imported", target="Imported", mode="merge")


def errors() -> None:
    photos = card(*A)
    for name, content in (
        ("no_manifest.zip", make_zip({"readme.txt": "x"})), ("not_a_zip.zip", b"x"),
        ("bad_json.zip", make_zip({"manifest.json": "{"})),
        ("short_step_layers.zip", kit(step_layers=list(range(17)))),  # ValueError
        ("text_block_mm.zip", kit(block_mm="10")),  # TypeError
        ("kit.txt", b"x"),
    ):
        extract("a", photos, manual="identity", kit_zip=content, kit_name=name, trace=False)
    for fields in ({"white_corner_points": "[[0, 0]]"}, {"white_corner_points": "["},
                   {"manual_white_orientation": "up"}, {"image_source": "other"}, {"image_source": "restored"}):
        extract("a", photos, trace=False, **fields)
    save("Missing", trace=False)
    bulk_import("not_a_zip.zip", b"x")
    run, params = made_run(*A)
    bulk_import("kit.txt", b"x")
    bulk_import("no_parameters.zip", make_zip({"materials/X/material.json": "{}"}))
    run["samples"]["white_linear"][3][0] = float("nan")
    bulk_import("nan_sample.zip", material_zip("Nan", [run], params))
    extract("a", photos, manual="identity")
    save(" ", trace=False)
    save("Missing", target="Missing", mode="merge", trace=False)
    save("Nan", target="Nan", mode="merge", trace=False)


CASES = {"normal_auto": normal_auto, "history": history, "k60": k60, "uniform": uniform_photos, "mean": mean,
         "none_selected": none_selected, "close_scores": close_scores, "import_merge": import_merge, "errors": errors}
assert library() == {}, "the material library must be empty"
CASES[CASE]()
assert not [i for i in ids if i in json.dumps([steps, shared])], "an id is left in another field"
save_json(OUT / f"{CASE}.json", {"case": CASE, "about": (CASES[CASE].__doc__ or "").strip(), "steps": steps, "shared": shared})
if arrays:
    save_npz(OUT / f"{CASE}.npz", **arrays)
write_manifest(OUT, source="Synthetic photos and archives; results from the original server (upstream ec3df716)",
               license="AGPL-3.0-only")  # complete after the last case
print(CASE, [s["status"] for s in steps], "fits", fit_count())
