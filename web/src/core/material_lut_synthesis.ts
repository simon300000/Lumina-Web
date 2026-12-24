// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/material_lut_synthesis.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Loads material archives into MaterialParams and builds the palette helpers of material-archive LUTs.
//
// The material library is `materials/` in the user's files (core/single_stage/material_files.ts MATERIALS_DIR), read
// through a MaterialTree. `materialsDir` takes the place of upstream's `materials_dir` argument; `tree` may pass a tree
// that is already loaded (the registry installs from one before it is committed). JSON objects are plain objects, as
// in core/single_stage. The solver functions that upstream re-exports from material_color_solver are imported from
// core/material_color_solver.ts directly.
import { getLogger } from "../api/structured_logging";
import { FileNotFoundError, OverflowError, PyTypeError, ValueError, isMemoryError } from "../engine/errors";
import { pyBool, pyFloatValue, pyInt, pyLower, pyStr, pyStrip } from "../lib/py_builtins";
import { PyFloat, pyJsonLoads } from "../lib/python_json";
import { decodeUtf8 } from "../lib/utf8";
import { type MaterialParams, linearToSrgbUint8 } from "./material_color_solver";
import {
  MATERIALS_DIR, isInternalMaterialDirectory, isJsonReadError, normalizeRelativeDirectoryName, relativeDirectoryName,
  resolveSavedMaterialDir,
} from "./single_stage/material_files";
import { localMaterialContentHash } from "./single_stage/material_package";
import { materialSyncMetadataByDirectory } from "./single_stage/material_sync";
import { MaterialTree, joinPath } from "./single_stage/material_tree";
import { type Dict, get, isDict, pySplit } from "./single_stage/python_support";

const log = getLogger("core.material_lut_synthesis");

// ---- errors ----

function materialSolverValueError(materialLabel: string, reason: string): ValueError {
  const label = pyStrip(pyBool(materialLabel) ? pyStr(materialLabel) : "selected material") || "selected material";
  return new ValueError(
    `Material '${label}' cannot be used by the material solver: ${reason}. ` +
    "Re-fit Stage A or import a complete Lumina material export.",
  );
}

const STAGE_A_PARAMS_FILE_REASON = "stage_a_params_file must reference an existing file inside the material directory";

const stageAParamsFileError = (materialLabel: string) => materialSolverValueError(materialLabel, STAGE_A_PARAMS_FILE_REASON);

/** `_resolve_stage_a_params_path()`: the Stage A file of an archive, which must be a file inside its directory. */
function resolveStageAParamsPath(tree: MaterialTree, materialDir: string, archive: Dict, materialLabel: string): string {
  const rawValue: unknown = get(archive, "stage_a_params_file");
  let rawFilename: string;
  if (rawValue === null) rawFilename = "stage_A_parameters.json";
  else if (typeof rawValue === "string") rawFilename = pyStrip(rawValue);
  else throw stageAParamsFileError(materialLabel);

  const normalized = rawFilename.replaceAll("\\", "/");
  // PureWindowsPath(raw).drive is any character followed by ":"; a root or UNC path starts with "/" once normalized.
  if (!normalized || normalized.startsWith("/") || (Array.from(rawFilename)[1] === ":")) {
    throw stageAParamsFileError(materialLabel);
  }
  const parts = normalized.split("/").filter((part) => part !== "");
  if (parts.length === 0 || parts.some((part) => part === "." || part === "..")) {
    throw stageAParamsFileError(materialLabel);
  }
  // Path.resolve(strict=True) raises this ValueError (not caught upstream) for a NUL character.
  if (parts.some((part) => part.includes("\0"))) throw new ValueError("lstat: embedded null character in path");
  const path = joinPath(materialDir, ...parts);
  if (!tree.isFile(path)) throw stageAParamsFileError(materialLabel);
  return path;
}

/** A JSON number: `isinstance(value, (int, float))` without booleans. */
const isJsonNumber = (value: unknown): boolean =>
  typeof value === "number" || typeof value === "bigint" || value instanceof PyFloat;

/** `_solver_vector()`: three finite numbers, optionally not negative or positive. */
function solverVector(
  rawValue: unknown, materialLabel: string, fieldPath: string,
  { nonNegative = false, positive = false }: { nonNegative?: boolean; positive?: boolean } = {},
): Float64Array {
  const notThree = () => materialSolverValueError(materialLabel, `${fieldPath} must contain exactly 3 finite numbers`);
  if (!Array.isArray(rawValue) || rawValue.length !== 3 || !rawValue.every(isJsonNumber)) throw notThree();
  // An integer that is too large for a float becomes Infinity here.
  const vector = Float64Array.from(rawValue as unknown[], (value) =>
    typeof value === "bigint" ? Number(value) : pyFloatValue(value));
  if (!vector.every(Number.isFinite)) throw notThree();
  if (nonNegative && !vector.every((value) => value >= 0)) {
    throw materialSolverValueError(materialLabel, `${fieldPath} must contain non-negative numbers`);
  }
  if (positive && !vector.every((value) => value > 0)) {
    throw materialSolverValueError(materialLabel, `${fieldPath} must contain positive numbers`);
  }
  return vector;
}

/**
 * `validate_stage_a_solver_parameters()`: checks a parsed Stage A JSON payload and returns E, k and the white
 * substrate C0.
 */
export function validateStageASolverParameters(
  stageA: unknown, { materialLabel }: { materialLabel: string },
): [E: Float64Array, k: Float64Array, C0White: Float64Array] {
  if (!isDict(stageA)) throw materialSolverValueError(materialLabel, "Stage A parameters must be a JSON object");
  const parameters: unknown = get(stageA, "parameters");
  if (!isDict(parameters)) throw materialSolverValueError(materialLabel, "parameters must be a JSON object");
  const channels: unknown = get(parameters, "channels");
  const channelError = () =>
    materialSolverValueError(materialLabel, "parameters.channels[0] must be an object with E and k vectors");
  if (!Array.isArray(channels) || channels.length === 0) throw channelError();
  const channel0: unknown = channels[0];
  if (!isDict(channel0)) throw channelError();

  const E = solverVector(get(channel0, "E"), materialLabel, "parameters.channels[0].E", { nonNegative: true });
  const k = solverVector(get(channel0, "k"), materialLabel, "parameters.channels[0].k", { positive: true });

  let c0Raw: unknown = null;
  const substrates: unknown = get(parameters, "substrates");
  if (Array.isArray(substrates)) {
    for (const substrate of substrates as unknown[]) {
      if (isDict(substrate) && get(substrate, "substrate_id") === "white") {
        c0Raw = get(substrate, "C0");
        break;
      }
    }
  }
  if (c0Raw === null) {
    const fittedSubstrates: unknown = get(stageA, "fitted_substrates");
    if (isDict(fittedSubstrates)) {
      const whiteFitted: unknown = get(fittedSubstrates, "white");
      if (isDict(whiteFitted)) c0Raw = get(whiteFitted, "C0");
    }
  }
  if (c0Raw === null) {
    throw materialSolverValueError(
      materialLabel,
      "Stage A parameters must include white substrate C0 as " +
      "parameters.substrates[substrate_id='white'].C0 or fitted_substrates.white.C0",
    );
  }
  const C0White = solverVector(c0Raw, materialLabel, "white substrate C0", { nonNegative: true });
  return [E, k, C0White];
}

/** One element of `np.asarray(values, dtype=np.uint8)` (NumPy 2: Python integers out of range are an OverflowError). */
function uint8Element(value: unknown): number {
  let integer: bigint;
  if (value instanceof PyFloat || (typeof value === "number" && !Number.isInteger(value))) {
    // A float is cast like C: truncated toward zero; NaN becomes 0.
    const float = pyFloatValue(value);
    return Number.isNaN(float) ? 0 : Number(BigInt.asUintN(8, BigInt(Math.trunc(float))));
  }
  if (typeof value === "boolean") integer = value ? 1n : 0n;
  else integer = pyInt(value);
  if (integer < 0n || integer > 255n) throw new OverflowError(`Python integer ${integer} out of bounds for uint8`);
  return Number(integer);
}

export interface LoadMaterialOptions {
  /** Upstream's `materials_dir`: another materials root. The internal-directory check only runs without it. */
  materialsDir?: string | null;
  /** A loaded tree that holds the root; it is loaded from the user's files when missing. */
  tree?: MaterialTree;
  /** `material_sync.materialSyncMetadataByDirectory()` of the root; read from the tree when missing. */
  syncByDirectory?: ReadonlyMap<string, Dict>;
}

/** `_sync_metadata()`: the registry identity of the installed materials, which is optional. */
async function syncMetadata(tree: MaterialTree, root: string): Promise<ReadonlyMap<string, Dict>> {
  try {
    return await materialSyncMetadataByDirectory(tree, root);
  } catch (error) {
    if (isMemoryError(error)) throw error;
    log.warning(`Skipping optional material sync metadata: ${error instanceof Error ? error.message : String(error)}`);
    return new Map();
  }
}

/** `load_material_params()`: the Beer-Lambert parameters of a saved material archive. */
export async function loadMaterialParams(
  directoryName: string, { materialsDir = null, tree, syncByDirectory }: LoadMaterialOptions = {},
): Promise<MaterialParams> {
  const root = materialsDir || MATERIALS_DIR;
  const files = tree ?? (await MaterialTree.load(root));
  let materialDir: string;
  try {
    materialDir = resolveSavedMaterialDir(files, root, directoryName);
  } catch (error) {
    if (error instanceof FileNotFoundError) throw new FileNotFoundError(`Material directory not found: ${directoryName}`);
    throw error;
  }

  if (!materialsDir) {
    const relativePath = relativeDirectoryName(root, materialDir);
    if (isInternalMaterialDirectory(directoryName) || isInternalMaterialDirectory(relativePath)) {
      throw new ValueError(
        `Material '${directoryName}' belongs to an internal library directory. Choose a material from your library.`,
      );
    }
  }

  const archivePath = joinPath(materialDir, "material.json");
  if (!files.exists(archivePath)) throw new FileNotFoundError(`material.json not found in ${directoryName}`);
  const archiveError = `Material '${directoryName}' has an unreadable material.json. Import a complete material archive.`;
  let archiveBytes: Uint8Array<ArrayBuffer>;
  let archive: unknown;
  try {
    archiveBytes = await files.read(archivePath);
    archive = pyJsonLoads(decodeUtf8(archiveBytes));
  } catch (error) {
    if (isJsonReadError(error)) throw new ValueError(archiveError, { cause: error });
    throw error;
  }
  if (!isDict(archive)) throw new ValueError(archiveError);
  const materialNameRaw: unknown = get(archive, "material_name");
  const materialName = pyBool(materialNameRaw) ? pyStr(materialNameRaw) : directoryName;

  const stageAPath = resolveStageAParamsPath(files, materialDir, archive, directoryName);
  // The same bytes are used for the solver and for the content hash.
  let stageABytes: Uint8Array<ArrayBuffer>;
  let stageA: unknown;
  try {
    stageABytes = await files.read(stageAPath);
    stageA = pyJsonLoads(decodeUtf8(stageABytes));
  } catch (error) {
    if (isJsonReadError(error)) throw stageAParamsFileError(directoryName);
    throw error;
  }
  const [E, k, C0White] = validateStageASolverParameters(stageA, { materialLabel: directoryName });

  let materialSummary: unknown = get(archive, "material_summary");
  if (!isDict(materialSummary)) materialSummary = {};
  const estimatedRgbRaw: unknown = get(materialSummary as Dict, "estimated_rgb");
  const estimatedRgb = Array.isArray(estimatedRgbRaw) && estimatedRgbRaw.length >= 3
    ? Uint8Array.from(estimatedRgbRaw.slice(0, 3) as unknown[], uint8Element)
    : linearToSrgbUint8(E);

  const contentHash = await localMaterialContentHash(files, materialDir, archive, {
    archiveBytes, stageABytes, stageAPath,
  });
  let materialId: unknown = get(archive, "material_id");
  let revisionId: unknown = get(archive, "revision_id");
  const synced = (syncByDirectory ?? (await syncMetadata(files, root))).get(normalizeRelativeDirectoryName(directoryName));
  if (synced && contentHash && get(synced, "display_hash") === contentHash) {
    materialId = synced.sync_material_id;
    revisionId = synced.sync_revision_id;
  }

  const materialType: unknown = get(archive, "material_type");
  return Object.freeze({
    name: materialName,
    directory_name: directoryName,
    E,
    k,
    C0_white: C0White,
    estimated_rgb: estimatedRgb,
    material_type: typeof materialType === "string" ? pyStrip(materialType) || null : null,
    backing_only: false,
    material_id: typeof materialId === "string" ? materialId : null,
    revision_id: typeof revisionId === "string" ? revisionId : null,
    content_hash: contentHash,
  });
}

/**
 * `material_output_names()`: the physical slots in order. The backing material gets an extra slot at the end when it
 * is not one of the recipe materials.
 */
export function materialOutputNames(selected: readonly string[] | null | undefined, backing: unknown): string[] {
  const names = [...(selected ?? [])];
  if (names.length > 0 && typeof backing === "string" && backing && !names.includes(backing)) names.push(backing);
  return names;
}

/** `with_independent_backing()`: marks the extra physical slot in a copy of the palette. */
export function withIndependentBacking(materials: readonly MaterialParams[], backing: unknown): readonly MaterialParams[] {
  const last = materials.at(-1);
  if (!backing || last?.directory_name !== backing) return materials;
  return [...materials.slice(0, -1), Object.freeze({ ...last, backing_only: true })];
}

/** `load_multiple_materials()`: the archives in the given order. */
export async function loadMultipleMaterials(
  directoryNames: readonly string[], options: LoadMaterialOptions = {},
): Promise<MaterialParams[]> {
  if (directoryNames.length === 0) throw new ValueError("At least one material must be selected");
  const tree = options.tree ?? (await MaterialTree.load(options.materialsDir || MATERIALS_DIR));
  const syncByDirectory = options.syncByDirectory ?? (await syncMetadata(tree, options.materialsDir || MATERIALS_DIR));
  const materials: MaterialParams[] = [];
  for (const name of directoryNames) materials.push(await loadMaterialParams(name, { ...options, tree, syncByDirectory }));
  return materials;
}

// ---- preview colours and slot names ----

/** `build_material_slot_names()`: the material names, used as mesh and object names in the 3MF. */
export function buildMaterialSlotNames(materials: readonly MaterialParams[]): string[] {
  return materials.map((material) => material.name);
}

export interface LockedMaterialRevision {
  source_slot_key: string;
  content_hash: string | null;
}

/** `capture_locked_material_revisions()`: the solver inputs, independent of the optional registry identity. */
export function captureLockedMaterialRevisions(materials: readonly MaterialParams[]): LockedMaterialRevision[] {
  return materials.map((material) => ({
    source_slot_key: material.directory_name, content_hash: material.content_hash ?? null,
  }));
}

/** `verify_locked_material_revisions()`: what changed since the preview, or null. */
export function verifyLockedMaterialRevisions(
  lockedRevisions: readonly unknown[], currentMaterials: readonly MaterialParams[],
): string | null {
  const current = captureLockedMaterialRevisions(currentMaterials);
  if (lockedRevisions.length !== current.length) {
    return "Selected material count changed since preview. Please re-preview.";
  }
  for (const [index, actual] of current.entries()) {
    const expected = lockedRevisions[index];
    if (
      !isDict(expected) || get(expected, "source_slot_key") !== actual.source_slot_key
      || get(expected, "content_hash") !== actual.content_hash
    ) {
      return `Material '${actual.source_slot_key}' changed since preview. Please re-preview.`;
    }
  }
  return null;
}

/** `build_material_preview_colors()`: material index → [R, G, B, 255]. */
export function buildMaterialPreviewColors(materials: readonly MaterialParams[]): Record<number, number[]> {
  const preview: Record<number, number[]> = {};
  materials.forEach((material, index) => {
    const rgb = material.estimated_rgb;
    preview[index] = [rgb[0]!, rgb[1]!, rgb[2]!, 255];
  });
  return preview;
}

function looksLikeWhiteMaterialLabel(label: unknown): boolean {
  const text = pyLower(pyStrip(pyBool(label) ? pyStr(label) : ""));
  if (!text) return false;
  if (text.includes("白")) return true;
  const tokens = pySplit(
    text.replaceAll("\\", "/").replaceAll("/", " ").replaceAll("-", " ").replaceAll("_", " "),
  );
  return tokens.includes("white") || tokens.includes("w");
}

const INT32_MIN = -(2n ** 31n);
const INT32_MAX = 2n ** 31n - 1n;

/** `_preview_color_rgb()`: the RGB of a preview colour, or null when it is missing or not a valid colour. */
function previewColorRgb(previewColors: unknown, index: number): number[] | null {
  let raw: unknown;
  if (previewColors instanceof Map) {
    raw = previewColors.get(index) ?? null;
    if (raw === null) raw = previewColors.get(String(index)) ?? null;
  } else if (isDict(previewColors)) {
    // A session's preview colours have string keys after structuredClone; the integer key is the same key here.
    raw = get(previewColors, String(index));
  } else {
    return null;
  }
  if (!Array.isArray(raw) || raw.length < 3) return null;
  let rgb: bigint[];
  try {
    rgb = [pyInt(raw[0]), pyInt(raw[1]), pyInt(raw[2])];
  } catch (error) {
    if (error instanceof PyTypeError || error instanceof ValueError) return null;
    throw error;
  }
  for (const value of rgb) {
    if (value < INT32_MIN || value > INT32_MAX) throw new OverflowError(`Python integer ${value} out of bounds for int32`);
  }
  if (!rgb.every((value) => value >= 0n && value <= 255n)) return null;
  return rgb.map(Number);
}

/**
 * `infer_material_archive_base_channel_idx()`: the white (base) channel of a material-archive palette: the first
 * slot or directory whose name looks white, else the preview colour nearest (245, 245, 245) within a squared
 * distance of 6400, else 0.
 */
export function inferMaterialArchiveBaseChannelIdx(
  selectedMaterials: readonly unknown[], slotNames: readonly unknown[], previewColors: unknown,
): number {
  for (const [index, dirName] of selectedMaterials.entries()) {
    const rawSlot = index < slotNames.length ? slotNames[index] : null;
    if (looksLikeWhiteMaterialLabel(rawSlot) || looksLikeWhiteMaterialLabel(dirName)) return index;
  }
  let bestIndex = 0;
  let bestDistance: number | null = null;
  for (let index = 0; index < selectedMaterials.length; index++) {
    const rgb = previewColorRgb(previewColors, index);
    if (rgb === null) continue;
    const distance = rgb.reduce((sum, value) => sum + (value - 245) ** 2, 0);
    if (bestDistance === null || distance < bestDistance) {
      bestDistance = distance;
      bestIndex = index;
    }
  }
  return bestDistance !== null && bestDistance <= 6400 ? bestIndex : 0;
}
