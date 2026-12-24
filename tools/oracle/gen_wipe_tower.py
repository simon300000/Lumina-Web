# SPDX-License-Identifier: AGPL-3.0-only
"""Generates tests/fixtures/wipe_tower/ from core/wipe_tower_placement.py.

An optional argument writes that many random layouts to tests/local-data/wipe_tower/ instead.
"""
from __future__ import annotations

import math
import random
import sys
from collections import Counter
from dataclasses import asdict, replace

from oracle_common import FIXTURES, LOCAL, deterministic, save_json, write_manifest

import core.wipe_tower_placement as wtp
from core.wipe_tower_placement import Rect, WipeTowerPlacementRequest

OUT = FIXTURES / "wipe_tower"


def rect(left, bottom, right, top):
    return ((left, bottom), (right, bottom), (right, top), (left, top))


def circle(radius, points):
    return tuple(
        (radius * math.cos(2 * math.pi * i / points), radius * math.sin(2 * math.pi * i / points))
        for i in range(points)
    )


L_SHAPE = ((0.0, 0.0), (256.0, 0.0), (256.0, 140.0), (150.0, 140.0), (150.0, 256.0), (0.0, 256.0))
NOTCHED = ((0.0, 0.0), (90.0, 0.0), (90.0, 12.0), (110.0, 12.0), (110.0, 0.0), (220.0, 0.0),
           (220.0, 220.0), (0.0, 220.0))


def base(**changes) -> WipeTowerPlacementRequest:
    """The request used by upstream/tests/test_wipe_tower_placement_unit.py."""
    request = WipeTowerPlacementRequest(
        printable_area=rect(0.0, 0.0, 180.0, 180.0), bed_exclusions=(), extruder_printable_areas=(),
        model_bounds=Rect(0.0, 0.0, 100.0, 100.0), model_height=2.0, model_brim=5.0,
        material_count=4, layer_height=0.08, nozzle_diameter=0.4, purge_volume=140.0,
        tower_x=5.0, tower_y=145.0, tower_width=170.0, tower_rotation=0.0, tower_brim=3.0,
    )
    return replace(request, **changes)


def bed(width, height=None):
    return rect(0.0, 0.0, width, width if height is None else height)


def named_cases() -> list[tuple[str, WipeTowerPlacementRequest]]:
    orca = dict(tower_x=7.45573, tower_y=219.877, tower_width=240.0)
    rib = dict(
        printable_area=bed(256.0), model_bounds=Rect(0.0, 0.0, 18.6, 13.2), tower_width=30.0,
        material_count=8, purge_volume=45.0, model_height=1.2, nozzle_diameter=0.6,
        tower_infill_spacing_ratio=1.5, tower_rib_width=8.0,
    )
    side = dict(
        printable_area=bed(256.0), material_count=7, purge_volume=45.0, model_height=0.8,
        tower_width=35.0, tower_infill_spacing_ratio=1.5, tower_square_rib_body=True,
        tower_rib_width=8.0, tower_wall_types=("rib", "rectangle"),
    )
    return [
        ("basic", base()),
        ("oversized-height", base(printable_area=bed(256.0), model_bounds=Rect(0.0, 0.0, 188.0, 260.0))),
        ("oversized-small-bed", base(model_bounds=Rect(0.0, 0.0, 100.0, 185.0))),
        ("oversized-width", base(printable_area=bed(220.0, 200.0), model_bounds=Rect(0.0, 0.0, 225.0, 100.0))),
        ("brim-review-portrait", base(**side, model_bounds=Rect(0.0, 0.0, 188.0, 250.7))),
        ("brim-review-landscape", base(**side, model_bounds=Rect(0.0, 0.0, 250.7, 188.0))),
        ("rectangle-fallback", base(**{**side, "model_brim": 0.0}, model_bounds=Rect(0.0, 0.0, 188.0, 240.0))),
        ("no-rectangle-fallback", base(**{**side, "tower_wall_types": ("rib", "cone")},
                                       model_bounds=Rect(0.0, 0.0, 188.0, 250.7))),
        ("rib", base(**rib)),
        ("rib-longer", base(**rib, tower_extra_rib_length=6.0)),
        ("rib-shorter", base(**rib, tower_extra_rib_length=-6.0)),
        ("rib-squared", base(**rib, tower_square_rib_body=True)),
        ("rib-squared-zero-width", base(**{**rib, "tower_rib_width": 0.0}, tower_square_rib_body=True)),
        ("rib-squared-bands", base(**rib, tower_square_rib_body=True, separate_material_bands=True)),
        ("rib-tall-minimum-diagonal", base(**{**rib, "model_height": 240.0})),
        ("ramming-four-nozzles", base(
            printable_area=bed(256.0), model_bounds=Rect(0.0, 0.0, 6.0, 6.0), tower_width=30.0,
            purge_volume=30.0, model_height=0.24, extruder_count=4, cyclic_toolchanges=True,
            tower_square_rib_body=True, tower_infill_spacing_ratio=1.65,
            filament_change_volume=100.0 * math.pi * 1.75**2 / 4.0)),
        ("template-already-safe", base(printable_area=bed(256.0), tower_x=18.5216, tower_y=214.154,
                                       tower_width=220.0)),
        ("locked", base(printable_area=bed(350.0, 320.0), tower_x=80.0, tower_y=250.0, tower_width=230.0,
                        model_bounds=Rect(100.0, 50.0, 110.0, 58.0), model_translation_locked=True)),
        ("locked-outside", base(model_bounds=Rect(-20.0, 10.0, 60.0, 60.0), model_translation_locked=True,
                                model_brim=0.0)),
        ("locked-brim-outside", base(model_bounds=Rect(3.0, 10.0, 60.0, 60.0), model_translation_locked=True)),
        ("a1-mini-long-tower", base(**orca, model_bounds=Rect(0.0, 0.0, 120.0, 100.0))),
        ("tall-model-vertical", base(**orca, model_bounds=Rect(0.0, 0.0, 100.0, 155.0), purge_volume=30.0)),
        ("minimum-footprint", base(
            printable_area=bed(256.0), model_bounds=Rect(0.0, 0.0, 180.0, 203.0), tower_x=26.7243,
            tower_y=220.0, tower_width=35.0, purge_volume=30.0, tower_brim=0.0, edge_clearance=0.0,
            minimum_tower_footprint_width=58.5, minimum_tower_depth=61.0, model_tower_clearance=7.5)),
        ("wide-model-horizontal", base(**orca, model_bounds=Rect(0.0, 0.0, 155.0, 100.0))),
        ("translated-model", base(printable_area=bed(256.0), model_bounds=Rect(0.0, 0.0, 200.0, 200.0),
                                  tower_x=18.5216, tower_y=214.154, tower_width=220.0)),
        ("extruder-areas", base(
            printable_area=bed(350.0, 320.0), model_bounds=Rect(0.0, 0.0, 280.0, 120.0), tower_x=80.0,
            tower_y=250.0, tower_width=230.0,
            extruder_printable_areas=(rect(0.0, 0.0, 325.0, 320.0), rect(25.0, 0.0, 350.0, 320.0)))),
        ("extruder-areas-disjoint", base(
            extruder_printable_areas=(rect(0.0, 0.0, 80.0, 180.0), rect(90.0, 0.0, 180.0, 180.0)))),
        ("extruder-area-degenerate", base(extruder_printable_areas=(((0.0, 0.0), (5.0, 0.0), (9.0, 0.0)), ()))),
        ("exclusion", base(model_bounds=Rect(0.0, 0.0, 80.0, 80.0),
                           bed_exclusions=(rect(0.0, 140.0, 180.0, 180.0),))),
        ("closed-exclusion-ring", base(model_bounds=Rect(0.0, 0.0, 80.0, 80.0), bed_exclusions=(
            ((0.0, 140.0), (180.0, 140.0), (180.0, 180.0), (0.0, 180.0), (0.0, 140.0)),))),
        ("closed-bed-ring", base(printable_area=(*rect(0.0, 0.0, 180.0, 180.0), (0.0, 0.0)))),
        ("extruder-area-collinear-only", base(
            extruder_printable_areas=(((0.0, 0.0), (90.0, 0.0), (180.0, 0.0)),))),
        ("zero-area-exclusions", base(
            printable_area=bed(426.0, 420.0), model_bounds=Rect(0.0, 0.0, 60.0, 60.0), tower_x=20.0,
            tower_y=250.0, tower_width=200.0, minimum_tower_footprint_width=50.0, minimum_tower_depth=57.5,
            bed_exclusions=(((0.0, 420.0), (426.0, 420.0), (426.0, 420.0), (0.0, 420.0)),
                            ((0.0, 0.0), (0.0, 0.0), (426.0, 0.0), (426.0, 0.0)), ((1.0, 1.0),)))),
        ("impossible", base(**orca, model_bounds=Rect(0.0, 0.0, 179.0, 179.0))),
        ("impossible-no-brim", base(**orca, model_bounds=Rect(0.0, 0.0, 175.0, 175.0), model_brim=0.0)),
        ("nearer-width-with-fallback-clearance", base(
            model_bounds=Rect(0.0, 0.0, 130.0, 146.6), tower_x=5.70098, tower_y=149.411, purge_volume=45.0,
            prefer_vertical_strip=True, tower_infill_spacing_ratio=1.5)),
        ("preview-guard-left", base(printable_area=bed(270.0), tower_x=-3.0, tower_y=220.0, tower_width=60.0,
                                    purge_volume=30.0, model_bounds=Rect(0.0, 0.0, 60.0, 60.0),
                                    tower_preview_x_guard_enabled=True, tower_preview_x_guard_margin=4.0)),
        ("preview-guard-right", base(printable_area=bed(270.0), tower_x=215.0, tower_y=200.0, tower_width=60.0,
                                     purge_volume=20.0, model_bounds=Rect(0.0, 0.0, 60.0, 60.0),
                                     tower_preview_x_guard_enabled=True, tower_preview_x_guard_margin=6.0)),
        ("preview-guard-adjusts-search", base(
            printable_area=bed(270.0), tower_x=215.0, tower_y=100.0, tower_width=60.0,
            tower_preview_x_guard_enabled=True, tower_preview_x_guard_margin=34.0)),
        ("preview-guard-impossible", base(tower_preview_x_guard_enabled=True, tower_preview_x_guard_margin=95.0)),
        ("rotated-template", base(printable_area=circle(62.0, 48), model_bounds=Rect(0.0, 0.0, 30.0, 30.0),
                                  tower_x=47.0, tower_y=-22.0, tower_width=40.0, tower_rotation=90.0,
                                  tower_brim=0.0, model_brim=0.0, purge_volume=2.0, material_count=2,
                                  model_translation_locked=False)),
        ("irregular-bed-keeps-template", base(
            printable_area=((0.0, -80.0), (80.0, 0.0), (0.0, 80.0), (-80.0, 0.0)),
            model_bounds=Rect(0.0, 0.0, 20.0, 20.0), tower_x=-18.0, tower_y=30.0, tower_width=34.0,
            tower_rotation=0.0, tower_brim=0.0, model_brim=0.0, purge_volume=1.0, material_count=2,
            model_height=60.0, edge_clearance=0.5, model_tower_clearance=3.0)),
        ("irregular-bed-rotated-template", base(
            printable_area=((0.0, -80.0), (80.0, 0.0), (0.0, 80.0), (-80.0, 0.0)),
            model_bounds=Rect(0.0, 0.0, 20.0, 20.0), tower_x=-5.0, tower_y=26.0, tower_width=30.0,
            tower_rotation=33.0, tower_brim=0.0, model_brim=0.0, purge_volume=1.0, material_count=2,
            model_height=60.0, edge_clearance=0.5, model_tower_clearance=3.0)),
        ("delta-bed", base(printable_area=circle(120.0, 72), model_bounds=Rect(-40.0, -40.0, 40.0, 40.0),
                           tower_x=0.0, tower_y=80.0, tower_width=60.0)),
        ("l-shaped-bed", base(printable_area=L_SHAPE, model_bounds=Rect(0.0, 0.0, 90.0, 90.0))),
        ("notched-bed", base(printable_area=NOTCHED, model_bounds=Rect(0.0, 0.0, 90.0, 90.0))),
        ("empty-bed", base(printable_area=())),
        ("degenerate-bed", base(printable_area=((0.0, 0.0), (100.0, 0.0), (200.0, 0.0)), model_translation_locked=True)),
        ("tiny-bed", base(printable_area=bed(8.0), model_bounds=Rect(0.0, 0.0, 2.0, 2.0))),
        ("tool-volumes", base(tool_purge_volumes=(45.0, 90.0, 45.0, 90.0), extruder_count=4, purge_volume=45.0,
                              nozzle_change_volume=12.5)),
        ("top-clearance", base(printable_area=bed(256.0), preferred_top_edge_clearance=18.0)),
        ("equal-clearances", base(preferred_edge_clearance=2.0)),
        ("negative-inputs", base(model_brim=-1.0, tower_brim=-2.0, edge_clearance=-3.0, purge_volume=-5.0,
                                 preferred_edge_clearance=-1.0, tower_rib_width=-1.0, tower_width=-4.0,
                                 material_count=0, extruder_count=0, minimum_tower_depth=-1.0)),
    ]


def random_request(rng: random.Random) -> WipeTowerPlacementRequest:
    grid = rng.random() < 0.6  # round numbers provoke exact ties

    def number(low: float, high: float, step: float = 0.5) -> float:
        value = rng.uniform(low, high)
        return round(value / step) * step if grid else value

    width, height = rng.choice([
        (180.0, 180.0), (256.0, 256.0), (350.0, 320.0), (220.0, 220.0), (270.0, 270.0),
        (number(90, 400), number(90, 400)),
    ])
    shape = rng.choice(["rect"] * 8 + ["circle", "cut", "offset"])
    left = bottom = 0.0
    if shape == "circle":
        area = circle(width / 2, rng.choice([24, 60]))
        left = bottom = -width / 2
        height = width
    elif shape == "cut":
        cut = number(5, 40)
        area = ((0.0, 0.0), (width, 0.0), (width, height - cut), (width - cut, height), (0.0, height))
    elif shape == "offset":
        left, bottom = number(-30, 30), number(-30, 30)
        area = rect(left, bottom, left + width, bottom + height)
    else:
        area = bed(width, height)

    exclusions = []
    for _ in range(rng.choice([0, 0, 0, 1, 1, 2])):
        kind = rng.choice(["corner", "strip", "inside", "triangle"])
        w, h = number(4, 40), number(4, 40)
        if kind == "corner":
            exclusions.append(rect(left, bottom, left + w, bottom + h))
        elif kind == "strip":
            exclusions.append(rect(left, bottom + height - h, left + width, bottom + height))
        elif kind == "inside":
            x, y = left + number(0, width * 0.8), bottom + number(0, height * 0.8)
            exclusions.append(rect(x, y, x + w, y + h))
        else:
            exclusions.append(((left + width, bottom), (left + width, bottom + h), (left + width - w, bottom)))
    extruders = ()
    if rng.random() < 0.2:
        inset = number(5, 40)
        extruders = (rect(left, bottom, left + width - inset, bottom + height),
                     rect(left + inset, bottom, left + width, bottom + height))

    model_left, model_bottom = rng.choice([(0.0, 0.0), (number(-50, 50), number(-50, 50))])
    model = Rect(model_left, model_bottom, model_left + number(3, width * 0.98),
                 model_bottom + number(3, height * 0.98))
    materials = rng.randint(1, 8)
    extruder_count = rng.choice([1, 1, 1, 2, 4, 6])
    square = rng.random() < 0.3
    clearance = rng.choice([2.0, 2.0, 0.0, 1.0, number(0, 6)])
    return WipeTowerPlacementRequest(
        printable_area=area, bed_exclusions=tuple(exclusions), extruder_printable_areas=extruders,
        model_bounds=model,
        model_height=rng.choice([0.8, 2.0, number(0.2, 20), number(5, 400)]),
        model_brim=rng.choice([0.0, 5.0, number(0, 10)]),
        material_count=materials,
        layer_height=rng.choice([0.04, 0.08, 0.1, 0.12, 0.2, 0.28]),
        nozzle_diameter=rng.choice([0.2, 0.4, 0.6, 0.8]),
        purge_volume=rng.choice([15.0, 45.0, 140.0, number(0, 300)]),
        tower_x=left + number(-5, width), tower_y=bottom + number(-5, height),
        tower_width=rng.choice([30.0, 35.0, 60.0, number(5, 260)]),
        tower_rotation=rng.choice([0.0, 0.0, 90.0, 180.0, number(-180, 180)]),
        tower_brim=rng.choice([0.0, 3.0, number(0, 8)]),
        tower_infill_spacing_ratio=rng.choice([1.0, 1.5, 1.65]),
        extruder_count=extruder_count,
        filament_change_volume=rng.choice([0.0, 0.0, 10.0, 240.0]),
        model_tower_clearance=rng.choice([8.0, 7.5, 2.0, number(0, 20)]),
        edge_clearance=clearance,
        preferred_edge_clearance=rng.choice([4.0, 4.0, clearance, number(0, 10)]),
        preferred_top_edge_clearance=rng.choice([0.0, 0.0, 12.0]),
        prefer_vertical_strip=rng.random() < 0.4,
        model_translation_locked=rng.random() < 0.15,
        minimum_tower_footprint_width=rng.choice([0.0, 0.0, 50.0, 58.5]),
        minimum_tower_depth=rng.choice([0.0, 0.0, 57.5]),
        tower_rib_width=rng.choice([0.0, 8.0, 10.0]) if square or rng.random() < 0.2 else 0.0,
        tower_extra_rib_length=rng.choice([0.0, 0.0, 6.0, -6.0]),
        tower_square_rib_body=square,
        tower_preview_x_guard_enabled=rng.random() < 0.2,
        tower_preview_x_guard_margin=rng.choice([0.0, 4.0, number(0, 30)]),
        cyclic_toolchanges=rng.random() < 0.3,
        tower_wall_types=rng.choice([(), ("rib", "rectangle"), ("rib", "cone"), ("rectangle",)]),
        nozzle_change_volume=rng.choice([0.0, 0.0, 15.0]),
        separate_material_bands=rng.random() < 0.3,
        tool_purge_volumes=tuple(
            number(0, 200) for _ in range(rng.choice([materials, extruder_count, 2]))
        ) if rng.random() < 0.3 else (),
    )


DEFAULTS = {name: field.default for name, field in WipeTowerPlacementRequest.__dataclass_fields__.items()}


def dump_request(request: WipeTowerPlacementRequest) -> dict:
    """Leaves out default values, which also checks the ported defaults."""
    values = asdict(request)
    return {name: value for name, value in values.items()
            if type(value) is not type(DEFAULTS[name]) or value != DEFAULTS[name]}


def dump_rect(value: Rect | None):
    return None if value is None else [value.left, value.bottom, value.right, value.top]


def dump_result(result) -> dict:
    expected = {
        field: dump_rect(value) if isinstance(value, Rect) else value
        for field in result.__dataclass_fields__ for value in [getattr(result, field)]
    }
    return {**expected, "placement_available": result.placement_available}


def layout_case(name: str, request: WipeTowerPlacementRequest) -> dict:
    result = wtp.solve_wipe_tower_placement(request)
    depth = wtp._estimate_request_tower_depth(request, request.tower_width)
    return {
        "name": name, "request": dump_request(request),
        "estimated_depth": depth,
        "footprint": wtp._tower_footprint_dimensions(request, request.tower_width, depth),
        "expected": dump_result(result),
        "fixed_tower": dump_result(wtp.place_model_around_fixed_tower(request)),
    }


def random_cases(seed: int, count: int) -> list[dict]:
    rng = random.Random(seed)
    return [layout_case(f"random-{index}", random_request(rng)) for index in range(count)]


def depth_cases(rng: random.Random) -> list[dict]:
    cases = []
    for _ in range(300):
        options = {
            "width": rng.choice([0.0, 2.0, 22.0, 30.0, 35.0, rng.uniform(1, 300)]),
            "model_height": rng.choice([-1.0, 0.24, 5.0, 100.0, 250.0, 350.0, 400.0, rng.uniform(0, 400)]),
            "material_count": rng.randint(0, 8),
            "layer_height": rng.choice([0.0, 0.08, 0.1, 0.2]),
            "nozzle_diameter": rng.choice([0.0, 0.2, 0.4, 0.6, 0.8]),
            "purge_volume": rng.choice([0.0, 45.0, 140.0, rng.uniform(-5, 300)]),
        }
        if rng.random() < 0.7:
            options |= {
                "tower_infill_spacing_ratio": rng.choice([0.0, 1.0, 1.5, 1.65]),
                "extruder_count": rng.choice([0, 1, 2, 4]),
                "filament_change_volume": rng.choice([0.0, 1e-8, 10.0, 240.5]),
                "cyclic_toolchanges": rng.random() < 0.5,
                "tool_purge_volumes": [rng.uniform(0, 200) for _ in range(rng.randint(0, 6))],
            }
        cases.append({"options": options, "expected": wtp.estimate_wipe_tower_depth(**options)})
    return cases


def hypot_cases(rng: random.Random) -> list[list[float]]:
    pairs = [(0.0, 0.0), (3.0, -4.0), (1e-310, 2e-310), (1e300, 1e300), (5e-324, 0.0), (2.0**-1022, 2.0**-1022)]
    pairs += [(rng.uniform(-400, 400), rng.uniform(-400, 400)) for _ in range(1500)]
    pairs += [(rng.gauss(0, 1) * 10.0 ** rng.randint(-200, 200), rng.gauss(0, 1) * 10.0 ** rng.randint(-200, 200))
              for _ in range(200)]
    return [[x, y, math.hypot(x, y)] for x, y in pairs]


deterministic()
if len(sys.argv) > 1:
    stress = random_cases(987654321, int(sys.argv[1]))
    save_json(LOCAL / "wipe_tower" / "layouts.json", stress)
    print(Counter(case["expected"]["reason"] for case in stress))
else:
    layouts = [layout_case(name, request) for name, request in named_cases()]
    layouts += random_cases(20261202, 400)
    save_json(OUT / "layouts.json", layouts)
    save_json(OUT / "depths.json", depth_cases(random.Random(1)))
    save_json(OUT / "hypot.json", hypot_cases(random.Random(2)))
    write_manifest(OUT, source="Synthetic layouts; expected values from Lumina-Layers e31d78c8",
                   license="AGPL-3.0-only")
    for case in layouts[:len(named_cases())]:
        print(case["name"], case["expected"]["reason"])
    print(Counter(case["expected"]["reason"] for case in layouts))
