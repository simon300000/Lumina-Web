# SPDX-License-Identifier: AGPL-3.0-only
"""References for the SVG checks of core/native_svg_adapter.py and for near-transparent paint.

    tools/oracle/run.sh python tools/oracle/gen_svg_selection.py

Run it on macOS arm64. Uses the real svg-core. Writes tests/fixtures/svg_selection.json.gz.
"""
import base64
import gzip
import json

import numpy as np
from oracle_common import DATA, FIXTURES, deterministic

from core import native_svg_adapter as adapter

deterministic()
SVG = 'xmlns="http://www.w3.org/2000/svg"'
SODIPODI = 'xmlns:sodipodi="http://sodipodi.sourceforge.net/DTD/sodipodi-0.dtd"'
INKSCAPE = 'xmlns:inkscape="http://www.inkscape.org/namespaces/inkscape"'
RECT = '<rect width="10" height="10" fill="red"/>'
VIEW = 'width="20" height="20" viewBox="0 0 20 20"'
GRADIENT = '<defs><linearGradient id="g"><stop offset="0" stop-color="red"/><stop offset="1" stop-color="blue"/></linearGradient></defs>'
FILLED = '<rect width="10" height="10" fill="url(#g)"/>'


def svg(body, attributes=""):
    return f"<svg {SVG} {VIEW} {attributes}>{body}</svg>"


NAMEDVIEW = '<sodipodi:namedview id="n"/>'
DOCUMENTS = {
    # From tests/test_vector_native_svg_selection_unit.py and
    # tests/test_material_process_lifetime_and_svg_native_unit.py
    "filter_attribute": svg('<rect width="10" height="10" fill="red" opacity="0.5" filter="blur(2px)"/>'),
    "filter_style": svg('<rect width="10" height="10" style="fill:red;opacity:0.5;filter:blur(2px)"/>'),
    "blend_style": svg('<rect width="10" height="10" fill="red" opacity="0.5" style="mix-blend-mode:multiply"/>'),
    "isolation": svg('<g isolation="isolate"><rect width="10" height="10" fill="red" opacity="0.5"/></g>'),
    "stop_opacity": svg('<rect width="10" height="10" fill="red" opacity="0.5" stop-opacity="0.5"/>'),
    "solid_alpha": svg('<rect width="10" height="10" fill="red" opacity="0.5"/>'),
    "namedview": svg(NAMEDVIEW + '<defs><inkscape:path-effect effect="bspline"/></defs>'
                     '<g inkscape:groupmode="layer" inkscape:label="Layer 1">' + RECT + "</g>", f"{SODIPODI} {INKSCAPE}"),
    "illustrator": svg('<i:pgf id="p">eJxL</i:pgf>' + RECT, 'xmlns:i="http://ns.adobe.com/AdobeIllustrator/10.0/"'),
    "unknown_namespace": svg('<custom:widget width="1"/>' + RECT, 'xmlns:custom="urn:unknown-render"'),
    "unknown_and_namedview": svg('<custom:widget width="1"/>' + NAMEDVIEW + RECT, f'xmlns:custom="urn:unknown-render" {SODIPODI}'),
    "foreign_object": svg(NAMEDVIEW + '<foreignObject width="10" height="10"/>' + RECT, SODIPODI),
    "doctype_after_comment": "<!-- " + "x" * 5000 + ' -->\n<!DOCTYPE svg [<!ENTITY fillc "#ff0000">]>\n'
                             + svg(NAMEDVIEW + '<rect width="20" height="20" fill="&fillc;"/>', SODIPODI),
    "doctype_public": '<?xml version="1.0"?><!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" '
                      '"http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">' + svg(NAMEDVIEW + RECT, SODIPODI),
    # More
    "doctype_in_text": svg(NAMEDVIEW + "<title>&lt;!DOCTYPE svg></title><!-- <!DOCTYPE x> -->" + RECT, SODIPODI),
    "comments_before": "<!-- <!DOCTYPE x> --><?pi <!DOCTYPE y> ?>\n" + svg(NAMEDVIEW + RECT, SODIPODI),
    "gradient": svg(GRADIENT + FILLED),
    "gradient_namedview": svg(NAMEDVIEW + GRADIENT + FILLED, SODIPODI),
    "gradient_unused": svg(GRADIENT + RECT),
    "pattern": svg('<pattern id="g" width="2" height="2"><path d="M0 0H1V1Z"/></pattern>' + FILLED),
    "mask": svg('<mask id="g"><rect width="5" height="5" fill="white"/></mask><rect width="9" height="9" mask="url(#g)"/>'),
    "clip_path": svg('<clipPath id="g"><rect width="5" height="5"/></clipPath><rect width="9" height="9" clip-path="url(#g)"/>'),
    "prefixed_gradient": f'<s:svg xmlns:s="http://www.w3.org/2000/svg" {VIEW}><s:linearGradient id="g"/>'
                         '<s:rect width="9" height="9" fill="url(#g)"/></s:svg>',
    "text_with_hint": svg("<title>url (x) filter: y</title>" + RECT),
    "text_element": svg('<text filter="none" y="9">x</text>'),
    "data_filter": svg('<rect data-filter="1" width="9" height="9"/>'),
    "truncated": svg(GRADIENT + FILLED)[:-20],
    "empty": "",
    "serializer": svg(
        NAMEDVIEW + "tail &amp; &lt; &gt;" + '<g xlink:href="#a" xml:space="preserve" s:width="3" q:a="1" sodipodi:b="2">'
        "<title>a&#13;b\n\t&amp;</title><rect width='9' height='9' id='a\"b' class=\"it's\" "
        "data-x='a\"b&apos;c&#10;&#9;&lt;&gt;'/></g><q:metadata/><cc:Work xmlns:cc='http://creativecommons.org/ns#'>"
        "<rect width='1' height='1'/></cc:Work>after<metadata> </metadata>",
        f'{SODIPODI} xmlns:xlink="http://www.w3.org/1999/xlink" xmlns:s="http://www.w3.org/2000/svg" xmlns:q="urn:q"'),
    # Near-transparent paint
    "ghost_corner": svg(
        '<rect x="10" y="10" width="25" height="25" fill="#dc143c"/>'
        '<rect x="12" y="12" width="10" height="10" fill="#0064f0" fill-opacity="0.15"/>'
        '<path d="M69 70 L70 69 L70 70 Z" fill="rgb(95%,92%,91%)" fill-opacity="0.007843"/>'
        '<g opacity="0.1"><path d="M65 70 L67 70 L67 68 Z" fill="#ffffff" fill-opacity="0.05"/></g>'
        '<path d="M60 70 L62 70 L62 68 Z" fill="rgba(255,0,0,0.08)" fill-opacity="0.08"/>').replace("0 0 20 20", "0 0 70 70"),
    "ghost_outside": svg('<rect x="110" y="210" width="25" height="25" fill="#dc143c"/>'
                         '<path d="M70 180 L72 180 L72 182 Z" fill="#ffffff" fill-opacity="0.005"/>')
                     .replace("0 0 20 20", "100 200 70 70"),
    "ghost_outside_right": svg('<rect x="1" y="2" width="5" height="5" fill="#dc143c"/><circle cx="3" cy="4" r="1.3" fill="lime" opacity=".5"/>'
                               '<circle cx="33.3" cy="41.7" r="3.1" fill="#fff" fill-opacity="0.005"/>'),
    "ghost_over_paint": svg('<rect x="1" y="2" width="9" height="9" fill="#dc143c"/><rect x="5" y="5" width="9" height="9" fill="blue" opacity=".006"/>'),
    "ghost_no_viewbox": f'<svg {SVG}><rect x="1" y="2" width="9" height="9" fill="#dc143c"/>'
                        '<rect x="-5" y="-6.3" width="2.7" height="2" fill="blue" opacity=".006"/></svg>',
    "ghost_only": svg('<path d="M69 70 L70 69 L70 70 Z" fill="red" fill-opacity="0.007843"/>'),
    "ghost_threshold": svg('<rect width="5" height="5" fill="red" fill-opacity="0.01"/><rect x="9" width="5" height="5" fill="red" fill-opacity="0.0099"/>'),
}
FILES = {name: text.encode() for name, text in DOCUMENTS.items()}
XML16 = '<?xml version="1.0" encoding="utf-16"?>'
for name in ("gradient", "solid_alpha", "stop_opacity", "namedview", "text_with_hint", "gradient_namedview"):
    FILES[f"{name}/utf16le"] = (XML16 + DOCUMENTS[name]).encode("utf-16")
    FILES[f"{name}/utf16be"] = b"\xfe\xff" + (XML16 + DOCUMENTS[name]).encode("utf-16-be")
    FILES[f"{name}/utf16_undeclared"] = DOCUMENTS[name].encode("utf-16")
FILES["doctype/utf16"] = DOCUMENTS["doctype_public"].replace('version="1.0"', 'version="1.0" encoding="utf-16"').encode("utf-16")
FILES["gradient/utf16_odd"] = FILES["gradient/utf16le"] + b"x"
FILES["namedview/bom"] = b"\xef\xbb\xbf" + FILES["namedview"]


def number(value):
    return float(value)


def rings(geometry):
    polygons = [geometry] if geometry.geom_type == "Polygon" else list(geometry.geoms)
    return [[np.asarray(r.coords)[:, :2].ravel().tolist() for r in (p.exterior, *p.interiors)] for p in polygons]


def analysis(path):
    try:
        result = adapter.analyze_native_svg(str(path), 40.0, 0.05, expand_stroke_to_fill=False)
    except ValueError as error:
        return {"error": type(error).__name__, "message": str(error), "reason_code": getattr(error, "reason_code", None)}
    if isinstance(result, adapter.NativeSvgFallback):
        return {"fallback": result.reason_code}
    domain = result.svg_coordinate_domain
    return {
        "scale_factor": number(result.scale_factor), "bbox": [number(v) for v in result.bbox],
        "viewport": None if domain.source_viewport_bounds is None else [number(v) for v in domain.source_viewport_bounds],
        "source_bbox": [number(v) for v in domain.source_bbox],
        "silhouette": rings(result.silhouette),
        "shapes": [[rings(s["poly"]), list(s["color"]), [number(v) for v in s["rgba_f64"]], s["native_draw_order"]] for s in result.shape_data],
        "clipped": [[rings(s["geometry"]), list(s["color"]), [number(v) for v in s["rgba_f64"]], s["draw_order"]] for s in result.clipped_shapes],
        "counts": [result.stage_timings[k] for k in ("native_raw_paint_count", "native_output_paint_count", "native_component_count")],
    }


out = {}
for name, data in FILES.items():
    path = DATA / "selection.svg"
    path.write_bytes(data)
    stripped = adapter._strip_non_rendering_authoring_elements(str(path))
    out[name] = {
        "svg": base64.b64encode(data).decode(),
        "stripped": None if stripped is None else stripped.decode(),
        "raster": adapter.svg_vector_requires_raster_compositing(str(path), "vector"),
        "analysis": analysis(path),
    }
text = json.dumps(out, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
(FIXTURES / "svg_selection.json.gz").write_bytes(gzip.compress(text.encode(), mtime=0))
for name, item in out.items():
    print(name, item["raster"], item["stripped"] is not None, item["analysis"].get("fallback") or item["analysis"].get("error") or "ok")
