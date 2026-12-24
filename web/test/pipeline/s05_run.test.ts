// SPDX-License-Identifier: AGPL-3.0-only
// S05's run() against the saved steps of the raster cases in tests/fixtures/raster. The context
// is rebuilt from what each step before S05 changed. Level E: every pixel of preview_rgba and preview_img,
// null without a loop, and every field of loop_info except the anchor, which is within 1e-9 mm as in
// keychain_attachment.test.ts. The recorder wrote dict keys as text; S05 treats keys that look like numbers
// as int keys, which they were in upstream.
import { readFileSync, readdirSync } from "node:fs";
import { beforeAll, expect, test } from "vitest";
import { run } from "../../src/core/pipeline/s05_preview_generation.ts";
import { loadNpz } from "../../src/lib/npy.ts";
import { initGeos } from "../../src/wasm/geos.ts";

const fixtures = new URL("../../../tests/fixtures/raster/", import.meta.url);
const names = readdirSync(fixtures).filter((f) => f.endsWith(".npz")).map((f) => f.slice(0, -4));

beforeAll(() => initGeos());

test.each(names)("%s", (name) => {
  const { steps } = JSON.parse(readFileSync(new URL(`${name}.json`, fixtures), "utf8")).generate;
  const npz = loadNpz(new Uint8Array(readFileSync(new URL(`${name}.npz`, fixtures))));
  const decode = (value: any): any => {
    if (value === null || typeof value !== "object") return value;
    if (Array.isArray(value)) return value.map(decode);
    if (typeof value.array === "string" && value.sha256) {
      const { dtype, shape, data } = npz.get(value.array) as any;
      return { dtype, shape: [...shape], data: data.slice() };
    }
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, decode(item)]));
  };
  const index = steps.findIndex((s: any) => s.step === "S05");
  const ctx: Record<string, any> = {};
  for (const step of steps.slice(0, index)) Object.assign(ctx, decode(step.changed ?? {}));
  const expected = decode(steps[index].changed);

  const result = run(ctx);
  const rgba = result.preview_rgba;
  expect([rgba.height, rgba.width, rgba.channels]).toEqual(expected.preview_rgba.shape);
  expect(rgba.data).toEqual(expected.preview_rgba.data);
  expect(result.preview_img.mode).toBe(expected.preview_img.mode);
  expect(result.preview_img.toUint8Array().data).toEqual(expected.preview_img.pixels.data);
  const ring = expected.outline_ring;
  expect(result.outline_ring ?? null).toEqual(
    ring ? { data: Uint8Array.from(ring.data), height: ring.shape[0], width: ring.shape[1] } : null,
  );
  if (expected.loop_info === null || expected.loop_info === undefined) {
    expect(result.loop_info ?? null).toEqual(expected.loop_info ?? null);
    return;
  }
  const { attach_x_mm: x, attach_y_mm: y, ...rest } = expected.loop_info;
  const { attach_x_mm: actualX, attach_y_mm: actualY, ...actualRest } = result.loop_info;
  expect(actualRest).toEqual(rest);
  expect(Math.abs(actualX - x)).toBeLessThanOrEqual(1e-9);
  expect(Math.abs(actualY - y)).toBeLessThanOrEqual(1e-9);
});
