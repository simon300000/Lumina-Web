// SPDX-License-Identifier: AGPL-3.0-only
// Pixel comparison of two vectorizer SVG files. Pixels come from one fixed renderer: resvg 2.6.2.

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { initWasm, Resvg } from "@resvg/resvg-wasm";

export interface Difference {
  /** Mean absolute RGB difference on white, 0..1 */
  meanPixel: number;
  /** Pixels where a channel differs by more than 32 of 255 */
  badPixels: number;
  /** Pixels where one side is opaque (alpha >= 128) and the other is not */
  outline: number;
}

/** The limits of the 0.2.0 tests. They were chosen before the first WebAssembly result existed. */
export const LIMITS: Difference = { meanPixel: 0.005, badPixels: 0.01, outline: 0.002 };

let ready: Promise<void> | undefined;
export function initRenderer(): Promise<void> {
  const path = createRequire(import.meta.url).resolve("@resvg/resvg-wasm/index_bg.wasm");
  return (ready ??= initWasm(readFileSync(path)));
}

/** Premultiplied RGBA at the size of the SVG. */
function render(svg: string, width: number, height: number): Uint8Array {
  const resvg = new Resvg(svg, { font: { loadSystemFonts: false }, fitTo: { mode: "original" } });
  const image = resvg.render();
  if (image.width !== width || image.height !== height) throw new Error("unexpected render size");
  const pixels = image.pixels.slice();
  image.free();
  resvg.free();
  return pixels;
}

export function compare(expected: string, actual: string, width: number, height: number): Difference {
  const [a, b] = [render(expected, width, height), render(actual, width, height)];
  let sum = 0;
  let bad = 0;
  let outline = 0;
  for (let i = 0; i < a.length; i += 4) {
    // Over white: premultiplied color + (255 - alpha).
    let worst = 0;
    for (let c = 0; c < 3; c++) {
      const d = Math.abs(a[i + c] - a[i + 3] - (b[i + c] - b[i + 3]));
      sum += d;
      worst = Math.max(worst, d);
    }
    if (worst > 32) bad++;
    if (a[i + 3] >= 128 !== b[i + 3] >= 128) outline++;
  }
  const pixels = width * height;
  return { meanPixel: sum / (pixels * 3 * 255), badPixels: bad / pixels, outline: outline / pixels };
}
