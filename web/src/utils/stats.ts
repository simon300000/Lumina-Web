// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) utils/stats.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// Usage statistics (a local counter). `output/lumina_stats.txt` becomes the `kv` row of the same name with
// the same `key:value` lines. The counts never leave the browser. `increment` reads and writes in one IndexedDB
// transaction, so overlapping tasks and tabs cannot lose a count (Python's read-then-write could). It works in
// the engine and in compute Workers. Like the original, storage errors are ignored without a log line. A failed
// write keeps the stored counts. Counts above 2^53 cannot be represented.
// Not ported: `clear_cache`, `get_cache_size`, `clear_output`, `get_output_size`: they walk the output folders
// of a server, which do not exist here, and nothing in the API calls them (`/api/system/clear-cache` has its
// own implementation in `api/routers/system.ts`).
import { type Transaction, transaction } from "../engine/db";
import { OSError, ValueError } from "../engine/errors";
import { pyIntNumber } from "../lib/py_builtins";

/** Where `Stats._file` was: `OUTPUT_DIR/lumina_stats.txt`. */
export const STATS_KEY = "output/lumina_stats.txt";

/** Like a Python dict, this keeps the order of all keys and has no inherited names such as `constructor`. */
type Counts = Map<string, number>;

const defaults = (): Counts => new Map([["calibrations", 0], ["extractions", 0], ["conversions", 0]]);

/** `Stats._load` without the read: a missing file or a bad number gives the default counts. */
function parse(text: unknown): Counts {
  if (typeof text !== "string") return defaults();
  try {
    const result: Counts = new Map();
    // Python also reads "\r" and "\r\n" as line ends. A line is used when it contains ":".
    for (const line of text.split(/\r\n|\r|\n/)) {
      if (!line.includes(":")) continue;
      const parts = line.split(":");
      result.set(parts[0], pyIntNumber(parts[1]));
    }
    return result;
  } catch (error) {
    if (error instanceof ValueError) return defaults();
    throw error;
  }
}

async function load(tx: Transaction): Promise<Counts> {
  return parse((await tx.get<{ value: unknown }>("kv", STATS_KEY))?.value);
}

async function save(tx: Transaction, data: Counts): Promise<void> {
  await tx.put("kv", { key: STATS_KEY, value: [...data].map(([key, value]) => `${key}:${value}\n`).join("") });
}

/** `except Exception: pass` around the file access. Other errors are bugs. */
async function ignoreStorageErrors(access: () => Promise<void>): Promise<void> {
  try {
    await access();
  } catch (error) {
    if (!(error instanceof OSError || error instanceof DOMException)) throw error;
  }
}

export const Stats = {
  /** Add one to a counter and return the new value, even if it could not be saved. */
  async increment(key: string): Promise<number> {
    const add = (data: Counts): number => {
      const value = (data.get(key) ?? 0) + 1;
      data.set(key, value);
      return value;
    };
    let value = add(defaults()); // The result if the counts cannot be read.
    await ignoreStorageErrors(() => transaction("kv", "readwrite", async (tx) => {
      const data = await load(tx);
      value = add(data);
      await save(tx, data);
    }));
    return value;
  },

  async getAll(): Promise<Record<string, number>> {
    let data = defaults();
    await ignoreStorageErrors(async () => {
      data = await transaction("kv", "readonly", load);
    });
    return Object.fromEntries(data);
  },

  /** Reset all counters to zero. */
  async resetAll(): Promise<Record<string, number>> {
    const data = defaults();
    await ignoreStorageErrors(() => transaction("kv", "readwrite", (tx) => save(tx, data)));
    return Object.fromEntries(data);
  },
};
