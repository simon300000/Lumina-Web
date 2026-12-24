// SPDX-License-Identifier: AGPL-3.0-only
import { expect, test } from "vitest";
import { alphaBounds } from "../src/sw/trim";

test("alphaBounds() is Pillow's getbbox() of the alpha channel", () => {
  const image = (alphas: number[][]) => {
    const flat = alphas.flat();
    return new Uint8ClampedArray(flat.flatMap((alpha) => [9, 9, 9, alpha]));
  };
  expect(alphaBounds(image([[0, 0], [0, 0]]), 2, 2)).toBeNull();
  expect(alphaBounds(image([[255, 0], [0, 1]]), 2, 2)).toEqual([0, 0, 2, 2]);
  expect(alphaBounds(image([[0, 0, 0, 0], [0, 0, 1, 0], [0, 7, 0, 0], [0, 0, 0, 0]]), 4, 4)).toEqual([1, 1, 3, 3]);
  expect(alphaBounds(image([[0, 0, 0], [0, 0, 255]]), 3, 2)).toEqual([2, 1, 3, 2]);
});
