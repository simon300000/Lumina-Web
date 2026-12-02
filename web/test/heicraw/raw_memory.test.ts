// SPDX-License-Identifier: AGPL-3.0-only
// Memory of RAW decoding in a new module instance. WebAssembly memory never shrinks, so its size at the end is
// the highest size. RAW_MEMORY_REPORT=<file> records it, with the memory that the process really uses.
import { appendFileSync } from "node:fs";
import { expect, test } from "vitest";
import {
  LibRawIOError, type LibRawModule, estimateProcessMemory, estimateUnpackMemory, withRaw,
} from "../../src/wasm/libraw";
import { loadWasm } from "../../src/wasm/loader";
import { exists, FIXTURES, LOCAL, readBytes } from "./helpers";

const MIB = 2 ** 20;

async function measure(name: string, bytes: Uint8Array, body: (module: LibRawModule) => void) {
  const module = await loadWasm<LibRawModule>("libraw", { fresh: true });
  const start = { heap: module.HEAPU8.length, rss: process.memoryUsage().rss };
  body(module);
  const result = {
    name, fileMiB: bytes.length / MIB, heapMiB: module.HEAPU8.length / MIB,
    heapGrowthMiB: (module.HEAPU8.length - start.heap) / MIB,
    rssGrowthMiB: (process.memoryUsage().rss - start.rss) / MIB,
  };
  if (process.env.RAW_MEMORY_REPORT) appendFileSync(process.env.RAW_MEMORY_REPORT, JSON.stringify(result) + "\n");
  return { module, result };
}

test("a damaged file that claims 30000 x 30000 pixels", async () => {
  const bytes = readBytes(new URL("raw/bad_claims_30000x30000.dng", FIXTURES));
  const { module, result } = await measure("bad_claims_30000x30000.dng", bytes, (m) => {
    expect(() => withRaw(m, bytes, (raw) => raw.postprocess({ useCameraWb: true, outputBps: 8 })))
      .toThrow(LibRawIOError);
  });
  // LibRaw reserves 1.7 GiB for the sensor data, like on the desktop, and stops at the end of the small file.
  // Nearly none of that is written, so it must not become memory that is really used.
  expect(result.rssGrowthMiB).toBeLessThan(256);
  // The same instance still decodes the next file.
  const next = readBytes(new URL("raw/bayer_rggb.dng", FIXTURES));
  expect(withRaw(module, next, (raw) => raw.postprocess({ outputBps: 8 }).width)).toBe(94);
});

const large = new URL("raw/samsung-nx500.srw", LOCAL);
test.skipIf(!exists(large))("a 28 megapixel camera file stays near the estimate", async () => {
  const bytes = readBytes(large);
  let estimate = 0;
  const { result } = await measure("samsung-nx500.srw", bytes, (m) => {
    withRaw(m, bytes, (raw) => {
      estimate = Math.max(estimateUnpackMemory(bytes.length, raw.sizes), estimateProcessMemory(raw.sizes, 16));
      raw.postprocess({ outputBps: 16 });
    });
  });
  if (process.env.RAW_MEMORY_REPORT) {
    appendFileSync(process.env.RAW_MEMORY_REPORT, JSON.stringify({ estimateMiB: estimate / MIB }) + "\n");
  }
  // 16 MiB at the start, and LibRaw's own tables and buffers.
  expect(result.heapMiB * MIB).toBeLessThan(estimate + 96 * MIB);
}, 60_000);
