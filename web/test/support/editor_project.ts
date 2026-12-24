// SPDX-License-Identifier: AGPL-3.0-only
// Sessions and values of tests/fixtures/editor_project_old/cases.json; see tools/oracle/gen_editor_project.py.
import { readFileSync } from "node:fs";
import { numericType, readSnapshot } from "../../src/api/editor_snapshot_archive";
import { LUTMetadata } from "../../src/config/lut_metadata";
import { type NdArray, isNdArray } from "../../src/core/ndarray";
import { writeFile } from "../../src/engine/storage";
import { PyFloat } from "../../src/lib/python_json";
import { ZipReader } from "../../src/lib/zip";

export type Json = any;
const FIXTURES = new URL("../../../tests/fixtures/", import.meta.url);
export const fixture = (path: string) => new Uint8Array(readFileSync(new URL(path, FIXTURES)));
export const readJson = (path: string): Json => JSON.parse(new TextDecoder().decode(fixture(path)));

const ARRAYS: Record<string, { from(values: number[]): ArrayBufferView }> = {
  bool: Uint8Array, uint8: Uint8Array, int16: Int16Array, int32: Int32Array, uint32: Uint32Array,
};
/** Dicts that the Web keeps as Maps, although their keys are text. */
const MAPS = new Set(["recipe_override_applied_masks"]);

/** Nested dicts as Maps, as LUTMetadata.fromDict() reads them. */
const toMaps = (value: Json): Json => Array.isArray(value) ? value.map(toMaps)
  : value !== null && typeof value === "object" ? new Map(Object.entries(value).map(([k, v]) => [k, toMaps(v)])) : value;

export function fromSpec(value: Json, key = ""): Json {
  if (Array.isArray(value)) return value.map((item) => fromSpec(item));
  if (value === null || typeof value !== "object") return value;
  if ("$nd" in value) {
    const [dtype, shape, items] = value.$nd;
    return { dtype, shape: [...shape], data: ARRAYS[dtype]!.from(items) } as unknown as NdArray;
  }
  if ("$float" in value) return value.$float === "nan" ? NaN : value.$float === "inf" ? Infinity : -Infinity;
  if ("$set" in value) return new Set(value.$set);
  if ("$tuple" in value) return value.$tuple.map((item: Json) => fromSpec(item));
  if ("$map" in value) return new Map(value.$map.map(([k, v]: [Json, Json]) => [k, fromSpec(v)]));
  if ("$lut" in value) return LUTMetadata.fromDict(toMaps(value.$lut));
  const entries = Object.entries(value).map(([k, v]) => [k, fromSpec(v, k)] as const);
  return MAPS.has(key) ? new Map(entries) : Object.fromEntries(entries);
}

/** A value of the Web in the same notation. The Web has no tuples. */
export function toSpec(value: Json): Json {
  if (value === undefined) return null;
  if (typeof value === "number" && !Number.isFinite(value)) {
    return { $float: Number.isNaN(value) ? "nan" : value > 0 ? "inf" : "-inf" };
  }
  if (value === null || typeof value !== "object") return value;
  if (value instanceof PyFloat) return value.value;
  if (isNdArray(value)) {
    const convert: (item: number) => unknown = value.dtype === "bool" ? Boolean : Number;
    return { $nd: [value.dtype, value.shape, Array.from(value.data as ArrayLike<number>, convert)] };
  }
  if (value instanceof LUTMetadata) return { $lut: toSpec(value.toDict()) };
  if (value instanceof Set) return { $set: [...value].sort() };
  if (Array.isArray(value)) return value.map(toSpec);
  if (value instanceof Map && [...value.keys()].some((k) => typeof k !== "string")) {
    return { $map: [...value].map(([k, v]) => [k, toSpec(v)]) };
  }
  return Object.fromEntries((value instanceof Map ? [...value] : Object.entries(value)).map(([k, v]) => [k, toSpec(v)]));
}

/** A reference without tuples. */
export function withoutTuples(value: Json): Json {
  if (Array.isArray(value)) return value.map(withoutTuples);
  if (value === null || typeof value !== "object") return value;
  if ("$tuple" in value) return withoutTuples(value.$tuple);
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, withoutTuples(v)]));
}

/** A session with its own source file. */
export async function sessionOf(spec: Json): Promise<Record<string, any>> {
  const session = fromSpec(spec);
  const type = session.image_path as string;
  session.image_path = await writeFile(fixture(`editor_project_old/source.${type}`), `.${type}`);
  return session;
}

/** The document of a version 2 checkpoint in the form of version 1, in which arrays are base64 text. */
export async function editorDocument(payload: Uint8Array): Promise<Json> {
  const TYPE = "__lumina_session_type__";
  const document = JSON.parse(new TextDecoder().decode(new ZipReader(payload).read("manifest.json")));
  const arrays = new Map<string, NdArray>();
  const collect = (saved: Json, restored: Json): void => {
    if (Array.isArray(saved)) saved.forEach((item, i) => collect(item, restored[i]));
    else if (saved?.[TYPE] === "array") arrays.set(saved.member, restored);
    else if (saved?.[TYPE] === "dict") {
      for (const [name, item] of saved.items) collect(item, restored instanceof Map ? restored.get(name) : restored[name]);
    } else if (saved?.[TYPE] === "tuple") collect(saved.items, restored);
  };
  collect(document.checkpoint, (await readSnapshot(payload)).checkpoint);
  const inline = (value: Json): Json => {
    if (Array.isArray(value)) return value.map(inline);
    if (value === null || typeof value !== "object") return value;
    if (value[TYPE] !== "array") return { ...value, ...(value.items && { items: inline(value.items) }) };
    const { dtype, shape } = document.arrays[value.member];
    const { data } = arrays.get(value.member)!;
    return { [TYPE]: "ndarray", dtype: numericType(dtype).name, shape,
      data: Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("base64") };
  };
  return { format: document.format, version: 1, binding: document.binding, checkpoint: inline(document.checkpoint) };
}
