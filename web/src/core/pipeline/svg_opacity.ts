// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/pipeline/svg_opacity.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// SVG opacity detection for vector/raster routing: S01 and P01 send a 5-Color Extended vector SVG with partial
// opacity to the raster path. The file is read from the user's files and parsed with the ElementTree port.
import { OSError, ParseError, PyTypeError, ValueError } from "../../engine/errors";
import { type Element, initElementTree, parse } from "../../lib/element_tree";
import { pyFloatFromString, pyInt, pyLower, pySplit, pyStr, pyStrip } from "../../lib/py_builtins";
import { readFileBytes } from "../../engine/storage";

const OPACITY_PROPERTIES = new Set(["opacity", "fill-opacity", "stroke-opacity"]);
const COLOR_PROPERTIES = new Set(["fill", "stroke"]);
const STYLE_DECL_RE = /([A-Za-z-]+)\s*:\s*([^;{}]+)/g;
const STYLE_RULE_RE = /([^{}]+)\{([^{}]*)\}/g;
// Python's \b before a word character: the previous character is not a Unicode word character.
const FUNCTION_ALPHA_RE = /(?<![\p{L}\p{N}_])(?:rgba|hsla)\s*\(([^)]*)\)/iu;

function localName(name: string): string {
  const at = name.lastIndexOf("}");
  return at >= 0 ? name.slice(at + 1) : name;
}

/** Runs `fn`; a Python ValueError gives null. */
function orNull<T>(fn: () => T): T | null {
  try {
    return fn();
  } catch (error) {
    if (error instanceof ValueError) return null;
    throw error;
  }
}

function parseAlphaValue(value: unknown): number | null {
  let text = pyLower(pyStrip(pyStr(value)));
  if (!text) return null;
  if (text.includes("!important")) text = pyStrip(text.replaceAll("!important", ""));
  if (text.endsWith("%")) {
    const percent = orNull(() => pyFloatFromString(pyStrip(text.slice(0, -1))));
    return percent === null ? null : percent / 100.0;
  }
  return orNull(() => pyFloatFromString(text));
}

function isPartialAlpha(value: unknown): boolean {
  const alpha = parseAlphaValue(value);
  return alpha !== null && alpha >= 0.0 && alpha < 1.0;
}

function colorHasPartialAlpha(value: unknown): boolean {
  const text = pyStrip(pyStr(value));
  if (!text) return false;
  const lowered = pyLower(text);
  if (lowered.startsWith("#")) {
    const hexDigits = [...lowered.slice(1)];
    if (hexDigits.length === 4) {
      const alpha = orNull(() => pyInt(hexDigits[3]!, 16));
      return alpha !== null && alpha < 15n;
    }
    if (hexDigits.length === 8) {
      const alpha = orNull(() => pyInt(hexDigits.slice(6, 8).join(""), 16));
      return alpha !== null && alpha < 255n;
    }
  }
  const match = FUNCTION_ALPHA_RE.exec(text);
  if (match === null) return false;
  const args = pyStrip(match[1]!);
  let alphaText: string;
  if (args.includes("/")) alphaText = pyStrip(args.slice(args.lastIndexOf("/") + 1));
  else if (args.includes(",")) alphaText = pyStrip(args.slice(args.lastIndexOf(",") + 1));
  else return false;
  return isPartialAlpha(alphaText);
}

function styleUsesPartialOpacity(style: unknown): boolean {
  const text = style ? pyStr(style) : "";
  for (const [, name, value] of text.matchAll(STYLE_DECL_RE)) {
    const key = pyLower(pyStrip(name!));
    if (OPACITY_PROPERTIES.has(key) && isPartialAlpha(value)) return true;
    if (COLOR_PROPERTIES.has(key) && colorHasPartialAlpha(value)) return true;
  }
  return false;
}

function classTokens(element: Element): Set<string> {
  return new Set(pySplit(element.attrib.get("class") ?? "").filter((token) => token));
}

function simpleSelectorMatches(element: Element, rawSelector: string): boolean {
  const selector = pyStrip(rawSelector);
  if (!selector || selector === "*") return Boolean(selector);
  if ([..." >+~:["].some((token) => selector.includes(token))) return false;

  let tagName = "";
  let elementId = "";
  const classNames: string[] = [];
  let cursor = 0;
  while (cursor < selector.length) {
    const marker = selector[cursor]!;
    if (marker === "." || marker === "#") {
      cursor += 1;
      const start = cursor;
      while (cursor < selector.length && selector[cursor] !== "." && selector[cursor] !== "#") cursor += 1;
      const token = selector.slice(start, cursor);
      if (!token) return false;
      if (marker === ".") {
        classNames.push(token);
      } else {
        if (elementId) return false;
        elementId = token;
      }
      continue;
    }
    if (tagName) return false;
    const start = cursor;
    while (cursor < selector.length && selector[cursor] !== "." && selector[cursor] !== "#") cursor += 1;
    tagName = selector.slice(start, cursor);
  }

  if (tagName && pyLower(localName(String(element.tag))) !== pyLower(tagName)) return false;
  if (elementId && element.attrib.get("id") !== elementId) return false;
  const elementClasses = classTokens(element);
  return classNames.every((name) => elementClasses.has(name));
}

function selectorMatchesAnyElement(root: Element, selector: string): boolean {
  for (const element of root.iter()) if (simpleSelectorMatches(element, selector)) return true;
  return false;
}

function elementUsesPartialOpacity(element: Element): boolean {
  for (const [rawName, value] of element.attrib) {
    const name = pyLower(localName(rawName));
    if (OPACITY_PROPERTIES.has(name) && isPartialAlpha(value)) return true;
    if (COLOR_PROPERTIES.has(name) && colorHasPartialAlpha(value)) return true;
    if (name === "style" && styleUsesPartialOpacity(value)) return true;
  }
  return false;
}

function stylesheetUsesPartialOpacity(root: Element): boolean {
  for (const element of root.iter()) {
    if (pyLower(localName(String(element.tag))) !== "style") continue;
    for (const [, selectorsText, declarations] of (element.text || "").matchAll(STYLE_RULE_RE)) {
      if (!styleUsesPartialOpacity(declarations)) continue;
      const selectors = selectorsText!.split(",").map((selector) => pyStrip(selector));
      if (selectors.some((selector) => selectorMatchesAnyElement(root, selector))) return true;
    }
  }
  return false;
}

/** `svg_uses_partial_opacity(svg_path)`: whether the SVG declares an opacity between 0 and 1 (element, style or stylesheet). */
export async function svgUsesPartialOpacity(svgPath: string): Promise<boolean> {
  let root: Element;
  try {
    const data = await readFileBytes(svgPath);
    await initElementTree();
    root = parse(data);
  } catch (error) {
    if (error instanceof ParseError || error instanceof OSError || error instanceof PyTypeError
      || error instanceof ValueError) return false;
    throw error;
  }
  if (stylesheetUsesPartialOpacity(root)) return true;
  for (const element of root.iter()) if (elementUsesPartialOpacity(element)) return true;
  return false;
}

/** `is_five_color_extended_mode` of svg_opacity.py. */
export function isFiveColorExtendedMode(colorMode: unknown): boolean {
  const text = pyLower(colorMode ? pyStr(colorMode) : "");
  return text.includes("5") && text.includes("color") && text.includes("extended");
}

/** `should_use_opacity_safe_svg_raster_fallback` of svg_opacity.py. */
export async function shouldUseOpacitySafeSvgRasterFallback(
  imagePath: unknown, colorMode: unknown, modelingMode: unknown,
): Promise<boolean> {
  if ((modelingMode ? pyStr(modelingMode) : "") !== "vector") return false;
  if (typeof imagePath !== "string" || !pyLower(imagePath).endsWith(".svg")) return false;
  if (!isFiveColorExtendedMode(colorMode)) return false;
  return svgUsesPartialOpacity(imagePath);
}
