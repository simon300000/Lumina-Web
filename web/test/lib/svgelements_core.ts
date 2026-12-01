// SPDX-License-Identifier: AGPL-3.0-only

/**
 * A small set of samples for browser tests. All are compared with the original rules in svgelements.test.ts, also
 * those that are known to fail. Pass `coreSamples()` to `runSvgelementsCheck` in web/src/engine/e2e_svgelements.ts.
 */
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";

const load = (name: string): any =>
  JSON.parse(
    gunzipSync(readFileSync(new URL(`../../../tests/fixtures/${name}.json.gz`, import.meta.url))).toString("utf8"),
  );

/** Sample numbers by reference file. */
export const CORE = {
  // These fail with at least one set of functions of the evaluation (svgelements_math/evaluate.test.ts).
  "svgelements/paths": [215, 216, 222, 223, 228, 240, 351, 640, /* upstream arc tests */ 198, 206, 213],
  "svgelements/shapes": [205, 261, /* Rect, Circle, rotated Ellipse */ 2, 24, 45],
  "svgelements/documents": [139, 244, 426],
  "svgelements/transforms": [58, 94, 111, 127],
  // Huge radii that fail in Node, then passing samples of each kind: huge, rotated and near sqrt(1 - x).
  "svgelements_extra/paths": [
    0, 8, 13, 25, 26, 32, 37, 41, 42, 46, 47, 52, 54, 56, 61, 64, 1, 80, 90, 100, 160, 170, 180, 190, 200,
  ],
  "svgelements_extra/documents": [0, 2], // the default vectorizer output and an upstream image
};

/** Adds all files of common/svg. */
export function coreSamples(): string {
  const samples = Object.entries(CORE).flatMap(([file, indices]) => {
    const data = load(file);
    const items: any[] = data.cases ?? data;
    const common = file === "svgelements/documents"
      ? items.flatMap((item, index) => /\.svg$/.test(item.name) ? [index] : [])
      : [];
    return [...indices, ...common].map((index) => ({
      name: `${file} ${index}`,
      section: file.split("/")[1],
      item: items[index],
      options: data.options,
    }));
  });
  return JSON.stringify(samples);
}
