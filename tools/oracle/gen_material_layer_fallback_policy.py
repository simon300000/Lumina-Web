# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for core/material_layer_fallback_policy.py.

    tools/oracle/run.sh python tools/oracle/gen_material_layer_fallback_policy.py

Runs upstream ec3df716 with stand-in runtimes (an object with `mode` and `valid_cell_count`, or None).
Writes tests/fixtures/rasterpipe/fallback_policy/cases.json. recipe_space_size is written as a string
(it can exceed 2**53).
"""
from __future__ import annotations

from types import SimpleNamespace

from oracle_common import FIXTURES, deterministic, save_json, write_manifest

deterministic()

from core import material_layer_fallback_policy as policy

OUT = FIXTURES / "rasterpipe" / "fallback_policy"
sizes = [[m, n, str(policy.recipe_space_size(m, n))] for m in [-1, 0, 1, 2, 4, 7, 16] for n in [-2, 0, 1, 5, 10, 30]]
runtimes = [None, {"mode": "exact", "valid_cell_count": 0}, {"mode": "EXACT", "valid_cell_count": 1},
            {"mode": "candidate_hybrid", "valid_cell_count": 4095}, {"mode": "candidate_hybrid", "valid_cell_count": 4096},
            {"mode": "Candidate_Hybrid", "valid_cell_count": 10**20}, {"mode": "bucketed", "valid_cell_count": 10**9},
            {"mode": "", "valid_cell_count": 5}, {"mode": None, "valid_cell_count": 5}]


def runtime(spec):
    return None if spec is None else SimpleNamespace(**spec)


covers = [[spec, m, n, policy.runtime_covers_full_recipe_space(runtime(spec), material_count=m, layer_count=n)]
          for spec in runtimes for m, n in [(4, 6), (2, 12), (0, 6), (4, 0), (8, 30)]]
should = [[path, spec, u, m, n, policy.should_run_cross_n_fallback(
              solver_path=path, runtime=runtime(spec), unique_color_count=u, material_count=m, layer_count=n)]
          for path in ["cache", "cache_built_on_the_fly", "runtime", ""]
          for spec in [None, runtimes[3], runtimes[4], runtimes[1]]
          for u in [0, 3] for m, n in [(4, 5), (4, 6)]]
save_json(OUT / "cases.json", {"sizes": sizes, "covers": covers, "should": should})
write_manifest(OUT, source="Upstream ec3df716 results", license="AGPL-3.0-only")
