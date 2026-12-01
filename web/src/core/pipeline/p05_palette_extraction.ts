// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/pipeline/p05_palette_extraction.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

import { getLogger } from "../../api/structured_logging";
import { pyGetItem } from "../../lib/py_builtins";
import { pyFloat } from "../../lib/python_json";
import { setDefault, setItem } from "./pipeline_context";
import { extractColorPalette } from "./pipeline_utils";

const log = getLogger("core.pipeline.p05_palette_extraction");

/**
 * P05: puts the colour palette of `ctx.cache` in `cache.color_palette`. The ctx is changed and returned.
 * A missing `cache` is a KeyError.
 */
export function run<T extends Record<string, any>>(ctx: T): T {
  const t0 = performance.now();
  const cache = pyGetItem(ctx, "cache");

  const colorPalette = extractColorPalette(cache);
  setItem(cache, "color_palette", colorPalette);

  setItem(ctx, "cache", cache);
  const elapsed = (performance.now() - t0) / 1000;
  setItem(setDefault(ctx, "_preview_timings", {}), "p05_s", pyFloat(elapsed));
  log.debug(`palette_extraction done: ${elapsed.toFixed(3)}s`, {
    event: "p05_palette_extraction_done",
    duration_ms: Math.round(elapsed * 1000 * 1000) / 1000,
    count: colorPalette.length,
  });
  return ctx;
}
