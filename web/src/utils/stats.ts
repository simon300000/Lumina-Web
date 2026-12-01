// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) utils/stats.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// Usage statistics (a local counter). `output/lumina_stats.txt` becomes the `kv` row of the same name with
// the same `key:value` lines. The counts never leave the browser. `increment` is one IndexedDB transaction, so
// two tabs cannot lose a count (Python's read-then-write could).
// Not ported: `clear_cache`, `get_cache_size`, `clear_output`, `get_output_size`: they walk the output folders
// of a server, which do not exist here, and nothing in the API calls them (`/api/system/clear-cache` has its
// own implementation in `api/routers/system.ts`).
import { transaction } from "../engine/db";

/** Where `Stats._file` was: `OUTPUT_DIR/lumina_stats.txt`. */
export const STATS_KEY = "output/lumina_stats.txt";

type Counts = Record<string, number>;

const DEFAULTS = (): Counts => ({ calibrations: 0, extractions: 0, conversions: 0 });

/** Python `int(text)` for the values this file can hold; throws like Python for anything else. */
function pyInt(text: string): number {
  if (!/^\s*[+-]?\d+(_\d+)*\s*$/.test(text)) throw new Error(`invalid literal for int() with base 10: ${text}`);
  return Number(text.replaceAll("_", "").trim());
}

/** `Stats._load`: any problem gives the default counts. */
function parse(text: unknown): Counts {
  try {
    if (typeof text !== "string") return DEFAULTS();
    // `readlines()` keeps the line ends; a line is used when it contains ":".
    const result: Counts = {};
    for (const line of text.match(/[^\n]*\n|[^\n]+/g) ?? []) {
      if (!line.includes(":")) continue;
      const parts = line.split(":");
      result[parts[0]] = pyInt(parts[1]);
    }
    return result;
  } catch {
    return DEFAULTS();
  }
}

function serialize(data: Counts): string {
  return Object.entries(data).map(([key, value]) => `${key}:${value}\n`).join("");
}

export const Stats = {
  /** Add one to a counter and return the new value. */
  async increment(key: string): Promise<number> {
    return transaction("kv", "readwrite", async (tx) => {
      const row = await tx.get<{ value: unknown }>("kv", STATS_KEY);
      const data = parse(row?.value);
      data[key] = (data[key] ?? 0) + 1;
      await tx.put("kv", { key: STATS_KEY, value: serialize(data) });
      return data[key];
    });
  },

  async getAll(): Promise<Counts> {
    const row = await transaction("kv", "readonly", (tx) => tx.get<{ value: unknown }>("kv", STATS_KEY));
    return parse(row?.value);
  },

  /** Reset all counters to zero. */
  async resetAll(): Promise<Counts> {
    const data = DEFAULTS();
    await transaction("kv", "readwrite", (tx) => tx.put("kv", { key: STATS_KEY, value: serialize(data) }));
    return data;
  },
};
