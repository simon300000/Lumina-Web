// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/replacement_history.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// None of these functions writes files, so all but pushReplacementCheckpoint run without `await`. A restore first
// prepares every copy (cache, colours, recipes, masks, selection, revision, both stacks) and then publishes all
// of them together. If preparing fails, nothing changes; Python could stop half way.
// Settings: LUMINA_REPLACEMENT_HISTORY_MAX_DEPTH and LUMINA_REPLACEMENT_HISTORY_MAX_BYTES are read through
// `getEnv`, which defaults to no settings until api/environ.ts is in main.
import { type NdArray, copyArray, isNdArray } from "../core/ndarray";
import { IndexError, PyTypeError, ValueError } from "../engine/errors";
import { type LockToken, sessionLocks } from "../engine/session_lock";
import { pyBool, pyGet, pyInt, pyIterate, pyStr } from "../lib/py_builtins";
import {
  type GetEnv, type PreviewCache, copyPreviewCacheRef, deepCopy, isDict, isPreviewCacheArtifactRef, noEnv,
  refreshPreviewCacheRevision, setItem,
} from "./preview_cache_artifacts";
import {
  RECIPE_OVERRIDE_APPLIED_MASKS_KEY, SELECTION_REGION_PREFIX, getSelectionRevision, selectionRegionId,
} from "./selection_state";
import type { SessionData, SessionStore } from "./session_store";

export const REPLACEMENT_UNDO_STACK_KEY = "replacement_undo_stack";
export const REPLACEMENT_REDO_STACK_KEY = "replacement_redo_stack";
export const REPLACEMENT_HISTORY_MAX_DEPTH_ENV = "LUMINA_REPLACEMENT_HISTORY_MAX_DEPTH";
export const REPLACEMENT_HISTORY_MAX_BYTES_ENV = "LUMINA_REPLACEMENT_HISTORY_MAX_BYTES";

const DEFAULT_MAX_DEPTH = 20n;
const DEFAULT_MAX_BYTES = 512n * 1024n * 1024n;

export const REPLACEMENT_CACHE_METADATA_FIELDS: ReadonlySet<string> = new Set([
  "color_palette", "color_layers", "layer_height_mm",
  "material_dynamic_layer_info", "original_material_dynamic_layer_info",
  "material_solver_info", "original_material_solver_info",
]);

export const REPLACEMENT_SESSION_FIELDS: readonly string[] = [
  "replacement_regions",
  "recipe_overrides",
  "recipe_override_count",
  "region_replacement_count",
  "global_replacement_base_matched_rgb",
  "global_replacement_base_material_matrix",
  "gradient_groups",
  "gradient_region_id_map",
  "merge_map",
  "editor_selection_mask",
  "editor_selection_revision",
  "editor_selection_content_generation",
  "free_color_set",
  // Applied-override mask snapshots travel with recipe_overrides, so /generate can apply historical overrides
  // whose selection IDs no longer exist.
  "recipe_override_applied_masks",
];

const SELECTION_FIELDS = ["editor_selection_mask", "editor_selection_revision", "editor_selection_content_generation"];

/** Per-session lock for history restoration (`replacement_history_lock`). Take it before `selectionLock`. */
export const replacementHistoryLock = sessionLocks();

export type Checkpoint = Record<string, unknown>;

function stack(sessionData: SessionData, key: string): Checkpoint[] {
  const value: unknown = pyGet(sessionData, key);
  return Array.isArray(value) ? value.filter(isDict) : [];
}

/** `(undo_count, redo_count)` */
export function historyCounts(sessionData: SessionData | null): [number, number] {
  if (!pyBool(sessionData)) return [0, 0];
  return [stack(sessionData!, REPLACEMENT_UNDO_STACK_KEY).length, stack(sessionData!, REPLACEMENT_REDO_STACK_KEY).length];
}

export const canUndo = (sessionData: SessionData | null) => historyCounts(sessionData)[0] > 0;
export const canRedo = (sessionData: SessionData | null) => historyCounts(sessionData)[1] > 0;

/** Clear both stacks, the selection and the recipe overrides for a new preview. */
export function clearReplacementHistory(sessionId: string, store: SessionStore): void {
  store.put(sessionId, REPLACEMENT_UNDO_STACK_KEY, []);
  store.put(sessionId, REPLACEMENT_REDO_STACK_KEY, []);
  store.put(sessionId, "editor_selection_mask", null);
  store.put(sessionId, "editor_selection_revision", 0);
  store.put(sessionId, "editor_selection_content_generation", 0);
  // A new preview makes every replacement invalid, including recipe overrides and their mask snapshots.
  store.put(sessionId, "recipe_overrides", []);
  store.put(sessionId, "recipe_override_count", 0);
  store.put(sessionId, RECIPE_OVERRIDE_APPLIED_MASKS_KEY, {});
}

// ---------------------------------------------------------------- copies and sizes

/** `_clone_value`: arrays and containers are copied one by one, so arrays shared before are not shared after. */
function cloneValue(value: unknown): unknown {
  if (isNdArray(value)) return copyArray(value);
  if (isDict(value)) {
    const copy: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) setItem(copy, key, cloneValue(item));
    return copy;
  }
  if (value instanceof Map) return new Map([...value].map(([key, item]) => [key, cloneValue(item)]));
  if (Array.isArray(value)) return value.map(cloneValue);
  if (value instanceof Set) return new Set([...value].map(cloneValue));
  return deepCopy(value);
}

function clonePreviewCacheDict(cache: PreviewCache): PreviewCache {
  const copy: PreviewCache = {};
  for (const [key, value] of Object.entries(cache)) setItem(copy, key, cloneValue(value));
  return copy;
}

const nbytes = (array: NdArray) => array.data.byteLength;

/** The bytes of all arrays inside a value. */
function estimateValueArrayNbytes(value: unknown): number {
  if (isNdArray(value)) return nbytes(value);
  let items: Iterable<unknown> = [];
  if (isDict(value)) items = Object.values(value);
  else if (value instanceof Map) items = value.values();
  else if (Array.isArray(value) || value instanceof Set) items = value;
  let total = 0;
  for (const item of items) total += estimateValueArrayNbytes(item);
  return total;
}

function estimateDictArrayNbytes(cache: PreviewCache): number {
  let total = 0;
  for (const value of Object.values(cache)) if (isNdArray(value)) total += nbytes(value);
  return total;
}

function previewCacheRefPathsAndBytes(ref: PreviewCache): [Set<string>, number] {
  const paths = new Set<string>();
  let total = 0;
  for (const fieldRef of Object.values(pyGet(ref, "fields", {}) as Record<string, unknown>)) {
    if (!isDict(fieldRef)) continue;
    const path: unknown = pyGet(fieldRef, "path");
    if (typeof path === "string" && path) paths.add(path);
    const value = intOrSkip(pyGet(fieldRef, "nbytes"));
    if (value !== null) total += value;
  }
  return [paths, total];
}

/** `int(value or 0)`, or null where Python catches TypeError or ValueError. */
function intOrSkip(value: unknown): number | null {
  try {
    return Number(pyInt(pyBool(value) ? value : 0));
  } catch (error) {
    if (error instanceof PyTypeError || error instanceof ValueError) return null;
    throw error;
  }
}

function stackArtifactNbytes(checkpoints: Checkpoint[]): number {
  let total = 0;
  for (const checkpoint of checkpoints) {
    const artifact = intOrSkip(pyGet(checkpoint, "artifact_nbytes"));
    if (artifact === null) continue;
    total += artifact;
    const fields = intOrSkip(pyGet(checkpoint, "session_fields_nbytes"));
    if (fields === null) continue;
    total += fields;
  }
  return total;
}

function limit(getEnv: GetEnv, name: string, fallback: bigint): number {
  const raw = getEnv(name);
  let value = fallback;
  if (raw !== undefined) {
    try {
      value = pyInt(raw);
    } catch (error) {
      if (!(error instanceof PyTypeError || error instanceof ValueError)) throw error;
    }
  }
  return Number(value > 1n ? value : 1n);
}

/** Keep the newest checkpoints within the depth, and drop the oldest while the bytes exceed the limit. */
function trimStack(checkpoints: Checkpoint[], getEnv: GetEnv): Checkpoint[] {
  const maxDepth = limit(getEnv, REPLACEMENT_HISTORY_MAX_DEPTH_ENV, DEFAULT_MAX_DEPTH);
  const maxBytes = limit(getEnv, REPLACEMENT_HISTORY_MAX_BYTES_ENV, DEFAULT_MAX_BYTES);
  const trimmed = checkpoints.slice(-maxDepth);
  while (trimmed.length > 1 && stackArtifactNbytes(trimmed) > maxBytes) trimmed.shift();
  return trimmed;
}

// ---------------------------------------------------------------- checkpoints

/** Capture a restorable checkpoint before a change. */
export function snapshotReplacementState(
  sessionData: SessionData,
  {
    label,
    sessionFields = null,
    kind = "content",
    includePreviewCache = true,
  }: {
    label: unknown;
    sessionFields?: readonly string[] | null;
    kind?: "content" | "selection";
    includePreviewCache?: boolean;
  },
): Checkpoint {
  const previewCache: unknown = pyGet(sessionData, "preview_cache");
  const clonedFields: Record<string, unknown> = {};
  for (const key of sessionFields ?? REPLACEMENT_SESSION_FIELDS) {
    if (Object.hasOwn(sessionData, key)) setItem(clonedFields, key, cloneValue(sessionData[key]));
  }
  const checkpoint: Checkpoint = {
    label: pyStr(label),
    kind,
    created_at: Date.now() / 1000,
    session_fields: clonedFields,
    // Arrays in session fields (such as packed override masks) count toward the byte limit.
    session_fields_nbytes: estimateValueArrayNbytes(clonedFields),
    artifact_paths: [],
    artifact_nbytes: 0,
  };
  if (!includePreviewCache) {
    checkpoint.preview_cache_ref = null;
  } else if (isPreviewCacheArtifactRef(previewCache)) {
    const ref = copyPreviewCacheRef(previewCache);
    checkpoint.preview_cache_ref = ref;
    const [paths, total] = previewCacheRefPathsAndBytes(ref);
    checkpoint.artifact_paths = [...paths].sort();
    checkpoint.artifact_nbytes = total;
  } else if (isDict(previewCache)) {
    checkpoint.preview_cache_arrays = clonePreviewCacheDict(previewCache);
    checkpoint.artifact_nbytes = estimateDictArrayNbytes(previewCache);
  } else {
    checkpoint.preview_cache_ref = null;
  }
  return checkpoint;
}

/** A selection-only checkpoint, without the preview arrays. */
export function snapshotSelectionState(sessionData: SessionData, { label }: { label: unknown }): Checkpoint {
  return snapshotReplacementState(sessionData, {
    label, sessionFields: SELECTION_FIELDS, kind: "selection", includePreviewCache: false,
  });
}

/**
 * Push a checkpoint on the undo stack and, by default, clear the redo stack. It takes the history lock; pass
 * `held` when the caller holds it already.
 */
export async function pushReplacementCheckpoint(
  sessionId: string,
  store: SessionStore,
  sessionData: SessionData,
  checkpoint: Checkpoint | null,
  { clearRedo = true, held, getEnv = noEnv }: { clearRedo?: boolean; held?: LockToken; getEnv?: GetEnv } = {},
): Promise<void> {
  if (!pyBool(checkpoint)) return;
  // A push during a restore could lose or duplicate entries of the same stacks.
  await replacementHistoryLock(sessionId).run(() => {
    const undoStack = trimStack([...stack(sessionData, REPLACEMENT_UNDO_STACK_KEY), checkpoint!], getEnv);
    sessionData[REPLACEMENT_UNDO_STACK_KEY] = undoStack;
    store.put(sessionId, REPLACEMENT_UNDO_STACK_KEY, undoStack);
    if (clearRedo) {
      sessionData[REPLACEMENT_REDO_STACK_KEY] = [];
      store.put(sessionId, REPLACEMENT_REDO_STACK_KEY, []);
    }
  }, held);
}

function defaultValue(key: string): unknown {
  switch (key) {
    case "replacement_regions":
    case "recipe_overrides":
      return [];
    case "recipe_override_count":
    case "region_replacement_count":
    case "editor_selection_revision":
    case "editor_selection_content_generation":
      return 0;
    case "free_color_set":
      return new Set();
    case "recipe_override_applied_masks":
      return {};
    default:
      return null;
  }
}

const anyNonzero = (array: NdArray) => {
  const data = array.data as ArrayLike<number | bigint>;
  for (let i = 0; i < data.length; i++) if (data[i] !== 0 && data[i] !== 0n) return true;
  return false;
};

/** Every change of a restore, in Python's order, before anything is published. */
function prepareRestore(sessionData: SessionData, checkpoint: Checkpoint, preserveSelection: boolean) {
  const updates: [string, unknown][] = [];
  const ref: unknown = pyGet(checkpoint, "preview_cache_ref");
  const arrays: unknown = pyGet(checkpoint, "preview_cache_arrays");
  let previewCache: PreviewCache | null = null;
  if (isPreviewCacheArtifactRef(ref)) previewCache = copyPreviewCacheRef(ref);
  else if (isDict(arrays)) previewCache = clonePreviewCacheDict(arrays);
  if (previewCache !== null) updates.push(["preview_cache", refreshPreviewCacheRevision(previewCache)]);

  const restored: unknown = pyGet(checkpoint, "session_fields");
  const restoredFields = (pyBool(restored) ? restored : {}) as Record<string, unknown>;
  const currentSelectionRevision = getSelectionRevision(sessionData);
  const restoreKeys = pyGet(checkpoint, "kind") === "selection" ? SELECTION_FIELDS : REPLACEMENT_SESSION_FIELDS;
  let restoredMask: unknown = pyGet(sessionData, "editor_selection_mask");
  for (const key of restoreKeys) {
    // Revisions identify publications of this live session. Rewinding them would make clients reject a
    // successful undo as stale, and let a delayed gesture match a reused revision.
    if (key === "editor_selection_revision" || key === "editor_selection_content_generation") continue;
    if (preserveSelection && SELECTION_FIELDS.includes(key)) continue;
    const value = cloneValue(Object.hasOwn(restoredFields, key) ? restoredFields[key] : defaultValue(key));
    if (key === "editor_selection_mask") restoredMask = value;
    updates.push([key, value]);
  }
  if (preserveSelection) return { updates, selection: null };

  // Both kinds of history can restore a mask: publish a new revision and its region ID together. Imported
  // projects keep applied masks under their original tokens, so go past the saved revision as well.
  const restoredRevision = Math.max(currentSelectionRevision, getSelectionRevision(restoredFields)) + 1;
  updates.push(["editor_selection_revision", restoredRevision]);
  // The dict of region ID → mask is a Map when selection_state.ts or the converter routes wrote it, and a plain
  // object in older sessions: keep whichever the session has.
  const current: unknown = pyGet(sessionData, "selected_region_masks");
  const masked = isNdArray(restoredMask) && restoredRevision > 0 && anyNonzero(restoredMask);
  if (current instanceof Map) {
    const stale = [...current.keys()].filter((key) => typeof key === "string" && key.startsWith(SELECTION_REGION_PREFIX));
    return {
      updates,
      selection: () => {
        for (const key of stale) current.delete(key);
        if (masked) current.set(selectionRegionId(restoredRevision), restoredMask);
        return current;
      },
    };
  }
  const regionMasks = (isDict(current) ? current : {}) as Record<string, unknown>;
  const stale = Object.keys(regionMasks).filter((key) => key.startsWith(SELECTION_REGION_PREFIX));
  return {
    updates,
    selection: () => {
      for (const key of stale) delete regionMasks[key];
      if (masked) regionMasks[selectionRegionId(restoredRevision)] = restoredMask;
      return regionMasks;
    },
  };
}

function publish(
  sessionId: string,
  store: SessionStore,
  sessionData: SessionData,
  { updates, selection }: ReturnType<typeof prepareRestore>,
): void {
  for (const [key, value] of updates) {
    sessionData[key] = value;
    store.put(sessionId, key, value);
  }
  if (selection) {
    const regionMasks = selection();
    sessionData.selected_region_masks = regionMasks;
    store.put(sessionId, "selected_region_masks", regionMasks);
  }
}

/** Restore a checkpoint through the shared contract of undo, redo and project restore. */
export function restoreReplacementCheckpoint(
  sessionId: string,
  store: SessionStore,
  sessionData: SessionData,
  checkpoint: Checkpoint,
  { preserveSelection = false }: { preserveSelection?: boolean } = {},
): void {
  publish(sessionId, store, sessionData, prepareRestore(sessionData, checkpoint, preserveSelection));
}

/** Restore one undo or redo checkpoint and return it. Call it while holding the history lock. */
export function restoreFromHistory(
  sessionId: string,
  store: SessionStore,
  sessionData: SessionData,
  { action, getEnv = noEnv }: { action: "undo" | "redo"; getEnv?: GetEnv },
): Checkpoint {
  const sourceKey = action === "undo" ? REPLACEMENT_UNDO_STACK_KEY : REPLACEMENT_REDO_STACK_KEY;
  const targetKey = action === "undo" ? REPLACEMENT_REDO_STACK_KEY : REPLACEMENT_UNDO_STACK_KEY;
  const source = stack(sessionData, sourceKey);
  if (source.length === 0) throw new IndexError(`No replacement ${action} checkpoint available`);
  const checkpoint = source.at(-1)!;
  const label = `${action}_current`;
  const current = pyGet(checkpoint, "kind") === "selection"
    ? snapshotSelectionState(sessionData, { label })
    : snapshotReplacementState(sessionData, { label });
  const nextSource = source.slice(0, -1);
  const nextTarget = trimStack([...stack(sessionData, targetKey), current], getEnv);
  const restore = prepareRestore(sessionData, checkpoint, false);

  publish(sessionId, store, sessionData, restore);
  sessionData[sourceKey] = nextSource;
  sessionData[targetKey] = nextTarget;
  store.put(sessionId, sourceKey, nextSource);
  store.put(sessionId, targetKey, nextTarget);
  return checkpoint;
}

/** The artifact files that the checkpoints of both stacks use. */
export function collectCheckpointArtifactPaths(sessionData: SessionData | null): Set<string> {
  const paths = new Set<string>();
  if (!pyBool(sessionData)) return paths;
  for (const key of [REPLACEMENT_UNDO_STACK_KEY, REPLACEMENT_REDO_STACK_KEY]) {
    for (const checkpoint of stack(sessionData!, key)) {
      const listed: unknown = pyGet(checkpoint, "artifact_paths");
      for (const path of pyBool(listed) ? pyIterate(listed) : []) {
        if (typeof path === "string" && path) paths.add(path);
      }
      const ref: unknown = pyGet(checkpoint, "preview_cache_ref");
      if (isPreviewCacheArtifactRef(ref)) for (const path of previewCacheRefPathsAndBytes(ref)[0]) paths.add(path);
    }
  }
  return paths;
}
