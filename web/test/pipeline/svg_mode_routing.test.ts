// SPDX-License-Identifier: AGPL-3.0-only

/**
 * S01 and P01 of upstream e31d78c8: which SVG files leave the vector engine, and cloisonné from SVG files. The
 * expected values follow tests/test_pipeline_step_modules_unit.py and tests/test_cloisonne_geometry_unit.py; the
 * decision for each kind of paint is in test/core/svg_selection.test.ts. There is no LUT, so a step stops with
 * the LUT error after these checks.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CloisonneHoleCompensationError } from "../../src/core/errors";
import { run as runP01 } from "../../src/core/pipeline/p01_preview_validation";
import { run as runS01 } from "../../src/core/pipeline/s01_input_validation";
import { openFileWriter } from "../../src/engine/storage";
import { disposeSvgCore } from "../../src/wasm/svg_core";

const svg = (body: string): string => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10">${body}</svg>`;
const FILES = {
  "uploads/translucent.svg": svg('<rect width="10" height="10" fill="red" opacity="0.5"/>'),
  "uploads/stylesheet.svg": svg('<style>.a{opacity:0.5}</style><rect class="a" width="10" height="10" fill="red"/>'),
  "uploads/gradient.svg": svg(
    '<linearGradient id="g"><stop offset="0" stop-color="red"/></linearGradient><rect width="10" height="10" fill="url(#g)"/>'),
};

beforeAll(async () => {
  for (const [path, text] of Object.entries(FILES)) {
    const writer = await openFileWriter(path);
    writer.write(new TextEncoder().encode(text));
    await writer.close();
  }
});
afterAll(() => disposeSvgCore());

const context = (imagePath: string, extra: Record<string, unknown> = {}): Record<string, any> => ({
  image_path: imagePath, lut_path: null, color_mode: "5-Color Extended", modeling_mode: "vector", quantize_colors: 48,
  svg_hole_compensation_enabled: true, ...extra,
});

describe.each([["S01", runS01], ["P01", runP01]] as const)("%s", (_name, run) => {
  it("keeps solid translucent colours in the vector engine, also with 5-Color Extended", async () => {
    for (const path of ["uploads/translucent.svg", "uploads/stylesheet.svg"]) {
      const ctx = await run(context(path));
      expect(ctx.modeling_mode, path).toBe("vector");
      expect(ctx.svg_hole_compensation_enabled, path).toBe(true);
      expect("svg_vector_opacity_fallback" in ctx, path).toBe(false);
    }
  });

  it("draws gradients with the rasterizer, without hole compensation", async () => {
    const ctx = await run(context("uploads/gradient.svg", { color_mode: "4-Color (RYBW)" }));
    expect(ctx.modeling_mode).toBe("high-fidelity");
    expect(ctx.svg_hole_compensation_enabled).toBe(false);
  });
});

describe("S01 with cloisonné", () => {
  it("uses high fidelity for an SVG in vector mode", async () => {
    const off = { enable_cloisonne: true, svg_hole_compensation_enabled: false };
    expect((await runS01(context("uploads/translucent.svg", off))).modeling_mode).toBe("high-fidelity");
    expect((await runS01(context("uploads/TRANSLUCENT.SVG", off))).modeling_mode).toBe("high-fidelity");
    expect((await runS01(context("uploads/picture.png", { ...off, modeling_mode: "pixel" }))).modeling_mode).toBe("pixel");
  });

  it("rejects cloisonné together with hole compensation", async () => {
    await expect(runS01(context("uploads/translucent.svg", { enable_cloisonne: true })))
      .rejects.toBeInstanceOf(CloisonneHoleCompensationError);
  });
});
