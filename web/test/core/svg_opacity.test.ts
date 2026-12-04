// SPDX-License-Identifier: AGPL-3.0-only
//
// web/src/core/pipeline/svg_opacity.ts against core/pipeline/svg_opacity.py (svg_uses_partial_opacity,
// is_five_color_extended_mode, should_use_opacity_safe_svg_raster_fallback). Rules fixed on 2026-12-05, before
// the reference was generated and before the implementation. Do not loosen them to make a test pass.
//
// Reference: tests/fixtures/svg_opacity/cases.json (tools/oracle/gen_svg_opacity.py) and its synthetic SVG files,
// which the Web reads from the user's files as "svg/<name>.svg".
//
// E: every boolean result, and the error type and message where the reference has an error.
import { describe, it } from "vitest";

describe("svg_opacity", () => {
  it.todo("svgUsesPartialOpacity of every file");
  it.todo("isFiveColorExtendedMode");
  it.todo("shouldUseOpacitySafeSvgRasterFallback");
});
