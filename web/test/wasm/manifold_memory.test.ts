// SPDX-License-Identifier: AGPL-3.0-only
// What happens when Manifold runs out of memory. The limit is lower than the one of the module, as in a browser that
// refuses more memory. Without the check in manifold.ts, the module does not stop here: it runs in an endless loop.
import { afterEach, expect, test, vi } from "vitest";
import { MemoryError } from "../../src/engine/errors.ts";
import { wasmMemoryBytes } from "../../src/wasm/loader.ts";
import { CrossSection, Manifold, initManifold } from "../../src/wasm/manifold.ts";

const MIB = 1024 ** 2;

afterEach(() => vi.restoreAllMocks());

function limitMemory(bytes: number): void {
  const grow = WebAssembly.Memory.prototype.grow;
  vi.spyOn(WebAssembly.Memory.prototype, "grow").mockImplementation(function (this: WebAssembly.Memory, pages) {
    if (this.buffer.byteLength + pages * 65536 > bytes) throw new RangeError("WebAssembly.Memory.grow(): refused");
    return grow.call(this, pages);
  });
}

const squares = (count: number): number[][] => Array.from({ length: count * count }, (_, index) => {
  const [x, y] = [2 * (index % count), 2 * Math.floor(index / count)];
  return [x, y, x + 1, y, x + 1, y + 1, x, y + 1];
});

/** Keeps solids until there is no more memory. */
function fill(solids: Manifold[]): never {
  const contours = squares(200);
  for (;;) {
    const section = new CrossSection(contours, "EvenOdd");
    try {
      solids.push(section.extrude(1));
      solids.at(-1)!.status();
    } finally {
      section.delete();
    }
  }
}

test("a module without memory stops with a MemoryError, and the next one works", { timeout: 60_000 }, async () => {
  await initManifold();
  limitMemory(400 * MIB);
  const solids: Manifold[] = [];
  let failure: unknown;
  try {
    fill(solids);
  } catch (error) {
    failure = error;
  }
  expect(failure).toBeInstanceOf(MemoryError);
  expect(solids.length).toBeGreaterThan(0);
  // The solids can be deleted, but not used. Their memory still counts, so that the Worker ends.
  const [first, ...others] = solids;
  expect(() => first!.volume()).toThrow(failure as Error);
  for (const solid of others) solid.delete();
  expect(() => Manifold.empty()).toThrow("Manifold is not loaded");
  expect(wasmMemoryBytes()).toBeGreaterThan(200 * MIB);

  await initManifold();
  const cube = new CrossSection([[0, 0, 1, 0, 1, 1, 0, 1]], "EvenOdd").extrude(1);
  expect(cube.volume()).toBe(1);
  first!.delete();
  expect(cube.volume()).toBe(1);
  expect(() => cube.add(first!)).toThrow("Manifold was deleted");
  expect(() => cube.add(others[0]!)).toThrow("Manifold was deleted");
});
