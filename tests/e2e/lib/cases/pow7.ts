// SPDX-License-Identifier: AGPL-3.0-only
import { exactPow7, exactPow7Count, pow7 } from "../../../../web/src/lib/pow7.ts";

/** Results of the normal path, how often it used the exact path, and results of the exact path alone. */
export const values = (x: Float64Array) => {
  const before = exactPow7Count();
  const actual = x.map(pow7);
  return { actual, used: exactPow7Count() - before, exact: x.map(exactPow7) };
};
