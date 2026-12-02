// SPDX-License-Identifier: AGPL-3.0-only
// Reference: stats_more.json, from tools/oracle/gen_services_system.py (the original utils/stats.py). Its "stats_more"
// comment has the rules for failed reads and writes. Level E (exact).
// Overlapping calls: N calls that start at 0 return 1 to N, each exactly once, and the stored count is N.
import { readFileSync } from "node:fs";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { handleRequest } from "../src/api/app";
import { workerPool } from "../src/api/dependencies";
import { closeDatabase, getValue, setValue, transaction } from "../src/engine/db";
import { STATS_KEY, Stats } from "../src/utils/stats";

interface Call { result: unknown; printed: string; logged: string[]; file_after: string | null; next_increment: number }
interface Failure {
  failure: "open_error" | "write_error" | "close_error" | "read_error" | "both_errors";
  file: string | null; calls: Record<string, Call>; route: { status: number; body: unknown };
}
const reference = JSON.parse(readFileSync(
  new URL("../../tests/fixtures/services/system/stats_more.json", import.meta.url), "utf8",
)) as {
  load: {
    name: string; file: string; all: [string, number][]; keys: string[];
    increments: { result: number }[]; file_after: string;
  }[];
  failures: Failure[];
};

async function putFile(text: string | null): Promise<void> {
  if (text !== null) return setValue(STATS_KEY, text);
  await transaction("kv", "readwrite", (tx) => tx.delete("kv", STATS_KEY));
}
const getFile = async (): Promise<string | null> => (await getValue<string>(STATS_KEY)) ?? null;
const oneTo = (count: number): number[] => Array.from({ length: count }, (_, index) => index + 1);
const sorted = (values: number[]): number[] => [...values].sort((a, b) => a - b);

async function getStats(): Promise<{ status: number; body: unknown }> {
  const response = await handleRequest({
    method: "GET", path: "/api/system/stats", query: new URLSearchParams(), headers: new Headers(), body: null,
    signal: new AbortController().signal,
  });
  return { status: response.status, body: JSON.parse(response.body as string) as unknown };
}

beforeAll(() => workerPool.start());
beforeEach(() => putFile(null));
afterEach(() => vi.restoreAllMocks());

describe("file contents", () => {
  it.each(reference.load.map((c) => [c.name, c] as const))("%s", async (_name, expected) => {
    await putFile(expected.file);
    expect(new Map(Object.entries(await Stats.getAll()))).toEqual(new Map(expected.all));
    for (const [index, key] of expected.keys.entries()) {
      expect(await Stats.increment(key)).toBe(expected.increments[index].result);
    }
    expect(await getFile()).toBe(expected.file_after);
  });
});

describe("failed reads and writes", () => {
  const quota = () => new DOMException("full", "QuotaExceededError");

  /** Make the storage fail like the file did. */
  function inject(failure: Failure["failure"]): void {
    const { get, put } = IDBObjectStore.prototype;
    if (failure === "both_errors") {
      vi.spyOn(IDBDatabase.prototype, "transaction").mockImplementation(() => {
        throw new DOMException("closed", "InvalidStateError");
      });
    } else if (failure === "read_error") {
      vi.spyOn(IDBObjectStore.prototype, "get").mockImplementation(function (this: IDBObjectStore, key) {
        const request = get.call(this, key);
        this.transaction.abort();
        return request;
      });
    } else {
      vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (this: IDBObjectStore, ...args) {
        // The write is refused at once, or the transaction fails before or after the write.
        if (failure === "open_error") throw quota();
        const request = put.apply(this, args);
        if (failure === "write_error") this.transaction.abort();
        else request.addEventListener("success", () => this.transaction.abort());
        return request;
      });
    }
  }

  const calls: Record<string, () => Promise<unknown>> = {
    increment_conversions: () => Stats.increment("conversions"),
    increment_other: () => Stats.increment("other"),
    get_all: () => Stats.getAll(),
    reset_all: () => Stats.resetAll(),
  };

  const cases = reference.failures.flatMap((c) =>
    Object.entries(c.calls).map(([name, call]) => [`${c.failure}, ${c.file === null ? "no" : "with"} file, ${name}`, c, name, call] as const));

  it.each(cases)("%s", async (_title, c, name, expected) => {
    await putFile(c.file);
    const output = [
      ...(["debug", "log", "info", "warn", "error"] as const).map((level) => vi.spyOn(console, level)),
      vi.spyOn(process.stdout, "write"), vi.spyOn(process.stderr, "write"),
    ];
    inject(c.failure);
    const result = await calls[name]();
    const printed = output.flatMap((spy) => spy.mock.calls);
    vi.restoreAllMocks();

    expect(result).toEqual(expected.result);
    expect({ printed: expected.printed, logged: expected.logged }).toEqual({ printed: "", logged: [] });
    expect(printed).toEqual([]);
    expect(await transaction("logs", "readonly", (tx) => tx.getAll("logs"))).toEqual([]);
    // `reset_all` does not read, so a failed read does not stop it.
    if (c.failure === "read_error" && name === "reset_all") {
      expect(await getFile()).toBe(expected.file_after);
      expect(await Stats.increment("conversions")).toBe(expected.next_increment);
      return;
    }
    // The original only empties or replaces the file in some cases. The browser always keeps it.
    expect(await getFile()).toBe(c.file);
    const comparable = c.failure === "open_error" || c.failure === "both_errors";
    if (comparable) expect(expected.file_after).toBe(c.file);
    expect(await Stats.increment("conversions")).toBe(comparable ? expected.next_increment : c.file === null ? 1 : 6);
  });

  it.each(reference.failures.map((c) => [`${c.failure}, ${c.file === null ? "no" : "with"} file`, c] as const))(
    "GET /api/system/stats: %s", async (_title, c) => {
      await putFile(c.file);
      inject(c.failure);
      expect(await getStats()).toEqual(c.route);
    });

  it("returns a value when the database cannot be opened, and counts again later", async () => {
    await putFile("conversions:5\n");
    await closeDatabase();
    vi.spyOn(indexedDB, "open").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    expect(await Stats.increment("conversions")).toBe(1);
    expect(await Stats.getAll()).toEqual({ calibrations: 0, extractions: 0, conversions: 0 });
    vi.restoreAllMocks();
    expect(await Stats.increment("conversions")).toBe(6);
  });

  it("does not hide bugs", async () => {
    vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(() => {
      throw new TypeError("bug");
    });
    await expect(Stats.increment("conversions")).rejects.toThrow(TypeError);
  });
});

describe("overlapping calls", () => {
  it("counts each call of the tasks once", async () => {
    const results = await Promise.all(Array.from({ length: 8 }, () =>
      workerPool.submit("e2e.stats", { key: "conversions", count: 25 })));
    expect(sorted(results.flatMap((result) => result.values))).toEqual(oneTo(200));
    expect(await getStats()).toEqual({ status: 200, body: { calibrations: 0, extractions: 0, conversions: 200 } });
  });

  it("counts each call once when two database connections overlap, like two tabs", async () => {
    vi.resetModules();
    const other = await import("../src/utils/stats");
    const otherDb = await import("../src/engine/db");
    expect(other.Stats).not.toBe(Stats);
    const open = vi.spyOn(indexedDB, "open");
    try {
      const keys = ["conversions", "calibrations", "extractions"];
      const values = await Promise.all(keys.flatMap((key) => [Stats, other.Stats].map((stats) =>
        Promise.all(Array.from({ length: 50 }, () => stats.increment(key))))));
      expect(open).toHaveBeenCalledTimes(1); // The other module has its own connection.
      for (const index of keys.keys()) {
        expect(sorted([...values[index * 2], ...values[index * 2 + 1]])).toEqual(oneTo(100));
      }
      expect(await Stats.getAll()).toEqual({ calibrations: 100, extractions: 100, conversions: 100 });
    } finally {
      await otherDb.closeDatabase();
    }
  });

  it("does not count failed writes of other calls", async () => {
    const failed = await workerPool.submit("e2e.stats", { key: "conversions", count: 5, abort: true });
    expect(failed.values).toEqual([1, 1, 1, 1, 1]);
    expect(await getFile()).toBeNull();
    const result = await workerPool.submit("e2e.stats", { key: "conversions", count: 5 });
    expect(sorted(result.values)).toEqual(oneTo(5));
  });
});
