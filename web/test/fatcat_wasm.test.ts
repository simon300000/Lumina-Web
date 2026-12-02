// SPDX-License-Identifier: AGPL-3.0-only
// Tolerance: exact. Returned text must be identical byte for byte; functions that return a dict in
// Python are compared as sorted Python JSON text, so 1 and 1.0 differ. Error types, messages and
// details must also be identical, except for one documented 32-bit difference below.
// Reference: tests/fixtures/fatcat/calls.json.gz from tools/oracle/gen_fatcat.py (the 0.1.11 wheel,
// built from 08cf530).
import { createHash } from "node:crypto";
import { gunzipSync, gzipSync } from "fflate";
import { beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { ValueError } from "../src/engine/errors.ts";
import { pyJsonDumps, pyJsonLoads } from "../src/lib/python_json.ts";
import { type Fatcat, createFatcat, loadFatcat } from "../src/wasm/fatcat.ts";
import { fixtureBytes } from "./support/threemf.ts";

const SORTED = { ensureAscii: false, sortKeys: true } as const;
const DICT_RESULT = new Set(["native_project_source", "list_native_fields", "resolve_project_materials"]);
const DICT_REQUEST = new Set(["native_project_source", "resolve_project_materials"]);

interface Outcome { sha256?: string; length?: number; error?: string; message?: string; detail?: unknown }

describe("fatcat WASM", () => {
  let fatcat: Fatcat;
  beforeAll(async () => {
    fatcat = await loadFatcat();
  });

  it("matches every recorded call of the Python package", () => {
    const reference = pyJsonLoads(new TextDecoder().decode(gunzipSync(fixtureBytes("fatcat/calls.json.gz")))) as any;
    expect([reference.version, reference.revision]).toEqual(["0.1.11", "08cf5302a73326df0748c15ae265127a4d295798"]);
    expect(reference.steps.length).toBeGreaterThan(1500);
    const results: (string | null)[] = [];
    const different: unknown[] = [];
    const names = new Set<string>();
    for (const [name, args, outcome] of reference.steps as [string, any[], Outcome][]) {
      names.add(name);
      const actual = args.map((arg) => {
        if (arg === null || typeof arg !== "object" || !("$" in arg)) return arg;
        const text = results[arg.$]!;
        if (!arg.key) return text;
        const value = (pyJsonLoads(text) as any)[arg.key];
        return typeof value === "string" ? value : pyJsonDumps(value, { ensureAscii: false });
      }).map((arg) => (arg !== null && typeof arg === "object" ? arg.valueOf() : arg));
      if (DICT_REQUEST.has(name)) {
        actual[0] = pyJsonDumps(pyJsonLoads(actual[0]), { ...SORTED, separators: [",", ":"] });
      }
      const method = name.replace(/_(\w)/g, (_, letter: string) => letter.toUpperCase());
      let text: string | null = null;
      let got: Outcome;
      try {
        text = (fatcat as any)[method](...actual) ?? "";
        if (DICT_RESULT.has(name)) text = pyJsonDumps(pyJsonLoads(text!), SORTED);
        got = {
          sha256: createHash("sha256").update(text!, "utf8").digest("hex"),
          length: [...text!].length,
        };
      } catch (error: any) {
        got = { error: error.name, message: error.message };
        if (error.detail !== undefined) got.detail = error.detail;
      }
      results.push(text);
      if (pyJsonDumps(got, SORTED) !== pyJsonDumps(outcome, SORTED) && different.length < 10) {
        different.push({ step: results.length - 1, name, args: pyJsonDumps(args).slice(0, 300), got, outcome });
      }
    }
    expect(different).toEqual([]);
    expect(names.size).toBe(20);
  }, 600_000);

  it("rejects an extruder number that does not fit in 32 bits instead of truncating it", () => {
    // A 64-bit build fails to allocate the slots; both report it as a ValueError.
    const xml = (extruder: string) => '<config><object id="1"><part id="2"><metadata key="name" value="x"/>' +
      `<metadata key="extruder" value="${extruder}"/></part></object></config>`;
    const request = '{"slicer_id":"BambuStudio"}';
    for (const extruder of ["4294967297", "9223372036854775807"]) {
      expect(() => fatcat.extractSourceMaterialSlots("{}", xml(extruder), request)).toThrow(ValueError);
    }
    expect(fatcat.metadataTarget("BambuStudio")).toContain("BambuStudio");
  });

  it("refuses incomplete or changed data before any call", async () => {
    const packed = new Uint8Array(readFileSync(new URL("../../build/wasm/fatcat/fatcat-data.bin", import.meta.url)));
    const changed = packed.slice();
    changed[changed.length >> 1]! ^= 1;
    await expect(createFatcat(changed)).rejects.toThrow(/Fat Cat data/);
    await expect(createFatcat(packed.subarray(0, packed.length - 1000))).rejects.toThrow(/Fat Cat data/);
    const pack = gunzipSync(packed);
    // Valid gzip, but the last file lost its final byte.
    await expect(createFatcat(gzipSync(pack.subarray(0, pack.length - 1)))).rejects.toThrow(/does not match/);
  });
});
