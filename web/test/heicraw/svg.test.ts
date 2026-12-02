// SPDX-License-Identifier: AGPL-3.0-only
// resvg against resvg-py 0.5.0. The limits are the svg_raster rule in tests/fixtures/tolerances.json, as
// repeated in tests/fixtures/heicraw/rules.json (3034c8c4, before the first build): the size and the errors
// are equal, no pixel differs in alpha == 0, no channel differs by more than 8, and at least 99.9% of the
// pixels are within 1. SVG_REPORT=<file> records the measured differences.
import { appendFileSync } from "node:fs";
import { expect, describe, test } from "vitest";
import { loadNpz } from "../../src/lib/npy";
import { svgToRgba } from "../../src/wasm/resvg";
import { describeArray, FIXTURES, readBytes, readJson } from "./helpers";

const { cases, text_cases: textCases } = readJson("svg.json");
const arrays = loadNpz(readBytes(new URL("svg.npz", FIXTURES)));
const WIDTHS = ["width_1", "width_97", "width_400"] as const;

type Expected = { shape: number[]; sha256: string; array: string } | { error: string; message: string };

async function check(name: string, bytes: Uint8Array, width: number, expected: Expected, fonts?: Uint8Array[]) {
  if ("error" in expected) {
    const error = await svgToRgba(bytes, width, { path: "PATH", fonts }).then(
      () => null, (e: Error) => ({ error: e.name, message: e.message }),
    );
    expect(error).toEqual(expected);
    return null;
  }
  const actual = await svgToRgba(bytes, width, { path: "PATH", fonts });
  expect([actual.height, actual.width, actual.channels]).toEqual(expected.shape);
  const reference = arrays.get(expected.array).data as Uint8Array;
  expect(reference.length).toBe(actual.data.length);
  expect(actual.data.length).toBeGreaterThan(0);
  let alphaMismatch = 0, max = 0, within = 0;
  for (let i = 0; i < reference.length; i += 4) {
    let pixel = 0;
    for (let c = 0; c < 4; c++) pixel = Math.max(pixel, Math.abs(reference[i + c] - actual.data[i + c]));
    if ((reference[i + 3] === 0) !== (actual.data[i + 3] === 0)) alphaMismatch++;
    if (pixel <= 1) within++;
    max = Math.max(max, pixel);
  }
  const ratio = within / (reference.length / 4);
  const same = describeArray(actual.data, expected.shape).sha256 === expected.sha256;
  if (process.env.SVG_REPORT) {
    appendFileSync(process.env.SVG_REPORT, JSON.stringify({ name, width, same, max, ratio, alphaMismatch }) + "\n");
  }
  expect({ alphaMismatch, maxOk: max <= 8, ratioOk: ratio >= 0.999 }).toEqual(
    { alphaMismatch: 0, maxOk: true, ratioOk: true },
  );
  return actual;
}

test("the references are complete", () => {
  expect(Object.keys(cases)).toHaveLength(33);
  expect(Object.keys(textCases)).toHaveLength(6);
});

describe("SVG files without text", () => {
  for (const name of Object.keys(cases)) {
    test(name, async () => {
      const bytes = readBytes(new URL(`../${name}`, FIXTURES));
      for (const key of WIDTHS) {
        const result = await check(name, bytes, Number(key.slice(6)), cases[name][key]);
        if (result) expect(result.hasText).toBe(false);
      }
    });
  }
});

describe("text with the same font file, or with no fonts", () => {
  for (const [key, expected] of Object.entries(textCases) as [string, Expected][]) {
    test(key, async () => {
      const [file, label] = key.split("@");
      const fonts = label === "with_font" ? [readBytes(new URL("svg/aileron.ttf", FIXTURES))] : [];
      const result = await check(key, readBytes(new URL(`svg/${file}`, FIXTURES)), 360, expected, fonts);
      expect(result?.hasText).toBe(true);
    });
  }
});
