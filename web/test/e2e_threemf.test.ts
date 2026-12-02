// SPDX-License-Identifier: AGPL-3.0-only
// The check of tests/e2e/threemf.spec.ts in Node. Its 3MF must be the first Python reference of
// tests/fixtures/threemf/cases.json.gz, and its hashes are the ones every browser must give
// (tests/fixtures/threemf/web-output.json).
import { readFileSync } from "node:fs";
import { gunzipSync } from "fflate";
import { expect, test } from "vitest";
import { runThreemfCheck } from "../src/engine/e2e_threemf.ts";
import { describePackage } from "./support/threemf_package.ts";
import { fixtureBytes } from "./support/threemf.ts";

const reference = JSON.parse(new TextDecoder().decode(gunzipSync(fixtureBytes("threemf/cases.json.gz")))) as any;
const expected = JSON.parse(readFileSync(
  new URL("../../tests/fixtures/threemf/web-output.json", import.meta.url), "utf8")) as any;

test("the browser check gives the Python 3MF and the expected hashes", async () => {
  const { bytes, scope: _scope, ...result } = await runThreemfCheck({ keepBytes: true });
  const item = reference.cases[0];
  expect(item.name).toBe("device BambuStudio:bbl:bambu-lab-a1:0.2");
  expect(await describePackage(new Uint8Array(bytes!))).toEqual(item.expected);
  expect(result).toEqual(expected);
}, 120_000);
