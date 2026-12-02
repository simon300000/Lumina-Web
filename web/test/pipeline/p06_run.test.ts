// SPDX-License-Identifier: AGPL-3.0-only
// P06's run() against the saved preview steps of the raster cases in tests/fixtures/raster (unchanged). The
// context is rebuilt from what each step before P06 changed. Level E: every pixel of display_image and the
// status message. None of these previews is larger than 1600 pixels, so neither the reduction to the preview
// size nor the loop marker of render_preview is covered here.
import { readFileSync, readdirSync } from "node:fs";
import { expect, test } from "vitest";
import { renderPreview, run } from "../../src/core/pipeline/p06_bed_rendering.ts";
import { loadNpz } from "../../src/lib/npy.ts";

const fixtures = new URL("../../../tests/fixtures/raster/", import.meta.url);
const names = readdirSync(fixtures).filter((f) => f.endsWith(".npz")).map((f) => f.slice(0, -4));

test.each(names)("%s", async (name) => {
  const { steps } = JSON.parse(readFileSync(new URL(`${name}.json`, fixtures), "utf8")).preview;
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
  const index = steps.findIndex((s: any) => s.step === "P06");
  const ctx: Record<string, any> = {};
  for (const step of steps.slice(0, index)) Object.assign(ctx, decode(step.changed ?? {}));
  const expected = decode(steps[index].changed);

  const result = await run(ctx);
  const display = result.display_image;
  expect([display.height, display.width, display.channels]).toEqual(expected.display_image.shape);
  expect(display.data).toEqual(expected.display_image.data);
  expect(result.status_msg).toBe(expected.status_msg);
});

test("no preview gives a transparent pixel", async () => {
  expect(await renderPreview(null, null, 0, 0, 0, 0, false)).toEqual({
    data: new Uint8Array(4), height: 1, width: 1, channels: 4,
  });
});
