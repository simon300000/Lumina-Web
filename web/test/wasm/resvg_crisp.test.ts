// SPDX-License-Identifier: AGPL-3.0-only
// `shapeRendering` of web/src/wasm/resvg.ts against resvg-py 0.5.0 (tools/oracle/gen_resvg_crisp.py).
// Every RGBA value is identical, with "crisp_edges" and with the default.
import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { loadNpz } from "../../src/lib/npy.ts";
import { svgToRgba } from "../../src/wasm/resvg.ts";

const fixtures = new URL("../../../tests/fixtures/", import.meta.url);
const cases = JSON.parse(readFileSync(new URL("resvg_crisp/cases.json", fixtures), "utf8")) as {
  file: string; width: number; shape_rendering: "crisp_edges" | null; array?: string; error?: string;
}[];
const npz = loadNpz(new Uint8Array(readFileSync(new URL("resvg_crisp/arrays.npz", fixtures))));

test.each(cases.map((c) => [`${c.file} ${c.width} ${c.shape_rendering ?? "default"}`, c] as const))("%s", async (_name, c) => {
  const options = c.shape_rendering ? { shapeRendering: c.shape_rendering } : {};
  const render = svgToRgba(new Uint8Array(readFileSync(new URL(c.file, fixtures))), c.width, options);
  if (c.error !== undefined) {
    await expect(render).rejects.toThrow(c.error);
    return;
  }
  const { data, width, height } = await render;
  const expected = npz.get(c.array!);
  expect([height, width, 4]).toEqual(expected.shape);
  expect(Buffer.compare(data as Uint8Array, expected.data as Uint8Array)).toBe(0);
});
