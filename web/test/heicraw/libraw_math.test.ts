// SPDX-License-Identifier: AGPL-3.0-only
// The records in macos_math.h must match its tables. native/wasm/libraw/build.sh also checks that the
// results of Emscripten have not changed, and `gen_math.sh --check` compares with macOS.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, test } from "vitest";

const header = readFileSync(new URL("../../../native/wasm/libraw/macos_math.h", import.meta.url), "utf8");

test("macos_math.h names the versions that it was made with", () => {
  for (const key of ["macos", "clang", "emscripten"]) {
    expect(header).toMatch(new RegExp(`^// ${key}: .*\\d+\\.\\d+`, "m"));
  }
  for (const key of ["macos", "webassembly"]) {
    expect(header).toMatch(new RegExp(`^// ${key}-results-sha256: [0-9a-f]{64}$`, "m"));
  }
});

test.each([
  ["ahd_cbrt", 65536, 447, 445],
  ["dng_pow", 2304, 5, 5],
  ["green_log", 2139095039, 38, 38],
])("macos_%s", (name, inputs, different, entries) => {
  const [, recordInputs, recordDifferent, recordEntries, sha256, table] = header.match(new RegExp(
    `^// ${name}: .*\\n// inputs: (\\d+), different: (\\d+), entries: (\\d+), sha256: (\\w+)\\n`
    + `static const struct .* macos_${name}\\[\\] = \\{\\n([^;]*)\\n\\};$`, "m",
  ))!;
  expect([recordInputs, recordDifferent, recordEntries].map(Number)).toEqual([inputs, different, entries]);
  expect(createHash("sha256").update(table).digest("hex")).toBe(sha256);
  const rows = [...table.matchAll(/^ {4}\{(\d+)u?, -?0x1(?:\.[0-9a-f]+)?p[-+]\d+f?\},$/gm)].map((row) => Number(row[1]));
  expect(rows).toHaveLength(entries);
  expect(table.split("\n")).toHaveLength(entries);
  expect(new Set(rows).size).toBe(entries);
  // powf(r, 1/3) is only used above 0.008856: 276 and 519 are different too, but not used.
  if (name === "ahd_cbrt") expect(rows.every((i) => Math.fround(i / 65535) > Math.fround(0.008856) && i < 65536)).toBe(true);
});
