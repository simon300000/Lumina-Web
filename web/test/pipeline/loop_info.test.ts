// SPDX-License-Identifier: AGPL-3.0-only
// Acceptance rules for the keychain loop on 2D previews, written and committed before these functions
// existed: calculateLoopInfo (s05_preview_generation.ts), drawKeychainFootprint and drawLoopOnCanvas
// (p06_bed_rendering.ts).
//
// - Level E: color_id, null when there is no solid pixel, the other fields, the error class and text, and
//   every pixel of a drawing. The colour comes from the pixel under the anchor, so a small difference in the
//   anchor can change it; that is a failure too. Equal counts follow NumPy's unstable argsort.
// - Level N: a preset anchor is within 1e-9 mm of upstream, as in keychain_attachment.test.ts. Anchors of a
//   click are products and sums of exact values, so they are level E.
// - Not tested here: run() of S05, which needs resolve_material_preview of preview_color_utils, and the rest
//   of P06. They are not ported yet.
// Reference data: tools/oracle/gen_rasterpipe_loop_info.py. It must not be changed to make a test pass.
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, test } from "vitest";
import { keychainLoopFootprint } from "../../src/core/geometry_utils.ts";
import { drawKeychainFootprint, drawLoopOnCanvas } from "../../src/core/pipeline/p06_bed_rendering.ts";
import { calculateLoopInfo } from "../../src/core/pipeline/s05_preview_generation.ts";
import * as errors from "../../src/engine/errors.ts";
import { loadNpz } from "../../src/lib/npy.ts";
import { Image } from "../../src/lib/pillow_image.ts";
import { initGeos } from "../../src/wasm/geos.ts";

const root = new URL("../../../tests/fixtures/rasterpipe/loop_info/", import.meta.url);
const npz = loadNpz(new Uint8Array(readFileSync(new URL("arrays.npz", root))));
const reference = JSON.parse(readFileSync(new URL("cases.json", root), "utf8"));

beforeAll(() => initGeos());

const SPECIAL: Record<string, number> = { nan: NaN, inf: Infinity, "-inf": -Infinity };
// Corrected after the first run: it turned every string, also a preset such as "top-left", into a number.
const number = (value: any) => (typeof value === "string" && value in SPECIAL ? SPECIAL[value] : value);

function array(ref: { array: string; dtype: string }): any {
  const { data, shape } = npz.get(ref.array) as any;
  return { dtype: ref.dtype, shape: [...shape], data: data.slice() };
}

function image(ref: { array: string; dtype: string }) {
  const { data, shape } = array(ref);
  return { data, height: shape[0], width: shape[1], channels: shape[2] ?? 1 };
}

describe("loop info", () => {
  const cases: [string, any][] = reference.infos.map((c: any, i: number) => [
    `${i} ${c.mask}, ${c.material}, ${JSON.stringify(c.loop_pos)} ${JSON.stringify(c.options)}`, c]);
  test.each(cases)("%s", (_, c) => {
    const options = Object.fromEntries(Object.entries(c.options).map(([key, value]) => [key, number(value)]));
    const call = () => calculateLoopInfo({
      loopPos: c.loop_pos?.map(number) ?? null,
      loopWidth: 4.0, loopLength: 8.0, loopHole: 2.5,
      maskSolid: image(reference.masks[c.mask]),
      materialMatrix: array(reference.materials[c.material]),
      targetW: 80, targetH: 60, pixelScale: c.scale,
      envelope: c.envelope ? image(reference.envelopes[c.envelope]) : null,
      framed: c.framed,
      angleDeg: options.angle_deg, offsetX: options.offset_x, offsetY: options.offset_y,
      positionPreset: options.position_preset,
    });
    if (c.error) {
      const type = (errors as any)[c.error.type];
      expect(call).toThrow(type);
      expect(call).toThrow(c.error.message);
      return;
    }
    const info = call();
    if (c.result === null) {
      expect(info).toBeNull();
      return;
    }
    const { attach_x_mm: x, attach_y_mm: y, ...rest } = c.result;
    const { attach_x_mm: actualX, attach_y_mm: actualY, ...actualRest } = info!;
    expect(actualRest).toEqual(rest);
    if (c.loop_pos === null) {
      expect(Math.abs(actualX - x), `x ${actualX}, upstream ${x}`).toBeLessThanOrEqual(1e-9);
      expect(Math.abs(actualY - y), `y ${actualY}, upstream ${y}`).toBeLessThanOrEqual(1e-9);
    } else {
      expect([actualX, actualY]).toEqual([x, y]);
    }
  });
});

describe("drawing", () => {
  const cases: [string, any][] = reference.drawings.map((c: any) => [`${c.fn}: ${c.name}`, c]);
  test.each(cases)("%s", (_, c) => {
    const canvas = Image.fromArray(image(c.background));
    if (c.fn === "footprint") {
      const [width, length, hole] = c.size;
      drawKeychainFootprint(canvas, keychainLoopFootprint(width, length, hole, 0, 0, c.angle), c.origin, c.scale, c.color);
    } else {
      const { ppm, img_offset: offset, mm_per_px: mmPerPx } = c.options;
      const [x, y] = c.position;
      expect(drawLoopOnCanvas(canvas, [x, y], 4.0, 8.0, 2.5, 45.0, c.margin, ppm, offset, mmPerPx)).toBe(canvas);
    }
    expect(canvas.toUint8Array()).toEqual(image(c.result));
  });
});
