// SPDX-License-Identifier: AGPL-3.0-only
// Inputs and results of tests/fixtures/merged_threemf/cases.json.gz (tools/oracle/gen_merged_threemf.py).
import { gunzipSync, unzipSync, zipSync } from "fflate";
import { expect } from "vitest";
import { PuzzleLayoutError } from "../../src/core/errors.ts";
import { newTempPath, readFile, readFileBytes, writeFile } from "../../src/engine/storage";
import { pyJsonDumps, pyJsonLoads } from "../../src/lib/python_json.ts";
import {
  type MetadataTarget, selectMetadataTarget, selectUserTemplateMetadataTarget,
} from "../../src/utils/fatcat_metadata.ts";
import { readWipeTowerPlacementWarnings } from "../../src/utils/slicer_3mf_writer.ts";
import { fixtureBytes } from "./threemf.ts";
import { describePackage, fixedUuids } from "./threemf_package.ts";

const text = new TextDecoder().decode(gunzipSync(fixtureBytes("merged_threemf/cases.json.gz")));
export const reference = JSON.parse(text) as { sources: Record<string, any>; cases: any[]; palettes: any[] };
// Results keep Python's number types.
const exact = pyJsonLoads(text) as any;

const decode = (value: string): Uint8Array => new Uint8Array(Buffer.from(value, "base64"));
const members = new Map<string, Record<string, Uint8Array>>();

function sourceMembers(name: string): Record<string, Uint8Array> {
  let result = members.get(name);
  if (result) return result;
  const spec = reference.sources[name];
  if (spec.file) result = unzipSync(fixtureBytes(`merged_threemf/sources/${spec.file}`));
  else {
    result = { ...sourceMembers(spec.base) };
    for (const [member, pairs] of Object.entries<[string, string][]>(spec.replace ?? {})) {
      let value = new TextDecoder("utf-8", { ignoreBOM: true }).decode(result[member]);
      for (const [from, to] of pairs) value = value.replace(from, () => to);
      result[member] = new TextEncoder().encode(value);
    }
    for (const [member, value] of Object.entries<string>(spec.contents ?? {})) result[member] = decode(value);
    for (const member of spec.remove ?? []) delete result[member];
  }
  members.set(name, result);
  return result;
}

const paths = new Map<string, string>();

/** The storage path of a source. A source that does not exist gets an unused path. */
export async function sourcePath(name: string): Promise<string> {
  const known = paths.get(name);
  if (known !== undefined) return known;
  const spec = reference.sources[name];
  if (!spec) {
    const path = newTempPath(".3mf");
    paths.set(name, path);
    return path;
  }
  const bytes = spec.raw !== undefined ? decode(spec.raw)
    : spec.file ? fixtureBytes(`merged_threemf/sources/${spec.file}`)
    : zipSync(sourceMembers(name));
  const path = await writeFile(bytes as Uint8Array<ArrayBuffer>, ".3mf");
  paths.set(name, path);
  return path;
}

export function makeTarget(spec: any): MetadataTarget | null {
  if (spec === null) return null;
  if (spec.template) {
    return selectUserTemplateMetadataTarget({ slicer: spec.template, buildPlateId: spec.build_plate_id ?? null });
  }
  const target = selectMetadataTarget({
    slicer: spec.slicer, printerId: spec.printer_id, nozzleSize: spec.nozzle_size,
    deviceProfileId: spec.device_profile_id ?? null, buildPlateId: spec.build_plate_id ?? null,
  });
  return spec.replace ? { ...target, applicationVersion: spec.replace.application_version } : target;
}

const camel = (name: string): string => name.replace(/_(\w)/g, (_, letter: string) => letter.toUpperCase());

/** Python keyword arguments with camelCase names. Values keep their own keys. */
export const toOptions = (options: any): any =>
  Object.fromEntries(Object.entries(options).map(([key, value]) => [camel(key), value]));

export const toSlot = (value: any): any =>
  (value !== null && typeof value === "object" && "slot_id" in value ? toOptions(value) : value);

const ERROR_FIELDS = ["error_type", "layout", "material_selection", "required_slots", "available_slots"];

export function describeError(error: any): any {
  let message: string = error.message;
  for (const [name, path] of paths) message = message.replace(path, () => `<work>/${name}.3mf`);
  const result: any = { type: error.name, message };
  for (const field of ERROR_FIELDS) if (error[field] !== undefined) result[field] = error[field];
  if (error instanceof PuzzleLayoutError) {
    result.reason = error.reason;
    result.measurements = error.measurements;
  }
  return result;
}

/** Run one case. `call` returns a storage path, or another value for `info` cases. */
export async function runCase(item: any, call: (uuid4: () => string) => Promise<unknown>): Promise<any> {
  const uuids = fixedUuids();
  const actual: any = {};
  try {
    const value = await call(uuids.next);
    if (item.kind === "info") actual.result = value;
    else {
      actual.expected = await describePackage(await readFileBytes(value as string));
      actual.warnings = await readWipeTowerPlacementWarnings((await readFile(value as string))!);
    }
  } catch (error) {
    actual.error = describeError(error);
  }
  return { ...actual, uuid_count: uuids.count() };
}

/**
 * A reference error without Python's output directory. The measurements are compared as plain numbers,
 * because the response of the app is plain JSON.
 */
function wantedError(error: any): any {
  if (error === undefined) return undefined;
  const result = { ...error, message: error.message.replace("merged 3MF to <work>/", "merged 3MF to ") };
  if (error.measurements !== undefined) result.measurements = JSON.parse(pyJsonDumps(error.measurements));
  return result;
}

/** Run the cases of one kind and list those that differ. */
export async function compareCases(items: readonly any[], run: (item: any) => Promise<any>): Promise<void> {
  const different: any[] = [];
  for (const item of items) {
    const index = reference.cases.indexOf(item);
    const { result, expected, warnings, uuid_count } = exact.cases[index];
    const error = wantedError(exact.cases[index].error);
    const wanted = Object.fromEntries(Object.entries({
      result: item.kind === "info" ? result : undefined, expected, warnings, error, uuid_count,
    }).filter(([, value]) => value !== undefined));
    const actual = await run(item);
    if (pyJsonDumps(actual, { sortKeys: true }) !== pyJsonDumps(wanted, { sortKeys: true })) {
      different.push({ name: item.name, actual: actual.error ?? actual, wanted: wanted["error"] ?? wanted });
    }
  }
  const details = different.slice(0, 8).map((item) => pyJsonDumps(item, { ensureAscii: false }).slice(0, 1500));
  expect(different.length, `${different.map((item) => item.name).join(", ")}\n${details.join("\n")}`).toBe(0);
}
