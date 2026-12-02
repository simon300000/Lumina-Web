// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/editor_project.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// The editor checkpoint of a .lum project: the replacement session fields and the editable preview arrays, as a
// gzip JSON document in the format of api/session_value_codec.py. Differences:
// - The gzip bytes come from fflate, not from Python's zlib; the JSON document inside is the same.
// - JavaScript has no tuples: the fields that upstream keeps as tuples (the colour of palette entries) are
//   written with the "tuple" tag, and decoded as arrays.
// - Decoded dicts become Maps where the session keeps Maps (region ID → mask, int-keyed dicts), else objects.
import { gzipSync } from "fflate";
import { LUTMetadata } from "../config/lut_metadata";
import { EditProjectionGrid } from "../core/edit_projection";
import { inferMaterialArchiveBaseChannelIdx } from "../core/material_lut_synthesis";
import { type NdArray, isNdArray } from "../core/ndarray";
import { EOFError, KeyError, OSError, PyTypeError, ValueError, ZlibError } from "../engine/errors";
import { readFileBytes } from "../engine/storage";
import { lutPathExists } from "./lut_path";
import { pyJsonDumps, pyJsonLoads } from "../lib/python_json";
import { gzipRead } from "../lib/zlib";
import { LUTManager } from "../utils/lut_manager";
import { deepCopy, hydratePreviewCacheForWorker } from "./preview_cache_artifacts";
import {
  REPLACEMENT_CACHE_METADATA_FIELDS, REPLACEMENT_SESSION_FIELDS, snapshotReplacementState,
} from "./replacement_history";
import { packAppliedRegionMask, resolveRecipeOverrideMasks } from "./selection_state";
import type { SessionData } from "./session_store";

export const EDITOR_PROJECT_MAX_BYTES = 512 * 1024 * 1024;
const ARRAY_FIELDS = new Set([
  "matched_rgb", "material_matrix", "mask_solid", "quantized_image", "height_identity_rgb", "original_matched_rgb",
  "original_material_matrix", "original_quantized_image",
]);
const METADATA_FIELDS = REPLACEMENT_CACHE_METADATA_FIELDS;
const GRID_BINDING_FIELDS = new Set(["width", "height", "target_width_mm", "pixel_scale", "svg_pixels_per_mm"]);
const BOOL_FIELDS = new Set(["mask_solid", "editor_selection_mask"]);
const MAP_FIELDS = new Set(["selected_region_masks", "recipe_override_applied_masks", "selected_region_component_refs"]);
const TYPE_KEY = "__lumina_session_type__";
const DAMAGED = "Project edit asset is damaged or unsupported";

// ---------------------------------------------------------------- arrays and base64

const DTYPES: [string, new (buffer: ArrayBuffer) => ArrayBufferView & ArrayLike<number | bigint>][] = [
  ["bool", Uint8Array], ["uint8", Uint8Array], ["int8", Int8Array], ["uint16", Uint16Array], ["int16", Int16Array],
  ["uint32", Uint32Array], ["int32", Int32Array], ["int64", BigInt64Array as never], ["uint64", BigUint64Array as never],
  ["float32", Float32Array], ["float64", Float64Array],
];
const dtypeOfData = (data: ArrayBufferView) =>
  ({ Uint8Array: "uint8", Uint8ClampedArray: "uint8", Int8Array: "int8", Uint16Array: "uint16", Int16Array: "int16",
    Uint32Array: "uint32", Int32Array: "int32", BigInt64Array: "int64", BigUint64Array: "uint64", Float32Array: "float32",
    Float64Array: "float64" } as Record<string, string>)[data.constructor.name] ?? null;

function toBase64(view: ArrayBufferView): string {
  const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
  let out = "";
  for (let i = 0; i < bytes.length; i += 3 * 8192) out += btoa(String.fromCharCode(...bytes.subarray(i, i + 3 * 8192)));
  return out;
}

function fromBase64(text: string): Uint8Array {
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < out.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

/** A NumPy-style array from an NdArray or an ImageArray of the pipeline; `bool` for mask fields. */
function asArray(value: unknown, key: string | null): NdArray | null {
  if (isNdArray(value)) return BOOL_FIELDS.has(key ?? "") && value.dtype !== "bool" ? { ...value, dtype: "bool" } as NdArray : value;
  if (value !== null && typeof value === "object" && "height" in value && "width" in value && "data" in value
    && ArrayBuffer.isView((value as { data: unknown }).data)) {
    const { height, width, channels = 1, data } = value as { height: number; width: number; channels?: number; data: ArrayBufferView };
    const dtype = BOOL_FIELDS.has(key ?? "") ? "bool" : dtypeOfData(data);
    if (dtype === null) return null;
    const shape = channels === 1 && (data as unknown as ArrayLike<number>).length === height * width ? [height, width] : [height, width, channels];
    return { dtype, shape, data } as NdArray;
  }
  return null;
}

// ---------------------------------------------------------------- the session value codec

/** encode_session_value, as a JSON-ready value. `path` names the field, to keep upstream's tuples and dtypes. */
function encode(value: unknown, key: string | null = null, parent: string | null = null): unknown {
  if (value === null || value === undefined || typeof value === "string" || typeof value === "boolean") return value ?? null;
  if (typeof value === "bigint") return value;
  if (typeof value === "number") {
    if (Number.isFinite(value)) return value;
    return { [TYPE_KEY]: "float", value: Number.isNaN(value) ? "nan" : value > 0 ? "inf" : "-inf" };
  }
  const array = asArray(value, key);
  if (array !== null) {
    return { [TYPE_KEY]: "ndarray", dtype: array.dtype, shape: [...array.shape], data: toBase64(array.data as ArrayBufferView) };
  }
  if (ArrayBuffer.isView(value)) {
    const dtype = dtypeOfData(value);
    if (dtype === null) throw new PyTypeError("Session value is not serializable");
    return { [TYPE_KEY]: "ndarray", dtype, shape: [(value as unknown as ArrayLike<number>).length], data: toBase64(value) };
  }
  if (Array.isArray(value)) {
    const items = value.map((item) => encode(item, key, parent)); // list items keep the field name
    // PaletteEntry colours are tuples upstream.
    return key === "color" && parent === "color_palette" ? { [TYPE_KEY]: "tuple", items } : items;
  }
  if (value instanceof Set) return { [TYPE_KEY]: "set", items: [...value].map((item) => encode(item)) };
  if (value instanceof Map) {
    return { [TYPE_KEY]: "dict", items: [...value].map(([k, v]) => [encode(k), encode(v, typeof k === "string" ? k : null, key)]) };
  }
  if (value instanceof LUTMetadata) return encode(value.toDict(), key, parent);
  const entries = Object.entries(value as Record<string, unknown>);
  return { [TYPE_KEY]: "dict", items: entries.map(([k, v]) => [k, encode(v, k, key)]) };
}

/** decode_session_value, into the types the Web session uses. */
function decode(value: unknown, key: string | null = null): unknown {
  if (Array.isArray(value)) return value.map((item) => decode(item));
  if (value === null || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  const type = record[TYPE_KEY];
  if (!type) return Object.fromEntries(Object.entries(record).map(([k, v]) => [k, decode(v, k)]));
  switch (type) {
    case "float":
      return record.value === "nan" ? NaN : record.value === "inf" ? Infinity : -Infinity;
    case "ndarray": {
      const dtype = String(record.dtype);
      const Ctor = DTYPES.find(([name]) => name === dtype)?.[1];
      if (!Ctor) throw new PyTypeError(`data type '${dtype}' not understood`);
      const raw = fromBase64(String(record.data));
      const shape = (record.shape as number[]).map(Number);
      const data = new Ctor(raw.slice().buffer);
      if ((data as ArrayLike<unknown>).length !== shape.reduce((a, b) => a * b, 1)) {
        throw new ValueError(`cannot reshape array of size ${(data as ArrayLike<unknown>).length} into shape (${shape.join(", ")})`);
      }
      return { dtype, shape, data } as NdArray;
    }
    case "bytes":
      return fromBase64(String(record.data));
    case "tuple":
      return (record.items as unknown[]).map((item) => decode(item));
    case "set":
      return new Set((record.items as unknown[]).map((item) => decode(item)));
    case "dict": {
      const pairs = (record.items as [unknown, unknown][]).map(([k, v]) => [decode(k), decode(v, typeof k === "string" ? k : null)] as const);
      if (MAP_FIELDS.has(key ?? "") || pairs.some(([k]) => typeof k !== "string")) return new Map(pairs);
      return Object.fromEntries(pairs);
    }
    case "pickle":
      throw new ValueError("Project edit assets cannot contain executable objects");
    default:
      throw new ValueError(`Unknown Lumina session value type: '${String(type)}'`);
  }
}

/** `_validate_codec` */
function validateCodec(value: unknown): void {
  if (Array.isArray(value)) {
    value.forEach(validateCodec);
  } else if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (record[TYPE_KEY] === "pickle") throw new ValueError("Project edit assets cannot contain executable objects");
    if (record[TYPE_KEY] === "ndarray") {
      const dtype = String(record.dtype);
      if (!DTYPES.some(([name]) => name === dtype)) throw new ValueError("Project edit assets require numeric arrays");
    }
    Object.values(record).forEach(validateCodec);
  }
}

// ---------------------------------------------------------------- binding

async function cacheOf(session: SessionData): Promise<Record<string, any>> {
  const cache: unknown = session.preview_cache;
  if (cache === null || typeof cache !== "object" || Array.isArray(cache) || cache instanceof Map) {
    throw new ValueError("Preview data is unavailable; run preview before saving project edits");
  }
  return hydratePreviewCacheForWorker(cache as Record<string, any>, { mmap: false });
}

async function sourceSha256(session: SessionData): Promise<string> {
  const path: unknown = session.image_path;
  if (path) {
    try {
      const bytes = await readFileBytes(String(path));
      const digest = await crypto.subtle.digest("SHA-256", bytes);
      return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
    } catch (error) {
      if (!(error instanceof OSError)) throw error;
    }
  }
  throw new ValueError("Project edit source image is unavailable; run preview again");
}

/** A Map of a LUT metadata dict as a plain value (palette entries as objects). */
function plainDict(value: unknown): any {
  if (value instanceof Map) return Object.fromEntries([...value].map(([k, v]) => [String(k), plainDict(v)]));
  if (Array.isArray(value)) return value.map(plainDict);
  return value;
}

/** `_binding_shape` */
function bindingShape(binding: Record<string, any>): [number, number] {
  const shape: [number, number] = [binding.height, binding.width];
  if (shape.some((v) => typeof v !== "number" || !Number.isInteger(v) || v <= 0)) {
    throw new ValueError("Project edit grid dimensions are invalid");
  }
  for (const name of ["target_width_mm", "pixel_scale"]) {
    if (name === "pixel_scale" && binding[name] == null) binding[name] = binding.target_width_mm / binding.width;
    const value = binding[name];
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) throw new ValueError("Project edit grid scale is invalid");
  }
  return shape;
}

/** `_binding` */
async function bindingOf(session: SessionData, cache: Record<string, any>): Promise<Record<string, any>> {
  let metadata: unknown = cache.lut_metadata ?? null;
  const lutPath: unknown = session.lut_path;
  if ((session.material_source ?? "lut") === "lut" && lutPath && await lutPathExists(String(lutPath))) {
    metadata = (await LUTManager.loadLutWithMetadata(String(lutPath))).metadata;
  }
  let dict: Record<string, any> = metadata instanceof LUTMetadata ? plainDict(metadata.toDict()) : plainDict(metadata) || {};
  const selected = (session.selected_materials || []) as unknown[];
  if (session.material_source === "material_archive") {
    const slotNames = [...((cache.slot_names || selected) as unknown[])].slice(0, selected.length);
    let base: unknown = session.material_backing_material_index ?? null;
    if (base === null) base = inferMaterialArchiveBaseChannelIdx(selected, slotNames, cache.preview_colors || new Map());
    if (slotNames.length !== selected.length) throw new ValueError("zip() argument 2 is shorter than argument 1");
    dict = {
      palette: Object.fromEntries(slotNames.map((slot, i) => [String(slot), { material: String(selected[i]) }])),
      base_channel_idx: Math.trunc(Number(base)), layer_order: "Top2Bottom",
    };
  }
  const binding: Record<string, any> = {
    source_sha256: await sourceSha256(session),
    width: cache.target_w ?? null,
    height: cache.target_h ?? null,
    target_width_mm: cache.target_width_mm ?? null,
    pixel_scale: cache.pixel_scale ?? null,
    svg_pixels_per_mm: cache.svg_pixels_per_mm ?? null,
    modeling_mode: Object.hasOwn(cache, "modeling_mode") ? cache.modeling_mode : session.modeling_mode ?? null,
    material_source: session.material_source ?? "lut",
    selected_materials: selected,
    lut_source_kind: session.lut_source_kind ?? "legacy_single",
    palette: dict.palette ?? {},
    base_channel_idx: dict.base_channel_idx ?? 0,
    layer_order: dict.layer_order ?? "Top2Bottom",
  };
  bindingShape(binding);
  return binding;
}

// ---------------------------------------------------------------- checkpoints

function shapeOf(value: unknown): number[] | null {
  const array = asArray(value, null);
  return array ? array.shape : null;
}

/** `_validate_checkpoint` */
function validateCheckpoint(checkpoint: Record<string, any>, shape: [number, number]): void {
  const fields = checkpoint.session_fields;
  const arrays = checkpoint.preview_cache_arrays;
  if (fields === null || typeof fields !== "object" || Array.isArray(fields)
    || !Object.keys(fields).every((k) => REPLACEMENT_SESSION_FIELDS.includes(k))) {
    throw new ValueError("Project edit fields are invalid");
  }
  if (arrays === null || typeof arrays !== "object" || Array.isArray(arrays)
    || !Object.keys(arrays).every((k) => ARRAY_FIELDS.has(k) || METADATA_FIELDS.has(k))) {
    throw new ValueError("Project edit arrays are invalid");
  }
  for (const [name, raw] of Object.entries(arrays as Record<string, unknown>)) {
    if (METADATA_FIELDS.has(name)) continue;
    const value = asArray(raw, name);
    if (value === null) throw new ValueError(`Project edit array is invalid: ${name}`);
    if (value.shape[0] !== shape[0] || value.shape[1] !== shape[1]) throw new ValueError(`Project edit coordinates do not match: ${name}`);
    let valid: boolean;
    if (name === "material_matrix" || name === "original_material_matrix") {
      valid = value.shape.length === 3 && /^u?int/.test(value.dtype);
    } else if (name === "mask_solid") {
      valid = value.shape.length === 2 && value.dtype === "bool";
    } else {
      valid = value.shape.length === 3 && value.shape[2] === 3 && value.dtype === "uint8";
    }
    if (!valid) throw new ValueError(`Project edit array shape or dtype is invalid: ${name}`);
  }
  if (!["matched_rgb", "material_matrix", "mask_solid"].every((k) => Object.hasOwn(arrays, k))) {
    throw new ValueError("Project edit asset is missing editable image/material data");
  }
  const selection = fields.editor_selection_mask ?? null;
  if (selection !== null) {
    const mask = asArray(selection, "editor_selection_mask");
    if (mask === null || mask.shape.length !== 2 || mask.shape[0] !== shape[0] || mask.shape[1] !== shape[1] || mask.dtype !== "bool") {
      throw new ValueError("Project selection mask does not match the image");
    }
  }
  const resolved = resolveRecipeOverrideMasks(fields, fields.recipe_overrides ?? null, shape);
  fields.recipe_override_count = (fields.recipe_overrides || []).length;
  fields.recipe_override_applied_masks = new Map([...resolved].map(([region, mask]) => [region, packAppliedRegionMask(mask)]));
}

/** `build_editor_project`: the gzip file of the current edits. */
export async function buildEditorProject(session: SessionData): Promise<Uint8Array> {
  const cache = await cacheOf(session);
  const snapshot = snapshotReplacementState(session, { label: "project", includePreviewCache: false });
  const checkpoint: Record<string, any> = {
    session_fields: snapshot.session_fields,
    preview_cache_arrays: Object.fromEntries(Object.entries(cache).filter(([k]) => ARRAY_FIELDS.has(k) || METADATA_FIELDS.has(k))),
  };
  const solidShape = shapeOf(cache.mask_solid) ?? [];
  validateCheckpoint(checkpoint, solidShape as [number, number]);
  const encoded = encode(checkpoint);
  validateCodec(encoded);
  const document = new Map<string, unknown>([
    ["format", "lumina-editor-checkpoint"], ["version", 1], ["binding", await bindingOf(session, cache)], ["checkpoint", encoded],
  ]);
  const raw = new TextEncoder().encode(pyJsonDumps(document, { ensureAscii: false, separators: [",", ":"] }));
  if (raw.length > EDITOR_PROJECT_MAX_BYTES) throw new ValueError("Project edit data exceeds the 512 MiB asset limit");
  return gzipSync(raw, { mtime: 0 });
}

/** `_read_document` */
function readDocument(payload: Uint8Array): Record<string, any> {
  try {
    if (payload.length > EDITOR_PROJECT_MAX_BYTES) throw new ValueError("Project edit asset is too large");
    const raw = gzipRead(payload, EDITOR_PROJECT_MAX_BYTES + 1);
    if (raw.length > EDITOR_PROJECT_MAX_BYTES) throw new ValueError("Project edit asset expands beyond the size limit");
    const text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
    const document = toPlain(pyJsonLoads(text)) as Record<string, any>;
    if (!("format" in document)) throw new KeyError("format");
    if (document.format !== "lumina-editor-checkpoint" || document.version !== 1) {
      throw new ValueError("Unsupported project edit asset");
    }
    if (!document.binding || typeof document.binding !== "object") throw new PyTypeError("binding");
    bindingShape(document.binding);
    validateCodec(document.checkpoint);
    return document;
  } catch (error) {
    if (error instanceof OSError || error instanceof EOFError || error instanceof ZlibError || error instanceof TypeError
      || error instanceof KeyError || error instanceof PyTypeError || error instanceof RangeError) {
      throw new ValueError(DAMAGED, { cause: error });
    }
    throw error;
  }
}

/** pyJsonLoads keeps Python's floats and dicts; the document only needs plain values. */
function toPlain(value: unknown): unknown {
  if (value instanceof Map) return Object.fromEntries([...value].map(([k, v]) => [String(k), toPlain(v)]));
  if (Array.isArray(value)) return value.map(toPlain);
  if (value !== null && typeof value === "object" && "valueOf" in value && typeof (value as { valueOf(): unknown }).valueOf() === "number") {
    return Number((value as { valueOf(): unknown }).valueOf());
  }
  return value;
}

/** `editor_project_preview_params`: the preview parameters of the saved edits, for the preview route. */
export async function editorProjectPreviewParams(
  payload: Uint8Array, { imagePath, modelingMode }: { imagePath: string; modelingMode: string },
): Promise<Record<string, number>> {
  const binding = readDocument(payload).binding;
  if (binding.source_sha256 !== await sourceSha256({ image_path: imagePath }) || binding.modeling_mode !== modelingMode) {
    throw new ValueError("Project edit source or mode does not match the current preview");
  }
  const params: Record<string, number> = { target_width_mm: Number(binding.target_width_mm) };
  if (imagePath.toLowerCase().endsWith(".svg") && modelingMode === "high-fidelity" && binding.svg_pixels_per_mm != null) {
    const { normalizeSvgPixelsPerMm } = await import("./schemas/converter");
    params.svg_pixels_per_mm = normalizeSvgPixelsPerMm(binding.svg_pixels_per_mm);
  }
  return params;
}

/** `_project_checkpoint`: replay the saved edits on a preview of another size. */
function projectCheckpoint(
  checkpoint: Record<string, any>, cache: Record<string, any>, binding: Record<string, any>,
): Record<string, any> {
  const saved = checkpoint.preview_cache_arrays as Record<string, any>;
  const fields = checkpoint.session_fields as Record<string, any>;
  const sourceSolid = asArray(saved.mask_solid, "mask_solid")!;
  const targetSolid = asArray(cache.mask_solid, "mask_solid")!;
  const grid = new EditProjectionGrid(sourceSolid.shape as [number, number], targetSolid.shape as [number, number]);
  const arrays: Record<string, any> = deepCopy(cache);
  const replay = (name: string, edited: unknown): NdArray => {
    const pristine = asArray(saved[`original_${name}`], null);
    const fresh = asArray(cache[name], null);
    if (pristine === null || fresh === null) throw new ValueError(`Project edit resize requires the original ${name} analysis`);
    const value = asArray(edited, null);
    if (value === null || value.shape.length !== 3 || value.shape[0] !== grid.sourceShape[0] || value.shape[1] !== grid.sourceShape[1]) {
      throw new ValueError(`Project edit coordinates do not match: ${name}`);
    }
    if (name === "material_matrix") {
      if (!/^u?int/.test(value.dtype)) throw new ValueError("Project edit material data must use integer channels");
      const [result] = grid.replayMaterials(value as never, pristine as never, fresh as never, {
        sourceSolid, targetSolid, baseChannelIdx: Math.trunc(Number(binding.base_channel_idx)), layerOrder: binding.layer_order,
        targetLayers: Math.max(value.shape[2]!, pristine.shape[2]!, fresh.shape[2]!, asArray(saved.material_matrix, null)!.shape[2]!),
      } as never) as unknown as [NdArray];
      return result;
    }
    if (value.dtype !== "uint8" || value.shape[2] !== 3) throw new ValueError(`Project edit RGB data is invalid: ${name}`);
    const [result] = (grid as any).replay(value, pristine, fresh, { sourceSolid, targetSolid }) as [NdArray];
    return result;
  };
  for (const name of ["matched_rgb", "material_matrix", "quantized_image"]) {
    if (Object.hasOwn(saved, name)) arrays[name] = replay(name, saved[name]);
  }
  for (const name of METADATA_FIELDS) {
    if (Object.hasOwn(saved, name) && !name.startsWith("original_")) arrays[name] = deepCopy(saved[name]);
  }
  arrays.color_layers = (arrays.material_matrix as NdArray).shape[2];
  for (const name of ["matched_rgb", "material_matrix"]) {
    const key = `global_replacement_base_${name}`;
    if (fields[key] != null) fields[key] = replay(name, fields[key]);
  }
  const masks = resolveRecipeOverrideMasks(fields, fields.recipe_overrides ?? null, grid.sourceShape);
  if (fields.editor_selection_mask != null) fields.editor_selection_mask = grid.projectMask(fields.editor_selection_mask, targetSolid);
  fields.recipe_override_applied_masks = new Map([...masks].map(([region, mask]) =>
    [region, packAppliedRegionMask(grid.projectMask(mask, targetSolid))]));
  resolveRecipeOverrideMasks(fields, fields.recipe_overrides ?? null, grid.targetShape);
  fields.gradient_groups = null;
  fields.gradient_region_id_map = null;
  return { session_fields: fields, preview_cache_arrays: arrays };
}

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** `decode_editor_project`: a content checkpoint for restore_replacement_checkpoint, with `preview_cache_arrays`. */
export async function decodeEditorProject(
  payload: Uint8Array, session: SessionData, { allowResize = false }: { allowResize?: boolean } = {},
): Promise<Record<string, any>> {
  let checkpoint: Record<string, any>;
  let resized: boolean;
  let cache: Record<string, any>;
  try {
    const document = readDocument(payload);
    cache = await cacheOf(session);
    const saved = document.binding as Record<string, any>;
    const fresh = await bindingOf(session, cache);
    if (!Object.hasOwn(saved, "svg_pixels_per_mm")) saved.svg_pixels_per_mm = fresh.svg_pixels_per_mm;
    if (!(saved.palette && Object.keys(saved.palette).length) && !cache.lut_metadata) fresh.palette = {};
    const keysSaved = Object.keys(saved).sort();
    const keysFresh = Object.keys(fresh).sort();
    resized = !(sameJson(keysSaved, keysFresh) && keysFresh.every((k) => sameJson(saved[k], fresh[k])));
    const compatible = sameJson(keysSaved, keysFresh)
      && keysFresh.every((k) => GRID_BINDING_FIELDS.has(k) || sameJson(saved[k], fresh[k]));
    if (resized && !(allowResize && compatible)) {
      throw new ValueError("Project edit source or coordinates do not match the current preview");
    }
    checkpoint = decode(document.checkpoint) as Record<string, any>;
    const shape = shapeOf(cache.mask_solid) ?? [];
    const freshShape = bindingShape(fresh);
    if (freshShape[0] !== shape[0] || freshShape[1] !== shape[1]) {
      throw new ValueError("Project edit coordinates do not match the current preview");
    }
    validateCheckpoint(checkpoint, bindingShape(saved));
    if (resized) {
      checkpoint = projectCheckpoint(checkpoint, cache, saved);
    } else {
      const a = asArray(checkpoint.preview_cache_arrays.mask_solid, "mask_solid")!;
      const b = asArray(cache.mask_solid, "mask_solid")!;
      if (!(sameJson(a.shape, b.shape) && Array.from(a.data as ArrayLike<number>).every((v, i) => Boolean(v) === Boolean(Number(b.data[i]))))) {
        throw new ValueError("Project edit image footprint does not match the current preview");
      }
    }
  } catch (error) {
    if (error instanceof OSError || error instanceof EOFError || error instanceof ZlibError || error instanceof KeyError
      || error instanceof PyTypeError || error instanceof TypeError || error instanceof RangeError) {
      throw new ValueError(DAMAGED, { cause: error });
    }
    throw error;
  }
  return {
    label: "project", kind: "content", session_fields: checkpoint.session_fields,
    preview_cache_arrays: resized ? checkpoint.preview_cache_arrays : { ...deepCopy(cache), ...checkpoint.preview_cache_arrays },
  };
}
