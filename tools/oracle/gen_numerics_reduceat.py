# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for addReduceat() in web/src/lib/np_reduce.ts, from numpy.add.reduceat in
NumPy 2.5.5 (macOS arm64).

    tools/oracle/run.sh python tools/oracle/gen_numerics_reduceat.py

The inputs are weighted colours as in core/native_svg_adapter.py: colour * weight, (N, 3), float64,
axis 0. They are formulas, which np_reduceat.test.ts repeats; see weighted(). Writes
tests/fixtures/numerics/reduceat/:
  cases.json    [name, lengths of the segments, changed values as [flat index, value], start]:
                value is "nan", "inf", "-inf" or "-0", and start is the first row in "results"
  expected.npz  "results": (rows, 3), one row for each segment of each case
"""
from __future__ import annotations

import json
from typing import Any

import numpy as np
from gen_numerics_reduce_more import value
from oracle_common import FIXTURES, save_npz, write_manifest

OUT = FIXTURES / "numerics" / "reduceat"


def weighted(rows: int) -> np.ndarray:
    colors = value(3 * rows).reshape(rows, 3)
    weights = value(rows, 1_000_000)
    return colors * weights[:, np.newaxis]


def main() -> None:
    cases: list[list[Any]] = []
    results: list[np.ndarray] = []

    def case(name: str, lengths: list[int], changes: list[tuple[int, str]]) -> None:
        data = weighted(sum(lengths))
        for index, text in changes:
            data.reshape(-1)[index] = float(text)
        starts = np.cumsum([0, *lengths[:-1]], dtype=np.intp)
        with np.errstate(all="ignore"):
            out = np.add.reduceat(data, starts, axis=0)
            # Each column is added on its own, so another layout gives the same bits.
            assert np.add.reduceat(np.asfortranarray(data), starts, axis=0).tobytes() == out.tobytes()
        assert out.shape == (len(lengths), 3) and out.dtype == np.float64
        cases.append([name, lengths, changes, sum(map(len, results))])
        results.append(out)

    case("every length from 1 to 513", list(range(1, 514)), [])
    case("around the blocks, one row first and last", [1, 7, 8, 9, 10, 127, 128, 129, 130, 257, 1], [])
    case("one segment", [300], [])
    case("one row", [1], [])
    # Changed values in the first row, the first 8, the last rows and a whole segment.
    case("special values", [1, 3, 9, 10, 130, 20, 1], [
        (0, "nan"), (1, "inf"), (2, "-0"), (3, "inf"), (6, "-inf"), (10, "nan"), (12, "-0"), (14, "-inf"),
        (40, "inf"), (44, "nan"), (100, "inf"), (200, "-inf"), (455, "nan"), (519, "-0"), (520, "nan"), (521, "-inf")])
    case("only negative zeros", [1, 2, 8, 9, 129, 1], [(i, "-0") for i in range(3 * 150)])

    save_npz(OUT / "expected.npz", results=np.concatenate(results))
    lines = ",\n".join(json.dumps(c, separators=(",", ":")) for c in cases)
    (OUT / "cases.json").write_text(f'{{"numpy":"{np.__version__}","cases":[\n{lines}\n]}}\n')
    write_manifest(OUT, source="synthetic: formulas", license="AGPL-3.0-only", extra={"numpy": np.__version__})
    print(len(cases), "cases,", sum(map(len, results)), "segments")


if __name__ == "__main__":
    main()
