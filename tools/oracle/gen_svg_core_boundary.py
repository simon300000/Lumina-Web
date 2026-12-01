# SPDX-License-Identifier: AGPL-3.0-only
"""Extra svg-core inputs at rounding and threshold limits.

    tools/oracle/run.sh python tools/oracle/gen_svg_core_boundary.py

They are separate from cases.json.gz because the Linux reference does not contain them.
"""
import gzip
import json
import math
import random

from oracle_common import FIXTURES, deterministic


def ring(points):
    return [float(v) for p in (*points, points[0]) for v in p]


def box(x0, y0, x1, y1, clockwise=False):
    points = [(x0, y0), (x1, y0), (x1, y1), (x0, y1)]
    return ring(points[::-1] if clockwise else points)


def main():
    deterministic()
    rng = random.Random(99)
    regions, holes = [], []
    near = lambda v: rng.choice((v, math.nextafter(v, math.inf), math.nextafter(v, -math.inf)))
    for i in range(120):
        # Products that land on or next to half of a print-grid unit.
        units = rng.choice((3.0, 7.0, 10.0, 0.1, 1 / 3, 1e5, 16384.0 * 0.0254, rng.uniform(0.01, 1e4)))
        value = lambda: near((rng.randrange(-400, 400) + 0.5) / units)
        x, y = value(), value()
        w, h = value(), value()
        rings = [[box(min(x, w), min(y, h), max(x, w) + 9 / units, max(y, h) + 9 / units)]]
        if i % 3 == 0:
            rings.append([box(x, y, x + (rng.randrange(1, 40) + 0.5) / units, y + (rng.randrange(1, 40) + 0.5) / units)])
        regions.append({"id": f"regions:boundary:half/{i}", "op": "project", "regions": rings, "units": units})

    def add(name, rings, area, width):
        holes.append({"id": f"holes:boundary:{name}", "rings": rings, "area": area, "width": width})

    for i in range(60):
        # Coordinates on or next to half of the 1e-5 mm compensation grid.
        value = lambda low, high: near((rng.randrange(low, high) + 0.5) / 1e5)
        x0, y0 = value(100_000, 300_000), value(100_000, 300_000)
        x1, y1 = x0 + value(5_000, 60_000), y0 + value(5_000, 60_000)
        add(f"coordinate/{i}", [box(value(-9000, 0), value(-9000, 0), 10.0, value(900_000, 999_999)),
                                box(x0, y0, x1, y1, True)], 0.5, 0.1)
    for i in range(60):
        # Thresholds equal, or next, to the exact area or width of a rectangular hole.
        w, h = rng.randrange(1_000, 90_000) / 1e5, rng.randrange(1_000, 90_000) / 1e5
        rings = [box(0, 0, 10, 10), box(3, 3, 3 + w, 3 + h, True)]
        grid_w, grid_h = round((3 + w) * 1e5) - 300_000, round((3 + h) * 1e5) - 300_000
        add(f"area/{i}", rings, near(grid_w * grid_h / 1e10), 0.0)
        add(f"width/{i}", rings, 0.0, near(grid_w * grid_h / (grid_w + grid_h) / 1e5))
    for i in range(60):
        # Crossing shapes create vertices between grid points. The limit is close to the area.
        cx, cy, r = rng.uniform(3, 7), rng.uniform(3, 7), rng.uniform(0.3, 1.5)
        n = rng.randrange(3, 9)
        star = [(cx + r * (1 if k % 2 else 0.4) * math.cos(math.pi * k / n),
                 cy + r * (1 if k % 2 else 0.4) * math.sin(math.pi * k / n)) for k in range(2 * n)]
        bar = box(cx - r / 5, cy - r, cx + r / 7, cy + 2 * r)
        area = abs(sum(a[0] * b[1] - b[0] * a[1] for a, b in zip(star, star[1:] + star[:1]))) / 2
        add(f"crossing/{i}", [box(0, 0, 10, 10), ring(star[::-1]), bar], area * rng.choice((0.3, 0.6, 1.0)), 0.05)
        # An island that touches the hole boundary between grid points, with a limit at its area.
        s = rng.randrange(30_000, 90_000) / 1e5
        t = rng.uniform(0.1, 0.9) * s
        hole = ring([(3, 3), (3.3, 3 + s), (3 + s, 3 + s), (3 + s, 3)])
        island = ring([(3 + s / 2, 3), (3 + s, 3 + t), (3 + s / 2, 3 + s)])
        exact = (s * s - 0.3 * s / 2) - (s / 2 * s) / 2
        add(f"touching/{i}", [box(0, 0, 10, 10), hole, island], near(exact * rng.choice((0.25, 0.5, 1.0))), 0.0)
    data = {"analyze": [], "regions": regions, "holes": holes}
    target = FIXTURES / "svg_core" / "boundary" / "cases.json.gz"
    target.parent.mkdir(parents=True, exist_ok=True)
    raw = json.dumps(data, separators=(",", ":"), allow_nan=False).encode()
    target.write_bytes(gzip.compress(raw, 9, mtime=0))
    print(target, {k: len(v) for k, v in data.items()}, target.stat().st_size)


if __name__ == "__main__":
    main()
