// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/colorchecker/reference.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// Difference: upstream builds the brand registry when the module is imported, from every *.json in
// data/references/. The site publishes the files of that folder that upstream has (dafan.json) and data/desc.txt
// (web/static-data.ts); they are read on first use, so the functions that need the registry are async.
import { PyTypeError, ValueError, registerError } from "../../engine/errors";
import { readStaticData } from "../../engine/static_data";
import { rint } from "../../lib/np_round";
import { pyFloatValue, pyIntNumber, pyRound, pyRoundInt, pyStr, pyStrip } from "../../lib/py_builtins";
import { EXPOSURE_ANCHOR_PATCH_INDEX, EXPOSURE_ANCHOR_TARGET_SRGB, parseColorcheckerDesc } from "./calibration_core";
import { labToLinearSrgb, linearSrgbToLab, linearToSrgb, srgbToLinear } from "./color_metrics";

const DEFAULT_REFERENCE_DESC = "core/colorchecker/data/desc.txt";
/** The *.json files of upstream's core/colorchecker/data/references/, in sorted order. */
const REFERENCE_FILES = ["dafan.json"];
const REFERENCE_DATA_DIR = "core/colorchecker/data/references";
export const REFERENCE_PATCH_COUNT = 24;
export const DEFAULT_REFERENCE_ID = "dafan";

/** Raised when a ColorChecker reference cannot be normalized. */
export class ReferenceValidationError extends ValueError {}
registerError("ReferenceValidationError", ReferenceValidationError);

export interface ReferencePatch {
  index: number;
  label: string;
  sRGB: number[];
  Lab_d50: number[];
  Lab_d65: number[];
}
export interface ReferenceSource {
  source_type: string;
  source_name: string;
  serial_number: string | null;
  patch_count: number;
  lab_white_point: string;
}
export interface Brand {
  id: string | null;
  name: string;
  description: string;
  patches: ReferencePatch[];
  color_map: Record<string, { sRGB: number[]; Lab_d50: number[]; Lab_d65: number[] }>;
  reference_source: ReferenceSource;
  warnings?: string[];
  exposure_anchor_patch_index: number;
  exposure_anchor_target_srgb: number;
}

type Raw = Record<string, unknown>;
const isMapping = (value: unknown): value is Raw => value !== null && typeof value === "object" && !Array.isArray(value);
/** Python truthiness of a JSON value */
const truthy = (value: unknown) =>
  !(value === null || value === undefined || value === false || value === 0 || value === "" ||
    (Array.isArray(value) && value.length === 0) || (isMapping(value) && Object.keys(value).length === 0));
const firstTruthy = (...values: unknown[]) => values.find(truthy) ?? values[values.length - 1];

/** load_reference_patches from the text of a desc.txt file. */
export function loadReferencePatches(descText: string): ReferencePatch[] {
  const colors = parseColorcheckerDesc(descText);
  return Object.entries(colors).map(([label, values], i) => ({
    index: i + 1,
    label,
    sRGB: (values.sRGB ?? []).map((v) => Math.trunc(v)),
    Lab_d50: [...(values.Lab_d50 ?? [])],
    Lab_d65: [...(values.Lab_d65 ?? [])],
  }));
}

/** normalize_reference */
export function normalizeReference(
  patches: unknown,
  source: unknown = null,
  { sourceType = "user_upload", sourceName = "自定义校色基准" }: { sourceType?: string; sourceName?: string } = {},
): { patches: ReferencePatch[]; source: ReferenceSource; warnings: string[] } {
  const [normalizedPatches, warnings] = normalizeReferencePatches(patches);
  const normalizedSource = normalizeReferenceSource(source, { sourceType, sourceName, patchCount: normalizedPatches.length });
  return { patches: normalizedPatches, source: normalizedSource, warnings };
}

export function normalizeReferencePatches(patches: unknown): [ReferencePatch[], string[]] {
  if (!Array.isArray(patches)) throw new ReferenceValidationError("reference patches must be a list.");
  if (patches.length !== REFERENCE_PATCH_COUNT) throw new ReferenceValidationError(`校色基准必须包含 ${REFERENCE_PATCH_COUNT} 个色块。`);
  const byIndex = new Map<number, Raw>();
  for (const rawPatch of patches) {
    if (!isMapping(rawPatch)) throw new ReferenceValidationError("每个色块必须是对象。");
    const index = coercePatchIndex(rawPatch);
    if (byIndex.has(index)) throw new ReferenceValidationError(`校色基准包含重复编号 ${index}。`);
    byIndex.set(index, rawPatch);
  }
  const missing: number[] = [];
  for (let i = 1; i <= REFERENCE_PATCH_COUNT; i++) if (!byIndex.has(i)) missing.push(i);
  const extra = [...byIndex.keys()].filter((i) => i < 1 || i > REFERENCE_PATCH_COUNT).sort((a, b) => a - b);
  if (missing.length || extra.length) {
    const detail: string[] = [];
    if (missing.length) detail.push(`缺少编号 ${missing.join(", ")}`);
    if (extra.length) detail.push(`包含越界编号 ${extra.join(", ")}`);
    throw new ReferenceValidationError(`校色基准编号必须为连续 1-24：${detail.join("；")}`);
  }
  const normalized: ReferencePatch[] = [];
  const warnings: string[] = [];
  for (let index = 1; index <= REFERENCE_PATCH_COUNT; index++) {
    const [patch, patchWarnings] = normalizePatch(byIndex.get(index)!, index);
    normalized.push(patch);
    warnings.push(...patchWarnings);
  }
  const labels = new Set<string>();
  for (const patch of normalized) {
    const label = pyStrip(patch.label);
    if (labels.has(label)) throw new ReferenceValidationError(`校色基准包含重复色块名称：${label}`);
    labels.add(label);
  }
  return [normalized, warnings];
}

export function normalizeReferenceSource(
  source: unknown,
  { sourceType, sourceName, patchCount }: { sourceType: string; sourceName: string; patchCount: number },
): ReferenceSource {
  const raw = isMapping(source) ? source : {};
  const pick = (...keys: string[]) => firstPresent(raw, ...keys);
  return {
    source_type: pyStr(truthy(pick("source_type", "sourceType")) ? pick("source_type", "sourceType") : sourceType),
    source_name: pyStr(truthy(pick("source_name", "sourceName", "name")) ? pick("source_name", "sourceName", "name") : sourceName),
    serial_number: optionalStr(pick("serial_number", "serialNumber")),
    patch_count: patchCount,
    lab_white_point: pyStr(truthy(pick("lab_white_point", "labWhitePoint")) ? pick("lab_white_point", "labWhitePoint") : "D50"),
  };
}

/** sanitize_exposure_anchor_target */
export function sanitizeExposureAnchorTarget(raw: unknown, { fallback = EXPOSURE_ANCHOR_TARGET_SRGB }: { fallback?: number } = {}): number {
  if (raw === null || raw === undefined || raw === "") return Math.trunc(fallback);
  let value: number;
  try {
    value = pyIntNumber(raw);
  } catch (error) {
    if (error instanceof ValueError || error instanceof PyTypeError) {
      throw new ValueError("22 号灰块锚定曝光值必须是 1~254 之间的整数。", { cause: error });
    }
    throw error;
  }
  if (!(value >= 1 && value <= 254)) throw new ValueError("22 号灰块锚定曝光值必须落在 1~254 区间。");
  return value;
}

export function buildColorMap(patches: readonly ReferencePatch[]): Brand["color_map"] {
  const out: Brand["color_map"] = {};
  for (const item of patches) {
    out[pyStr(item.label)] = { sRGB: [...item.sRGB], Lab_d50: [...item.Lab_d50], Lab_d65: [...item.Lab_d65] };
  }
  return out;
}

interface BrandDefinition extends Raw {
  id: unknown;
  name?: unknown;
}

async function loadBrandDefinitions(): Promise<BrandDefinition[]> {
  const definitions: BrandDefinition[] = [];
  for (const name of REFERENCE_FILES) {
    let payload: unknown;
    try {
      payload = JSON.parse(new TextDecoder().decode(await readStaticData(`${REFERENCE_DATA_DIR}/${name}`)));
    } catch (error) {
      if (error instanceof SyntaxError) throw new ReferenceValidationError(`无法读取校色基准文件 ${name}: ${error.message}`);
      throw error;
    }
    if (!isMapping(payload)) throw new ReferenceValidationError(`校色基准文件 ${name} 必须是 JSON 对象。`);
    if (!Object.hasOwn(payload, "reference_document")) payload.reference_document = `${REFERENCE_DATA_DIR}/${name}`;
    definitions.push(payload as BrandDefinition);
  }
  if (!definitions.some((item) => pyStr(item.id) === DEFAULT_REFERENCE_ID)) {
    definitions.push({
      id: DEFAULT_REFERENCE_ID,
      name: "大凡光学",
      description: "24 色 ColorChecker，4×6 / 3×8 排列均可使用",
      reference_file: DEFAULT_REFERENCE_DESC,
    });
  }
  return definitions;
}

async function buildBrand(definition: BrandDefinition, exposureAnchorTargetSrgb = EXPOSURE_ANCHOR_TARGET_SRGB): Promise<Brand> {
  let patches: ReferencePatch[];
  let referenceSource: ReferenceSource;
  if (Array.isArray(definition.patches)) {
    const normalized = normalizeReference(definition.patches, definitionSource(definition), {
      sourceType: "built_in", sourceName: pyStr(firstTruthy(definition.name, definition.id, "")),
    });
    patches = normalized.patches;
    referenceSource = normalized.source;
  } else {
    const text = new TextDecoder().decode(await readStaticData(pyStr(definition.reference_file)));
    patches = loadReferencePatches(text);
    referenceSource = normalizeReferenceSource(definitionSource(definition), {
      sourceType: "built_in", sourceName: pyStr(definition.name), patchCount: patches.length,
    });
  }
  return {
    id: pyStr(definition.id),
    name: pyStr(definition.name),
    description: pyStr(firstTruthy(definition.description, "")),
    patches: [...patches],
    color_map: buildColorMap(patches),
    reference_source: referenceSource,
    exposure_anchor_patch_index: EXPOSURE_ANCHOR_PATCH_INDEX,
    exposure_anchor_target_srgb: Math.trunc(exposureAnchorTargetSrgb),
  };
}

interface Registry { definitions: Map<string, BrandDefinition>; brands: Map<string, Brand>; defaultBrandId: string }
let registryPromise: Promise<Registry> | null = null;

function brandRegistry(): Promise<Registry> {
  registryPromise ??= (async () => {
    const definitions = await loadBrandDefinitions();
    const brands = new Map<string, Brand>();
    for (const definition of definitions) brands.set(pyStr(definition.id), await buildBrand(definition));
    return {
      definitions: new Map(definitions.map((d) => [pyStr(d.id), d])),
      brands,
      defaultBrandId: brands.keys().next().value!,
    };
  })().catch((error: unknown) => {
    registryPromise = null;
    throw error;
  });
  return registryPromise;
}

/** get_brand */
export async function getBrand(brandId: unknown, { exposureAnchorTargetSrgb = EXPOSURE_ANCHOR_TARGET_SRGB } = {}): Promise<Brand> {
  const registry = await brandRegistry();
  const key = truthy(brandId) ? pyStr(brandId) : registry.defaultBrandId;
  if (!registry.definitions.has(key)) throw new ValueError(`未知的校色卡品牌：${key}`);
  if (exposureAnchorTargetSrgb === EXPOSURE_ANCHOR_TARGET_SRGB) return registry.brands.get(key)!;
  return buildBrand(registry.definitions.get(key)!, exposureAnchorTargetSrgb);
}

/** resolve_reference */
export async function resolveReference({
  referenceId = null, referencePatches = null, referenceSource = null, exposureAnchorTargetSrgb = EXPOSURE_ANCHOR_TARGET_SRGB,
}: {
  referenceId?: unknown; referencePatches?: unknown; referenceSource?: unknown; exposureAnchorTargetSrgb?: number;
} = {}): Promise<Brand> {
  if (referencePatches === null || referencePatches === undefined) return getBrand(referenceId, { exposureAnchorTargetSrgb });
  const normalized = normalizeReference(referencePatches, referenceSource, { sourceType: "user_upload", sourceName: "自定义校色基准" });
  const source = normalized.source;
  const patches = [...normalized.patches];
  return {
    id: null,
    name: pyStr(source.source_name || "自定义校色基准"),
    description: "",
    patches,
    color_map: buildColorMap(patches),
    reference_source: source,
    warnings: [...normalized.warnings],
    exposure_anchor_patch_index: EXPOSURE_ANCHOR_PATCH_INDEX,
    exposure_anchor_target_srgb: Math.trunc(exposureAnchorTargetSrgb),
  };
}

/** list_brand_summaries */
export async function listBrandSummaries(): Promise<Record<string, unknown>[]> {
  const registry = await brandRegistry();
  return [...registry.brands.values()].map((brand) => ({
    id: brand.id,
    name: brand.name,
    description: brand.description,
    patchCount: brand.patches.length,
    source: brand.reference_source ?? null,
    serialNumber: isMapping(brand.reference_source) ? brand.reference_source.serial_number ?? null : null,
    labWhitePoint: isMapping(brand.reference_source) ? brand.reference_source.lab_white_point ?? null : "D50",
  }));
}

function normalizePatch(rawPatch: Raw, index: number): [ReferencePatch, string[]] {
  let label = pyStrip(pyStr(firstTruthy(rawPatch.label, rawPatch.name, `Patch ${index}`)));
  if (!label) label = `Patch ${index}`;
  let srgb = coerceSrgb(firstPresent(rawPatch, "sRGB", "srgb", "rgb"), index);
  const labD50Raw = coerceLab(firstPresent(rawPatch, "Lab_d50", "labD50", "lab_d50"), index, "D50");
  let labD65 = coerceLab(firstPresent(rawPatch, "Lab_d65", "labD65", "lab_d65"), index, "D65");
  let labD50 = labD50Raw;
  if (srgb === null && labD50 === null && labD65 === null) {
    throw new ReferenceValidationError(`色块 ${index} 至少需要完整 sRGB、Lab D50 或 Lab D65 三元组之一。`);
  }
  const warnings: string[] = [];
  if (srgb === null) {
    const sourceLab = labD65 !== null ? labD65 : labD50!;
    const sourceWhite = labD65 !== null ? "D65" : "D50";
    const [converted, clipped] = labToSrgb(sourceLab, sourceWhite);
    srgb = converted;
    if (clipped) warnings.push(`Patch ${index} ${sourceWhite} Lab clipped to sRGB gamut.`);
  }
  const linear = srgbToLinear(srgb.slice(0, 3).map((v) => v / 255.0));
  if (labD65 === null) labD65 = labTriplet(linearSrgbToLab(linear, "D65"));
  if (labD50 === null) labD50 = labTriplet(linearSrgbToLab(linear, "D50"));
  return [{ index, label, sRGB: srgb, Lab_d50: labD50, Lab_d65: labD65 }, warnings];
}

function definitionSource(definition: Raw): Raw {
  const raw = isMapping(definition.source) ? definition.source : {};
  return {
    source_type: firstTruthy(raw.source_type, raw.sourceType, "built_in"),
    source_name: firstTruthy(raw.source_name, raw.sourceName, definition.name ?? null),
    serial_number: firstTruthy(raw.serial_number, raw.serialNumber ?? null),
    lab_white_point: firstTruthy(raw.lab_white_point, raw.labWhitePoint, "D50"),
  };
}

function firstPresent(raw: Raw, ...keys: string[]): unknown {
  for (const key of keys) if (Object.hasOwn(raw, key)) return raw[key];
  return null;
}

function coercePatchIndex(rawPatch: Raw): number {
  const raw = firstPresent(rawPatch, "index", "number", "No", "no");
  let value: number;
  try {
    value = pyIntNumber(raw);
  } catch (error) {
    if (error instanceof ValueError || error instanceof PyTypeError) {
      throw new ReferenceValidationError("每个色块必须包含整数编号。", { cause: error });
    }
    throw error;
  }
  if (!(value >= 1 && value <= REFERENCE_PATCH_COUNT)) throw new ReferenceValidationError(`色块编号 ${value} 超出 1-24 范围。`);
  return value;
}

function coerceSrgb(raw: unknown, index: number): number[] | null {
  const values = coerceTriplet(raw, index, "sRGB");
  if (values === null) return null;
  return values.map((value) => {
    if (!(value >= 0.0 && value <= 255.0)) throw new ReferenceValidationError(`色块 ${index} 的 sRGB 必须在 0-255 范围内。`);
    return pyRoundInt(value);
  });
}

function coerceLab(raw: unknown, index: number, whitePoint: string): number[] | null {
  const values = coerceTriplet(raw, index, `Lab ${whitePoint}`);
  if (values === null) return null;
  if (!(values[0]! >= 0.0 && values[0]! <= 100.0)) {
    throw new ReferenceValidationError(`色块 ${index} 的 Lab ${whitePoint} L* 必须在 0-100 范围内。`);
  }
  if (!(values[1]! >= -150.0 && values[1]! <= 150.0 && values[2]! >= -150.0 && values[2]! <= 150.0)) {
    throw new ReferenceValidationError(`色块 ${index} 的 Lab ${whitePoint} a*/b* 超出支持范围。`);
  }
  return values.map(roundLabValue);
}

const isBlank = (item: unknown) => item === null || item === undefined || item === "";

function coerceTriplet(raw: unknown, index: number, name: string): number[] | null {
  if (raw === null || raw === undefined || raw === "") return null;
  if (!Array.isArray(raw)) throw new ReferenceValidationError(`色块 ${index} 的 ${name} 必须是三元组。`);
  const values = [...raw];
  if (values.length < 3) {
    if (values.every(isBlank)) return null;
    throw new ReferenceValidationError(`色块 ${index} 的 ${name} 必须包含 3 个数值。`);
  }
  const first = values.slice(0, 3);
  if (first.every(isBlank)) return null;
  if (first.some(isBlank)) throw new ReferenceValidationError(`色块 ${index} 的 ${name} 三元组不完整。`);
  try {
    return first.map((item) => pyFloatValue(item));
  } catch (error) {
    if (error instanceof ValueError || error instanceof PyTypeError) {
      throw new ReferenceValidationError(`色块 ${index} 的 ${name} 必须是数字。`, { cause: error });
    }
    throw error;
  }
}

function labToSrgb(lab: readonly number[], whitePoint: string): [number[], boolean] {
  const linear = labToLinearSrgb(lab.slice(0, 3), whitePoint);
  const clipped = linear.some((v) => v < -1e-6 || v > 1.0 + 1e-6);
  const srgb = linearToSrgb(linear.map((v) => Math.min(Math.max(v, 0.0), 1.0)));
  return [Array.from(srgb, (v) => Math.trunc(Math.min(Math.max(rint(v * 255.0), 0.0), 255.0))), clipped];
}

const labTriplet = (values: ArrayLike<number>) => Array.from(values).slice(0, 3).map(roundLabValue);
const roundLabValue = (value: number) => pyRound(value, 4);

function optionalStr(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const text = pyStrip(pyStr(value));
  return text || null;
}
