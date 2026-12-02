# SPDX-License-Identifier: AGPL-3.0-only
"""Large sources for the merged 3MF writer, and the time and memory of the original.

Writes tests/local-data/merged_threemf/large/ (not committed): two sources with about
500,000 triangles each, and reference.json with the measurements and the normalized output.
web/test/merged_threemf_large.test.ts reads them; it is skipped if they do not exist.

Run: tools/oracle/run.sh python tools/oracle/bench_merged_threemf.py
"""
from __future__ import annotations

import json
import resource
import subprocess
import sys
import time
from pathlib import Path

from oracle_common import DATA, LOCAL, deterministic, save_json

deterministic()
OUT = LOCAL / "merged_threemf" / "large"
TARGET = {"slicer": "BambuStudio", "printer_id": "bambu-x1c", "nozzle_size": "0.4"}
SIDE = 354  # squares per side of one height field: 2 * SIDE ** 2 triangles
PARTS = 2


def make_sources() -> None:
    import numpy as np
    import trimesh

    from threemf_common import fixed_uuids
    from utils.slicer_3mf_writer import export_scene_with_slicer_metadata

    for number in (1, 2):
        scene = trimesh.Scene()
        for part in range(PARTS):
            x, y = np.meshgrid(np.linspace(0, 50, SIDE + 1), np.linspace(0, 40, SIDE + 1), indexing="ij")
            z = part + np.sin(x * number) * np.cos(y) / 3 + 0.5
            vertices = np.stack([x + number / 3, y, z], axis=-1).reshape(-1, 3)
            corner = (np.arange(SIDE)[:, None] * (SIDE + 1) + np.arange(SIDE)).ravel()
            faces = np.concatenate([
                np.stack([corner, corner + SIDE + 1, corner + 1], axis=1),
                np.stack([corner + 1, corner + SIDE + 1, corner + SIDE + 2], axis=1)])
            name = f"Part {part}"
            scene.geometry[name] = trimesh.Trimesh(vertices, faces, process=False)
            scene.graph.update(name, geometry=name)
        names = list(scene.geometry)
        with fixed_uuids():
            export_scene_with_slicer_metadata(
                scene, str(OUT / f"source-{number}.3mf"), slot_names=names,
                preview_colors={name: (40 * index, 80, 120, 255) for index, name in enumerate(names)},
                base_height_mm=1.2, color_height_mm=0.4, face_orientation="up", **TARGET)


def measure() -> None:
    from threemf_common import describe, fixed_uuids
    from utils.fatcat_metadata import read_source_metadata, select_metadata_target
    from utils.merged_bambu_3mf_writer import read_merge_source_info
    from utils.slicer_3mf_writer import MaterialSlot, MergedItem, MergedSlicer3MFWriter

    target = select_metadata_target(**TARGET, device_profile_id=None, build_plate_id=None)
    sources = [OUT / f"source-{number}.3mf" for number in (1, 2)]
    slots = [read_source_metadata(path, target=target)["slots"] for path in sources]
    before = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    started = time.perf_counter()
    info = read_merge_source_info(sources[0], metadata_target=target)
    info_seconds = time.perf_counter() - started
    info_peak = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    output = DATA / "large-merged.3mf"
    items = [MergedItem(f"大图 {index}.png", path, tuple(MaterialSlot(**slot) for slot in slots[index]), 60.0 * index, 5.0)
             for index, path in enumerate(sources)]
    started = time.perf_counter()
    with fixed_uuids():
        MergedSlicer3MFWriter().write(
            items, output, plate_width_mm=256, plate_depth_mm=256, metadata_target=target,
            printer_id=TARGET["printer_id"], nozzle_size=TARGET["nozzle_size"])
    write_seconds = time.perf_counter() - started
    peak = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    payload = output.read_bytes()
    output.unlink()
    mib = 1024 * 1024
    print(json.dumps({
        "info_s": info_seconds, "write_s": write_seconds, "rss_before_mib": before / mib,
        "rss_info_mib": info_peak / mib, "rss_peak_mib": peak / mib, "output_bytes": len(payload),
        "info": info, "slots": slots, "expected": describe(payload),
    }, ensure_ascii=False))


if sys.argv[1:] == ["measure"]:
    measure()
else:
    OUT.mkdir(parents=True, exist_ok=True)
    make_sources()
    runs = []
    for _ in range(3):
        result = subprocess.run([sys.executable, str(Path(__file__)), "measure"], check=True, capture_output=True, text=True)
        runs.append(json.loads(result.stdout.splitlines()[-1]))
        print({key: round(value, 3) for key, value in runs[-1].items() if isinstance(value, (int, float))})
    assert all(run["expected"] == runs[0]["expected"] for run in runs)
    save_json(OUT / "reference.json", {
        **runs[0],
        "target": TARGET,
        "info_s": min(run["info_s"] for run in runs),
        "write_s": min(run["write_s"] for run in runs),
        "rss_increase_mib": min(run["rss_peak_mib"] - run["rss_before_mib"] for run in runs),
    })
