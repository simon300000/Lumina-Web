# SPDX-License-Identifier: AGPL-3.0-only
"""Reference results of core/batch_layout/layout_helper.py (layout_shelf_by_row).

    ORACLE_DATA=batch-layout tools/oracle/run.sh python tools/oracle/gen_batch_layout.py

The inputs are made here: plate sizes and footprints as the batch route passes them (floats), including rows that
wrap, an item wider than the plate, groups larger than the plate (negative placements), decimal sizes and the
invalid inputs. Writes tests/fixtures/batch_layout/expected.json. The comparison rules are in
web/test/core/batch_layout.test.ts.
"""
from __future__ import annotations

import random

from oracle_common import FIXTURES, deterministic, save_json

deterministic()

from core.batch_layout import GAP_MM, XYBBox, layout_shelf_by_row  # noqa: E402
from core.errors import CoreValidationError  # noqa: E402

rng = random.Random(2026)
CASES: list[dict] = [
    {"name": "empty", "plate": [256.0, 256.0], "boxes": []},
    {"name": "one", "plate": [256.0, 256.0], "boxes": [[60.0, 40.0]]},
    {"name": "one row", "plate": [256.0, 256.0], "boxes": [[60.0, 40.0], [50.0, 45.5], [70.25, 30.0]]},
    {"name": "exact fit", "plate": [100.0, 100.0], "boxes": [[49.0, 20.0], [49.0, 20.0], [10.0, 10.0]]},
    {"name": "wrap", "plate": [180.0, 180.0], "boxes": [[60.0, 40.0]] * 7},
    {"name": "wider than plate", "plate": [100.0, 100.0], "boxes": [[30.0, 20.0], [150.0, 30.0], [20.0, 20.0]]},
    {"name": "first wider than plate", "plate": [100.0, 100.0], "boxes": [[150.0, 30.0], [20.0, 20.0]]},
    {"name": "deeper than plate", "plate": [256.0, 100.0], "boxes": [[40.0, 60.0], [40.0, 70.0], [200.0, 10.0]]},
    {"name": "decimals", "plate": [256.0, 256.0], "boxes": [[0.1, 0.2], [33.3, 66.7], [12.345678, 0.3], [100.1, 0.7]]},
    {"name": "tiny plate", "plate": [0.5, 0.25], "boxes": [[0.1, 0.1], [0.3, 0.2]]},
    {"name": "random", "plate": [325.0, 320.0],
     "boxes": [[round(rng.uniform(5, 120), 3), round(rng.uniform(5, 120), 3)] for _ in range(23)]},
    {"name": "random small", "plate": [180.0, 180.0],
     "boxes": [[rng.uniform(1, 40), rng.uniform(1, 40)] for _ in range(30)]},
    {"name": "plate width 0", "plate": [0.0, 100.0], "boxes": [[10.0, 10.0]]},
    {"name": "plate depth negative", "plate": [100.0, -1.5], "boxes": [[10.0, 10.0]]},
    {"name": "box width 0", "plate": [100.0, 100.0], "boxes": [[10.0, 10.0], [0.0, 10.0]]},
    {"name": "box depth negative", "plate": [100.0, 100.0], "boxes": [[10.0, -2.25]]},
    {"name": "invalid box after empty plate check", "plate": [-1.0, 100.0], "boxes": [[0.0, 0.0]]},
]

results = []
for case in CASES:
    boxes = [XYBBox(width_mm=w, depth_mm=d) for w, d in case["boxes"]]
    try:
        result = layout_shelf_by_row(boxes, *case["plate"])
        outcome = {"placements": [[p.tx_mm, p.ty_mm] for p in result.placements],
                   "exceeds_plate": result.exceeds_plate}
    except CoreValidationError as error:
        outcome = {"error": type(error).__name__, "message": str(error)}
    results.append({**case, **outcome})

save_json(FIXTURES / "batch_layout" / "expected.json", {"gap_mm": GAP_MM, "cases": results})
print(len(results), "cases")
