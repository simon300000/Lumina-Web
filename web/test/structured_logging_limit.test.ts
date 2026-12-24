// SPDX-License-Identifier: AGPL-3.0-only
// The log store keeps the newest lines up to a size in bytes (see `logLimits`), not a number of lines.
import { afterEach, beforeEach, expect, it } from "vitest";
import { type LogRecord, databaseLogSink, flushLogs, logLimits } from "../src/api/structured_logging";
import { transaction } from "../src/engine/db";

const saved = { ...logLimits };

beforeEach(async () => {
  await transaction("logs", "readwrite", (tx) => tx.delete("logs", IDBKeyRange.lowerBound(0)));
});

afterEach(() => {
  Object.assign(logLimits, saved);
});

const stored = () => transaction("logs", "readonly", (tx) => tx.getAll<LogRecord>("logs"));

it("deletes the oldest lines when the log is larger than its limit in bytes", async () => {
  // Each line is 10 bytes with its newline; "é" has two bytes in UTF-8.
  Object.assign(logLimits, { maxBytes: 45, trimEveryBytes: 1 });
  for (const text of ["line 0001", "line 0002", "line 0003", "line 0004", "liné 005", "line 0006"]) {
    databaseLogSink(text, "DEBUG");
  }
  await flushLogs();
  expect((await stored()).map((record) => record.text)).toEqual(["line 0003", "line 0004", "liné 005", "line 0006"]);

  databaseLogSink("line 0007", "DEBUG");
  await flushLogs();
  expect((await stored()).map((record) => record.text)).toEqual(["line 0004", "liné 005", "line 0006", "line 0007"]);
});

it("keeps more than the old limit of 20,000 lines when they fit", async () => {
  Object.assign(logLimits, { maxBytes: 50 * 1024 * 1024, trimEveryBytes: 1 });
  for (let index = 0; index < 20_500; index++) databaseLogSink(`line ${index}`, "DEBUG");
  await flushLogs();
  expect(await stored()).toHaveLength(20_500);
}, 30_000);
