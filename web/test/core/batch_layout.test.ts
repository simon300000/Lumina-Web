// SPDX-License-Identifier: AGPL-3.0-only
// core/batch_layout against upstream (tests/fixtures/batch_layout, gen_batch_layout.py).
//
// Rules, written before the port: E. Every placement must be the same float64 (compared with Object.is), the
// exceeds_plate flag the same, and invalid inputs must raise CoreValidationError with the same text.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { GAP_MM, layoutShelfByRow } from "../../src/core/batch_layout.ts";
import { CoreValidationError } from "../../src/core/errors.ts";

type Json = any;
const expected: Json = JSON.parse(readFileSync(new URL("../../../tests/fixtures/batch_layout/expected.json",
  import.meta.url), "utf8"));

describe("layout_shelf_by_row", () => {
  it("has the same gap", () => expect(GAP_MM).toBe(expected.gap_mm));

  for (const testCase of expected.cases as Json[]) {
    it(testCase.name, () => {
      const boxes = (testCase.boxes as [number, number][]).map(([w, d]) => ({ width_mm: w, depth_mm: d }));
      const [width, depth] = testCase.plate as [number, number];
      if (testCase.error) {
        let caught: unknown = null;
        try {
          layoutShelfByRow(boxes, width, depth);
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(CoreValidationError);
        expect((caught as Error).message).toBe(testCase.message);
        return;
      }
      const result = layoutShelfByRow(boxes, width, depth);
      expect(result.exceeds_plate).toBe(testCase.exceeds_plate);
      expect(result.placements.length).toBe(testCase.placements.length);
      result.placements.forEach((placement, i) => {
        const [tx, ty] = testCase.placements[i] as [number, number];
        expect(Object.is(placement.tx_mm, tx), `${i} tx ${placement.tx_mm} ${tx}`).toBe(true);
        expect(Object.is(placement.ty_mm, ty), `${i} ty ${placement.ty_mm} ${ty}`).toBe(true);
      });
    });
  }
});
