// SPDX-License-Identifier: AGPL-3.0-only

/** After a failure inside WebAssembly, the instance must not be used again, and a new one must work. */

import { afterAll, expect, it, vi } from "vitest";
import { ImportError, MemoryError, RuntimeError } from "../../src/engine/errors";
import { ResourceLoadError } from "../../src/engine/site_files";
import type { EmscriptenModule } from "../../src/wasm/loader";

type Module = EmscriptenModule & { _lsc_analyze: (...args: number[]) => number; PThread: { terminateAllThreads(): void } };

const loaded: Module[] = [];
let loadError: Error | null = null;

vi.mock("../../src/wasm/loader", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/wasm/loader")>();
  return {
    ...original,
    loadWasm: async (...args: Parameters<typeof original.loadWasm>) => {
      if (loadError) throw loadError;
      const module = (await original.loadWasm(...args)) as Module;
      loaded.push(module);
      return module;
    },
  };
});

const core = await import("../../src/wasm/svg_core");
const { loadNativeModule } = await import("../../src/core/native_svg_adapter");
afterAll(() => core.disposeSvgCore());

const SVG = new TextEncoder().encode(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 9 9"><circle cx="4" cy="4" r="3"/></svg>');
const analyze = () => core.analyzeSvg(SVG, 50, 0.02).raw.coordinates;

it("passes on a trap, refuses the broken instance, and recovers with a new one", async () => {
  await core.initSvgCore({ threads: 3 });
  const expected = analyze();
  for (const error of [
    new WebAssembly.RuntimeError("unreachable"), new RangeError("Maximum call stack size exceeded"),
  ]) {
    const broken = loaded.at(-1)!;
    const terminate = vi.spyOn(broken.PThread, "terminateAllThreads");
    broken._lsc_analyze = () => {
      throw error;
    };
    expect(analyze).toThrow(error);
    expect(analyze).toThrow(/stopped after an internal failure/);
    expect(() => core.projectRegionsToGrid([[]], 1)).toThrow(/stopped after an internal failure/);

    await core.initSvgCore({ threads: 3 });
    expect(terminate).toHaveBeenCalledOnce();
    expect(loaded.at(-1)).not.toBe(broken);
    expect(analyze()).toEqual(expected);
  }
});

it("keeps the instance for the same thread limit and replaces it for another", async () => {
  await core.initSvgCore({ threads: 2 });
  const count = loaded.length;
  await Promise.all([core.initSvgCore({ threads: 2 }), core.initSvgCore({ threads: 2 })]);
  expect(loaded.length).toBe(count);
  await Promise.all([core.initSvgCore({ threads: 1 }), core.initSvgCore({ threads: 2 })]);
  expect(loaded.length).toBe(count + 2);
  expect(analyze().length).toBeGreaterThan(0);
});

// The site always contains svg-core, so a file that cannot be loaded (network, integrity check) never means
// that it is not installed. Even an ImportError must not select the legacy parser.
it("reports load failures as internal errors, and a lack of memory as such", async () => {
  core.disposeSvgCore();
  for (const error of [
    new TypeError("Failed to fetch dynamically imported module"),
    new WebAssembly.CompileError("integrity check failed"),
    new ImportError("not installed"),
  ]) {
    loadError = error;
    const failure = await core.initSvgCore({ threads: 1 }).catch((caught: unknown) => caught);
    expect(failure).toBeInstanceOf(RuntimeError);
    expect(failure).not.toBeInstanceOf(ImportError);
    expect((failure as Error).cause).toBe(error);
    await expect(loadNativeModule(1)).rejects.toBeInstanceOf(RuntimeError);
  }
  // The engine answers 503 for a file of the site that cannot be loaded, so it is passed on unchanged.
  loadError = new ResourceLoadError("wasm/svg-core/svg-core.js");
  await expect(core.initSvgCore({ threads: 1 })).rejects.toBe(loadError);
  await expect(loadNativeModule(1)).rejects.toBe(loadError);
  loadError = new RangeError("WebAssembly.Memory(): could not allocate memory");
  await expect(core.initSvgCore({ threads: 1 })).rejects.toBeInstanceOf(MemoryError);
  loadError = null;
  await core.initSvgCore({ threads: 1 });
  expect(analyze().length).toBeGreaterThan(0);
});
