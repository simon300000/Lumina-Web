# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for core/pipeline/svg_opacity.py (svg_uses_partial_opacity, is_five_color_extended_mode,
should_use_opacity_safe_svg_raster_fallback): the SVG check that sends 5-Color Extended vector SVGs with partial
opacity to the raster path in S01 and P01.

    ORACLE_DATA=svg-opacity tools/oracle/run.sh python tools/oracle/gen_svg_opacity.py

Writes tests/fixtures/svg_opacity/{svg/*.svg,cases.json,manifest.json}. Generated once. The SVG files are the
synthetic documents of SVGS below, written as UTF-8; "missing.svg" is not written (a missing file).

Recorded: svg_uses_partial_opacity of every file (or the error as [type, message]); is_five_color_extended_mode of
MODES; should_use_opacity_safe_svg_raster_fallback of FALLBACK (paths relative to the svg folder; a None path stays
None).
"""
from __future__ import annotations

import os

from oracle_common import DATA, FIXTURES, save_json, write_manifest

from core.pipeline.svg_opacity import (  # noqa: E402
    is_five_color_extended_mode,
    should_use_opacity_safe_svg_raster_fallback,
    svg_uses_partial_opacity,
)

OUT = FIXTURES / "svg_opacity"
NS = 'xmlns="http://www.w3.org/2000/svg"'
RECT = '<rect x="0" y="0" width="10" height="10"'


def doc(body: str, extra: str = "") -> str:
    return f'<svg {NS}{extra} width="20" height="20">{body}</svg>\n'


SVGS = {
    "plain": doc(f'{RECT} fill="#ff0000"/>'),
    "opacity_attr": doc(f'{RECT} fill="#ff0000" opacity="0.5"/>'),
    "opacity_one": doc(f'{RECT} fill="#ff0000" opacity="1"/>'),
    "opacity_negative": doc(f'{RECT} opacity="-0.5"/>'),
    "opacity_nan": doc(f'{RECT} opacity="nan"/>'),
    "opacity_exponent": doc(f'{RECT} opacity="1e-1"/>'),
    "opacity_spaces": doc(f'{RECT} opacity="  0.5  "/>'),
    "opacity_hex_text": doc(f'{RECT} opacity="0x1"/>'),
    "opacity_underscore": doc(f'{RECT} opacity="0.0_5"/>'),
    "opacity_important": doc(f'{RECT} opacity="0.5 !important"/>'),
    "fill_opacity_percent": doc(f'{RECT} fill-opacity="50%"/>'),
    "fill_opacity_percent_space": doc(f'{RECT} fill-opacity="50 %"/>'),
    "fill_opacity_100_percent": doc(f'{RECT} fill-opacity="100%"/>'),
    "stroke_opacity_zero": doc(f'{RECT} stroke="#000" stroke-opacity="0"/>'),
    "style_attr": doc(f'{RECT} style="fill:red;opacity:0.3 !important"/>'),
    "style_upper": doc(f'{RECT} style="FILL-OPACITY : 0.5"/>'),
    "style_opaque": doc(f'{RECT} style="fill:#00ff00;opacity:1;stroke-opacity:100%"/>'),
    "hex4_partial": doc(f'{RECT} fill="#f00a"/>'),
    "hex4_opaque": doc(f'{RECT} fill="#F00F"/>'),
    "hex4_bad": doc(f'{RECT} fill="#f00g"/>'),
    "hex8_partial": doc(f'{RECT} fill="#ff000080"/>'),
    "hex8_opaque": doc(f'{RECT} fill="#ff0000ff"/>'),
    "hex8_plus": doc(f'{RECT} fill="#abcdef+f"/>'),
    "hex8_space": doc(f'{RECT} fill="#abcdef f"/>'),
    "hex8_bad": doc(f'{RECT} fill="#ff0000zz"/>'),
    "hex6": doc(f'{RECT} fill="#ff0000"/>'),
    "rgba_comma": doc(f'{RECT} fill="rgba(255, 0, 0, 0.5)"/>'),
    "rgba_opaque": doc(f'{RECT} fill="rgba(255,0,0,1)"/>'),
    "rgb_slash": doc(f'{RECT} fill="rgb(255 0 0 / 50%)"/>'),
    "hsla_slash": doc(f'{RECT} stroke="HSLA(0 100% 50% / 0.2)"/>'),
    "rgba_no_alpha": doc(f'{RECT} fill="rgba(255 0 0)"/>'),
    "rgba_word_boundary": doc(f'{RECT} fill="xrgba(1,2,3,0.5)"/>'),
    "rgba_in_style": doc(f'{RECT} style="stroke: rgba(0,0,0,.25)"/>'),
    "namespaced_attr": doc(f'{RECT} a:opacity="0.5"/>', ' xmlns:a="urn:example"'),
    "stylesheet_class": doc(f'<style>.a {{ fill-opacity: .4 }}</style>{RECT} class="b a"/>'),
    "stylesheet_unused": doc(f'<style>.zzz {{ opacity: .4 }}</style>{RECT} class="a"/>'),
    "stylesheet_child": doc(f'<style>g > rect {{ opacity: .5 }}</style><g>{RECT}/></g>'),
    "stylesheet_star": doc(f'<style>* {{ opacity: .5 }}</style>{RECT}/>'),
    "stylesheet_compound": doc(f'<style>RECT#r1.a.b {{ opacity: .5 }}</style>{RECT} id="r1" class="a b"/>'),
    "stylesheet_compound_miss": doc(f'<style>rect#r1.a.c {{ opacity: .5 }}</style>{RECT} id="r1" class="a b"/>'),
    "stylesheet_two_ids": doc(f'<style>#r1#r1 {{ opacity: .5 }}</style>{RECT} id="r1"/>'),
    "stylesheet_list": doc(f'<style>.x, circle, .a {{ opacity: .5 }}</style>{RECT} class="a"/>'),
    "stylesheet_empty_selector": doc(f'<style> {{ opacity: .5 }}</style>{RECT}/>'),
    "stylesheet_cdata": doc(f'<style><![CDATA[rect {{ fill: #0f08 }}]]></style>{RECT}/>'),
    "stylesheet_opaque": doc(f'<style>rect {{ opacity: 1 }}</style>{RECT}/>'),
    "stylesheet_tag_on_svg": doc(f'<style>svg {{ opacity: 0.9 }}</style>{RECT}/>'),
    "malformed": f'<svg {NS}><rect opacity="0.5"></svg>\n',
    "empty": "",
    "not_svg": "hello\n",
}
MODES = ["5-Color Extended", "5-color extended", "4-Color (RYBW)", "6-Color", "Extended 5 Color", "", None]
FALLBACK = [
    ["opacity_attr.svg", "5-Color Extended", "vector"],
    ["plain.svg", "5-Color Extended", "vector"],
    ["opacity_attr.svg", "4-Color (RYBW)", "vector"],
    ["opacity_attr.svg", "5-Color Extended", "high-fidelity"],
    ["opacity_attr.svg", "5-Color Extended", None],
    ["missing.svg", "5-Color Extended", "vector"],
    [None, "5-Color Extended", "vector"],
    ["opacity_attr.png", "5-Color Extended", "vector"],
]


def main() -> None:
    folder = OUT / "svg"
    folder.mkdir(parents=True, exist_ok=False)
    for name, text in SVGS.items():
        (folder / f"{name}.svg").write_text(text, encoding="utf-8")
    files = []
    for name in [*SVGS, "missing"]:
        record = {"name": name}
        try:
            record["result"] = svg_uses_partial_opacity(str(folder / f"{name}.svg"))
        except Exception as exc:  # an error is also a result
            record["error"] = [type(exc).__name__, str(exc)]
        files.append(record)
    modes = [[mode, is_five_color_extended_mode(mode)] for mode in MODES]
    fallback = []
    for image, color_mode, modeling_mode in FALLBACK:
        path = None if image is None else str(folder / image)
        result = should_use_opacity_safe_svg_raster_fallback(
            image_path=path, color_mode=color_mode, modeling_mode=modeling_mode)
        fallback.append([image, color_mode, modeling_mode, result])
    save_json(OUT / "cases.json", {"files": files, "modes": modes, "fallback": fallback})
    text = (OUT / "cases.json").read_text()
    for marker in ("/Users/", "/private/", "/var/folders/", str(DATA), os.uname().nodename):
        assert marker not in text, f"local path or host name in the reference: {marker}"
    for record in files:
        print(record, flush=True)
    write_manifest(OUT, source="synthetic SVG files written by tools/oracle/gen_svg_opacity.py",
                   license="AGPL-3.0-only")


if __name__ == "__main__":
    main()
