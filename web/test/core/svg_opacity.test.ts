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
import { readFileSync, readdirSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import {
  isFiveColorExtendedMode, shouldUseOpacitySafeSvgRasterFallback, svgUsesPartialOpacity,
} from "../../src/core/pipeline/svg_opacity.ts";
import { openFileWriter } from "../../src/engine/storage.ts";

type Json = any;
const folder = new URL("../../../tests/fixtures/svg_opacity/", import.meta.url);
const reference = JSON.parse(readFileSync(new URL("cases.json", folder), "utf8"));

beforeAll(async () => {
  for (const file of readdirSync(new URL("svg/", folder))) {
    const writer = await openFileWriter(`svg/${file}`);
    writer.write(new Uint8Array(readFileSync(new URL(`svg/${file}`, folder))));
    await writer.close();
  }
});

describe("svg_opacity", () => {
  it("svgUsesPartialOpacity of every file", async () => {
    expect(reference.files.length).toBe(50);
    const got: Json[] = [];
    for (const wanted of reference.files) {
      try {
        got.push({ name: wanted.name, result: await svgUsesPartialOpacity(`svg/${wanted.name}.svg`) });
      } catch (error) {
        got.push({ name: wanted.name, error: [(error as Error).constructor.name, (error as Error).message] });
      }
    }
    expect(got).toEqual(reference.files);
  });

  it("isFiveColorExtendedMode", () => {
    expect(reference.modes.map(([mode]: [unknown]) => [mode, isFiveColorExtendedMode(mode)])).toEqual(reference.modes);
  });

  it("shouldUseOpacitySafeSvgRasterFallback", async () => {
    const got: Json[] = [];
    for (const [image, colorMode, modelingMode] of reference.fallback) {
      const path = image === null ? null : `svg/${image}`;
      got.push([image, colorMode, modelingMode, await shouldUseOpacitySafeSvgRasterFallback(path, colorMode, modelingMode)]);
    }
    expect(got).toEqual(reference.fallback);
  });
});
