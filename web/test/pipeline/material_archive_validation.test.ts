// SPDX-License-Identifier: AGPL-3.0-only
// _apply_material_archive_branch (core/pipeline/_input_validation_common.py) and S01/P01 run() with
// material_source="material_archive", on the archives of tests/fixtures/material_solver/materials written to the
// user's library as "materials/".
// Reference: tools/oracle/gen_material_archive_validation.py. Rules (at its top, fixed before the Web results; E):
// * the outcome and the value of every ctx key that the reference call added or changed are equal; the
//   MaterialParams list by directory_name, name, material_type and backing_only; timing dicts by their key names;
// * branch: the records of the logger passed in are equal (level, message, extra fields, in order); S01/P01: only
//   their WARNING records (level and message; the event when the original sets one);
// * an exception is equal by type and message.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, expect, it } from "vitest";
import { type Logger, setLogSink } from "../../src/api/structured_logging";
import { applyMaterialArchiveBranch } from "../../src/core/pipeline/input_validation_common";
import { run as runP01 } from "../../src/core/pipeline/p01_preview_validation";
import { run as runS01 } from "../../src/core/pipeline/s01_input_validation";
import { changeUserFiles } from "../../src/engine/user_files";

type Json = any;
const fixtures = fileURLToPath(new URL("../../../tests/fixtures/", import.meta.url));
const reference = JSON.parse(readFileSync(join(fixtures, "material_archive_validation/cases.json"), "utf8"));
const inputs = new Map<string, Json>([
  ...reference.inputs.branch.map(([name, ctx]: [string, Json]) => [`branch ${name}`, ctx] as const),
  ...reference.inputs.stage.flatMap(([name, ctx]: [string, Json]) =>
    ["s01", "p01"].map((kind) => [`${kind} ${name}`, ctx] as const)),
]);

function files(folder: string): string[] {
  return readdirSync(folder).flatMap((name) => {
    const path = join(folder, name);
    return statSync(path).isDirectory() ? files(path) : [path];
  });
}

beforeAll(async () => {
  const root = join(fixtures, "material_solver/materials");
  await changeUserFiles(async (changes) => {
    for (const file of files(root)) {
      await changes.write(`materials/${relative(root, file).split("\\").join("/")}`, new Uint8Array(readFileSync(file)));
    }
  });
});
afterEach(() => setLogSink(() => {}));

/** The ctx values in the generator's form. */
function plain(key: string, value: Json): Json {
  if (key === "_hifi_timings" || key === "_preview_timings") return { $keys: Object.keys(value).sort() };
  if (key === "_material_params") return { $materials: value.map((p: Json) => [p.directory_name, p.name, p.material_type, p.backing_only ?? false]) };
  // S09 and the 3MF writer take these dicts as Maps.
  if (key === "material_types") return value instanceof Map ? Object.fromEntries(value) : { $not_a_map: value };
  if (key === "preview_colors") return value instanceof Map ? intKeys(value) : { $not_a_map: value };
  if (key === "color_conf") return { ...value, preview: intKeys(value.preview) };
  return value;
}
const intKeys = (record: Json) =>
  ({ $int_keys: (record instanceof Map ? [...record] : Object.entries(record)).map(([k, v]) => [Number(k), v]) });

const caseList: [string, Json][] = reference.cases.map((c: Json) => [`${c.kind} ${c.name}`, c]);
it.each(caseList)("%s", async (label, expected) => {
  const ctx = structuredClone(inputs.get(label));
  if (ctx.modeling_mode === null && expected.kind === "s01") ctx.modeling_mode = "high-fidelity";
  if (expected.kind === "s01" && ctx.modeling_mode === undefined) ctx.modeling_mode = "high-fidelity";
  const records: Json[] = [];
  const logger: Logger = {
    debug: (message, extra = {}) => records.push({ level: "DEBUG", message, extra }),
    info: (message, extra = {}) => records.push({ level: "INFO", message, extra }),
    warning: (message, extra = {}) => records.push({ level: "WARNING", message, extra }),
    error: (message, extra = {}) => records.push({ level: "ERROR", message, extra }),
  };
  setLogSink((text, level) => {
    if (level !== "WARNING") return;
    const line = JSON.parse(text);
    records.push({ level, message: line.message, extra: line.event === "external" ? {} : { event: line.event } });
  });
  let result: Json;
  try {
    let outcome: string;
    if (expected.kind === "branch") outcome = await applyMaterialArchiveBranch(ctx, { log: logger, eventPrefix: "s01" });
    else outcome = (await (expected.kind === "s01" ? runS01 : runP01)(ctx)) === ctx ? "returned" : "other";
    result = { outcome };
  } catch (error) {
    result = { exception: [(error as Error).constructor.name, (error as Error).message] };
  }
  if (expected.exception) {
    expect(result, label).toEqual({ exception: expected.exception });
  } else {
    expect(result.outcome, label).toBe(expected.outcome);
    for (const [key, value] of Object.entries(expected.ctx)) {
      expect(key in ctx, `${label} ${key}`).toBe(true);
      expect(plain(key, ctx[key]), `${label} ${key}`).toEqual(value);
    }
  }
  const stageRecords = expected.kind === "branch" ? records : records.filter((r) => r.level === "WARNING");
  const wanted = expected.kind === "branch" ? expected.log
    : expected.log.map((r: Json) => ({ level: r.level, message: r.message, extra: "event" in r.extra ? { event: r.extra.event } : {} }));
  expect(stageRecords, `${label} log`).toEqual(wanted);
});
