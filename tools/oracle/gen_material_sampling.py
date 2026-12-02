# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for core/material_candidate_sampling.py.

    tools/oracle/run.sh python tools/oracle/gen_material_sampling.py

Runs upstream ec3df716. Writes tests/fixtures/material_sampling/:
  cases.json   the arguments of each call and the key of its result, or its error
  arrays.npz   the results (uint16 recipes, bool masks)
"""
from __future__ import annotations

from typing import Any

import numpy as np
from oracle_common import FIXTURES, deterministic, save_json, save_npz, write_manifest

deterministic()

from core import material_candidate_sampling as mcs

OUT = FIXTURES / "material_sampling"


def main() -> None:
    arrays: dict[str, np.ndarray] = {}
    cases: list[dict[str, Any]] = []

    def record(kind: str, kwargs: dict[str, Any], run) -> None:
        case: dict[str, Any] = {"kind": kind, "args": kwargs}
        try:
            result = run()
        except Exception as error:  # noqa: BLE001
            case["error"] = {"type": type(error).__name__, "message": str(error)}
        else:
            if isinstance(result, mcs.CandidateRecipeBatch):
                for name in ("recipes", "pinned_mask"):
                    key = f"{len(cases)}_{name}"
                    arrays[key] = getattr(result, name)
                    case[name] = key
            elif isinstance(result, np.ndarray):
                key = f"{len(cases)}_result"
                arrays[key] = result
                case["result"] = key
            else:
                case["result"] = result
        cases.append(case)

    for material_count, layer_count, budget, seed in (
        (1, 1, 1, 0), (2, 3, 100, 0), (3, 5, 243, 0), (3, 5, 242, 0), (4, 5, 50, 0), (4, 5, 1024, 7),
        (8, 5, 4096, 0), (8, 10, 3000, 3), (5, 6, 1, 0), (5, 6, 5, 0), (5, 6, 6, 0), (16, 5, 20000, 11),
        (2, 30, 500, 2), (300, 2, 1000, 1), (0, 5, 10, 0), (4, 0, 10, 0), (4, 5, 0, 0), (65537, 1, 10, 0),
    ):
        kwargs = {"material_count": material_count, "layer_count": layer_count, "candidate_budget": budget, "seed": seed}
        record("generate", kwargs, lambda kwargs=kwargs: mcs.generate_candidate_recipes(**kwargs))
    for material_count, layer_count, count, seed, block_rows in (
        (4, 5, 100, 0, None), (4, 5, 100, 0, 16), (4, 5, 100, 0, 1000), (7, 3, 37, 5, 10), (3, 8, 1, 1, None),
        (3, 8, 1, 1, 4), (3, 8, 0, 1, None), (6, 30, 64, 9, 8), (5, 31, 20, 4, None), (5, 31, 20, 4, 8),
    ):
        kwargs = {"material_count": material_count, "layer_count": layer_count, "count": count, "seed": seed,
                  "block_rows": block_rows}
        record("low_discrepancy", kwargs, lambda kwargs=kwargs: mcs._low_discrepancy_recipes(**kwargs))
    for material_count, layer_count, limit in ((1, 4, 10), (3, 4, 100), (4, 1, 100), (5, 6, 7), (6, 9, 1000), (3, 4, 0)):
        kwargs = {"material_count": material_count, "layer_count": layer_count, "limit": limit}
        record("pair_ramp", kwargs, lambda kwargs=kwargs: mcs._pair_ramp_recipes(**kwargs))
    for material_count, layer_count, start, count in ((3, 4, 0, 81), (7, 5, 1000, 50), (65536, 3, 2**40, 4), (5, 2, 3, 0)):
        kwargs = {"material_count": material_count, "layer_count": layer_count, "start": start, "count": count}
        record("space_chunk", kwargs, lambda kwargs=kwargs: mcs._recipe_space_chunk(**kwargs))
    for material_count, layer_count, limit in ((3, 4, 1000), (3, 4, 81), (3, 4, 80), (100, 10, 10**9), (1, 50, 5)):
        kwargs = {"material_count": material_count, "layer_count": layer_count, "limit": limit}
        record("safe_total", kwargs, lambda kwargs=kwargs: mcs._safe_total_count(**kwargs))
    rows = np.array([[1, 2], [0, 0], [1, 2], [2, 1], [0, 0], [256, 1], [1, 256]], np.uint16)
    record("unique_rows", {"rows": "unique_rows_input"}, lambda: mcs._unique_rows_preserve_order(rows))
    arrays["unique_rows_input"] = rows
    save_json(OUT / "cases.json", {"cases": cases})
    save_npz(OUT / "arrays.npz", **arrays)
    write_manifest(OUT, source="Upstream ec3df716 outputs for inputs made by gen_material_sampling.py", license="AGPL-3.0-only")


if __name__ == "__main__":
    main()
