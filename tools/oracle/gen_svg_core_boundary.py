# SPDX-License-Identifier: AGPL-3.0-only
"""Extra svg-core inputs: rounding and threshold limits, CSS selectors, element trees, deep nesting.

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


def document(body):
    return f"<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'>{body}</svg>"


def deep(kind, n):
    rect = "<rect width='50' height='50' fill='red'/>"
    nest = lambda start, end, inner: document(start * n + inner + end * n)
    if kind == "group":
        return nest("<g>", "</g>", rect)
    if kind == "opacity":
        return nest("<g opacity='.999'>", "</g>", rect)
    if kind == "clip":
        return document("<clipPath id='c'><circle cx='50' cy='50' r='45'/></clipPath>"
                        + "<g clip-path='url(#c)'>" * n + rect + "</g>" * n)
    if kind == "clip-chain":
        return document("".join(
            f"<clipPath id='c{i}'" + (f" clip-path='url(#c{i - 1})'" if i else "")
            + "><rect width='90' height='90'/></clipPath>" for i in range(n))
            + f"<g clip-path='url(#c{n - 1})'>{rect}</g>")
    if kind == "text":
        return document("<text>" + "<tspan>" * n + "a" + "</tspan>" * n + "</text>")
    if kind == "selector":
        return document("<style>" + " ".join(["g"] * n) + " rect{fill:red}</style>" + "<g>" * n
                        + "<rect width='50' height='50'/>" + "</g>" * n)
    if kind == "not":
        return document("<style>" + "rect:not(" * n + "g" + ")" * n + "{fill:blue}</style>" + rect)
    if kind == "use":
        return document(f"<defs><g id='u0'>{rect}</g>" + "".join(
            f"<g id='u{i}'><use href='#u{i - 1}'/></g>" for i in range(1, n))
            + f"</defs><use href='#u{n - 1}'/>")
    step = 49 / n  # islands
    return document("<path fill-rule='evenodd' d='" + "".join(
        f"M{i * step:.6f} {i * step:.6f}H{100 - i * step:.6f}V{100 - i * step:.6f}H{i * step:.6f}Z"
        for i in range(n)) + "'/>")


DEEP = [*((kind, n) for kind in ("group", "opacity", "clip", "clip-chain", "text", "selector", "not")
          for n in (250, 2000, 8000)), ("use", 250), ("use", 1000), ("islands", 250), ("islands", 2000)]


def random_selector(rng, depth):
    parts = [rng.choice(("*", "g", "rect", "circle", "path", "", "", "svg", "foo"))]
    for _ in range(rng.choice((0, 1, 1, 2))):
        parts.append(rng.choice((".a", ".b", "#x", "#y", "[class]", "[id=x]", "[class~='a']", "[fill^=r]",
                                 ":first-child", ":last-child", ":only-child", ":first-of-type",
                                 ":last-of-type", ":only-of-type", ":root", ":empty", ":hover")))
    if depth > 0 and rng.random() < 0.75:
        inner = rng.choice((",", ", ")).join(
            random_selector(rng, depth - 1) for _ in range(rng.choice((1, 1, 2))))
        parts.append(f":{rng.choice(('not', 'not', 'not', 'not', 'is'))}({inner}{rng.choice(('', ' ', ''))}"
                     + rng.choice((")",) * 12 + ("",)))
    text = "".join(parts) or "*"
    if rng.random() < 0.3:
        text += rng.choice((" ", " > ", "+", " ~ ", ">", " ")) + random_selector(rng, 0)
    return text


def random_tree(rng, depth, ids):
    out = []
    for _ in range(rng.randint(1, 4)):
        attributes = rng.choice(("", " class='a'", " class='b a'", " class='b'"))
        if rng.random() < 0.15:
            name = f"e{len(ids)}" if rng.random() < 0.8 else rng.choice("xy")
            if name not in ids:
                ids.append(name)
                attributes += f" id='{name}'"
        if rng.random() < 0.25:
            attributes += rng.choice((" opacity='.5'", " transform='rotate(7) scale(.9)'", " fill='#2a6'",
                                      " transform='translate(3 -2)'", " clip-path='url(#c)'", " display='none'",
                                      " visibility='hidden'", " fill-opacity='.4'"))
        x, y = rng.randrange(80), rng.randrange(80)
        kind = rng.random()
        if depth > 0 and kind < 0.45:
            out.append(f"<g{attributes}>{random_tree(rng, depth - 1, ids)}</g>")
        elif depth > 0 and kind < 0.5:
            out.append(f"<svg{attributes} x='{x}' y='{y}' width='40' height='30' viewBox='0 0 100 100'>"
                       f"{random_tree(rng, depth - 1, ids)}</svg>")
        elif kind < 0.62 and ids:
            out.append(f"<use{attributes} href='#{rng.choice(ids)}' x='{rng.randrange(9)}' y='3' width='30' height='20'/>")
        elif kind < 0.66:
            name = f"s{len(ids)}"
            ids.append(name)
            out.append(f"<symbol id='{name}' viewBox='0 0 50 50'>{random_tree(rng, max(0, depth - 1), ids)}</symbol>")
        elif kind < 0.67:
            out.append(f"<text{attributes}>a<tspan>b<tspan>c</tspan></tspan>d</text>")
        elif kind < 0.85:
            out.append(f"<rect{attributes} x='{x}' y='{y}' width='{rng.randint(1, 30)}' height='{rng.randint(1, 30)}'/>")
        else:
            out.append(f"<circle{attributes} cx='{x}' cy='{y}' r='{rng.randint(1, 20)}' stroke='#113' stroke-width='1'/>")
    return "".join(out)


def svg_cases():
    rng = random.Random(4711)
    cases = []

    def add(name, svg, **extra):
        cases.append({"id": f"analyze:boundary:{name}", "svg": svg, "width": 100.0, "tolerance": 0.02,
                      "strokes": True, **extra})

    for i in range(160):
        rules = "".join(
            ", ".join(random_selector(rng, rng.choice((0, 1, 2, 3))) for _ in range(rng.choice((1, 1, 2))))
            + "{fill:#%06x%s}" % (rng.randrange(0xFFFFFF), rng.choice(("", "", " !important", ";opacity:.5")))
            for _ in range(rng.randint(1, 5)))
        add(f"css/{i}", document(f"<style>{rules}</style>{random_tree(rng, 2, ['x', 'y'])}"))
    for i in range(40):
        # Only valid, supported selectors, so that matching and priorities decide the result.
        def supported(depth):
            base = rng.choice(("rect", "circle", "g", "*"))
            base += rng.choice(("", ".a", ".b", "#x", ":first-child", ":last-of-type", ":empty"))
            for _ in range(depth):
                base += f":not({', '.join(supported(depth - 1) for _ in range(rng.choice((1, 2))))})"
            return base
        rules = "".join(f"{supported(rng.randint(0, 3))}{rng.choice(('', ' rect', ' > circle'))}"
                        f"{{fill:#{rng.randrange(0xFFFFFF):06x}}}" for _ in range(8))
        shapes = "".join(
            f"<g class='{rng.choice('ab')}'><rect class='{rng.choice('ab')}' x='{j * 9}' width='8' height='{20 + j}'/>"
            f"<circle class='{rng.choice('ab')}' cx='{j * 9 + 4}' cy='60' r='4'/></g>" for j in range(8))
        add(f"not/{i}", document(f"<style>{rules}</style>{shapes}<rect id='x' y='80' width='9' height='9'/>"))
    for i in range(120):
        add(f"tree/{i}", document("<clipPath id='c'><circle cx='50' cy='50' r='40'/></clipPath>"
                                  + random_tree(rng, rng.randint(2, 4), [])))
    for kind, n in DEEP:
        add(f"deep/{kind}/{n}", deep(kind, n), isolate=True)
    return cases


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
    data = {"analyze": svg_cases(), "regions": regions, "holes": holes}
    target = FIXTURES / "svg_core" / "boundary" / "cases.json.gz"
    target.parent.mkdir(parents=True, exist_ok=True)
    raw = json.dumps(data, separators=(",", ":"), allow_nan=False).encode()
    target.write_bytes(gzip.compress(raw, 9, mtime=0))
    print(target, {k: len(v) for k, v in data.items()}, target.stat().st_size)


if __name__ == "__main__":
    main()
