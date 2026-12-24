// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/vector_engine.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

/** Colors, opacity, visibility and other style values of the legacy SVG parser. */

import { PyTypeError, ValueError } from "../../engine/errors.ts";
import { pyFloatFromString, pyLower, pyStrip } from "../../lib/py_builtins.ts";
import { Color, type SVGElement } from "../../lib/svgelements/index.ts";
import type { Element } from "../../lib/element_tree.ts";
import { isVectorHandledError } from "./legacy_normalize.ts";

export type Rgb = readonly [number, number, number];

const hex2 = (value: number): string => (value & 255).toString(16).padStart(2, "0");

/** `_rgb_to_hex`. */
export const rgbToHex = (rgb: Rgb | null): string | null =>
  rgb === null ? null : `#${hex2(rgb[0])}${hex2(rgb[1])}${hex2(rgb[2])}`;

/** The channels of a color that has a value. */
export const colorRgb = (color: Color): Rgb => [color.red!, color.green!, color.blue!];

/** `_color_object_to_hex`. */
export const colorToHex = (color: Color | null): string | null =>
  color === null || color.value === null ? null : rgbToHex(colorRgb(color));

/** `_tag_local_name`. */
export const localName = (element: Element): string => element.tag.slice(element.tag.lastIndexOf("}") + 1);

/** `_normalize_svg_css_token`. */
export function cssToken(raw: string | null): string {
  let value = pyLower(pyStrip(raw ?? ""));
  if (value.endsWith("!important")) value = pyStrip(value.slice(0, -"!important".length));
  return value;
}

/** The declarations of a style attribute: the lower-case name and the text of the value. */
function* declarations(style: string | null): Generator<[name: string, value: string]> {
  for (const declaration of (style ?? "").split(";")) {
    const colon = declaration.indexOf(":");
    if (colon >= 0) yield [pyLower(pyStrip(declaration.slice(0, colon))), declaration.slice(colon + 1)];
  }
}

/** `_style_property`. The last declaration wins. */
export function styleProperty(style: string | null, name: string): string | null {
  let resolved: string | null = null;
  for (const [property, value] of declarations(style)) if (property === name) resolved = cssToken(value);
  return resolved;
}

/** `_SVG_VISIBLE_OPACITY_THRESHOLD` */
export const VISIBLE_OPACITY_THRESHOLD = 0.01;

/** `_parse_svg_opacity_scalar`: null when it is absent or invalid. */
export function parseOpacity(raw: string | null): number | null {
  let value = pyStrip(raw ?? "");
  if (value === "") return null;
  if (pyLower(value).endsWith("!important")) value = pyStrip(value.slice(0, -"!important".length));
  let parsed: number;
  try {
    parsed = value.endsWith("%") ? pyFloatFromString(pyStrip(value.slice(0, -1))) / 100 : pyFloatFromString(value);
  } catch (error) {
    if (error instanceof PyTypeError || error instanceof ValueError) return null;
    throw error;
  }
  return Number.isFinite(parsed) ? Math.min(Math.max(parsed, 0), 1) : null;
}

const OPACITY_ATTRIBUTES = ["opacity", "fill-opacity", "stroke-opacity"];
const isHiddenValue = (value: string): boolean => value === "hidden" || value === "collapse";

/** `_direct_path_visibility_requires_full_svg_parse`. */
export function needsFullParse(element: Element): boolean {
  if (OPACITY_ATTRIBUTES.some((name) => element.get(name) !== null)) return true;
  if (cssToken(element.get("display")) === "none" || isHiddenValue(cssToken(element.get("visibility")))) return true;
  for (const [name, value] of declarations(element.get("style"))) {
    if (OPACITY_ATTRIBUTES.includes(name)) return true;
    if (name === "display" && cssToken(value) === "none") return true;
    if (name === "visibility" && isHiddenValue(cssToken(value))) return true;
  }
  return false;
}

/** A text value of an element. */
export const valueOf = (element: SVGElement, name: string): string | null =>
  (element.values.get(name) ?? null) as string | null;

/** `values["attributes"]`, or an empty map when it is not a dict. */
export function attributesOf(element: SVGElement): ReadonlyMap<string, string> {
  const attributes = element.values.get("attributes");
  return attributes instanceof Map ? attributes as ReadonlyMap<string, string> : new Map();
}

// Upstream also looks for Python attributes with these names, and for stroke_linecap, stroke_linejoin and
// fill_rule. No class of svgelements has them, so caps and joins are always round.
const bothValues = (element: SVGElement, name: string): (string | null)[] =>
  [valueOf(element, name), attributesOf(element).get(name) ?? null];

/** The values of a property in the attributes of an element, then in its styles. */
function* propertyValues(element: SVGElement, name: string): Generator<string | null> {
  yield* bothValues(element, name);
  for (const style of bothValues(element, "style")) {
    for (const [property, value] of declarations(style)) if (property === name) yield value;
  }
}

/** `_svg_element_attr_opacity`. */
function attributeOpacity(element: SVGElement, name: string): number | null {
  for (const raw of propertyValues(element, name)) {
    const opacity = parseOpacity(raw);
    if (opacity !== null) return opacity;
  }
  return null;
}

/** `_svg_element_opacity`. */
export const elementOpacity = (element: SVGElement): number => attributeOpacity(element, "opacity") ?? 1;

/** `_svg_color_opacity`: from 0 to 1. */
const colorOpacity = (color: Color): number | null => color.alpha === null ? null : color.alpha / 255;

/** `_svg_paint_literal_opacity`: the alpha of a fill or stroke as written, or null when it is not a color. */
function literalOpacity(raw: string): number | null {
  let text = raw;
  if (pyLower(text).endsWith("!important")) text = pyStrip(text.slice(0, -"!important".length));
  const lower = pyLower(text);
  if (text === "" || lower === "none" || lower.startsWith("url(")) return null;
  try {
    return colorOpacity(new Color(text));
  } catch (error) {
    if (isVectorHandledError(error)) return null;
    throw error;
  }
}

/** The opacity of a fill or stroke with its element: `_svg_element_opacity() * _svg_paint_opacity()`. */
export function paintOpacity(element: SVGElement, paint: Color, name: "fill" | "stroke"): number {
  const color = colorOpacity(paint);
  const attribute = attributeOpacity(element, `${name}-opacity`);
  let opacity = color ?? 1;
  if (attribute !== null) {
    // The color of svgelements already has this opacity in its alpha, so use the color as written.
    let literal: number | null = null;
    for (const raw of propertyValues(element, name)) {
      const text = pyStrip(raw ?? "");
      if (text === "") continue;
      literal = literalOpacity(text);
      break;
    }
    opacity = literal !== null ? literal * attribute : color !== null ? Math.min(color, attribute) : attribute;
  }
  return elementOpacity(element) * opacity;
}

/** `_svg_element_hidden_by_visibility`. */
export function isHidden(element: SVGElement): boolean {
  if (bothValues(element, "display").some((value) => cssToken(value) === "none")) return true;
  if (bothValues(element, "visibility").some((value) => isHiddenValue(cssToken(value)))) return true;
  return bothValues(element, "style").some((style) => {
    for (const [name, value] of declarations(style)) {
      if (name === "display" && cssToken(value) === "none") return true;
      if (name === "visibility" && isHiddenValue(cssToken(value))) return true;
    }
    return false;
  });
}

/** `_clip_bbox_shape_is_display_none`. */
export function isDisplayNone(element: SVGElement): boolean {
  return bothValues(element, "display").some((value) => cssToken(value) === "none") ||
    bothValues(element, "style").some((style) => styleProperty(style, "display") === "none");
}

/** `_direct_path_fill_rgb`. */
export function directFill(raw: string | null): Rgb | null {
  const value = pyStrip(raw ?? "");
  if (value === "" || pyLower(value) === "none") return null;
  try {
    const color = new Color(value);
    if ((colorOpacity(color) ?? 1) < VISIBLE_OPACITY_THRESHOLD) return null;
    return colorRgb(color);
  } catch (error) {
    if (isVectorHandledError(error)) return null;
    throw error;
  }
}
