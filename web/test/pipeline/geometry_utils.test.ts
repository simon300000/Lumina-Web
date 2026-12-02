// SPDX-License-Identifier: AGPL-3.0-only
// Acceptance rules for keychain_loop_footprint in geometry_utils.ts, written and committed before the file
// existed.
//
// - Level E: the number of rings, the number and order of their points (each ring is closed), whether the
//   polygon is valid, and the error class and text.
// - Level N, "float64_math_functions" in tests/fixtures/tolerances.json: each coordinate is within 1e-12
//   of upstream, absolute or relative. This is much stricter than geometry_defaults (1e-4 mm). The
//   coordinates use sin, cos and a matrix product (Apple's Accelerate in upstream), whose last digits
//   can differ. The sign of a zero coordinate is not compared, because it is a known open difference
//   of matmul: these tests do not show that it is the same.
// - Not tested here: create_keychain_loop (it needs trimesh, which is not in main) and keychain_attachment.
//   The steps that use this polygon test their own decisions.
// Reference data: tools/oracle/gen_rasterpipe_keychain.py (macOS arm64). It must not be changed to make a
// test pass.
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, test } from "vitest";
import { KEYCHAIN_JOINT_INSET_MM, keychainLoopFootprint } from "../../src/core/geometry_utils.ts";
import * as errors from "../../src/engine/errors.ts";
import { loadNpz } from "../../src/lib/npy.ts";
import * as geos from "../../src/wasm/geos.ts";

const root = new URL("../../../tests/fixtures/rasterpipe/keychain/", import.meta.url);
const points = loadNpz(new Uint8Array(readFileSync(new URL("arrays.npz", root)))).get("points").data as Float64Array;
const reference = JSON.parse(readFileSync(new URL("footprint.json", root), "utf8"));

beforeAll(() => geos.initGeos());

const close = (a: number, b: number) =>
  a === b || Math.abs(a - b) <= 1e-12 || Math.abs(a - b) <= 1e-12 * Math.abs(b);

describe("keychain_loop_footprint", () => {
  const cases: [string, any][] = reference.cases.map((c: any) => [c.args.join(", "), c]);
  test.each(cases)("%s", (_, { args, rings, valid, error }) => {
    const call = () => keychainLoopFootprint(...(args as [number, number, number, number, number, number]));
    if (error) {
      const type = ({ ...errors, ...geos } as any)[error.type];
      expect(type, error.type).toBeDefined();
      expect(call).toThrow(type);
      expect(call).toThrow(error.message);
      return;
    }
    const polygon = call();
    expect(polygon.rings.map((ring) => ring.length / 2)).toEqual(rings.map(([, n]: [number, number]) => n));
    polygon.rings.forEach((ring, r) => {
      const [start] = rings[r];
      const wrong = Array.from(ring, (value, i) => [i, value, points[2 * start + i]] as const).filter(
        ([, value, expected]) => !close(value, expected),
      );
      expect(wrong).toEqual([]);
      expect([ring.at(-2), ring.at(-1)]).toEqual([ring[0], ring[1]]);
    });
    expect(polygon.isValid).toBe(valid);
  });
});

test("the inset of the joint", () => {
  expect(KEYCHAIN_JOINT_INSET_MM).toBe(reference.joint_inset_mm);
});
