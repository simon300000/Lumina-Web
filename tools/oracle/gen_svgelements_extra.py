# SPDX-License-Identifier: AGPL-3.0-only
"""More reference cases for the arcs that depend on the last bit of sin, cos and similar functions, and real SVG files.

    tools/oracle/run.sh python tools/oracle/gen_svgelements_extra.py

The cases follow the rules at the top of web/test/lib/svgelements.test.ts and have the encoding of
gen_svgelements.py. They were made before any TypeScript result for them existed. Like gen_svgelements.py, this
never changes a committed file and only compares with it. No file contains text elements.

Each case has a "category". Inputs are synthetic, or come from this repository (AGPL-3.0-only).
"""
from __future__ import annotations

import gzip
import json
import random
import sys

from gen_svgelements import compare_list, document_case, encode, has_text, path_case
from oracle_common import FIXTURES, ROOT, write_manifest

OUT = FIXTURES / "svgelements_extra"
ROTATIONS = ["0", "0", "15", "30", "45", "60", "90", "-37.5", "123.456", "270"]
FILES = [
    "tests/fixtures/vectorizer/default-output.svg",
    "upstream/color_card_36.svg",
    "upstream/test_images/1.svg",
    "upstream/tests/fixtures/native_svg/clip_inherited_fill.svg",
    "upstream/tests/fixtures/native_svg/component_hierarchy.svg",
    "upstream/tests/fixtures/native_svg/fill_rules_transforms.svg",
    "upstream/tests/fixtures/native_svg/irregular_silhouette.svg",
    "upstream/tests/fixtures/native_svg/legacy_normalizer_adjacent_triangle.svg",
    "upstream/tests/fixtures/native_svg/overlap_islands.svg",
    "upstream/tests/fixtures/svg_alignment/fill_eq_stroke.svg",
    "upstream/tests/fixtures/svg_alignment/ring_with_hole.svg",
    "upstream/tests/fixtures/svg_alignment/stroke_only.svg",
    "upstream/tests/fixtures/svg_vector/dynamic_material_lifecycle.svg",
    "upstream/tests/fixtures/svg_vector/simple_rect.svg",
    "upstream/tests/fixtures/svg_vector/single_pixel_edit.svg",
    "native/lumina-svg-core/tests/fixtures/css_use.svg",
    "native/lumina-svg-core/tests/fixtures/dashed_stroke.svg",
    "native/lumina-svg-core/tests/fixtures/strokes_clips_occlusion.svg",
]


def arc(rng, rx, ry, rotation, dx, dy):
    x, y = round(rng.uniform(-100, 100), 2), round(rng.uniform(-100, 100), 2)
    flags = f"{rng.choice('01')} {rng.choice('01')}"
    return f"M{x} {y}A{rx!r} {ry!r} {rotation} {flags} {x + dx!r} {y + dy!r}" + rng.choice(["", "L0 0Z"])


def path_inputs():
    rng = random.Random(2001)
    cases = []
    for _ in range(80):
        radius = 10.0 ** rng.uniform(3, 13)
        ry = radius if rng.random() < 0.5 else radius * rng.uniform(0.01, 1)
        cases.append(("huge radius", arc(rng, radius, ry, rng.choice(ROTATIONS), rng.uniform(-20, 20), rng.uniform(-20, 20))))
    for _ in range(80):
        rotation = rng.choice(ROTATIONS[2:])
        cases.append(("rotated", arc(rng, rng.uniform(30, 80), rng.uniform(30, 80), rotation,
                                     rng.uniform(-20, 20), rng.uniform(-20, 20))))
    for _ in range(120):
        # A circle whose radius is half of the chord, times 1 + offset. Below 1, the radius is enlarged.
        dx, dy = round(rng.uniform(-40, 40), 1), round(rng.uniform(-40, 40), 1)
        offset = rng.choice([0.0, 0.0, 1e-15, 1e-13, 1e-10, 1e-7, 1e-4, 1e-2, -1e-15, -1e-10, -1e-4, -0.5])
        radius = (dx * dx + dy * dy) ** 0.5 / 2 * (1 + offset)
        cases.append(("near sqrt(1 - x)", arc(rng, radius, radius, rng.choice(ROTATIONS), dx, dy)))
    return cases


def document_inputs():
    cases = []
    for name in FILES:
        data = (ROOT / name).read_bytes()
        assert not has_text(data), name
        cases.append(("real file", name, data))
    return cases


SECTIONS = {
    "paths": lambda: [{"category": category, **path_case(text, True)} for category, text in path_inputs()],
    "documents": lambda: [{"category": category, **document_case(name, data, True)}
                          for category, name, data in document_inputs()],
}


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    failed = written = False
    for name, build in SECTIONS.items():
        path = OUT / f"{name}.json.gz"
        new = json.loads(encode(build()))
        if not path.exists():
            path.write_bytes(gzip.compress(encode(new).encode(), 9, mtime=0))
            written = True
            print(name, len(new), "cases written,", path.stat().st_size, "bytes")
            continue
        result = compare_list(new, json.loads(gzip.decompress(path.read_bytes())))
        failed |= bool(result["different"])
        print(name, result)
    if written:
        write_manifest(OUT, source="Synthetic arcs and SVG files of this repository", license="AGPL-3.0-only")
    sys.exit(failed)


if __name__ == "__main__":
    main()
