// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/calibration.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Only the colour selections that LUTs use: get_top_1296_colors(), get_top_1296_colors_rybw() and
// select_extended_1444_colors(). The rest of calibration.py belongs to the calibration module.
//
// get_top_1296_colors() reads the bundled assets/smart_6color_stacks.npy. Upstream recomputes the selection only if
// that file cannot be read or is invalid. The site publishes the fixed file, and a file that cannot be loaded is a
// ResourceLoadError (HTTP 503), not an OSError, so that fallback cannot run here and is not ported.
import { getLogger } from "../api/structured_logging";
import { ValueError } from "../engine/errors";
import { readStaticData } from "../engine/static_data";
import { loadNpy } from "../lib/npy";
import { PrinterConfig } from "../config/printer_config";

const log = getLogger("core.calibration");

const SMART_6COLOR_STACKS = "assets/smart_6color_stacks.npy";

/** The 1296 selected 6-colour stacks, bottom to top. */
export async function getTop1296Colors(): Promise<number[][]> {
  const stacks = loadNpy(await readStaticData(SMART_6COLOR_STACKS));
  const [rows, columns] = stacks.shape;
  if (stacks.shape.length !== 2 || rows !== 1296 || columns !== PrinterConfig.COLOR_LAYERS) {
    throw new ValueError(`smart_6color_stacks.npy has shape (${stacks.shape.join(", ")}), expected (1296, 5)`);
  }
  if (!/^u?int\d+$/.test(stacks.dtype)) {
    throw new ValueError(`smart_6color_stacks.npy dtype must be integer, got ${stacks.dtype}`);
  }
  const values = Array.from(stacks.data as ArrayLike<number | bigint>, Number);
  if (values.some((value) => value < 0 || value >= 6)) {
    throw new ValueError("smart_6color_stacks.npy material indices must be in [0, 5]");
  }
  log.info("Loaded selected 6-color stacks", {
    event: "selected_6color_stacks_loaded", stack_count: rows, path: SMART_6COLOR_STACKS,
  });
  return Array.from({ length: rows! }, (_, row) => values.slice(row * columns!, (row + 1) * columns!));
}

/** The RYBW 6-colour system uses the same selection as CMYW. */
export async function getTop1296ColorsRybw(): Promise<number[][]> {
  log.info("Using unified CMYW Smart1296 recipes for RYBW", { event: "smart1296_rybw_unified_recipes_used" });
  return getTop1296Colors();
}

const EXTENDED_FILAMENTS: Record<number, { rgb: [number, number, number]; td: number }> = {
  0: { rgb: [255, 255, 255], td: 5.0 },
  1: { rgb: [220, 20, 60], td: 4.0 },
  2: { rgb: [255, 230, 0], td: 6.0 },
  3: { rgb: [0, 100, 240], td: 2.0 },
  4: { rgb: [20, 20, 20], td: 0.6 },
};

/**
 * The 1444 stacks of the 5-colour extended (6-layer) system: KWWWWW, then the candidates (R, Y or B on top of
 * each base stack) whose simulated colour is at least 8 away from all selected ones, then the rest in order.
 */
export function selectExtended1444Colors(base1024Stacks: readonly (readonly number[])[]): number[][] {
  log.info("Selecting 5-color extended colors", {
    event: "five_color_extended_selection_started", candidate_count: 3073, target_count: 1444,
  });
  const alphas = new Map<number, number>();
  for (const [id, { td }] of Object.entries(EXTENDED_FILAMENTS)) {
    const bd = td / 10.0;
    alphas.set(Number(id), bd > 0 ? Math.min(1.0, PrinterConfig.LAYER_HEIGHT / bd) : 1.0);
  }
  // Bottom-to-top alpha blending over a white backing, then `astype(np.uint8)` (truncation).
  const simulate = (stack: readonly number[]): number[] => {
    let current = [255, 255, 255];
    for (const id of [...stack].reverse()) {
      const rgb = EXTENDED_FILAMENTS[id]!.rgb;
      const a = alphas.get(id)!;
      current = current.map((value, i) => rgb[i]! * a + value * (1.0 - a));
    }
    return current.map((value) => Math.trunc(value) & 0xff);
  };

  const candidates: { stack: number[]; rgb: number[] }[] = [];
  for (const base of base1024Stacks) {
    for (const top of [1, 2, 3]) {
      const stack = [top, ...base];
      candidates.push({ stack, rgb: simulate(stack) });
    }
  }
  const special = [4, 0, 0, 0, 0, 0];
  candidates.push({ stack: special, rgb: simulate(special) });
  log.info("5-color extended candidates generated", {
    event: "five_color_extended_candidates_generated", candidate_count: candidates.length,
  });

  const target = 1444;
  const selected = [{ stack: special, rgb: simulate(special) }];
  const keys = new Set([special.join(",")]);
  log.info("Pre-selected KWWWWW special case", { event: "five_color_extended_special_case_selected", recipe: "KWWWWW" });
  log.info("Starting 5-color extended greedy selection", {
    event: "five_color_extended_greedy_selection_started", rgb_distance_threshold: 8,
  });
  for (const candidate of candidates) {
    if (selected.length >= target) break;
    const key = candidate.stack.join(",");
    if (keys.has(key)) continue;
    // norm(int RGB difference) < 8, which for integers is a squared distance below 64.
    const near = selected.some(({ rgb }) =>
      (rgb[0]! - candidate.rgb[0]!) ** 2 + (rgb[1]! - candidate.rgb[1]!) ** 2 + (rgb[2]! - candidate.rgb[2]!) ** 2 < 64);
    if (!near) {
      selected.push(candidate);
      keys.add(key);
    }
  }
  log.info("5-color extended greedy selection completed", {
    event: "five_color_extended_greedy_selection_done", selected_count: selected.length,
  });
  if (selected.length < target) {
    log.info("Filling remaining 5-color extended color slots", {
      event: "five_color_extended_remaining_slots_filled", remaining_count: target - selected.length,
    });
    for (const candidate of candidates) {
      if (selected.length >= target) break;
      const key = candidate.stack.join(",");
      if (keys.has(key)) continue;
      selected.push(candidate);
      keys.add(key);
    }
  }
  log.info("5-color extended selection completed", {
    event: "five_color_extended_selection_done", selected_count: selected.length,
  });
  return selected.slice(0, target).map(({ stack }) => stack);
}
