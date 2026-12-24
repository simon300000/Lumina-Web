# SPDX-License-Identifier: AGPL-3.0-only
"""Documents for gen_legacysvg.py. All are written or generated here, except the files named in `files()`.

No document has a text or tspan element. UNVERIFIED lists what is missing because of that.
"""
from __future__ import annotations

import base64
import gzip
import json
import math
import random
from pathlib import Path

NS = 'xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"'
BOX = '<rect x="0" y="0" width="10" height="10" fill="#123456"/>'

#: Not run: documents with text can scan system fonts.
UNVERIFIED = [
    "upstream fallback sample <text x='1' y='2'>x</text>",
    "text with fill", "text with stroke", "tspan", "text in clipPath", "text referenced by use", "textPath",
    "text with a gradient", "text hidden by CSS", "text with an id that a clip path refers to",
]


def svg(body: str, attributes: str = 'viewBox="0 0 100 100"') -> str:
    return f"<svg {NS} {attributes}>{body}</svg>"


def path(d: str, attributes: str = 'fill="#f00"') -> str:
    return f'<path d="{d}" {attributes}/>'


def gap(d: str = "M0 0L9 9", more: str = "") -> str:
    """The exact layout that Lumina generates, or with another attribute."""
    return (f'<path class="qq3d-gap-filler" {more}d="{d}" fill="none" stroke="#abc" stroke-width="2" '
            'stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"/>')


SQUARE = path("M1 1H9V9H1Z", 'fill="#f00" fill-rule="evenodd"')
DONUT = "M10 10H90V90H10Z M30 30V70H70V30Z"
DONUT_SAME = "M10 10H90V90H10Z M30 30H70V70H30Z"
ISLAND = DONUT + " M45 45H55V55H45Z"


def direct() -> dict[str, str]:
    vb = 'viewBox="0 0 100 100"'
    out = {
        "one": svg(SQUARE),
        "evenodd": svg(path(ISLAND, 'fill="#00f" fill-rule="evenodd"')),
        "nonzero_two": svg(path(DONUT, 'fill="#00f" fill-rule="nonzero"')),
        "no_rule": svg(path("M1 1H9V9H1Z")),
        "bad_rule": svg(path("M1 1H9V9H1Z", 'fill="red" fill-rule="other"')),
        "curves": svg(path("M10 50C10 10 90 10 90 50Q50 120 10 50Z M30 45A20 10 30 1 0 60 40L50 60Z",
                           'fill="teal" fill-rule="evenodd"')),
        "arc_then_smooth": svg(path("M10 50A30 20 10 0 1 60 50S80 70 90 50T95 90L10 90Z",
                                    'fill="teal" fill-rule="evenodd"')),
        "same_point_arc": svg(path("M10 10A5 5 0 0 1 10 10L50 10L50 50Z M60 60A0 5 0 0 1 80 60L80 80Z",
                                   'fill="teal" fill-rule="evenodd"')),
        "colors": svg("".join(path(f"M{i * 5} 0h4v4h-4z", f'fill="{c}" fill-rule="evenodd"') for i, c in enumerate([
            "rgb(1,2,3)", "rgba(1,2,3,0)", "rgba(1,2,3,.005)", "rgba(9,8,7,.5)", "transparent", "none", " NONE ", "", "#12",
            "#1234", "#12345678", "#00000001", "bogus", "hsl(120,50%,50%)", "currentColor", "url(#g)", "rgb(300,-5,1.5)"]))),
        "stroke_goes_full": svg(path("M1 1H9V9H1Z", 'fill="red" fill-rule="evenodd" stroke="blue"')),
        "stroke_none": svg(path("M1 1H9V9H1Z", 'fill="red" fill-rule="evenodd" stroke=" None "')),
        "skipped": svg(SQUARE + path("M1 1L2 2", 'fill="red" fill-rule="evenodd"') + path("", 'fill="red" fill-rule="evenodd"')
                       + path("M0 0L1 1L2 2Z", 'fill="red" fill-rule="evenodd"') + path("M50 50h.01v.01h-.01z", 'fill="red" fill-rule="evenodd"')),
        "bad_path": svg(SQUARE + path("M1 1 L 5", 'fill="red" fill-rule="evenodd"')),
        "bad_path_prefix": svg(SQUARE + path("M20 20H30V30Z L", 'fill="red" fill-rule="evenodd"')),
        "bowtie": svg(path("M0 0L50 50L50 0L0 50Z", 'fill="red" fill-rule="evenodd"')),
        "comment_before": f"<?xml version='1.0'?><!-- <rect/> --><svg {NS} {vb}>{SQUARE}</svg>",
        "comment_g": svg(SQUARE + "<!-- <g> -->"),
        "doctype": f"<!DOCTYPE svg><svg {NS} {vb}>{SQUARE}</svg>",
        "nested_path": svg('<path d="M1 1H9V9H1Z" fill="#f00" fill-rule="evenodd"><path d="M20 20h9v9z" fill="#0f0" fill-rule="evenodd"/></path>'),
        "path_transform": svg(path("M1 1H9V9H1Z", 'fill="red" fill-rule="evenodd" transform="scale(2)"')),
        "root_transform": svg(SQUARE, vb + ' transform="scale(2)"'),
        "fill_opacity": svg(path("M1 1H9V9H1Z", 'fill="red" fill-rule="evenodd" fill-opacity="0"')),
        "style_opacity": svg(path("M1 1H9V9H1Z", 'fill="red" fill-rule="evenodd" style="OPACITY : 0.001"')),
        "style_fill_ignored": svg(path("M1 1H9V9H1Z", 'fill="red" fill-rule="evenodd" style="fill:blue"')),
        "hidden": svg(SQUARE + path("M20 20H30V30Z", 'fill="red" fill-rule="evenodd" visibility="Hidden !IMPORTANT"')),
        "collapse": svg(SQUARE + path("M20 20H30V30Z", 'fill="red" fill-rule="evenodd" style="visibility:collapse"')),
        "origin_empty": svg(SQUARE, vb + ' data-lumina-origin=""'),
        "prefix": f'<s:svg xmlns:s="http://www.w3.org/2000/svg" {vb}><s:path d="M1 1H9V9H1Z" fill="red" fill-rule="evenodd"/></s:svg>',
        "other_namespace": f'<svg xmlns="urn:x" {vb}>{SQUARE}</svg>',
        "no_namespace": f"<svg {vb}>{SQUARE}</svg>",
        "path_root": f'<path d="M1 1H9V9H1Z" fill="red" fill-rule="evenodd" {vb}/>',
    }
    for index, box in enumerate(["0,0,20,20", " -5  -5\t30\n30 ", "0 0 20", "0 0 0 20", "0 0 -1 20", "0 0 nan 20", "nan 0 20 20",
                                 "0 0 inf 20", "0 0 1e400 20", "x 0 20 20", "", "1_0 0 20 20", "0 0 20px 20", "0\xa00 20 20",
                                 "-50 -50 10 10", "0 0 1e-9 1e-9", "0 0 20 20 5"]):
        out[f"viewbox{index}"] = svg(SQUARE, f'viewBox="{box}"')
    out["no_viewbox"] = svg(SQUARE, 'width="20" height="20"')
    out["all_removed"] = svg(path("M0 0h.001v.001h-.001z", 'fill="red" fill-rule="evenodd"'))
    out["zero_width"] = svg(path("M0 0L0 1L0 2Z", 'fill="red" fill-rule="evenodd"'))
    return {f"direct/{name}": text for name, text in out.items()}


def gap_filler() -> dict[str, str]:
    vb = 'viewBox="0 0 100 100"'
    out = {
        "exact": svg(SQUARE + gap() + gap("M5 5L6 6")),
        "only": svg(gap()),
        "with_id": svg(SQUARE + gap(more='id="keep" ')),
        "extra_attribute": svg(SQUARE + gap(more='opacity="1" ')),
        "regex": svg(SQUARE + "<path  fill = ' NONE ' CLASS='a qq3d-gap-filler b' d='M0 0L9 9' />"),
        "regex_no": svg(SQUARE + '<path fill="none" class="qq3d-gap-filler-2x" d="M0 0L9 9"/><path fill="none" class="xqq3d-gap-filler" d="M0 0L9 9"/>'),
        "not_closed": svg(SQUARE + '<path fill="none" class="qq3d-gap-filler" d="M0 0L9 9"></path>'),
        "filled": svg(SQUARE + '<path fill="red" class="qq3d-gap-filler" d="M0 0L9 9V0Z" fill-rule="evenodd"/>'),
        "reference_tag": svg("<defs/>" + SQUARE + gap()),
        "reference_tag_case": svg("<DEFS/>" + SQUARE + gap()),
        "reference_tag_prefix": svg("<x:use xmlns:x='u'/>" + SQUARE + gap()),
        "reference_word": svg("<users/>" + SQUARE + gap()),
        "url": svg(SQUARE + gap() + path("M0 0h5v5z", 'fill="url(#x)"')),
        "origin": svg(SQUARE + gap(), vb + ' data-lumina-origin="image-vectorizer"'),
        "origin_other": svg(SQUARE + gap(), vb + ' data-lumina-origin="other"'),
        "marker_before_tag": "qq3d-gap-filler fill" + svg(SQUARE),
        "marker_after": svg(SQUARE) + "<!-- qq3d-gap-filler fill -->",
        "marker_in_comment": svg(SQUARE + "<!-- qq3d-gap-filler fill=none -->" + gap()),
        "greater_in_attribute": svg(SQUARE + '<path data-x="a>b" fill="none" class="qq3d-gap-filler" d="M0 0L9 9"/>'),
        "group": svg("<g>" + SQUARE + gap() + "</g>"),
        "broken_after_filter": f"<svg {NS} {vb}>" + SQUARE + gap() + "<g></svg>",
        "with_groups_and_percent": svg('<svg width="50%" height="50%" viewBox="0 0 10 10">' + SQUARE + "</svg>" + gap()),
        "prefixed": f'<s:svg xmlns:s="http://www.w3.org/2000/svg" {vb}><s:path d="M1 1H9V9H1Z" fill="red" fill-rule="evenodd"/>'
                    '<s:path class="qq3d-gap-filler" fill="none" d="M0 0L9 9"/></s:svg>',
        "other_none": svg(SQUARE + '<path d="M0 0L9 9" fill="None " stroke="red"/><path id="k" d="M0 0L9 9" fill="none" stroke="blue" stroke-width="2"/>'
                          '<g><path d="M0 5L9 5" fill="none" stroke="red"/><path d="M0 6L9 6" style="fill:none" stroke="red"/></g>'),
        "none_with_use": svg(SQUARE + '<path d="M0 0L9 9" fill="none" stroke="red"/><use href="#q"/>'),
        "none_with_children": svg(SQUARE + '<path d="M0 0L9 9" fill="none"><title>x</title></path>'),
    }
    return {f"gap/{name}": text for name, text in out.items()}


def paint() -> dict[str, str]:
    rect = '<rect x="10" y="10" width="30" height="20" {}/>'
    out: dict[str, str] = {}
    styles = {
        "important": "<style>rect{fill:blue !important}</style>" + rect.format('fill="red"'),
        "class_id_order": "<style>#a{fill:lime}.c{fill:blue}rect.c{fill:teal}rect{fill:red}*{fill:black}</style>"
                          + rect.format('id="a" class="c"') + rect.format('class="c x" transform="translate(40)"')
                          + rect.format('style="fill:pink" class="c" transform="translate(0 40)"'),
        "comment": "<style>/* rect{fill:red} */ rect { fill : green ; } // x\n</style>" + rect.format(""),
        "style_after": rect.format("") + "<style>rect{fill:red}</style>",
        "css_display": "<style>.h{display:none !important}.v{visibility:Collapse}</style>" + rect.format('class="h"')
                       + rect.format('class="v" transform="translate(40)"') + rect.format('transform="translate(0 40)"'),
        "inherit": '<g fill="red" visibility="hidden">' + rect.format("") + rect.format('visibility="visible" transform="translate(40)"') + "</g>" + BOX,
        "display_group": '<g display="none">' + rect.format("") + "</g>" + BOX,
        "display_case": '<g style="DISPLAY: None">' + rect.format("") + "</g>" + BOX,
        "display_important": rect.format('display="none !important"') + BOX,
        "opacity": "".join(rect.format(f'opacity="{value}" transform="translate({i * 5} {i * 3})" fill="#0{i:x}0"') for i, value in enumerate(
            ["0", "0.009", "0.01", "1%", "0.5%", " 5 % ", "nan", "-1", "x", "", "1e-3", "inf"])),
        "opacity_group": '<g opacity="0">' + rect.format("") + rect.format('opacity="1" transform="translate(40)"') + "</g>" + BOX,
        "opacity_style": rect.format('style="opacity:0"') + BOX,
        "fill_opacity": rect.format('fill="red" fill-opacity="0"') + rect.format('fill="red" fill-opacity="0.004" transform="translate(40)"') + BOX,
        "opacity_product": "".join(rect.format(f'{attributes} transform="translate({i * 50})"') for i, attributes in enumerate((
            'fill="red" opacity="0.1" fill-opacity="0.09"', 'fill="red" opacity="0.1" fill-opacity="0.11"',
            'fill="rgba(255,0,0,0.08)" fill-opacity="0.08"', 'fill="rgba(255,0,0,0.5)" opacity="0.015"',
            'fill="#ff000002"', 'fill="#ff000003"', 'style="fill:#ff0000 !important;opacity:0.009 !important"',
            'fill="red" fill-opacity="0.005" stroke="blue" stroke-width="3"',
            'fill="red" stroke="blue" stroke-width="3" stroke-opacity="0.5" opacity="0.015"',
            'fill="red" stroke="rgba(0,0,255,0.05)" stroke-width="3" stroke-opacity="0.1"',
            'fill="red" style="stroke:blue;stroke-width:3;stroke-opacity:0.002!important"',
            'fill="none" stroke="blue" stroke-width="3" opacity="0.05" stroke-opacity="0.1"',
        ))) + BOX,
        "opacity_product_path": svg("".join(path(f"M{i * 12} 1H{i * 12 + 9}V9H{i * 12}Z", attributes) for i, attributes in enumerate((
            'fill="red" opacity="0.1" fill-opacity="0.09"', 'fill="red" opacity="0.1" fill-opacity="0.11"',
            'fill="rgba(255,0,0,0.08)" fill-opacity="0.08"', 'fill="#ff000002"', 'fill="#ff000003"',
            'fill="red" opacity="0.009 !important"')))),
        "fill_opacity_stroke": rect.format('fill="red" fill-opacity="0" stroke="blue" stroke-width="3"'),
        "current_color": '<g color="purple">' + rect.format('fill="currentColor" stroke="currentColor"') + "</g>",
        "no_fill": rect.format('fill="none"') + BOX,
        "default_fill": rect.format(""),
        "fill_none_stroke": rect.format('fill="none" stroke="red"'),
        "only_stroke": rect.format('fill="none" stroke="red" stroke-opacity="0"'),
        "unresolved_fill": rect.format('fill="url(#missing)"') + rect.format('fill="url(#missing) red" transform="translate(40)"'),
        "pattern": '<pattern id="p" width="1" height="1"><rect width="1" height="1" fill="red"/></pattern>' + rect.format('fill="url(#p)"'),
        "mask": '<mask id="m"><rect width="5" height="5" fill="white"/></mask>' + rect.format('mask="url(#m)"'),
        "switch": "<switch>" + rect.format("") + "</switch><a>" + rect.format('transform="translate(40)"') + "</a>",
        "image": '<image href="data:image/png;base64,AA==" width="50" height="50"/>' + BOX,
        "image_bad": '<image href="data:image/png;base64,A" width="50" height="50"/>' + BOX,
        "shapes": '<circle cx="20" cy="20" r="10"/><ellipse cx="60" cy="20" rx="20" ry="5" fill="red"/><line x1="0" y1="0" x2="50" y2="50" stroke="red"/>'
                  '<polyline points="50,50 60,50 60,60" fill="blue"/><polygon points="70,50 90,50 90,70 80 60" fill="green"/>'
                  '<rect x="5" y="60" width="30" height="30" rx="5" ry="10" fill="teal"/>',
        "degenerate": '<circle r="0"/><rect width="0" height="5"/><polygon points=""/><polyline points="1,1"/><path d=""/><path/>' + BOX,
        "rotated": '<g transform="rotate(30 50 50)"><ellipse cx="50" cy="50" rx="30" ry="10"/><rect x="5" y="5" width="20" height="10" rx="3" fill="red"/></g>',
        "flipped": '<g transform="scale(-1 1) translate(-100 0)"><circle cx="50" cy="50" r="30"/><rect x="5" y="5" width="20" height="10" rx="3" fill="red"/></g>',
        "percent": '<rect x="10%" y="20%" width="50%" height="25%" rx="10%" fill="red"/><circle cx="75%" cy="75%" r="10%"/>',
        "em": '<rect x="1em" y="2" width="5" height="5" fill="red"/>' + BOX,
        "em_rx": '<rect x="1" y="2" width="50" height="50" rx="1em" fill="red"/>' + BOX,
        "em_circle": '<circle cx="1em" cy="2" r="5" fill="red"/>' + BOX,
        "units": '<rect x="1mm" y="1cm" width="1in" height="20pt" fill="red"/><rect x="3pc" y="5px" width="10" height="10Q" fill="blue"/>',
        "script": "<script>1</script><animate attributeName='x' from='0' to='1'/><foreignObject width='1' height='1'/>" + BOX,
        "metadata": "<title>t</title><desc>d</desc><metadata><x/></metadata>" + BOX,
    }
    out.update({f"paint/{name}": svg(body) for name, body in styles.items()})
    return out


def rules() -> dict[str, str]:
    out: dict[str, str] = {}
    shapes = {
        "hole": DONUT, "same_direction": DONUT_SAME, "island": ISLAND,
        "island_reversed": DONUT + " M45 45V55H55V45Z", "disjoint": "M0 0H10V10H0Z M20 0H30V10H20Z M40 0V10H50V0Z",
        "overlap_same": "M0 0H30V30H0Z M20 20H50V50H20Z", "overlap_reverse": "M0 0H30V30H0Z M20 20V50H50V20Z",
        "touch": "M0 0H30V30H0Z M30 0H60V30H30Z", "touch_point": "M0 0H30V30H0Z M30 30H60V60H30Z",
        "star": "M50 0L80 90L0 35L100 35L20 90Z", "star_plus": "M50 0L80 90L0 35L100 35L20 90Z M10 10H20V20H10Z",
        "eight": "M0 0L60 60L60 0L0 60Z M70 0H90V20H70Z", "cancel": "M0 0H30V30H0Z M0 0V30H30V0Z",
        "twice": "M0 0H30V30H0Z M0 0H30V30H0Z", "many_holes": "M0 0H100V100H0Z" + "".join(
            f"M{x} {y}v6h6v-6z" for x in range(5, 90, 10) for y in range(5, 90, 10)),
        "open": "M0 0L30 0L30 30 M40 40L60 40L60 60", "after_close": "M0 0H20V20Z L50 5 L60 60 Z l5 40 l-30 0",
        "lines_only": "M0 0L10 10 M20 20L30 30", "mixed_bad": "M0 0L10 10 M20 20H50V50Z M0 0",
        "curve_hole": "M50 5A45 45 0 1 0 50 95A45 45 0 1 0 50 5Z M50 25A25 25 0 1 1 50 75A25 25 0 1 1 50 25Z",
        "nested5": "".join(f"M{i} {i}H{100 - i}V{100 - i}H{i}Z" if i % 20 else f"M{i} {i}V{100 - i}H{100 - i}V{i}Z" for i in (0, 10, 20, 30, 40)),
        "edge_contact": "M0 0H60V60H0Z M0 20V40H30V20Z", "sliver": "M0 0H50V1e-9H0Z M0 10H50V40H0Z",
    }
    for name, d in shapes.items():
        for rule in ("nonzero", "evenodd"):
            out[f"rule/{name}/{rule}"] = svg(path(d, f'fill="#333" fill-rule="{rule}"') + '<g/>')
    out["rule/style"] = svg(path(DONUT_SAME, 'style="fill-rule:evenodd"'))
    out["rule/group"] = svg('<g fill-rule=" EvenOdd ">' + path(DONUT_SAME) + path(DONUT_SAME, 'fill-rule="x"') + "</g>")
    return out


def strokes() -> dict[str, str]:
    line = '<path d="M10 10L50 10L50 50L20 45" fill="none" stroke="#00f" {}/>'
    out: dict[str, str] = {}
    for cap in ("butt", "round", "square", "bogus"):
        out[f"cap_{cap}"] = svg(line.format(f'stroke-width="6" stroke-linecap="{cap}"'))
    for join in ("miter", "round", "bevel", "arcs", "bogus", "miter-clip"):
        out[f"join_{join}"] = svg(line.format(f'stroke-width="6" stroke-linejoin="{join}" stroke-miterlimit="1"'))
    for index, width in enumerate(["0", "-3", "5%", "1em", "x", "1e-9", "1e3", "inf", "2mm", "", "1 2"]):
        out[f"width{index}"] = svg(line.format(f'stroke-width="{width}"') + BOX)
    out.update({
        "default_width": svg(line.format("")),
        "dashes": svg(line.format('stroke-width="4" stroke-dasharray="5 2" stroke-dashoffset="1"')),
        "non_scaling": svg('<g transform="scale(3)">' + line.format('stroke-width="4" vector-effect="non-scaling-stroke"') + "</g>",
                           'viewBox="0 0 200 200" width="100" height="100"'),
        "scaled": svg('<g transform="scale(3 .5)">' + line.format('stroke-width="4"') + "</g>"),
        "singular": svg('<g transform="scale(0 1)">' + line.format('stroke-width="4"') + "</g>" + BOX),
        "same_color": svg(path("M10 10H50V50H10Z", 'fill="#0a0" stroke="#00AA00" stroke-width="4"')),
        "same_color_thin": svg(path("M10 10H50V50H10Z", 'fill="#0a0" stroke="#0a0" stroke-width="0"')),
        "same_color_hole": svg(path(DONUT, 'fill="red" stroke="rgb(255,0,0)" stroke-width="3"')),
        "same_color_spike": svg(path("M10 10L90 12L10 14Z", 'fill="red" stroke="red" stroke-width="8"')),
        "other_color": svg(path("M10 10H50V50H10Z", 'fill="#0a0" stroke="red" stroke-width="4"')),
        "transparent_fill": svg(path("M10 10H50V50H10Z", 'fill="rgba(0,0,0,0)" stroke="red" stroke-width="4"')),
        "transparent_stroke": svg(path("M10 10H50V50H10Z", 'fill="none" stroke="rgba(1,2,3,0)" stroke-width="4"')),
        "closed": svg('<circle cx="50" cy="50" r="30" fill="none" stroke="red" stroke-width="7"/>'),
        "shapes": svg('<g fill="none" stroke="red" stroke-width="3"><rect x="5" y="5" width="20" height="20"/><line x1="40" y1="5" x2="60" y2="30"/>'
                      '<polyline points="70,5 90,20 70,40"/><polygon points="10,50 40,50 25,80"/><ellipse cx="70" cy="70" rx="20" ry="8"/></g>'),
        "single_point": svg('<path d="M5 5" fill="none" stroke="red"/><path d="M5 5L5 5" fill="none" stroke="red"/><path d="M5 5Z" fill="none" stroke="red" stroke-width="5"/>' + BOX),
        "subpaths": svg('<path d="M10 10L30 10M50 50L70 90" fill="none" stroke="red" stroke-width="3"/>'),
        "curve": svg('<path d="M10 90C10 10 90 10 90 90" fill="none" stroke="red" stroke-width="3"/>'),
        "self_crossing": svg('<path d="M10 10L90 90L90 10L10 90" fill="none" stroke="red" stroke-width="12"/>'),
        "clipped": svg('<clipPath id="c"><rect width="30" height="100"/></clipPath>' + line.format('stroke-width="6" clip-path="url(#c)"')),
        "gradient_stroke": svg('<linearGradient id="g"><stop offset="0" stop-color="red"/></linearGradient><path d="M1 1L90 90" fill="none" stroke="url(#g)" stroke-width="5"/>'),
        "only_hidden_by_policy": svg(line.format('stroke-width="6"')),
    })
    return {f"stroke/{name}": text for name, text in out.items()}


def gradient_documents() -> dict[str, str]:
    two = '<stop offset="0" stop-color="red"/><stop offset="1" stop-color="blue"/>'
    rect = '<rect x="10" y="10" width="12" height="8" fill="url(#g)"/>'

    def linear(attributes="", stops=two, shape=rect, more=""):
        return svg(f'<defs><linearGradient id="g" {attributes}>{stops}</linearGradient>{more}</defs>{shape}', 'viewBox="0 0 30 30"')

    def radial(attributes="", stops=two, shape=rect):
        return svg(f'<defs><radialGradient id="g" {attributes}>{stops}</radialGradient></defs>{shape}', 'viewBox="0 0 30 30"')

    three = '<stop offset="20%" stop-color="#f00"/><stop offset=".5" style="stop-color: #0f0 ; x:y"/><stop offset="90%"/>'
    out = {
        "linear": linear(), "vertical": linear('x1="0" y1="0" x2="0" y2="1"'),
        "percent": linear('x1="25%" x2="75%" y1="10%" y2=" 20% "'),
        "user_space": linear('gradientUnits="userSpaceOnUse" x1="10" y1="10" x2="22" y2="18"'),
        "bad_units": linear('gradientUnits="other"'),
        "zero_length": linear('x1=".5" x2=".5"'), "nan": linear('x1="nan"'), "inf": linear('x2="inf"'),
        "bad_coordinates": linear('x1="a" x2="" y1="5%%"'),
        "transform": linear('gradientTransform="translate(1,2) scale(.5) matrix(1 0 0 1 3 3)"'),
        "rotate": linear('gradientTransform="rotate(30)"'), "rotate_center": linear('gradientTransform="rotate(30 5 5) skewX(10) skewY(5)"'),
        "bad_transform": linear('gradientTransform="rotate(45deg)"'), "empty_transform": linear('gradientTransform=""'),
        "unknown_transform": linear('gradientTransform="foo(1) rotate()"'), "short_matrix": linear('gradientTransform="matrix(1 2 3)"'),
        "singular": linear('gradientTransform="scale(0)"'),
        "three_stops": linear(stops=three), "one_stop": linear(stops='<stop offset="0" stop-color="lime"/>'), "no_stops": linear(stops=""),
        "same_offsets": linear(stops='<stop offset=".5" stop-color="red"/><stop offset=".5" stop-color="blue"/><stop offset="1" stop-color="lime"/>'),
        "reversed_offsets": linear(stops='<stop offset="1" stop-color="red"/><stop offset="0" stop-color="blue"/>'),
        "outside_offsets": linear(stops='<stop offset="-1" stop-color="red"/><stop offset="2" stop-color="blue"/>'),
        "far_offsets": linear(stops='<stop offset="-1e39" stop-color="red"/><stop offset="1e39" stop-color="blue"/>'),
        "nan_offset": linear(stops='<stop offset="nan" stop-color="red"/><stop offset="1" stop-color="blue"/>'),
        "inf_offset": linear(stops='<stop offset="-inf" stop-color="red"/><stop offset="inf" stop-color="blue"/>'),
        "bad_offset": linear(stops='<stop offset="x" stop-color="red"/>'), "empty_offset": linear(stops='<stop offset="" stop-color="red"/>'),
        "percent_inside": linear(stops='<stop offset="5%0" stop-color="red"/>'),
        "percent_twice": linear(stops='<stop offset="50%%" stop-color="red"/><stop offset="100" stop-color="blue"/>'),
        "odd_colors": linear(stops='<stop offset="0" stop-color="none"/><stop offset=".3" stop-color=""/><stop offset=".6" stop-color="bogus"/><stop offset="1" style="STOP-COLOR:red"/>'),
        "opacity_ignored": linear(stops='<stop offset="0" stop-color="red" stop-opacity="0"/><stop offset="1" stop-color="rgba(0,0,255,0)"/>'),
        "spread_ignored": linear('x2=".2" spreadMethod="repeat"'),
        "close_offsets": linear(stops='<stop offset=".1" stop-color="#000"/><stop offset=".3" stop-color="#fff"/><stop offset=".30000001" stop-color="#f00"/><stop offset="1" stop-color="#00f"/>'),
        "inherit": linear('href="#h"', "", more=f'<linearGradient id="h" x1=".2" y2="1" gradientUnits="userSpaceOnUse" gradientTransform="scale(20)">{two}</linearGradient>'),
        "inherit_xlink": linear('xlink:href="#h" x2="0.5"', "", more=f'<radialGradient id="h" r=".2" x1=".4">{two}</radialGradient>'),
        "inherit_radial": linear('href="##h"', three, more=f'<radialGradient id="h" gradientUnits="bad">{two}</radialGradient>'),
        "cycle": linear('href="#h"', "", more=f'<linearGradient id="h" href="#g">{two}</linearGradient>'),
        "self": linear('href="#g"'), "missing_href": linear('href="#nothing"'), "empty_href": linear('href="" xlink:href="#h"', "", more=f'<linearGradient id="h">{two}</linearGradient>'),
        "duplicate": linear(more='<linearGradient id="g"><stop offset="0" stop-color="lime"/><stop offset="1" stop-color="lime"/></linearGradient>'),
        "radial": radial(), "radial_user": radial('gradientUnits="userSpaceOnUse" cx="16" cy="14" r="6"'),
        "radial_zero": radial('r="0"'), "radial_negative": radial('r="-1"'), "radial_nan": radial('r="nan"'),
        "radial_transform": radial('gradientTransform="scale(.5 2) rotate(20)"'), "radial_focus": radial('fx=".1" fy=".1"'),
        "hole": linear(shape='<path d="M2 2H28V28H2Z M8 8V22H22V8Z" fill="url(#g)"/>'),
        "circle": radial(shape='<circle cx="15" cy="15" r="12" fill="url(#g)"/>'),
        "two_parts": linear(shape='<path d="M2 2H8V8H2Z M20 20H28V28H20Z" fill="url(#g)"/>'),
        "overlapping_parts": linear(shape='<path d="M2 2H18V18H2Z M10 10H28V28H10Z" fill="url(#g)"/>'),
        "tiny": linear(shape='<rect x="5" y="5" width=".01" height=".02" fill="url(#g)"/><rect width="9" height="9"/>'),
        "thin": linear(shape='<rect x="1" y="5" width="28" height=".05" fill="url(#g)"/>'),
        "line": linear(shape='<path d="M1 1L9 9" fill="url(#g)"/><rect width="9" height="9"/>'),
        "with_clip": linear(more='<clipPath id="c"><circle cx="16" cy="14" r="4"/></clipPath>', shape='<rect x="10" y="10" width="12" height="8" fill="url(#g)" clip-path="url(#c)"/>'),
        "with_stroke": linear(shape='<rect x="10" y="10" width="12" height="8" fill="url(#g)" stroke="red" stroke-width="2"/>'),
        "group_transform": linear(shape=f'<g transform="scale(1.5)">{rect}</g>'),
        "in_nested_svg": linear(shape=f'<svg x="2" y="2" width="20" height="20" viewBox="0 0 40 40">{rect}</svg>'),
        "fallback_text": linear(shape='<rect x="10" y="10" width="12" height="8" fill="url(#g) red"/>'),
        "prefix_only": linear(shape='<rect x="10" y="10" width="12" height="8" fill="red url(#g)"/>'),
        "css_fill": linear(shape="<style>rect{fill:url(#g)}</style>" + '<rect x="10" y="10" width="12" height="8"/>'),
        "no_namespace": '<svg viewBox="0 0 30 30"><linearGradient id="g">' + two + "</linearGradient>" + rect + "</svg>",
        "fill_none_stroke": linear(shape='<rect x="10" y="10" width="12" height="8" fill="none" stroke="url(#g)"/>'),
    }
    return {f"gradient/{name}": text for name, text in out.items()}


def clips() -> dict[str, str]:
    target = '<rect x="10" y="10" width="60" height="40" fill="red" {}/>'
    use = 'clip-path="url(#c)"'

    def clip(body, attributes="", shape=None, more="", root='viewBox="0 0 100 100"'):
        return svg(f'<defs>{more}<clipPath id="c" {attributes}>{body}</clipPath></defs>'
                   + (target.format(use) if shape is None else shape), root)

    circle = '<circle cx="40" cy="30" r="15"/>'
    unit = '<rect x=".25" y=".25" width=".5" height=".5"/>'
    bbox = 'clipPathUnits="objectBoundingBox"'
    out = {
        "circle": clip(circle), "bbox": clip(unit, bbox), "bad_units": clip(circle, 'clipPathUnits="x"'),
        "empty_units": clip(circle, 'clipPathUnits=""'),
        "empty": clip(""), "empty_visible": clip("", shape=target.format(use) + BOX), "outside": clip('<rect x="200" width="5" height="5"/>'),
        "hidden_child": clip('<rect width="90" height="20"/><rect y="20" width="90" height="90" visibility="hidden"/><rect width="90" height="90" display="none"/>'),
        "two_children": clip(circle + '<rect x="50" y="10" width="10" height="10"/>'),
        "transform": clip(circle, 'transform="translate(10 5) scale(.5)"'), "rotate": clip(circle, 'transform="rotate(10)"'),
        "bad_transform": clip(circle, 'transform="rotate(45deg)"'), "child_transform": clip('<circle r="10" transform="translate(30 30) scale(2 1)"/>'),
        "evenodd": clip('<path d="M10 10H60V50H10Z M20 20H50V40H20Z" clip-rule="evenodd"/>'),
        "evenodd_parent": clip('<path d="M10 10H60V50H10Z M20 20H50V40H20Z"/>', 'clip-rule="evenodd"'),
        "evenodd_style": clip('<path d="M10 10H60V50H10Z M20 20H50V40H20Z" style="clip-rule: EvenOdd !important" clip-rule="nonzero"/>'),
        "evenodd_parent_style": clip('<path d="M10 10H60V50H10Z M20 20H50V40H20Z"/>', 'style="clip-rule:evenodd;clip-rule:bogus"'),
        "evenodd_bogus": clip('<path d="M10 10H60V50H10Z M20 20H50V40H20Z" clip-rule="bogus"/>', 'clip-rule="evenodd"'),
        "fill_rule_ignored": clip('<path d="M10 10H60V50H10Z M20 20H50V40H20Z" fill-rule="evenodd"/>'),
        "nonzero_hole": clip('<path d="M10 10H60V50H10Z M20 20V40H50V20Z"/>'),
        "line_child": clip('<path d="M10 10L60 50"/>'), "open_child": clip('<path d="M10 10L60 10L60 50"/>'),
        "point_child": clip('<path d="M10 10"/><circle r="5" cx="30" cy="30"/>'),
        "group_child": clip(f"<g>{circle}</g>"), "percent": clip('<rect x="10%" y="20%" width="50%" height="10%"/><circle cx="50%" cy="40%" r="10%"/>'),
        "percent_bad": clip('<rect x="x%" width="50%" height="inf%"/>' + circle),
        "percent_viewport": clip('<rect width="30%" height="30%"/>', root='viewBox="0 0 200 50"'),
        "use_child": clip('<use href="#shape" x="5"/>', more='<rect id="shape" x="10" y="10" width="20" height="20"/>'),
        "use_xlink": clip('<use xlink:href="#shape"/>', more='<g id="shape" href="#other"><use href="#leaf"/></g><circle id="leaf" cx="30" cy="30" r="9"/><path id="other"/>'),
        "use_later": svg('<defs><clipPath id="c"><use href="#late"/></clipPath></defs>' + target.format(use) + '<circle id="late" cx="30" cy="30" r="9"/>'),
        "use_missing": clip('<use href="#none"/>'), "use_cycle": clip('<use href="#c"/>'),
        "dependency_cycle": clip('<g href="#a">' + circle + "</g>", more='<linearGradient id="a" href="#b"/><linearGradient id="b" href="#a"/>'),
        "duplicate_ids": clip('<use href="#d"/>', more='<rect id="d" x="10" y="10" width="20" height="20"/><circle id="d" cx="50" cy="30" r="9"/>'),
        "duplicate_clips": clip(circle, more='<clipPath id="c"><rect width="1" height="1"/></clipPath>'),
        "id_spaces": svg('<clipPath id=" c "><rect width="20" height="20"/></clipPath>' + target.format(use)),
        "missing": svg(target.format(use)), "none": clip(circle, shape=target.format('clip-path="none"')),
        "spaces": clip(circle, shape=target.format('clip-path=" url(#c) "')), "quoted": clip(circle, shape=target.format("clip-path=\"url('#c')\"")),
        "trailing": clip(circle, shape=target.format('clip-path="url(#c) border-box"')),
        "style": clip(circle, shape=target.format('style="clip-path:url(#c)"')), "css": clip(circle, shape="<style>rect{clip-path:url(#c)}</style>" + target.format("")),
        "group": clip(circle, shape=f"<g {use}>" + target.format("") + '<rect x="30" y="30" width="60" height="60" fill="blue"/></g>'),
        "group_and_element": clip(circle, shape=f'<g {use}>' + target.format('clip-path="url(#d)"') + "</g>",
                                  more='<clipPath id="d"><rect x="10" y="10" width="30" height="30"/></clipPath>'),
        "nested_groups": clip(circle, shape=f'<g {use}><g transform="translate(5 5)" clip-path="url(#d)">' + target.format("") + "</g></g>",
                              more=f'<clipPath id="d" {bbox}>{unit}</clipPath>'),
        "group_bbox": clip(unit, bbox, shape=f"<g {use}>" + target.format("") + '<circle cx="80" cy="80" r="10"/></g>'),
        "group_bbox_hidden": clip(unit, bbox, shape=f"<g {use}>" + target.format("") + '<circle cx="80" cy="80" r="10" display="none"/><circle cx="90" cy="5" r="4" visibility="hidden"/></g>'),
        "group_bbox_empty": clip(unit, bbox, shape=f'<g {use}><path d=""/></g>' + BOX),
        "bbox_transform": clip(unit, bbox, shape=f'<g transform="rotate(20) scale(1.5 1)">{target.format(use)}</g>'),
        "bbox_singular": clip(unit, bbox, shape=f'<g transform="scale(0 1)"><path d="M1 1H9V9Z" {use}/></g>' + BOX),
        "bbox_singular_group": clip(unit, bbox, shape=f'<g transform="scale(1 0)" {use}><path d="M1 1H9V9Z"/></g>' + BOX),
        "bbox_curve": clip(unit, bbox, shape=f'<path d="M10 50C10 0 90 0 90 50Z" fill="red" {use}/>'),
        "bbox_points": clip(unit, bbox, shape="".join(
            f'<polygon points="{" ".join(f"{10 * k + 3 * math.cos(i):.6f},{k + 9 * math.sin(i):.6f}" for i in range(n))}" transform="rotate({n}) scale(1.1 .7)" {use}/>'
            for k, n in enumerate((3, 4, 5, 6, 7, 9)))),
        "userspace_transform": clip(circle, shape=f'<g transform="translate(20 10) skewX(10)">{target.format(use)}</g>'),
        "parent_clip_attribute": clip(circle, use), "clip_on_child": clip('<rect width="90" height="90" clip-path="url(#d)"/>',
                                                                           more='<clipPath id="d"><rect width="15" height="15"/></clipPath>'),
        "root_clip": svg('<clipPath id="c"><circle cx="30" cy="30" r="25"/></clipPath>' + target.format(""), 'viewBox="0 0 100 100" clip-path="url(#c)"'),
        "zero_size_root": clip(circle, root='viewBox="0 0 100 100" width="0"'),
        "touching_edge": clip('<rect x="70" y="10" width="10" height="40"/>'),
        "cut_to_parts": clip('<rect x="0" width="20" height="90"/><rect x="50" width="20" height="90"/>'),
        "bad_path_in_clip": clip('<path d="M10 10H40V40Z L"/>'), "image_in_clip": clip('<image width="5" height="5"/>' + circle),
        "defs_transform": svg('<g transform="translate(50 0)"><clipPath id="c"><circle cx="30" cy="30" r="20"/></clipPath></g>' + target.format(use)),
    }
    return {f"clip/{name}": text for name, text in out.items()}


def viewports() -> dict[str, str]:
    body = '<rect x="-5" y="2" width="40" height="30" fill="red"/><circle cx="20" cy="20" r="9" fill="blue"/>'
    out: dict[str, str] = {}
    aspects = ["", "none", "xMidYMid meet", "xMidYMid slice", "xMinYMin slice", "xMaxYMax meet", "xMaxYMin SLICE", "XMINYMAX meet",
               "defer xMinYMid slice", "xMidYMid,slice", "bogus", "NONE slice", "xMinYMid"]
    for index, aspect in enumerate(aspects):
        out[f"aspect{index}"] = svg(f'<svg x="10" y="5" width="60" height="30" viewBox="0 0 40 40" preserveAspectRatio="{aspect}">{body}</svg>')
        out[f"root_aspect{index}"] = svg(body, f'width="60" height="30" viewBox="0 0 40 40" preserveAspectRatio="{aspect}"')
        out[f"symbol_aspect{index}"] = svg(f'<symbol id="s" viewBox="0 0 40 40" preserveAspectRatio="{aspect}">{body}</symbol>'
                                           '<use href="#s" x="10" y="5" width="60" height="30"/>')
    for index, overflow in enumerate(["visible", "hidden", "auto", " Visible !important", ""]):
        out[f"overflow{index}"] = svg(f'<svg x="10" y="5" width="20" height="20" overflow="{overflow}">{body}</svg>')
        out[f"overflow_style{index}"] = svg(f'<svg x="10" y="5" width="20" height="20" overflow="hidden" style="overflow:{overflow}" viewBox="0 0 40 40">{body}</svg>')
        out[f"root_overflow{index}"] = svg(body, f'width="20" height="20" viewBox="0 0 20 20" overflow="{overflow}"')
        out[f"root_overflow_style{index}"] = svg(body, f'width="20" height="20" viewBox="0 0 20 20" style="overflow:{overflow}"')
        out[f"symbol_overflow{index}"] = svg(f'<symbol id="s" viewBox="0 0 20 20" style="overflow:{overflow}">{body}</symbol><use href="#s" width="50" height="50"/>')
    symbol = f'<symbol id="s" viewBox="0 0 40 40">{body}</symbol>'
    out.update({
        "nested_percent": svg(f'<svg x="10%" y="5%" width="50%" height="25%" viewBox="0 0 40 40">{body}</svg>'),
        "nested_percent_no_viewbox": svg(f'<svg x="10%" y="5%" width="50%" height="25%">{body}</svg>'),
        "nested_percent_deep": svg(f'<svg width="50%" height="50%"><svg x="10%" width="50%" height="50%" viewBox="0 0 80 80">{body}</svg></svg>'),
        "nested_three": svg(f'<svg x="5" y="5" width="80" height="80" viewBox="0 0 40 40"><svg x="1" y="2" width="30" height="30"><svg viewBox="0 0 60 60">{body}</svg></svg></svg>'),
        "nested_no_size": svg(f'<svg viewBox="0 0 50 50">{body}</svg>'), "nested_no_anything": svg(f"<svg>{body}</svg>"),
        "nested_zero": svg(f'<svg width="0" height="5" viewBox="0 0 5 5">{body}</svg>' + BOX), "nested_negative": svg(f'<svg width="-5" height="5">{body}</svg>' + BOX),
        "nested_bad_viewbox": svg(f'<svg width="50" height="50" viewBox="0 0 x 5">{body}</svg>' + BOX), "nested_nan_viewbox": svg(f'<svg width="50" height="50" viewBox="0 0 nan 5">{body}</svg>' + BOX),
        "nested_offset_children": svg('<svg x="10" y="20" width="60" height="60"><rect width="10" height="10" fill="red"/><rect x="15" width="10" height="10" fill="blue"/>'
                                      '<rect y="15" width="10" height="10" fill="lime"/><circle cx="30" cy="30" r="5"/><g><rect width="5" height="30" fill="teal"/></g></svg>'),
        "nested_offset_use": svg('<defs><rect id="r" width="10" height="10"/></defs><svg x="10" y="20" width="60" height="60"><use href="#r" fill="red"/><use href="#r" x="15" fill="blue"/>'
                                 '<use href="#r" y="15" fill="lime"/></svg>'),
        "nested_in_rotation": svg(f'<g transform="rotate(30 50 50)"><svg x="10" y="10" width="40" height="30" viewBox="0 0 40 40">{body}</svg></g>'),
        "nested_in_singular": svg(f'<g transform="scale(0 1)"><svg x="10" y="10" width="40" height="30">{body}</svg></g>' + BOX),
        "nested_units": svg(f'<svg x="1mm" y="1cm" width="1in" height="2in" viewBox="0 0 40 40">{body}</svg>'),
        "nested_transform": svg(f'<svg x="5" y="5" width="40" height="30" viewBox="0 0 40 40" transform="scale(2)">{body}</svg>'),
        "nested_bad_group_transform": svg(f'<g transform="rotate(45deg)"><svg x="10" y="10" width="40" height="30">{body}</svg></g>'),
        "nested_clip": svg(f'<clipPath id="c"><rect x="5%" width="50%" height="50%"/></clipPath><svg x="10" y="5" width="60" height="30" viewBox="0 0 40 40" clip-path="url(#c)">{body}</svg>'),
        "nested_clip_inside": svg('<clipPath id="c"><rect width="50%" height="50%"/></clipPath><svg x="10" y="5" width="60" height="30" viewBox="0 0 40 40"><g clip-path="url(#c)">' + body + "</g></svg>"),
        "nested_clip_bbox": svg('<clipPath id="c" clipPathUnits="objectBoundingBox"><rect width=".5" height=".5"/></clipPath><svg x="10" y="5" width="60" height="30"><g clip-path="url(#c)">' + body + "</g></svg>"),
        "root_units": svg(body, 'width="30mm" height="1in" viewBox="0 0 40 40"'), "root_percent": svg(body, 'width="50%" height="100%" viewBox="0 0 40 40"'),
        "root_no_viewbox": svg(body, 'width="50" height="40"'), "root_nothing": svg(body, ""), "root_offset": svg(body, 'x="5" y="6" width="50" height="40" viewBox="-5 -5 40 40"'),
        "root_transform": svg(body, 'width="50" height="40" viewBox="0 0 40 40" transform="translate(5 5) rotate(90)"'),
        "root_em": svg(body, 'width="5em" height="4em" viewBox="0 0 40 40"'), "root_bad_transform": svg(body, 'viewBox="0 0 40 40" transform="rotate(a)"'),
        "root_negative": svg(body, 'width="-5" height="4" viewBox="0 0 40 40"'), "root_zero_viewbox": svg(body, 'viewBox="0 0 0 0"'),
        "root_short_viewbox": svg(body, 'viewBox="0 0 40"'), "root_overflow_nested": svg(f'<svg x="5" y="5" width="40" height="40" overflow="visible">{body}</svg>', 'viewBox="0 0 20 20" overflow="hidden"'),
        "use": svg('<defs><rect id="r" width="10" height="10"/></defs><use href="#r" x="5" y="6" fill="red"/><use xlink:href="#r" transform="scale(2) translate(10 10)"/>'),
        "use_percent": svg('<defs><rect id="r" width="10" height="10"/></defs><use href="#r" x="50%" y="25%" width="5%" height="x%"/>', 'viewBox="0 0 200 100"'),
        "use_percent_values": svg('<defs><rect id="r" width="10" height="10"/></defs>' + "".join(
            f'<use href="#r" x="{value}"/>' for value in ("33.333333333333%", "1e-7%", "-0%", "123456789012345%", "nan%", "inf%", "%", " 5% ", "1e300%", "1e400%", "5em%", "1/3%")), 'viewBox="0 0 30.1 100"'),
        "use_percent_no_viewbox": svg('<rect id="r" width="10" height="10"/><use href="#r" x="50%"/>', 'width="50mm" height="50%"'),
        "use_percent_bad_size": svg('<rect id="r" width="10" height="10"/><use href="#r" x="50%"/>', 'width="x" height="inf"'),
        "use_in_clip_percent": svg('<rect id="r" width="10" height="10"/><clipPath id="c"><use href="#r" x="50%"/></clipPath><rect width="90" height="90" clip-path="url(#c)"/>'),
        "use_symbol": svg(symbol + '<use href="#s" x="5" y="5" width="60" height="30"/>'), "use_symbol_default": svg(symbol + '<use href="#s"/>'),
        "use_symbol_percent": svg(symbol + '<use href="#s" x="10%" y="10%" width="50%" height="25%"/>'),
        "use_symbol_zero": svg(symbol + '<use href="#s" width="0" height="5"/>' + BOX), "use_symbol_negative": svg(symbol + '<use href="#s" width="-9" height="5"/>' + BOX),
        "use_symbol_no_viewbox": svg(f'<symbol id="s">{body}</symbol><use href="#s" x="5" width="10" height="10"/>'),
        "use_symbol_transform": svg(symbol + '<use href="#s" x="5" y="5" width="40" height="40" transform="rotate(20) scale(1.2)"/>'),
        "use_symbol_singular": svg(symbol + '<use href="#s" x="5" y="5" width="40" height="40" transform="scale(0 1)"/>' + BOX),
        "use_symbol_bad_transform": svg(symbol + '<use href="#s" x="5" y="5" width="40" height="40" transform="rotate(1deg)"/>' + BOX),
        "use_symbol_em": svg(symbol + '<use href="#s" x="1em" y="5" width="40" height="40"/>' + BOX),
        "use_symbol_nested": svg(f'<symbol id="t" viewBox="0 0 50 50"><use href="#s" x="5" width="40" height="40"/><rect width="5" height="5" x="45" y="45"/></symbol>{symbol}<use href="#t" x="10" y="10" width="80" height="80"/>'),
        "use_symbol_in_svg": svg(f'{symbol}<svg x="10" y="10" width="50" height="50" viewBox="0 0 100 100"><use href="#s" x="5%" width="50%" height="50%"/></svg>'),
        "use_symbol_in_plain_svg": svg(f'{symbol}<svg x="10" y="10" width="50" height="50"><use href="#s" width="40" height="30"/></svg>'),
        "use_symbol_in_group": svg(f'{symbol}<g transform="translate(20 10)"><use href="#s" x="5" width="50" height="30"/></g>'),
        "use_symbol_clip": svg(f'<clipPath id="c"><rect width="20" height="20"/></clipPath>{symbol}<use href="#s" x="5" y="5" width="60" height="60" clip-path="url(#c)"/>'),
        "use_symbol_clip_bbox": svg(f'<clipPath id="c" clipPathUnits="objectBoundingBox"><rect width=".5" height=".5"/></clipPath>{symbol}<use href="#s" x="5" y="5" width="60" height="60" clip-path="url(#c)"/>'),
        "use_symbol_child_clip": svg(f'<clipPath id="c"><rect width="50%" height="50%"/></clipPath><symbol id="s" viewBox="0 0 40 40"><g clip-path="url(#c)">{body}</g></symbol><use href="#s" width="60" height="60"/>'),
        "use_symbol_visible_root_hidden": svg(f'<symbol id="s" viewBox="0 0 20 20" overflow="visible">{body}</symbol><use href="#s" width="90" height="90"/>', 'viewBox="0 0 60 60" overflow="hidden"'),
        "use_svg": svg(f'<defs><svg id="v" width="20" height="20" viewBox="0 0 40 40">{body}</svg></defs><use href="#v" x="30" y="30"/>'),
        "use_group": svg(f'<defs><g id="q" fill="lime">{body}</g></defs><use href="#q" x="30" y="30"/><use href="#q" x="-30"/>'),
        "use_cycle": svg('<g id="a"><use href="#a"/></g>' + BOX), "use_cycle_two": svg('<g id="a"><use href="#b"/></g><g id="b"><use href="#a"/></g>' + BOX),
        "use_missing": svg('<use href="#none"/><use/><use href="external.svg#shape"/><use href=""/>' + BOX),
        "use_chain": svg('<rect id="u0" width="5" height="5"/>' + "".join(f'<use id="u{i}" href="#u{i - 1}" x="{i}"/>' for i in range(1, 8))),
        "use_hidden": svg('<rect id="r" width="5" height="5" display="none"/><use href="#r" x="20"/>' + BOX),
        "symbol_not_rendered": svg(symbol + BOX), "symbol_with_id_space": svg(f'<symbol id=" s" viewBox="0 0 40 40">{body}</symbol><use href="#s" width="50" height="50"/>' + BOX),
        "image_offset": svg('<svg x="10" y="10" width="50" height="50"><image width="5" height="5"/><rect width="9" height="9"/></svg>'),
        "clip_in_nested": svg(f'<svg x="10" y="10" width="50" height="50"><defs><clipPath id="c"><rect width="50%" height="20"/></clipPath></defs><rect width="40" height="40" clip-path="url(#c)"/></svg>'),
    })
    return {f"viewport/{name}": text for name, text in out.items()}


def layers() -> dict[str, str]:
    def rect(x, y, w, h, c):
        return f'<rect x="{x}" y="{y}" width="{w}" height="{h}" fill="{c}"/>'
    out = {
        "occlusion": svg(rect(0, 0, 60, 60, "red") + rect(30, 30, 60, 60, "blue") + rect(40, 10, 10, 80, "lime")),
        "hidden_completely": svg(rect(10, 10, 5, 5, "red") + rect(0, 0, 60, 60, "blue")),
        "same_color_adjacent": svg(rect(0, 0, 30, 30, "red") + rect(30, 0, 30, 30, "red")),
        "gap_small": svg(rect(0, 0, 30, 30, "red") + rect(30.02, 0, 30, 30, "blue")),
        "gap_inside": svg(path("M0 0H30V30H0Z M30.04 0H60V30H30.04Z") + rect(0, 50, 5, 5, "blue")),
        "split": svg(rect(0, 0, 90, 30, "red") + rect(30, 0, 10, 30, "blue") + rect(60, 0, 10, 30, "lime")),
        "ring": svg(rect(0, 0, 90, 90, "red") + rect(20, 20, 40, 40, "blue") + rect(30, 30, 10, 10, "red")),
        "point_contact": svg(rect(0, 0, 30, 30, "red") + rect(30, 30, 30, 30, "red") + rect(60, 60, 30, 30, "blue")),
        "identical": svg(rect(0, 0, 30, 30, "red") + rect(0, 0, 30, 30, "blue")),
        "transparent_top": svg(rect(0, 0, 30, 30, "red") + '<rect width="30" height="30" fill="blue" opacity="0.5"/>'),
        "invalid_shapes": svg(path("M0 0L50 50L50 0L0 50Z") + rect(10, 10, 20, 30, "blue") + path("M50 0L80 90L0 35L100 35L20 90Z", 'fill="lime"')),
        "curves": svg("".join(f'<circle cx="{20 + 10 * i}" cy="{30 + 7 * i}" r="{25 - i}" fill="#{i}{i}f"/>' for i in range(7))),
        "tiny_coordinates": svg(rect(0, 0, 1e-5, 1e-5, "red") + rect(5e-6, 0, 1e-5, 1e-5, "blue"), 'viewBox="0 0 2e-5 1e-5"'),
        "huge_coordinates": svg(rect(1e9, 1e9, 1e6, 1e6, "red") + rect(1000500000, 1e9, 1e6, 1e6, "blue"), 'viewBox="1e9 1e9 2e6 1e6"'),
        "huge_no_viewbox": svg(path("M1e15 0h1e15v1e15z") + path("M0 0h1e10v1e10z", 'fill="blue"'), ""),
        "overflow": svg(path("M1e308 0h1e308v1e308z") + BOX), "infinite": svg(path("M1e999 0h5v5z") + BOX),
        "infinite_only": svg(path("M1e999 0h5v5z")), "nan": svg(path("m1e999 0l-1e999 5l5 5z") + BOX),
        "nan_curve": svg(path("m1e999 0c-1e999 5 5 5 9 9z", 'fill="red" fill-rule="evenodd"') + SQUARE),
        "nan_direct": svg(path("m1e999 0l-1e999 5l5 5z", 'fill="red" fill-rule="evenodd"') + SQUARE),
        "inf_direct": svg(path("M1e999 0h5v5z", 'fill="red" fill-rule="evenodd"') + SQUARE),
        "inf_stroke": svg('<path d="M1e999 0L5 5" fill="none" stroke="red"/>' + BOX), "inf_transform": svg('<g transform="scale(1e400)">' + BOX + "</g>" + BOX),
        "nan_rect": svg('<rect x="1e400" width="1e400" height="5"/>' + BOX), "denormal": svg(path("M0 0h1e-310v1e-310z") + BOX),
        "precision": svg(path("M0.1 0.1L0.30000000000000004 0.1L0.2 0.7000000000000001Z"), 'viewBox="0 0 1 1"'),
        "zero_width": svg(path("M5 0L5 10L5 20Z"), ""), "zero_height": svg(path("M0 5L10 5L20 5Z"), ""),
        "origin": svg(BOX, 'viewBox="0 0 100 50" data-lumina-origin="image-vectorizer"'),
        "origin_outside": svg(rect(-20, -10, 200, 30, "red"), 'viewBox="0 0 100 50" width="50" height="50" data-lumina-origin="image-vectorizer"'),
        "origin_no_viewbox": svg(BOX, 'width="50" height="50" data-lumina-origin="image-vectorizer"'),
    }
    return {f"layer/{name}": text for name, text in out.items()}


def damaged() -> dict[str, bytes]:
    good = svg(SQUARE + BOX)
    out: dict[str, str | bytes] = {
        "empty": "", "spaces": " \n\t ", "not_xml": "hello", "html": "<html><body><p>x</body></html>", "only_root": svg(""),
        "truncated": good[:-9], "truncated_tag": good[:60], "truncated_attribute": good[: good.index("H9V9")],
        "two_roots": good + good, "text_after": good + "x", "space_before_declaration": " <?xml version='1.0'?>" + good,
        "bad_entity": svg(SQUARE + "&nothing;"), "entity": "<!DOCTYPE svg [<!ENTITY c '#00ff00'><!ENTITY r '<rect width=\"30\" height=\"30\" fill=\"red\"/>'>]>"
        + svg('<rect x="50" width="20" height="20" fill="&c;"/>&r;'),
        "character_entities": svg('<rect x="&#53;0" width="20" height="&#x32;0" fill="red&#10;"/>'),
        "undeclared_prefix": svg('<x:rect width="5" height="5"/>'), "duplicate_attribute": svg('<rect width="5" width="6"/>'),
        "nul": good.replace("H9", "H9\0"), "bad_utf8": good.encode().replace(b"H9", b"H9\xff"),
        "bom": b"\xef\xbb\xbf" + good.encode(), "utf16": good.encode("utf-16"), "utf16_declared_utf8": ("<?xml version='1.0' encoding='utf-8'?>" + good).encode("utf-16"),
        "latin1": "<?xml version='1.0' encoding='iso-8859-1'?>".encode() + svg("<desc>\xe9</desc>" + SQUARE).encode("latin-1"),
        "cp1252": "<?xml version='1.0' encoding='windows-1252'?>".encode() + svg("<desc>€</desc>" + SQUARE).encode("cp1252"),
        "unknown_encoding": "<?xml version='1.0' encoding='bogus'?>" + good, "multibyte_encoding": "<?xml version='1.0' encoding='shift_jis'?>" + good,
        "processing": "<?xml version='1.0'?><?xml-stylesheet href='a.css'?>" + svg("<?php x ?>" + SQUARE),
        "cdata": svg("<style><![CDATA[path{fill:#00f}]]></style><path d='M1 1H9V9H1Z'/>"), "uppercase": good.replace("svg", "SVG"),
        "rect_root": f'<rect {NS} width="5" height="5"/>', "g_root": f"<g {NS}>{SQUARE}</g>", "defs_root": f"<defs {NS}>{SQUARE}</defs>",
        "path_root_full": f'<path {NS} d="M1 1H9V9H1Z"/>', "style_root": f"<style {NS}>a{{}}</style>", "use_root": f'<use {NS} href="#a"/>',
        "clip_root": f'<clipPath {NS}>{SQUARE}</clipPath>', "title_root": f"<title {NS} id='a'>x</title>", "title_id": svg("<title id='a'>x</title>" + BOX),
        "strange_prefix": '<a:svg xmlns:a="http://www.w3.org/2000/svg" viewBox="0 0 20 20"><b:rect xmlns:b="http://www.w3.org/2000/svg" width="9" height="9"/></a:svg>',
        "mixed_namespaces": f'<svg {NS} viewBox="0 0 20 20"><rect xmlns="urn:x" width="9" height="9"/><rect xmlns="" x="10" width="9" height="9"/></svg>',
        "bad_polygon": svg('<polygon points="1,1 2"/><polyline points="a b c d"/>' + BOX), "bad_number": svg('<circle r="5" cx="--5"/>' + BOX),
        "bad_center": svg('<circle r="5" center="x"/>' + BOX), "center": svg('<circle r="5" center="20,30"/>'), "bad_apply": svg('<circle r="5" apply="0"/>' + BOX),
        "attribute_names": svg('<g tag="use" transform="translate(1)" attributes="x"><rect width="9" height="9" values="1"/></g>'),
        "image_attribute": svg('<image image="x" width="5" height="5"/>' + BOX), "inherited_d": svg('<g d="M1 1H9V9H1Z"><rect x="50" width="9" height="9"/><path/></g>'),
        "long_arc": svg(path("M-1 0A1e100 1e100 0 1 1 1 0L5 5Z") + BOX), "long_arc_direct": svg(path("M-1 0A1e100 1e100 0 1 1 1 0L5 5Z", 'fill="red" fill-rule="evenodd"') + SQUARE),
        "conditioned_arc": svg(path("M10 10A1e13 1e13 0 0 1 12 10L12 12L10 12Z") + BOX), "open_angle": "<" * 50 + good, "many_gaps": "<" + "qq3d-gap-filler fill " * 20 + good,
    }
    return {f"damaged/{name}": text if isinstance(text, bytes) else text.encode() for name, text in out.items()}


def deep() -> dict[str, str]:
    """Around the recursion limit of Python for a direct call from a script. See legacy_parse.ts."""
    shape = path("M1 1H9V9H1Z")

    def nested(open_tag, close_tag, n, inside=shape):
        return open_tag * n + inside + close_tag * n

    families = {
        "group": (lambda n: svg(nested("<g>", "</g>", n)), (992, 993, 994, 995)),
        "group_no_leaf": (lambda n: svg(shape + nested("<g>", "</g>", n, "")), (993, 994, 995, 996)),
        "group_zero_size": (lambda n: svg(nested("<g>", "</g>", n), 'viewBox="0 0 9 9" width="0"'), (994, 995)),
        "clip_zero_size": (lambda n: svg('<clipPath id="c">' + nested("<g>", "</g>", n) + "</clipPath>", 'viewBox="0 0 9 9" width="0"'), (994, 995)),
        "percent": (lambda n: svg('<use href="#q" x="10%"/>' + nested("<g>", "</g>", n)), (991, 992, 994, 995)),
        "percent_inside": (lambda n: svg(nested("<g>", "</g>", n, '<use href="#q" x="10%"/>' + shape)), (991, 992, 993, 994, 995)),
        "filter": (lambda n: svg('<path fill="none" d="M0 0"/>' + nested("<g>", "</g>", n)), (991, 992, 995)),
        "clip": (lambda n: svg('<clipPath id="c">' + nested("<g>", "</g>", n) + "</clipPath>" + path("M1 1H9V9H1Z", 'clip-path="url(#c)"')), (989, 990, 991, 992)),
        "clip_ids": (lambda n: svg('<clipPath id="c">' + "".join(f'<g id="i{k}">' for k in range(n)) + shape + "</g>" * n + "</clipPath>"
                                   + path("M1 1H9V9H1Z", 'clip-path="url(#c)"')), (989, 990, 992)),
        "clip_dependency": (lambda n: svg("<defs>" + "".join(f'<g id="i{k}">' for k in range(n)) + shape + "</g>" * n + '</defs><clipPath id="c"><use href="#i1"/></clipPath>'
                                          + path("M1 1H9V9H1Z", 'clip-path="url(#c)"')), (989, 990, 992, 994)),
        "clip_bbox": (lambda n: svg('<clipPath id="c" clipPathUnits="objectBoundingBox"><rect width="1" height="1"/></clipPath><g clip-path="url(#c)">'
                                    + nested("<g>", "</g>", n) + "</g>"), (991, 992, 994)),
        "gradients": (lambda n: svg("<defs>" + "".join(f'<linearGradient id="g{k}" href="#g{k + 1}"/>' for k in range(n)) + f'<linearGradient id="g{n}">'
                                    '<stop offset="0" stop-color="red"/><stop offset="1" stop-color="#00f"/></linearGradient></defs>'
                                    '<rect width="5" height="5" fill="url(#g0)"/>'), (990, 991, 992, 993, 996)),
        "dependencies": (lambda n: svg("<defs>" + "".join(f'<linearGradient id="g{k}" href="#g{k + 1}"/>' for k in reversed(range(n)))
                                       + '</defs><clipPath id="c"><rect width="5" height="5" href="#g0"/></clipPath><rect width="9" height="5" clip-path="url(#c)"/>'), (992, 993, 994)),
        "svg_viewbox": (lambda n: svg(nested('<svg viewBox="0 0 100 100">', "</svg>", n)), (990, 991, 992, 993, 994)),
        "svg_visible": (lambda n: svg(nested('<svg overflow="visible" viewBox="0 0 100 100">', "</svg>", n)), (991, 992, 993, 994)),
        "svg_percent": (lambda n: svg(nested('<svg width="100%">', "</svg>", n)), (990, 991, 992, 994)),
        "symbol": (lambda n: svg(nested('<symbol viewBox="0 0 1 1">', "</symbol>", n)), (992, 993, 994)),
        "very_deep": (lambda n: svg(nested("<g>", "</g>", n)), (5000, 100000)),
        "very_deep_clip": (lambda n: svg('<clipPath id="c">' + nested("<g>", "</g>", n) + "</clipPath>" + shape), (5000,)),
        "very_deep_direct": (lambda n: svg(nested('<path d="M1 1H9V9H1Z" fill="red" fill-rule="evenodd">', "</path>", n, "")), (900, 5000)),
    }
    return {f"deep/{name}/{n}": make(n) for name, (make, sizes) in families.items() for n in sizes}


def large() -> dict[str, str]:
    """Many shapes, many parts and one long path."""
    out: dict[str, str] = {}
    for count in (100, 1000, 5000):
        side = math.ceil(math.sqrt(count))
        body = "".join(path(f"M{(i % side) * 8} {(i // side) * 8}h10l-2 10l-8 -1z", f'fill="#{i % 7:x}{i % 5:x}{i % 3:x}" fill-rule="evenodd"') for i in range(count))
        out[f"shapes{count}"] = svg(body, f'viewBox="0 0 {side * 8 + 10} {side * 8 + 10}"')
    for count in (2047, 2048, 2049):
        d = "".join(f"M{(i % 46) * 3} {(i // 46) * 3}h1v1h-1z" for i in range(count))
        out[f"parts{count}"] = svg(path(d, 'fill="red" fill-rule="evenodd"') + '<rect x="40" y="40" width="30" height="30" fill="blue"/>', 'viewBox="0 0 140 140"')
    out["parts2048_close"] = svg(path("".join(f"M{(i % 46) * 3} {(i // 46) * 3}h2.97v2.97h-2.97z" for i in range(2048)), 'fill="red"'), 'viewBox="0 0 140 140"')
    return {f"large/{name}": text for name, text in out.items()}


def long_path(points: int) -> str:
    """One star-like ring with many points."""
    d = "M" + "L".join(f"{500 + (400 + 60 * math.cos(37 * t)) * math.cos(t):.6f} {500 + (400 + 60 * math.cos(37 * t)) * math.sin(t):.6f}"
                       for t in (2 * math.pi * i / points for i in range(points))) + "Z"
    return svg(path(d, 'fill="teal" fill-rule="evenodd"'), 'viewBox="0 0 1000 1000"')


# ---------------------------------------------------------------- random documents
COLORS = ["red", "#00f", "#0a0", "rgb(9,90,200)", "purple", "#123456", "none", "rgba(1,2,3,0.5)", "url(#g0)", "url(#g1)", "black"]


def random_document(rng: random.Random) -> bytes:
    def number(low=0.0, high=90.0):
        return f"{rng.uniform(low, high):.{rng.choice((0, 0, 1, 3))}f}"

    def transform():
        kind = rng.randrange(8)
        if kind == 0:
            return f"translate({number(-20, 20)} {number(-20, 20)})"
        if kind == 1:
            return f"scale({number(0.2, 2)})"
        if kind == 2:
            return f"scale({rng.choice(['-1', '0.5', '2'])},{rng.choice(['1', '1.5', '-1'])})"
        if kind == 3:
            return f"rotate({number(0, 360)} {number()} {number()})"
        if kind == 4:
            return f"matrix(1 {number(-0.5, 0.5)} {number(-0.5, 0.5)} 1 {number(-9, 9)} 2)"
        if kind == 5:
            return f"skewX({number(-30, 30)}) translate({number(-9, 9)})"
        if kind == 6:
            return f"rotate({number(0, 90)}) scale(0.8)"
        return rng.choice(["scale(0 1)", "rotate(10deg)", "", "foo(3)", "translate(5,5) scale(1)"]) if rng.random() < 0.3 else "translate(3 4)"

    def attributes(clip=True):
        out = [f'fill="{rng.choice(COLORS)}"'] if rng.random() < 0.85 else []
        if rng.random() < 0.3:
            out.append(f'stroke="{rng.choice(COLORS[:6])}" stroke-width="{rng.choice(["1", "2.5", "0", "4", "5%"])}"')
        if rng.random() < 0.25:
            out.append(f'transform="{transform()}"')
        if rng.random() < 0.3:
            out.append(f'fill-rule="{rng.choice(["evenodd", "nonzero"])}"')
        if clip and rng.random() < 0.2:
            out.append(f'clip-path="url(#c{rng.randrange(4)})"')
        if rng.random() < 0.08:
            out.append(rng.choice(['opacity="0.5"', 'opacity="0"', 'display="none"', 'visibility="hidden"', 'style="fill:teal"', 'style="opacity:0.3;fill:#333"',
                                   'class="k"', 'vector-effect="non-scaling-stroke"', 'fill-opacity="0"', 'overflow="visible"']))
        return " ".join(out)

    def ring():
        kind = rng.randrange(6)
        x, y = number(), number()
        if kind == 0:
            w, h = number(1, 40), number(1, 40)
            return rng.choice([f"M{x} {y}h{w}v{h}h-{w}z", f"M{x} {y}v{h}h{w}v-{h}z"])
        if kind == 1:
            return f"M{x} {y}" + "".join(f"L{number()} {number()}" for _ in range(rng.randint(2, 7))) + rng.choice(["Z", "", "z"])
        if kind == 2:
            return f"M{x} {y}C{number()} {number()} {number()} {number()} {number()} {number()}S{number()} {number()} {number()} {number()}Z"
        if kind == 3:
            return f"M{x} {y}Q{number()} {number()} {number()} {number()}T{number()} {number()}Z"
        if kind == 4:
            r = number(2, 30)
            return f"M{x} {y}a{r} {number(2, 30)} {number(0, 90)} {rng.randrange(2)} {rng.randrange(2)} {number(-20, 20)} {number(1, 20)}L{number()} {number()}Z"
        return f"M{x} {y}" + rng.choice(["L5 5", "", "Z", "L 5", "H1e6V5Z", "A0 5 0 0 1 9 9Z", "l1e-9 0l0 1e-9z"])

    def shape(clip=True):
        kind = rng.randrange(9)
        if kind < 4:
            return f'<path d="{"".join(ring() for _ in range(rng.choice((1, 1, 1, 2, 2, 3, 5))))}" {attributes(clip)}/>'
        if kind == 4:
            return f'<rect x="{number()}" y="{number()}" width="{number(1, 60)}" height="{number(1, 60)}" {rng.choice(["", "", "rx=" + chr(34) + "3" + chr(34)])} {attributes(clip)}/>'
        if kind == 5:
            return f'<circle cx="{number()}" cy="{number()}" r="{number(1, 30)}" {attributes(clip)}/>'
        if kind == 6:
            return f'<ellipse cx="{number()}" cy="{number()}" rx="{number(1, 30)}" ry="{number(1, 20)}" {attributes(clip)}/>'
        if kind == 7:
            tag = rng.choice(["polygon", "polyline"])
            return f'<{tag} points="{" ".join(f"{number()},{number()}" for _ in range(rng.randint(2, 8)))}" {attributes(clip)}/>'
        return f'<line x1="{number()}" y1="{number()}" x2="{number()}" y2="{number()}" {attributes(clip)}/>'

    def size():
        return rng.choice([number(10, 90), f"{rng.randint(10, 100)}%"])

    def element(depth):
        kind = rng.random()
        if depth < 3 and kind < 0.15:
            return f"<g {attributes()}>" + "".join(element(depth + 1) for _ in range(rng.randint(1, 3))) + "</g>"
        if depth < 3 and kind < 0.24:
            box = rng.choice(["", f'viewBox="0 0 {number(20, 100)} {number(20, 100)}"', f'viewBox="{number(-9, 9)} 0 50 50"'])
            aspect = rng.choice(["", 'preserveAspectRatio="none"', 'preserveAspectRatio="xMinYMax slice"', 'overflow="visible"'])
            return (f'<svg x="{number(0, 40)}" y="{number(0, 40)}" width="{size()}" height="{size()}" {box} {aspect}>'
                    + "".join(element(depth + 1) for _ in range(rng.randint(1, 3))) + "</svg>")
        if kind < 0.36:
            return (f'<use href="#{rng.choice(["s0", "s1", "r0", "r1", "none"])}" ' + rng.choice(["", f'x="{size()}" y="{number()}"'])
                    + rng.choice(["", f' width="{size()}" height="{size()}"']) + f" {attributes()}/>")
        return shape()

    def definitions():
        out = []
        for index in range(2):
            units = rng.choice(["", 'gradientUnits="userSpaceOnUse" x1="5" y1="5" x2="60" y2="70" cx="40" cy="40" r="30"'])
            stops = "".join(f'<stop offset="{rng.choice([0, 0.2, 0.5, "70%", 1])}" stop-color="{rng.choice(COLORS[:6])}"/>' for _ in range(rng.randint(0, 3)))
            href = rng.choice(["", "", 'href="#g0"', 'href="#g1"'])
            tag = rng.choice(["linearGradient", "radialGradient"])
            out.append(f'<{tag} id="g{index}" {units} {href} {rng.choice(["", "", "gradientTransform=" + chr(34) + transform() + chr(34)])}>{stops}</{tag}>')
        for index in range(3):
            if rng.random() < 0.5:
                units = 'clipPathUnits="objectBoundingBox"'
                body = f'<rect x="{number(0, 0.5)}" width="0.{rng.randint(2, 9)}" height="0.{rng.randint(2, 9)}"/><circle cx=".7" cy=".7" r=".25"/>'
            else:
                units = rng.choice(["", 'transform="translate(5 5)"', 'clip-rule="evenodd"'])
                body = "".join(shape(False) for _ in range(rng.randint(0, 2))) + rng.choice(["", '<use href="#r0"/>', '<rect width="40%" height="60%"/>'])
            out.append(f'<clipPath id="c{index}" {units}>{body}</clipPath>')
        out.append(f'<rect id="r0" x="{number(0, 30)}" width="{number(5, 50)}" height="{number(5, 50)}"/><g id="r1">{shape(False)}{shape(False)}</g>')
        for index in range(2):
            out.append(f'<symbol id="s{index}" {rng.choice(["", "viewBox=" + chr(34) + "0 0 60 40" + chr(34)])} {rng.choice(["", "", "overflow=" + chr(34) + "visible" + chr(34)])}>'
                       f"{shape(False)}{shape(False)}</symbol>")
        return "<defs>" + "".join(out) + "</defs>"

    root = rng.choice(['viewBox="0 0 100 100"'] * 4 + ['viewBox="-10 -10 120 80" width="60mm" height="60mm"', 'width="100" height="100"', "",
                                                       'viewBox="0 0 100 100" overflow="hidden"', 'viewBox="0 0 50 100" width="200" height="90" preserveAspectRatio="xMinYMin slice"',
                                                       'viewBox="0 0 100 100" transform="rotate(15)"'])
    simple = rng.random() < 0.2
    if simple:  # for the direct parser
        body = "".join(f'<path d="{"".join(ring() for _ in range(rng.choice((1, 1, 2, 3))))}" fill="{rng.choice(COLORS[:8])}" fill-rule="evenodd"/>' + rng.choice(["", "", gap()])
                       for _ in range(rng.randint(1, 8)))
        root = 'viewBox="0 0 100 100"'
    else:
        body = (definitions() if rng.random() < 0.75 else "") + rng.choice(["", "", "<style>.k{fill:orange}circle{stroke:red}</style>"])
        body += "".join(element(0) for _ in range(rng.randint(1, 7)))
    data = svg(body, root).encode()
    if rng.random() < 0.12:  # damaged
        at = rng.randrange(len(data))
        change = rng.randrange(4)
        if change == 0:
            data = data[:at]
        elif change == 1:
            data = data[:at] + data[at + rng.randint(1, 9):]
        elif change == 2:
            data = data[:at] + rng.choice([b"<", b">", b"&", b'"', b"\xff", b"\0", b"e", b"-", b"nan", b"%"]) + data[at:]
        else:
            data = data.replace(b'"0 0 ', rng.choice([b'"0 0 -', b'"nan 0 ', b'"x 0 ', b'"1e400 0 ']), 1)
    return data


def files(fixtures: Path, upstream: Path) -> dict[str, bytes]:
    out = {"vectorizer/default-output": (fixtures / "legacysvg" / "inputs" / "default-output.svg").read_bytes()}
    for item in sorted((fixtures / "common" / "svg").glob("*.svg")):
        out[f"common/{item.stem}"] = item.read_bytes()
    return out


def fallback_samples() -> dict[str, str]:
    """upstream/tests/test_native_svg_fallback_properties.py, lines 19-45, without the text element."""
    unsupported = [
        "<path d='M1 1H5' paint-order='stroke fill'/>", "<mask id='m'><rect width='5' height='5'/></mask>",
        "<pattern id='p' width='1' height='1'/><rect width='5' height='5' fill='url(#p)'/>",
        "<linearGradient id='g'><stop offset='0' stop-color='red'/></linearGradient><rect width='5' height='5' fill='url(#g)'/>",
        "<image href='data:image/png;base64,AA=='/>", "<rect width='5' height='5' filter='url(#f)'/>", "<script>1</script>",
        "<animate attributeName='x' from='0' to='1'/>", "<use href='external.svg#shape'/>", "<foreignObject width='1' height='1'/>",
    ]
    supported = [
        "<rect x='1' y='1' width='4' height='4' opacity='0.5'/>", "<g opacity='0.5'><rect x='1' y='1' width='4' height='4'/></g>",
        "<path d='M1 1H5' marker-start='url(#missing)'/>", "<rect width='5' height='5' made-up-paint='1'/>",
        "<style>rect { made-up-paint: 1; }</style>", "<circle cx='5' cy='5' r='4'/>", "<ellipse cx='5' cy='5' rx='4' ry='2'/>",
        "<rect x='1' y='1' width='8' height='8' rx='2'/>",
    ]
    return {
        f"fallback/{kind}{index}": f"<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 10 10'>{part}"
                                   "<rect x='0' y='0' width='10' height='10' fill='#123456'/></svg>"
        for kind, parts in (("unsupported", unsupported), ("supported", supported)) for index, part in enumerate(parts)
    }


def documents(fixtures: Path, upstream: Path) -> dict[str, bytes]:
    out: dict[str, bytes] = files(fixtures, upstream)
    for group in (fallback_samples, direct, gap_filler, paint, rules, strokes, gradient_documents, clips, viewports, layers, damaged, deep, large):
        for name, text in group().items():
            out[name] = text if isinstance(text, bytes) else text.encode()
    return out


def upstream_inputs(fixtures: Path) -> list[dict]:
    records = json.loads(gzip.decompress((fixtures / "legacysvg" / "inputs" / "upstream_tests.json.gz").read_bytes()))
    return [{**record, "svg": base64.b64decode(record["svg"])} for record in records]


def random_documents(count: int = 360, seed: int = 20261202) -> list[bytes]:
    rng = random.Random(seed)
    return [random_document(rng) for _ in range(count)]


def has_text(data: bytes) -> bool:
    plain = data.replace(b"\0", b"").lower()
    return any(tag in plain for tag in (b"<text", b"<tspan", b":text", b":tspan"))
