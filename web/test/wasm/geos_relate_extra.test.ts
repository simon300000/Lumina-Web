// SPDX-License-Identifier: AGPL-3.0-only
/**
 * More checks of relatePattern(), asked for by the reviews. These rules were committed before this code
 * first ran. They add to geos_relate.test.ts, which does not change.
 *
 * - Leaks: after 5 warm-up rounds, 200 calls with a 1 MB pattern and, separately, 200 calls with geometries
 *   of 100,000 points (1.6 MB each) do not grow the WASM memory. Half of the geometry calls fail. One leaked
 *   string, geometry or list per call would need at least 200 MB, far more than the free memory.
 * - Errors: GEOSException is a ShapelyError but not a ValueError, PyTypeError or JavaScript TypeError.
 *   UnicodeDecodeError is a ValueError but not a ShapelyError. Both keep their class, name, text and fields
 *   after serializeError/deserializeError and structuredClone. The browser tests use a real Worker for this.
 * - A geometry that is not a geometry gives PyTypeError.
 */
import { beforeAll, expect, test } from "vitest";
import { PyTypeError, UnicodeDecodeError, ValueError, deserializeError, serializeError } from "../../src/engine/errors.ts";
import {
  GEOSException, type Geometry, Polygon, ShapelyError, box, geosMemoryBytes, initGeos, relatePattern,
} from "../../src/wasm/geos.ts";

const PATTERN = "**F******";

beforeAll(() => initGeos());

function caught(action: () => unknown): Error {
  try {
    action();
  } catch (error) {
    return error as Error;
  }
  throw new Error("did not throw");
}

function expectNoGrowth(action: (round: number) => void): void {
  for (let round = 0; round < 5; round += 1) action(round);
  const before = geosMemoryBytes();
  for (let round = 0; round < 200; round += 1) action(round);
  expect(geosMemoryBytes()).toBe(before);
}

test("long patterns are freed", () => {
  const long = "*".repeat(2 ** 20);
  const a = box(0, 0, 1, 1);
  expectNoGrowth(() => expect(caught(() => relatePattern(a, a, long))).toBeInstanceOf(GEOSException));
  expect(relatePattern(a, a, PATTERN)).toBe(true);
});

test("geometries and lists are freed, also after errors", () => {
  const ring: [number, number][] = [];
  for (let i = 0; i < 100_000; i += 1) {
    const angle = (2 * Math.PI * i) / 100_000;
    ring.push([Math.cos(angle), Math.sin(angle)]);
  }
  const large = new Polygon(ring);
  expectNoGrowth((round) => {
    if (round % 2 === 0) relatePattern(large, box(5, 5, 6, 6), PATTERN);
    else caught(() => relatePattern(large, large, "bad"));
  });
  expect(relatePattern(large, large, PATTERN)).toBe(true);
}, 120_000);

test("error classes, also after a Worker message", () => {
  const a = box(0, 0, 1, 1);
  const geos = caught(() => relatePattern(a, a, ""));
  const unicode = caught(() => relatePattern(a, a, "**é******"));
  for (const copy of [false, true]) {
    const through = (error: Error) => copy ? deserializeError(structuredClone(serializeError(error))) as Error : error;
    const first = through(geos);
    expect(first.name).toBe("GEOSException");
    expect(first.message).toBe(geos.message);
    expect(first).toBeInstanceOf(GEOSException);
    expect(first).toBeInstanceOf(ShapelyError);
    expect(first instanceof ValueError).toBe(false);
    expect(first instanceof PyTypeError).toBe(false);
    expect(first instanceof TypeError).toBe(false);
    const second = through(unicode) as UnicodeDecodeError;
    expect(second.name).toBe("UnicodeDecodeError");
    expect(second.message).toBe(unicode.message);
    expect(second).toBeInstanceOf(UnicodeDecodeError);
    expect(second instanceof ValueError).toBe(true);
    expect(second instanceof ShapelyError).toBe(false);
    expect([second.encoding, second.start, second.end, second.reason])
      .toEqual(["utf-8", 52, 53, "invalid continuation byte"]);
    expect([...second.object]).toEqual([...(unicode as UnicodeDecodeError).object]);
  }
});

test("not a geometry", () => {
  expect(caught(() => relatePattern("x" as unknown as Geometry, box(0, 0, 1, 1), PATTERN))).toBeInstanceOf(PyTypeError);
});
