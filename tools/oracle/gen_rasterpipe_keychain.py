# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for keychain_loop_footprint() in core/geometry_utils.py.

    tools/oracle/run.sh python tools/oracle/gen_rasterpipe_keychain.py

Runs upstream ec3df716 with synthetic sizes. Writes tests/fixtures/rasterpipe/keychain/:
  footprint.json  one entry per call: the arguments, and either the first value and number of points of
                  each ring (the exterior first) or the error
  arrays.npz      "points": all rings after each other as x, y rows, in float64
"""
from __future__ import annotations

from typing import Any

import numpy as np
from oracle_common import FIXTURES, deterministic, save_json, save_npz, write_manifest

deterministic()

from core import geometry_utils

OUT = FIXTURES / "rasterpipe" / "keychain"


def main() -> None:
    cases: list[dict[str, Any]] = []
    points: list[np.ndarray] = []
    used = 0

    def add(*args: float) -> None:
        nonlocal used
        case: dict[str, Any] = {"args": list(args)}
        try:
            polygon = geometry_utils.keychain_loop_footprint(*args)
        except Exception as error:
            case["error"] = {"type": type(error).__name__, "message": str(error)}
        else:
            case["rings"] = []
            for ring in (polygon.exterior, *polygon.interiors):
                xy = np.asarray(ring.coords, dtype=np.float64)
                case["rings"].append([used, len(xy)])
                points.append(xy)
                used += len(xy)
            case["valid"] = bool(polygon.is_valid)
        cases.append(case)

    for angle in (0, 1, 30, 45, 89.5, 90, 135, 180, 270, 359, 360, -45, -90, 720.25, 1e6):
        add(4.0, 8.0, 2.5, 0.0, 0.0, angle)  # the default sizes
        add(6.3, 11.7, 3.1, 12.34, -56.78, angle)
    for width, length, hole in [
        (4.0, 8.0, 0.0), (4.0, 8.0, 100.0), (4.0, 2.0, 2.5), (4.0, 2.1, 2.5), (4.0, 0.0, 2.5),  # limits
        (1, 2, 1), (2, 4, 1), (20.0, 50.0, 15.0), (0.01, 0.02, 0.005), (1000.0, 2000.0, 500.0),
        (0.0, 8.0, 2.5), (-4.0, 8.0, 2.5), (4.0, -8.0, 2.5), (4.0, 8.0, -2.5),
    ]:
        add(width, length, hole, 0.0, 0.0, 0.0)
        add(width, length, hole, 1000.5, -2000.25, 33.0)

    assert geometry_utils.KEYCHAIN_JOINT_INSET_MM == 0.4
    save_npz(OUT / "arrays.npz", points=np.concatenate(points))
    save_json(OUT / "footprint.json", {"joint_inset_mm": geometry_utils.KEYCHAIN_JOINT_INSET_MM, "cases": cases})
    write_manifest(OUT, source="Upstream ec3df716 results for synthetic sizes", license="AGPL-3.0-only")
    errors = {f"{c['error']['type']}: {c['error']['message']}" for c in cases if "error" in c}
    print(len(cases), "cases,", used, "points,", sum("error" in c for c in cases), "errors", sorted(errors),
          "invalid:", [c["args"] for c in cases if c.get("valid") is False])


if __name__ == "__main__":
    main()
