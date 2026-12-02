// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a port of Lumina-Layers (Lumina Studio)
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// The part of core/vector_large_format.py that the /preview route uses: inspect_svg_large_format_support
// (SvgLargeFormatSupportInspector) and the warning texts. The tile planner and slicer are not ported (no caller in
// the Web yet). Upstream reads a path; here the caller passes the bytes of the file. Call initElementTree() first.

import { ParseError } from "../engine/errors.ts";
import { parse } from "../lib/element_tree.ts";

export const SVG_LARGE_FORMAT_PREVIEW_FALLBACK_WARNING =
  "Native vector large-format is unavailable for this SVG; large-format generation will fall back to raster tiling.";
export const SVG_LARGE_FORMAT_GENERATE_FALLBACK_WARNING = "Raster fallback was used for this large-format SVG request.";
export const SVG_LARGE_FORMAT_NATIVE_FAILURE_FALLBACK_WARNING =
  "Native vector generation failed; raster fallback was used for this large-format SVG request.";
export const SVG_LARGE_FORMAT_FALLBACK_UNSUPPORTED_FEATURE = "unsupported_svg_feature";
export const SVG_LARGE_FORMAT_FALLBACK_NATIVE_FAILURE = "native_vector_failure";

const UNSUPPORTED_LARGE_FORMAT_TAGS = new Set([
  "text", "textPath", "tspan", "image", "foreignObject", "pattern", "clipPath", "mask", "filter",
]);
const UNSUPPORTED_LARGE_FORMAT_ATTRS = new Set(["clip-path", "mask", "filter"]);

export interface SvgLargeFormatSupport {
  native_tiling_supported: boolean;
  warnings: string[];
  unsupported_features: string[];
}

const localName = (name: string): string => (name.includes("}") ? name.slice(name.indexOf("}") + 1) : name);

/** `inspect_svg_large_format_support`: whether native large-format vector tiling is safe for this SVG. */
export function inspectSvgLargeFormatSupport(svg: Uint8Array): SvgLargeFormatSupport {
  let root;
  try {
    root = parse(svg);
  } catch (error) {
    if (!(error instanceof ParseError)) throw error;
    return {
      native_tiling_supported: false,
      warnings: [SVG_LARGE_FORMAT_PREVIEW_FALLBACK_WARNING],
      unsupported_features: ["parse-error"],
    };
  }
  const unsupported: string[] = [];
  for (const element of root.iter()) {
    const tagName = localName(element.tag);
    if (UNSUPPORTED_LARGE_FORMAT_TAGS.has(tagName) && !unsupported.includes(tagName)) unsupported.push(tagName);
    for (const [attrName, attrValue] of element.attrib) {
      const localAttr = localName(attrName);
      if (UNSUPPORTED_LARGE_FORMAT_ATTRS.has(localAttr) && attrValue && !unsupported.includes(localAttr)) {
        unsupported.push(localAttr);
      }
    }
  }
  const supported = unsupported.length === 0;
  return {
    native_tiling_supported: supported,
    warnings: supported ? [] : [`${SVG_LARGE_FORMAT_PREVIEW_FALLBACK_WARNING} Unsupported features: ${unsupported.join(", ")}.`],
    unsupported_features: unsupported,
  };
}
