// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { loadNpz } from "../../src/lib/npy";
import type { VectorizerConfig, VectorizerImage, VectorizerResult } from "../../src/wasm/vectorizer";

const FIXTURES = new URL("../../../tests/fixtures/", import.meta.url);
export const fixture = (name: string) => new Uint8Array(readFileSync(new URL(name, FIXTURES)));

/** What upstream's build_vectorizer_config() makes of a request with default values. */
export const APP_CONFIG: Partial<VectorizerConfig> = { method: "abutting", seam_strategy: "none", detect_gradients: false };

export type Expected = Omit<VectorizerResult, "elapsed_ms"> | { error: string; message: string };

export interface References {
  threads_change_output: string[];
  cases: { name: string; image: string; params: Partial<VectorizerConfig>; expected: Expected }[];
  files: { file: string; expected: Expected }[];
}

export const loadReferences = () =>
  JSON.parse(new TextDecoder().decode(gunzipSync(fixture("vectorizer/cases.json.gz")))) as References;

export function loadImages(): Record<string, VectorizerImage> {
  const file = loadNpz(fixture("vectorizer/images.npz"));
  return Object.fromEntries(file.files.map((name) => {
    const { shape, data } = file.get(name);
    return [name, { height: shape[0], width: shape[1], channels: (shape[2] ?? 1) as 1 | 3 | 4, data: data as Uint8Array }];
  }));
}
