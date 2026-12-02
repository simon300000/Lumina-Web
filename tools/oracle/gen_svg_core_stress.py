# SPDX-License-Identifier: AGPL-3.0-only
"""Deep and memory-heavy svg-core inputs, which web/test/wasm/svg_core.test.ts compares value by value.

    tools/oracle/run.sh python tools/oracle/gen_svg_core_stress.py

Run svg_core_reference.py on the result with tools/oracle/run.sh only: the sandbox is required
because extreme inputs could crash the original. Every case has "isolate", so that a crash is
recorded instead of stopping the run. No case is deeper than 8000, where the original still works.
"""
import gzip
import json
import math
import random

from oracle_common import FIXTURES, deterministic

RECT = "<rect width='50' height='50' fill='red'/>"


def document(body, attributes=""):
    return f"<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'{attributes}>{body}</svg>"


def use_chain(n, content=RECT, link="<use href='#u{}'/>", extra=""):
    return document(f"<defs><g id='u0'>{content}</g>" + "".join(
        f"<g id='u{i}'>{extra}{link.format(i - 1)}</g>" for i in range(1, n))
        + f"</defs><use href='#u{n - 1}'/>")


def svg_cases():
    cases = {}
    for n in (500, 1500, 2000):
        cases[f"use/{n}"] = use_chain(n)
    # Other contents, reference styles and expansion patterns.
    cases["use-content/400"] = use_chain(
        400, "<path d='M1 1C9 1 9 9 1 9Z' fill='#258' stroke='#111'/><circle cx='20' cy='20' r='7'/>" + RECT)
    cases["use-attributes/400"] = use_chain(
        400, link="<use href='#u{}' x='.01' transform='rotate(.05)' fill='#362' class='a b'/>")
    cases["use-siblings/300"] = use_chain(300, extra="<rect x='60' width='2' height='2'/>")
    cases["use-direct/800"] = document(
        "<defs><rect id='u0' width='9' height='9'/>"
        + "".join(f"<use id='u{i}' href='#u{i - 1}'/>" for i in range(1, 800)) + "</defs><use href='#u799'/>")
    cases["use-symbol/300"] = document(
        "<symbol id='u0' viewBox='0 0 50 50'>" + RECT + "</symbol>" + "".join(
            f"<symbol id='u{i}' viewBox='0 0 100 100'><use href='#u{i - 1}' width='100' height='100'/></symbol>"
            for i in range(1, 300)) + "<use href='#u299' width='90' height='90'/>")
    # Every level doubles the output, so never add more levels: 24 gives 8.4 million shapes and
    # needs many GB, and the original was killed at 40.
    for n in (4, 8, 10, 12, 14):
        cases[f"use-fan/{n}"] = use_chain(n, link="<use href='#u{0}'/><use href='#u{0}' x='.1'/>")
    cases["use-cycle/self"] = document(f"<g id='a'>{RECT}<use href='#a'/></g>")
    cases["use-cycle/pair"] = document(
        f"<g id='a'>{RECT}<use href='#b'/></g><g id='b'><use href='#a'/></g><use href='#a'/>")
    cases["use-cycle/300"] = document("".join(
        f"<g id='c{i}'><use href='#c{(i + 1) % 300}'/>{RECT if i == 7 else ''}</g>" for i in range(300))
        + "<use href='#c0'/>")
    cases["use-cycle/repeated-id"] = document(
        f"<g id='a'>{RECT}</g><g id='a'><use href='#a'/></g><use href='#a'/>")
    for n in (250, 2000, 8000):
        chain = "".join(f"<clipPath id='c{i}'" + (f" clip-path='url(#c{i - 1})'" if i else "")
                        + f"><rect x='{i % 7}' width='90' height='90'/></clipPath>" for i in range(n))
        cases[f"clip-root/{n}"] = document(chain + RECT, f" clip-path='url(#c{n - 1})'")
        cases[f"clip-group/{n}"] = document(chain + f"<g><g clip-path='url(#c{n - 1})'>{RECT}</g></g>")
        cases[f"mask-root/{n}"] = document(
            "".join(f"<mask id='m{i}'" + (f" mask='url(#m{i - 1})'" if i else "")
                    + "><rect width='90' height='90' fill='#fff'/></mask>" for i in range(n)) + RECT,
            f" mask='url(#m{n - 1})'")
        cases[f"marker/{n}"] = document(
            "".join(f"<marker id='m{i}' markerWidth='9' markerHeight='9'><path d='M0 0H9V9Z'"
                    + (f" marker-end='url(#m{i - 1})'" if i else "") + "/></marker>" for i in range(n))
            + f"<path d='M1 1H50V50Z' marker-end='url(#m{n - 1})'/>")
        cases[f"percent/{n}"] = document("<g>" * n + "<rect x='5%' y='10%' width='60%' height='30%'/>" + "</g>" * n)
        cases[f"display-none/{n}"] = document("<g>" * n + "<g display='none'>" + RECT + "</g>" + "</g>" * n + RECT)
        cases[f"siblings-and-depth/{n}"] = document(
            "<g>" * n + RECT + "</g>" * (n // 2) + "<circle cx='70' cy='70' r='9' opacity='.5'/>" + "</g>" * (n - n // 2))
        cases[f"transform/{n}"] = document(
            "<g transform='translate(.001 0)'>" * n + RECT + "</g>" * n)
        cases[f"broken-nesting/{n}"] = document("<g>" * n + RECT + "</g>" * (n - 1))
    cases["clip-cycle"] = document(
        "<clipPath id='a' clip-path='url(#b)'><rect width='50' height='50'/></clipPath>"
        "<clipPath id='b' clip-path='url(#a)'><rect width='40' height='60'/></clipPath>" + RECT,
        " clip-path='url(#a)'")
    for n in (2, 4, 8):  # the original's time grows exponentially with nested <svg> elements
        cases[f"nested-svg/{n}"] = document("<svg width='90%' height='80%'>" * n
                                            + "<rect width='50%' height='50%'/>" + "</svg>" * n)
    return [{"id": f"analyze:stress:{k}", "svg": v, "width": 100.0, "tolerance": 0.02, "strokes": True,
             "isolate": True} for k, v in cases.items()]


def square(inset, size, clockwise=False):
    points = [(inset, inset), (size - inset, inset), (size - inset, size - inset), (inset, size - inset)]
    points = points[::-1] if clockwise else points
    return [float(v) for p in (*points, points[0]) for v in p]


def region_cases():
    """Trees and split polygons, which reach Clipper2's owner checks and tree destructor."""
    rng = random.Random(31)
    regions, holes = [], []
    for n in (250, 2000, 4000):
        rings = [square(i, 4.0 * n, i % 2 == 1) for i in range(n)]
        for op in ("project", "canonicalize"):
            regions.append({"id": f"regions:stress:{op}-nested/{n}", "op": op, "regions": [rings],
                            **({"units": 1.0} if op == "project" else {}), "isolate": True})
        mm = [[v / 400 for v in r] for r in rings]
        holes.append({"id": f"holes:stress:nested/{n}", "rings": mm, "area": 0.05, "width": 0.004, "isolate": True})
    for i in range(80):
        # Self-touching, self-crossing and repeated rings on a small grid split many times.
        size = rng.choice((6, 10, 16, 30))
        rings = []
        for _ in range(rng.randint(1, 8)):
            points = [(rng.randrange(size), rng.randrange(size)) for _ in range(rng.randint(4, 60))]
            rings.append([float(v) for p in (*points, points[0]) for v in p])
        if i % 5 == 0:
            rings.append(list(rings[0]))
        regions.append({"id": f"regions:stress:split/{i}", "op": "project", "regions": [rings],
                        "units": rng.choice((1.0, 3.0, 0.5)), "isolate": True})
        holes.append({"id": f"holes:stress:split/{i}", "rings": [[v / 7 for v in r] for r in rings],
                      "area": rng.choice((0.05, 0.5)), "width": 0.1, "isolate": True})
    for teeth in (50, 500, 2000):
        # Holes that touch their shell, like the teeth of a comb.
        shell = [(0, 0), (4 * teeth, 0), (4 * teeth, 100), (0, 100)]
        rings = [[float(v) for p in (*shell, shell[0]) for v in p]]
        for t in range(teeth):
            x = 4 * t + 1
            points = [(x, 100), (x + 2, 100), (x + 1, 10 + 5 * math.sin(t))]
            rings.append([float(v) for p in (*points, points[0]) for v in p])
        regions.append({"id": f"regions:stress:comb/{teeth}", "op": "project", "regions": [rings],
                        "units": 7.0, "isolate": True})
    return regions, holes


def main():
    deterministic()
    regions, holes = region_cases()
    data = {"analyze": svg_cases(), "regions": regions, "holes": holes}
    target = FIXTURES / "svg_core" / "stress" / "cases.json.gz"
    target.parent.mkdir(parents=True, exist_ok=True)
    raw = json.dumps(data, separators=(",", ":"), allow_nan=False).encode()
    target.write_bytes(gzip.compress(raw, 9, mtime=0))
    print(target, {k: len(v) for k, v in data.items()}, len(raw), target.stat().st_size)


if __name__ == "__main__":
    main()
