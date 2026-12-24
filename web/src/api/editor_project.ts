// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/editor_project.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

// The editor checkpoint of a .lum project: the replacement session fields and the editable preview arrays. New files
// use the ZIP format of editor_snapshot_archive.ts (version 2). Older projects contain gzip JSON documents in the
// format of api/session_value_codec.py (version 1), which are only read. Differences:
// - JavaScript has no tuples: they are decoded as arrays.
// - Decoded dicts become Maps where the session keeps Maps (region ID → mask, int-keyed dicts), else objects.
// - The palette of a binding is a Map, because the order of its slots matters and a slot can be named "1".
import { LUTMetadata } from "../config/lut_metadata";
import { EditProjectionGrid } from "../core/edit_projection";
import { inferMaterialArchiveBaseChannelIdx, materialOutputNames } from "../core/material_lut_synthesis";
import type { NdArray } from "../core/ndarray";
import { convertRecipeBetweenOrders, padRecipeToLayerCount } from "../core/recipe_order";
import { buildVirtualMaterialRegistry, extendVirtualPalette } from "../core/recipe_virtual_materials";
import { AttributeError, KeyError, OSError, PyTypeError, ValueError } from "../engine/errors";
import { readFileBytes } from "../engine/storage";
import { PyFloat } from "../lib/python_json";
import { gzipRead } from "../lib/zlib";
import { LUTManager } from "../utils/lut_manager";
import {
  DAMAGED, SNAPSHOT_FORMAT, type SnapshotSink, TYPE_KEY, asArray, numericType, parseDocument, readSnapshot, required,
  sessionDict, snapshotError, toPlain, writeSnapshot,
} from "./editor_snapshot_archive";
import { lutPathExists } from "./lut_path";
import { deepCopy, hydratePreviewCacheForWorker } from "./preview_cache_artifacts";
import { REPLACEMENT_CACHE_METADATA_FIELDS, REPLACEMENT_SESSION_FIELDS } from "./replacement_history";
import { packAppliedRegionMask, resolveRecipeOverrideMasks } from "./selection_state";
import type { SessionData } from "./session_store";

type Dict = Record<string, any>;

export const EDITOR_PROJECT_MAX_BYTES = 512 * 1024 * 1024;
const ARRAY_FIELDS = new Set([
  "matched_rgb", "material_matrix", "mask_solid", "quantized_image", "height_identity_rgb", "original_matched_rgb",
  "original_material_matrix", "original_quantized_image",
]);
const METADATA_FIELDS = REPLACEMENT_CACHE_METADATA_FIELDS;
const GRID_BINDING_FIELDS = new Set(["width", "height", "target_width_mm", "pixel_scale", "svg_pixels_per_mm"]);

// ---------------------------------------------------------------- the version 1 codec

function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < out.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

const itemsOf = (value: unknown): unknown[] => {
  const items = required(value, "items");
  if (!Array.isArray(items)) throw new PyTypeError("items");
  return items;
};

/** decode_session_value, into the types the Web session uses. */
function decode(value: unknown, key: string | null = null): unknown {
  if (Array.isArray(value)) return value.map((item) => decode(item));
  if (!(value instanceof Map)) return toPlain(value);
  const type: unknown = value.get(TYPE_KEY);
  if (!type) return Object.fromEntries([...value].map(([k, v]) => [k, decode(v, k)]));
  switch (type) {
    case "float": {
      const text = required(value, "value");
      return text === "nan" ? NaN : text === "inf" ? Infinity : -Infinity;
    }
    case "ndarray": {
      const { name: dtype, type: ArrayType, size } = numericType(required(value, "dtype"));
      const raw = fromBase64(String(required(value, "data")));
      const shape = (toPlain(required(value, "shape")) as number[]).map(Number);
      if (raw.length % size !== 0) throw new ValueError("buffer size must be a multiple of element size");
      const data = new ArrayType(raw.buffer);
      if (data.length !== shape.reduce((a, b) => a * b, 1)) {
        throw new ValueError(`cannot reshape array of size ${data.length} into shape (${shape.join(", ")})`);
      }
      return { dtype, shape, data };
    }
    case "bytes":
      return fromBase64(String(required(value, "data")));
    case "tuple":
      return itemsOf(value).map((item) => decode(item));
    case "set":
      return new Set(itemsOf(value).map((item) => decode(item)));
    case "dict":
      return sessionDict(itemsOf(value).map((item) => {
        if (!Array.isArray(item)) throw new PyTypeError("items");
        return [decode(item[0]), decode(item[1], typeof item[0] === "string" ? item[0] : null)] as const;
      }), key);
    case "pickle":
      throw new ValueError("Project edit assets cannot contain executable objects");
    default:
      throw new ValueError(`Unknown Lumina session value type: '${String(type)}'`);
  }
}

/** `_validate_codec` */
function validateCodec(value: unknown): void {
  if (Array.isArray(value)) value.forEach(validateCodec);
  else if (value instanceof Map) {
    if (value.get(TYPE_KEY) === "pickle") throw new ValueError("Project edit assets cannot contain executable objects");
    if (value.get(TYPE_KEY) === "ndarray") numericType(required(value, "dtype"));
    value.forEach(validateCodec);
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

/** `a == b` for JSON values. Dicts are Maps or objects, and their order does not matter. */
function pyEqual(a: any, b: any): boolean {
  if (a instanceof PyFloat) a = a.value;
  if (b instanceof PyFloat) b = b.value;
  if (a === b) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return (a ?? null) === (b ?? null);
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, i) => pyEqual(item, b[i]));
  }
  const left = dictEntries(a);
  const right = new Map(dictEntries(b));
  return left.length === right.size && left.every(([key, value]) => right.has(key) && pyEqual(value, right.get(key)));
}
const dictEntries = (dict: object): [string, any][] => dict instanceof Map ? [...dict] : Object.entries(dict);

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
  // A vector preview can omit metadata until its first custom recipe, and recipes can append virtual channels.
  // So the identity comes from the LUT file, not from the editor cache.
  let metadata: unknown = cache.lut_metadata ?? null;
  const lutPath: unknown = session.lut_path;
  if ((session.material_source ?? "lut") === "lut" && lutPath && await lutPathExists(String(lutPath))) {
    metadata = (await LUTManager.loadLutWithMetadata(String(lutPath))).metadata;
  }
  const dict = metadata instanceof LUTMetadata ? metadata.toDict() : new Map(dictEntries((metadata as object) || {}));
  let palette: unknown = dict.get("palette") ?? new Map();
  let baseChannel: unknown = dict.get("base_channel_idx") ?? 0;
  let layerOrder: unknown = dict.get("layer_order") ?? "Top2Bottom";
  const selected = (session.selected_materials || []) as string[];
  if (session.material_source === "material_archive") {
    // Editing recipes adds LUT metadata to material caches. Both the fresh preview and the edited checkpoint are
    // bound to the original material channels.
    const outputs = materialOutputNames(selected, session.material_backing_material_dir_name);
    const slotNames = [...((cache.slot_names?.length ? cache.slot_names : outputs) as unknown[])].slice(0, outputs.length);
    const base: unknown = session.material_backing_material_index
      ?? inferMaterialArchiveBaseChannelIdx(selected, slotNames, cache.preview_colors || new Map());
    if (slotNames.length !== outputs.length) throw new ValueError("zip() argument 2 is longer than argument 1");
    palette = new Map(slotNames.map((slot, i) => [String(slot), { material: String(outputs[i]) }]));
    baseChannel = Math.trunc(Number(base));
    layerOrder = "Top2Bottom";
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
    palette,
    base_channel_idx: baseChannel,
    layer_order: layerOrder,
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

/** `write_editor_project`: write a portable checkpoint in chunks. The caller holds the editor lock. */
export async function writeEditorProject(session: SessionData, sink: SnapshotSink): Promise<void> {
  const cache = await cacheOf(session);
  // Writing does not change the session. Only the outer map of the fields is changed, so nothing is copied.
  const checkpoint = {
    session_fields: Object.fromEntries(
      REPLACEMENT_SESSION_FIELDS.filter((key) => Object.hasOwn(session, key)).map((key) => [key, session[key]])),
    preview_cache_arrays: Object.fromEntries(
      Object.entries(cache).filter(([key]) => ARRAY_FIELDS.has(key) || METADATA_FIELDS.has(key))),
  };
  validateCheckpoint(checkpoint, (shapeOf(cache.mask_solid) ?? []) as [number, number]);
  await writeSnapshot(sink, await bindingOf(session, cache), checkpoint);
}

/** `build_editor_project`: the same in memory. */
export async function buildEditorProject(session: SessionData): Promise<Uint8Array<ArrayBuffer>> {
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  await writeEditorProject(session, (chunk) => { chunks.push(chunk); });
  return new Uint8Array(await new Blob(chunks).arrayBuffer());
}

/** The binding as plain values. Dimensions that are not Python ints stay invalid, and the palette stays a Map. */
function readBinding(value: unknown): Dict {
  if (!(value instanceof Map)) throw new PyTypeError("binding");
  const binding: Dict = Object.fromEntries([...value].map(([key, item]) => [
    key, ["width", "height", "base_channel_idx", "palette"].includes(key) ? item : toPlain(item),
  ]));
  for (const name of ["height", "width", "target_width_mm"]) required(value, name);
  bindingShape(binding);
  return binding;
}

interface EditorDocument { version: 1 | 2; binding: Dict; checkpoint: unknown }

/** `_read_document`. The checkpoint of a version 2 file is null; `readSnapshot` loads it. */
async function readDocument(payload: Uint8Array | Blob): Promise<EditorDocument> {
  try {
    const signature = payload instanceof Blob ? new Uint8Array(await payload.slice(0, 4).arrayBuffer()) : payload;
    if (signature[0] === 0x50 && signature[1] === 0x4b) {
      const { binding } = await readSnapshot(payload, { loadArrays: false });
      return { version: 2, binding: readBinding(binding), checkpoint: null };
    }
    const tooLarge = "Project edit asset expands beyond the size limit";
    if ((payload instanceof Blob ? payload.size : payload.length) > EDITOR_PROJECT_MAX_BYTES) throw new ValueError(tooLarge);
    const compressed = payload instanceof Blob ? new Uint8Array(await payload.arrayBuffer()) : payload;
    const raw = gzipRead(compressed, EDITOR_PROJECT_MAX_BYTES + 1);
    if (raw.length > EDITOR_PROJECT_MAX_BYTES) throw new ValueError(tooLarge);
    const document = parseDocument(raw);
    if (required(document, "format") !== SNAPSHOT_FORMAT || toPlain(required(document, "version")) !== 1) {
      throw new ValueError("Unsupported project edit asset");
    }
    const binding = readBinding(required(document, "binding"));
    validateCodec(required(document, "checkpoint"));
    return { version: 1, binding, checkpoint: document.get("checkpoint") };
  } catch (error) {
    throw projectError(error);
  }
}

function projectError(error: unknown): unknown {
  if (error instanceof OSError || error instanceof AttributeError) return new ValueError(DAMAGED, { cause: error });
  return snapshotError(error);
}

/**
 * `editor_project_preview_params`: the preview parameters of the saved edits, for the preview route. A preview keeps
 * the saved editing grid: resampling the checkpoint would erase small edits. `requiresRasterCompositing` is
 * `svg_vector_requires_raster_compositing` for the uploaded SVG and the requested mode.
 */
export async function editorProjectPreviewParams(
  payload: Uint8Array | Blob,
  { imagePath, modelingMode, requiresRasterCompositing }: {
    imagePath: string; modelingMode: string;
    requiresRasterCompositing?: (imagePath: string, modelingMode: string) => boolean | Promise<boolean>;
  },
): Promise<Record<string, number>> {
  const { binding } = await readDocument(payload);
  // Recipes keep the requested mode, and checkpoints the mode of the actual renderer.
  const effectiveMode = await requiresRasterCompositing?.(imagePath, modelingMode) ? "high-fidelity" : modelingMode;
  if (binding.source_sha256 !== await sourceSha256({ image_path: imagePath }) || binding.modeling_mode !== effectiveMode) {
    throw new ValueError("Project edit source or mode does not match the current preview");
  }
  const params: Record<string, number> = { target_width_mm: Number(binding.target_width_mm) };
  if (imagePath.toLowerCase().endsWith(".svg") && effectiveMode === "high-fidelity" && binding.svg_pixels_per_mm != null) {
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

// ---------------------------------------------------------------- projects without an own backing slot

/** `_legacy_backing_binding`: accept only the old palette without the backing, or a virtual collision to verify. */
function legacyBackingBinding(saved: Dict, fresh: Dict, cache: Dict): boolean {
  if (fresh.material_source !== "material_archive") return false;
  const selected = fresh.selected_materials as string[];
  const count = selected.length;
  const palette = dictEntries(fresh.palette);
  if (!count || palette.length !== count + 1 || fresh.base_channel_idx !== count || !(saved.palette instanceof Map)) return false;
  // This never resizes too: the whole image and grid must match.
  if (!pyEqual({ ...saved, palette: fresh.palette, base_channel_idx: count }, fresh)) return false;
  const entries = dictEntries(saved.palette);
  if (!pyEqual(entries.slice(0, count), palette.slice(0, count))) return false;
  if (entries.length === count) {
    return saved.base_channel_idx === inferMaterialArchiveBaseChannelIdx(
      selected, palette.slice(0, count).map(([slot]) => slot), cache.preview_colors || new Map());
  }
  // Some builds with a fixed layer count paired the first virtual label with the real backing directory.
  // Its declaration and pixels are checked in restoreMaterialPalette.
  return entries.length === count + 1 && saved.base_channel_idx === count
    && pyEqual(entries[count]![1], palette[count]![1]) && entries[count]![0] !== palette[count]![0];
}

/** Set the layers of the selected pixels from `first` on. */
function setLayers(matrix: NdArray, pixels: (pixel: number) => boolean, first: number, values: (layer: number) => number): void {
  const layers = matrix.shape[2]!;
  const data = matrix.data as { [index: number]: number | bigint; length: number };
  const convert = matrix.dtype === "int64" || matrix.dtype === "uint64" ? BigInt : Number;
  for (let pixel = 0; pixel < data.length / layers; pixel++) {
    if (pixels(pixel)) for (let layer = first; layer < layers; layer++) data[pixel * layers + layer] = convert(values(layer));
  }
}

const isChannel = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value);

/** `_repad_dynamic_materials` */
function repadDynamicMaterials(arrays: Dict, count: number, collision: boolean): void {
  const solid = asArray(arrays.mask_solid, "mask_solid")!.data;
  // Dynamic checkpoints record the optical depth of each target. A trailing run of the former base says nothing,
  // because the base is also a real colour.
  for (const prefix of ["", "original_"]) {
    const info = arrays[`${prefix}material_dynamic_layer_info`];
    if (!info || Object.keys(info).length === 0) continue;
    if (typeof info !== "object" || Array.isArray(info) || collision) throw new ValueError("Invalid legacy dynamic material metadata");
    const target = asArray(arrays[`${prefix}quantized_image`], null);
    const layers = asArray(arrays[`${prefix}material_matrix`], null);
    if (target === null || layers === null) throw new KeyError(`${prefix}quantized_image`);
    for (const color of info.colors ?? []) {
      for (const option of [color, ...(color.layer_cap_options ?? [])]) {
        const actual: unknown = option.actual_recipe_top_to_bottom;
        if (actual === undefined) throw new KeyError("actual_recipe_top_to_bottom");
        if (!Array.isArray(actual) || !(actual.length > 0 && actual.length <= layers.shape[2]!)
          || !actual.every((channel) => isChannel(channel) && channel >= 0 && channel < count)) {
          throw new ValueError("Invalid legacy dynamic material recipe");
        }
        option.print_recipe_top_to_bottom = padRecipeToLayerCount(actual, layers.shape[2]!, count);
      }
      const [r, g, b] = color.target_srgb as number[];
      setLayers(layers, (i) => Boolean(solid[i]) && target.data[3 * i] === r && target.data[3 * i + 1] === g
        && target.data[3 * i + 2] === b, color.actual_recipe_top_to_bottom.length, () => count);
    }
  }
}

/** `_restore_material_palette` */
function restoreMaterialPalette(checkpoint: Dict, binding: Dict, legacy: Dict | null): void {
  const arrays = checkpoint.preview_cache_arrays as Dict;
  const fields = checkpoint.session_fields as Dict;
  const overrides = (fields.recipe_overrides || []) as Dict[];
  const count = (binding.selected_materials as unknown[]).length;
  const slots = dictEntries(binding.palette).length;
  const [registry, mappings] = buildVirtualMaterialRegistry(overrides, slots, { recipeChannels: count });
  extendVirtualPalette(arrays, slots, registry);
  if (legacy === null) return;

  const saved = dictEntries(legacy.palette);
  const collision = saved.length === slots;
  if (collision && (registry.length === 0 || saved.at(-1)![0] !== registry[0]!.name)) {
    throw new ValueError("Project virtual material does not match the saved backing slot");
  }
  const solidArray = asArray(arrays.mask_solid, "mask_solid")!;
  const solid = solidArray.data;
  const matrix = asArray(arrays.material_matrix, null)!;
  const layerCount = matrix.shape[2]!;
  const masks = resolveRecipeOverrideMasks(fields, overrides, solidArray.shape as [number, number]);
  repadDynamicMaterials(arrays, count, collision);
  const original = asArray(arrays.original_material_matrix, null);
  if (original !== null) {
    for (const value of [arrays.material_matrix, fields.global_replacement_base_material_matrix]) {
      if (value == null) continue;
      const layers = asArray(value, null);
      if (layers === null || layers.shape.length !== 3 || !pyEqual(layers.shape.slice(0, 2), solidArray.shape)) {
        throw new ValueError("Invalid legacy material matrix");
      }
      setLayers(layers, (i) => Boolean(solid[i]), original.shape[2]!, () => count);
    }
  }
  // Rebuild only the areas of recipes and the padding on the backing side. The main channels, also channel 0,
  // stay valid colour layers.
  let verifiedCollision = false;
  for (const item of overrides) {
    const recipe: unknown = item.recipe;
    const mapping = mappings.get(item.region_id);
    if (!mapping) throw new KeyError(String(item.region_id));
    if (!Array.isArray(recipe) || !(recipe.length > 0 && recipe.length <= layerCount)
      || !["Top2Bottom", "Bottom2Top"].includes(item.layer_order)
      || !recipe.every((channel) => isChannel(channel) && ((channel >= 0 && channel < count) || mapping.has(channel)))) {
      throw new ValueError("Invalid legacy material recipe");
    }
    const ordered = convertRecipeBetweenOrders(recipe, item.layer_order, "Top2Bottom");
    const region = masks.get(item.region_id);
    if (!region) throw new KeyError(String(item.region_id));
    const inside = (i: number) => Boolean(region.data[i]) && Boolean(solid[i]);
    if (collision && ordered.includes(count)) {
      let pixels = 0;
      for (let i = 0; i < solid.length; i++) {
        if (!inside(i)) continue;
        pixels++;
        if (ordered.some((channel, layer) => Number(matrix.data[i * layerCount + layer]) !== channel)) pixels = -Infinity;
      }
      if (!(pixels > 0)) throw new ValueError("Project virtual material does not match the saved pixels");
      verifiedCollision = true;
    }
    const padded = padRecipeToLayerCount(ordered.map((channel) => mapping.get(channel) ?? channel), layerCount, count);
    setLayers(matrix, inside, 0, (layer) => padded[layer]!);
    if (Object.hasOwn(item, "print_recipe_top_to_bottom")) item.print_recipe_top_to_bottom = padded;
  }
  if (collision && !verifiedCollision) throw new ValueError("Project backing mismatch has no matching virtual recipe");
}

/**
 * `decode_editor_project`: a content checkpoint for restore_replacement_checkpoint, with `preview_cache_arrays`.
 * It is bound to a fresh preview of the source, whose resources it keeps.
 */
export async function decodeEditorProject(
  payload: Uint8Array | Blob, session: SessionData, { allowResize = false }: { allowResize?: boolean } = {},
): Promise<Record<string, any>> {
  try {
    const document = await readDocument(payload);
    const cache = await cacheOf(session);
    const saved = document.binding;
    const fresh = await bindingOf(session, cache);
    if (!Object.hasOwn(saved, "svg_pixels_per_mm")) saved.svg_pixels_per_mm = fresh.svg_pixels_per_mm;
    if (!isChannel(saved.base_channel_idx)) throw new ValueError("Invalid project base channel");
    if (fresh.material_source === "lut" && !(saved.palette && dictEntries(saved.palette).length) && !cache.lut_metadata) {
      // Early vector checkpoints had no palette before the first recipe.
      fresh.palette = new Map();
    }
    const equal = pyEqual(saved, fresh);
    const migrate = !equal && legacyBackingBinding(saved, fresh, cache);
    const resized = !equal && !migrate;
    const compatible = pyEqual(Object.keys(saved).sort(), Object.keys(fresh).sort())
      && Object.keys(fresh).every((key) => GRID_BINDING_FIELDS.has(key) || pyEqual(saved[key], fresh[key]));
    if (resized && !(allowResize && compatible)) {
      throw new ValueError("Project edit source or coordinates do not match the current preview");
    }
    let checkpoint = (document.version === 2 ? (await readSnapshot(payload)).checkpoint : decode(document.checkpoint)) as Dict;
    const freshSolid = asArray(cache.mask_solid, "mask_solid");
    if (freshSolid === null || !pyEqual(bindingShape(fresh), freshSolid.shape)) {
      throw new ValueError("Project edit coordinates do not match the current preview");
    }
    validateCheckpoint(checkpoint, bindingShape(saved));
    if (resized) checkpoint = projectCheckpoint(checkpoint, cache, saved);
    else {
      const arrays = checkpoint.preview_cache_arrays as Dict;
      const solid = asArray(arrays.mask_solid, "mask_solid")!;
      if (!solid.data.every((value: number | bigint, i: number) => Boolean(value) === Boolean(freshSolid.data[i]))) {
        throw new ValueError("Project edit image footprint does not match the current preview");
      }
      for (const [key, value] of Object.entries(cache)) if (!Object.hasOwn(arrays, key)) arrays[key] = deepCopy(value);
    }
    if (fresh.material_source === "material_archive") restoreMaterialPalette(checkpoint, fresh, migrate ? saved : null);
    return {
      label: "project", kind: "content", session_fields: checkpoint.session_fields,
      preview_cache_arrays: checkpoint.preview_cache_arrays,
    };
  } catch (error) {
    throw projectError(error);
  }
}
