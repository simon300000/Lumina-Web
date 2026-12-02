// SPDX-License-Identifier: AGPL-3.0-only
// Large cases. Each must be identical to the wheel, like the cases in vectorizer.test.ts. The images are not in
// Git: tools/oracle/run.sh python tools/oracle/gen_vectorizer_large.py creates them from fixed seeds.
// The committed list says which cases must exist. Without any images, the cases are reported as skipped,
// except with VECTORIZER_LARGE=1 (use it for acceptance). Missing or different images always fail.

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { loadNpy } from "../../src/lib/npy";
import type { VectorizerConfig } from "../../src/wasm/vectorizer";
import { loadVectorizer, vectorize } from "./helpers";

interface LargeCase {
  group: "earlier" | "bench" | "complex";
  name: string;
  image: string;
  image_sha256: string;
  params: Partial<VectorizerConfig>;
  expected: { width: number; height: number; num_shapes: number; num_colors: number; palette: string[] };
  svg_sha256: string;
}

const sha256 = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
const tests = new URL("../../../tests/", import.meta.url);
const cases = JSON.parse(readFileSync(new URL("fixtures/vectorizer-large/cases.json", tests), "utf8")) as LargeCase[];
const images = new URL("local-data/vectorizer-large/", tests);
const required = process.env.VECTORIZER_LARGE === "1" || existsSync(images);

/** The wheel itself needs about 76 s and 199 s for these (default threads). All others get 2 minutes. */
const SLOW_IN_THE_WHEEL = ["plain-6000-256", "noise-2048"];
const timeout = (name: string) => (SLOW_IN_THE_WHEEL.includes(name) ? 900_000 : 120_000);

test("the list has every group", () => {
  const count = (group: LargeCase["group"]) => cases.filter((item) => item.group === group).length;
  expect({ earlier: count("earlier"), bench: count("bench"), complex: count("complex") })
    .toEqual({ earlier: 37, bench: 7, complex: 12 });
  expect(cases.find((item) => item.name === "plain-1400-256-pixel-kmeans")?.expected)
    .toMatchObject({ width: 1400, height: 1400, num_colors: 256 });
});

describe.skipIf(!required)("large cases", () => {
  for (const item of cases) test(`${item.group} ${item.name} is identical to the wheel`, async () => {
    const file = new Uint8Array(readFileSync(new URL(`${item.image}.npy`, images)));
    expect(sha256(file), "the image").toBe(item.image_sha256);
    const { shape, data } = loadNpy(file);
    const image = { height: shape[0], width: shape[1], channels: (shape[2] ?? 1) as 1 | 3 | 4, data: data as Uint8Array };
    const { svg, ...rest } = vectorize(await loadVectorizer(), image, item.params);
    expect(rest).toEqual(item.expected);
    expect(sha256(svg)).toBe(item.svg_sha256);
  }, timeout(item.name));
});
