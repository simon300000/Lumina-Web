// SPDX-License-Identifier: AGPL-3.0-only
// cv::magnitude in WebAssembly against the wheel with one thread. The rules, and what they are older and newer
// than, are in native/wasm/vectorizer/tests/magnitude_check.cpp. The test module uses the same OpenCV library as
// vectorizer.wasm (native/wasm/vectorizer/build.sh builds both).

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { expect, test } from "vitest";

interface CheckModule {
  HEAPU8: Uint8Array;
  _malloc(size: number): number;
  _magnitude_check(data: number, size: number): number;
}

const root = new URL("../../../", import.meta.url);
const fixtures = new URL("tests/fixtures/vectorizer-magnitude/", root);
// Only native/wasm/vectorizer/build.sh makes this module; copied modules do not include it.
const checkModule = new URL("build/test/vectorizer-magnitude/magnitude_check.js", root);
const built = existsSync(checkModule);

test.skipIf(!built)(built
  ? "is identical to the wheel with one thread"
  : "native check: run native/wasm/vectorizer/build.sh first (build/test/vectorizer-magnitude is missing)", async () => {
  const reference = readFileSync(new URL("reference.bin", fixtures));
  const manifest = JSON.parse(readFileSync(new URL("manifest.json", fixtures), "utf8"));
  expect(createHash("sha256").update(reference).digest("hex")).toBe(manifest.reference_sha256);
  for (const run of manifest.one_thread_records) {
    expect(run).toMatchObject({ threads: 1, os_threads_before: 1, os_threads_after: 1 });
    expect(Math.abs(run.other_cpu_s)).toBe(0);
    expect(run.last_is_different).toBeGreaterThan(0); // the inputs tell the estimate from sqrtf
  }

  const lines: string[] = [];
  const factory = (await import(/* @vite-ignore */ checkModule.href)).default;
  const module: CheckModule = await factory({ print: (line: string) => lines.push(line) });
  const data = module._malloc(reference.length);
  module.HEAPU8.set(reference, data);
  expect(module._magnitude_check(data, reference.length), lines.join("\n")).toBe(0);
  // It really compares: one changed bit is found. A wrong size is an error.
  module.HEAPU8[data + 8 + 4 * 1000] ^= 1;
  expect(module._magnitude_check(data, reference.length)).toBe(1);
  expect(module._magnitude_check(data, reference.length - 1)).toBe(-1);
});
