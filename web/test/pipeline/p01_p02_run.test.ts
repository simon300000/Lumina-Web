// SPDX-License-Identifier: AGPL-3.0-only
// P01 then P02 (run) against the saved preview steps of the raster cases in tests/fixtures/raster
// (unchanged): every value that upstream ec3df716's P01 and P02 changed, level E. The recorder wrote dict keys
// as text, so Maps and int keys are compared as text keys. LUT files are stored as luts/<name> (storage paths
// have two parts), so LUT paths are compared without their "common/" prefix.
import { readFileSync, readdirSync } from "node:fs";
import { beforeAll, expect, test } from "vitest";
import { run as runP01 } from "../../src/core/pipeline/p01_preview_validation.ts";
import { run as runP02 } from "../../src/core/pipeline/p02_lut_metadata.ts";
import { openFileWriter } from "../../src/engine/storage.ts";
import { PyFloat } from "../../src/lib/python_json.ts";

const fixtures = new URL("../../../tests/fixtures/", import.meta.url);
const names = readdirSync(new URL("raster/", fixtures)).filter((f) => f.endsWith(".npz")).map((f) => f.slice(0, -4));

beforeAll(async () => {
  const dir = new URL("common/luts/", fixtures);
  for (const file of readdirSync(dir)) {
    const writer = await openFileWriter(`luts/${file}`);
    writer.write(new Uint8Array(readFileSync(new URL(file, dir))));
    await writer.close();
  }
});

function plain(value: any): any {
  if (value instanceof Map) return Object.fromEntries([...value].map(([k, v]) => [String(k), plain(v)]));
  if (ArrayBuffer.isView(value)) return Array.from(value as any, (v: any) => Number(v));
  if (Array.isArray(value)) return value.map(plain);
  if (typeof value === "bigint") return Number(value);
  if (value instanceof PyFloat) return value.value;
  if (value !== null && typeof value === "object") {
    if (typeof value.toDict === "function") return plain(value.toDict());
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, plain(v)]));
  }
  return value;
}

const unprefix = (value: unknown) => String(value).replace(/^common\//, "");

test.each(names)("%s", async (name) => {
  const { steps } = JSON.parse(readFileSync(new URL(`raster/${name}.json`, fixtures), "utf8")).preview;
  const changed = (step: string) => structuredClone(steps.find((s: any) => s.step === step).changed);
  const ctx: Record<string, any> = changed("input");
  ctx.lut_path = unprefix(ctx.lut_path);
  await runP01(ctx);
  const p01 = changed("P01");
  p01.actual_lut_path = unprefix(p01.actual_lut_path);
  expect(Object.fromEntries(Object.keys(p01).map((key) => [key, plain(ctx[key])]))).toEqual(p01);
  await runP02(ctx);
  const p02 = changed("P02");
  if (p02.lut_metadata?.native_model_package_path) {
    p02.lut_metadata.native_model_package_path = unprefix(p02.lut_metadata.native_model_package_path);
  }
  expect(Object.fromEntries(Object.keys(p02).map((key) => [key, plain(ctx[key])]))).toEqual(p02);
});
