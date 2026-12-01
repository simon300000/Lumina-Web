// SPDX-License-Identifier: AGPL-3.0-only
// The large cases in tests/local-data/vectorizer-large (not in Git). Create them with
//   tools/oracle/run.sh python tools/oracle/gen_vectorizer_large.py
// Each must be identical to the wheel, like the cases in vectorizer.test.ts. Cases that are not there
// are skipped, so check the number of tests. tools/bench/vectorizer.mjs measures the time instead.

import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { loadNpy } from "../../src/lib/npy";
import type { VectorizerConfig } from "../../src/wasm/vectorizer";
import { loadVectorizer, vectorize } from "./helpers";

const root = new URL("../../../tests/local-data/vectorizer-large/", import.meta.url);
const names = existsSync(root)
  ? readdirSync(root).filter((file) => file.endsWith(".json")).map((file) => file.slice(0, -5)).sort()
  : [];

interface LargeCase {
  group: "earlier" | "bench" | "complex";
  image: string;
  params: Partial<VectorizerConfig>;
  expected: { width: number; height: number; num_shapes: number; num_colors: number; palette: string[] };
  svg_sha256: string;
}

describe.skipIf(names.length === 0)("large cases", () => {
  test.each(names)("%s is identical to the wheel", async (name) => {
    const item = JSON.parse(readFileSync(new URL(`${name}.json`, root), "utf8")) as LargeCase;
    const { shape, data } = loadNpy(new Uint8Array(readFileSync(new URL(`${item.image}.npy`, root))));
    const image = { height: shape[0], width: shape[1], channels: (shape[2] ?? 1) as 1 | 3 | 4, data: data as Uint8Array };
    const { svg, ...rest } = vectorize(await loadVectorizer(), image, item.params);
    expect(rest).toEqual(item.expected);
    expect(createHash("sha256").update(svg).digest("hex")).toBe(item.svg_sha256);
  }, 120_000);
});
