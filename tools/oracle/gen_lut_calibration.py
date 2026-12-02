# SPDX-License-Identifier: AGPL-3.0-only
"""Reference results of the colour selections of core/calibration.py that LUTs use.

    tools/oracle/run.sh python tools/oracle/gen_lut_calibration.py

get_top_1296_colors() (from the bundled assets/smart_6color_stacks.npy), get_top_1296_colors_rybw() and
select_extended_1444_colors() for the base stacks that lut_manager, lut_merger and lut_loader build, and for a
reordered base. The comparison rules are in web/test/lut_calibration.test.ts.
"""
from __future__ import annotations

import numpy as np

from oracle_common import FIXTURES, deterministic, save_npz

deterministic()

from core.calibration import get_top_1296_colors, get_top_1296_colors_rybw, select_extended_1444_colors
from core.recipe_order import convert_recipe_between_orders

base = [tuple(convert_recipe_between_orders([index // 4**pos % 4 for pos in range(5)], "Bottom2Top", "Top2Bottom"))
        for index in range(1024)]
rng = np.random.default_rng(7)
shuffled = [base[i] for i in rng.permutation(1024)]

save_npz(
    FIXTURES / "lut" / "calibration.npz",
    top1296=np.asarray(get_top_1296_colors(), dtype=np.int64),
    top1296_rybw=np.asarray(get_top_1296_colors_rybw(), dtype=np.int64),
    extended_base=np.asarray(base, dtype=np.int64),
    extended=np.asarray(select_extended_1444_colors(base), dtype=np.int64),
    extended_shuffled_base=np.asarray(shuffled, dtype=np.int64),
    extended_shuffled=np.asarray(select_extended_1444_colors(shuffled), dtype=np.int64),
    extended_short_base=np.asarray(base[:40], dtype=np.int64),
    extended_short=np.asarray(select_extended_1444_colors(base[:40]), dtype=np.int64),
)
print("done")
