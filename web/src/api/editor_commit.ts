// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/editor_commit.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// These functions do not use `await`, so each one is already atomic and does not need
// `replacement_history_lock`. Where Python calls them inside that lock, keep doing so.
import { HTTPException } from "../engine/http";
import { ValueError, registerError } from "../engine/errors";
import type { SessionData, SessionStore } from "./session_store";
import { getVisibleRegionGeneration } from "./visible_region_cache";

export const EDITOR_CONTENT_REVISION_KEY = "editor_content_revision";
export const EDITOR_COMMIT_RECEIPTS_KEY = "editor_commit_receipts";
export const EDITOR_COMMIT_RECEIPT_LIMIT = 64;

export type EditorCommitStatus = "pending" | "committed" | "failed" | "unknown";

export interface EditorCommitReceipt {
  operation_id: string;
  operation: string;
  status: EditorCommitStatus;
  editor_content_revision: number;
  started_at: number;
  updated_at: number;
  visible_content_revision?: number;
  selection_revision?: number | null;
  result?: Record<string, unknown>;
  error_type?: string;
}

const RESULT_LIST_FIELDS = new Set([
  "replacement_regions",
  "recipe_overrides",
  "free_color_set",
  "material_dynamic_recipes",
  "material_layer_benefit_curve",
  "gradient_groups",
]);
const RESULT_FIELDS = new Set([
  ...RESULT_LIST_FIELDS,
  "preview_url",
  "preview_glb_url",
  "recipe_override_count",
  "region_replacement_count",
  "color_layers",
  "layer_height_mm",
  "can_undo",
  "can_redo",
  "material_layer_benefit_scope",
  "material_layer_benefit_pixel_count",
]);

/** Reject a duplicate operation ID before the editor changes any state. */
export class EditorCommitReplayError extends HTTPException {
  constructor(readonly operation_id: string, readonly receipt_status: string) {
    super(
      409,
      `Editor operation '${operation_id}' already has status ` +
        `'${receipt_status}'; query its receipt instead of replaying it.`,
    );
  }
}
registerError("EditorCommitReplayError", EditorCommitReplayError);

/** Return the monotonic version of all committed output-affecting edits. */
export function getEditorContentRevision(sessionData: SessionData): number {
  const value: unknown = sessionData[EDITOR_CONTENT_REVISION_KEY];
  if (value !== null && value !== undefined) {
    const revision = Math.trunc(Number(value));
    if (Number.isFinite(revision)) return Math.max(0, revision);
  }
  return Math.max(0, getVisibleRegionGeneration(sessionData));
}

/**
 * Advance and save the unified content version. Call it while holding the session's editor lock, after the
 * cache and session fields were published and before the receipt is marked as committed.
 */
export function advanceEditorContentRevision(
  sessionId: string,
  store: SessionStore,
  sessionData: SessionData,
): number {
  const next = getEditorContentRevision(sessionData) + 1;
  sessionData[EDITOR_CONTENT_REVISION_KEY] = next;
  store.put(sessionId, EDITOR_CONTENT_REVISION_KEY, next);
  return next;
}

type Receipts = Record<string, EditorCommitReceipt>;

function receiptMap(sessionData: SessionData): Receipts {
  const raw: unknown = sessionData[EDITOR_COMMIT_RECEIPTS_KEY];
  if (raw === null || typeof raw !== "object") return {};
  return Object.fromEntries(
    Object.entries(raw as Receipts)
      .filter(([, value]) => value !== null && typeof value === "object")
      .map(([id, value]) => [id, structuredClone(value)]),
  );
}

/** Return a bounded client operation ID, or a new one if it is missing. */
export function normalizeEditorOperationId(operationId: string | null | undefined): string {
  const value = (operationId ?? "").trim();
  if (!value) return crypto.randomUUID().replaceAll("-", "");
  if ([...value].length > 128) throw new ValueError("editor operation id is too long");
  return value;
}

/** Record that an editor operation has started. */
export function beginEditorCommit(
  sessionId: string,
  store: SessionStore,
  sessionData: SessionData,
  options: { operationId: string | null | undefined; operation: string },
): string {
  const id = normalizeEditorOperationId(options.operationId);
  const receipts = receiptMap(sessionData);
  if (Object.hasOwn(receipts, id)) throw new EditorCommitReplayError(id, receipts[id].status || "unknown");
  const now = Date.now() / 1000;
  receipts[id] = {
    operation_id: id,
    operation: options.operation,
    status: "pending",
    editor_content_revision: getEditorContentRevision(sessionData),
    started_at: now,
    updated_at: now,
  };
  persistReceipts(sessionId, store, sessionData, receipts);
  return id;
}

function existingReceipt(receipts: Receipts, operationId: string, now: number): Partial<EditorCommitReceipt> {
  return Object.hasOwn(receipts, operationId)
    ? receipts[operationId]
    : { operation_id: operationId, operation: "unknown", started_at: now };
}

/** Mark an operation as committed, after its caches, session fields and history were all written. */
export function publishEditorCommit(
  sessionId: string,
  store: SessionStore,
  sessionData: SessionData,
  options: {
    operationId: string;
    editorContentRevision?: number | null;
    selectionRevision?: number | null;
    result?: Record<string, unknown> | null;
  },
): EditorCommitReceipt {
  const receipts = receiptMap(sessionData);
  const now = Date.now() / 1000;
  const receipt = {
    ...existingReceipt(receipts, options.operationId, now),
    status: "committed",
    editor_content_revision: options.editorContentRevision ?? getEditorContentRevision(sessionData),
    visible_content_revision: getVisibleRegionGeneration(sessionData),
    selection_revision: options.selectionRevision ?? null,
    updated_at: now,
  } as EditorCommitReceipt;
  if (options.result) receipt.result = boundedEditorCommitResult(options.result);
  receipts[options.operationId] = receipt;
  persistReceipts(sessionId, store, sessionData, receipts);
  return structuredClone(receipt);
}

/** Keep only the small business fields that the client needs if it lost the response. */
function boundedEditorCommitResult(result: Record<string, unknown>): Record<string, unknown> {
  const bounded: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(result)) {
    if (!RESULT_FIELDS.has(key) || value === undefined) continue;
    if (Array.isArray(value)) {
      if (RESULT_LIST_FIELDS.has(key)) bounded[key] = structuredClone(value);
    } else if (value === null || ["string", "number", "boolean"].includes(typeof value)) {
      bounded[key] = value;
    } else if (Object.getPrototypeOf(value) === Object.prototype) {
      bounded[key] = structuredClone(value);
    }
  }
  return bounded;
}

/** Mark a failure. Only use it when the caller knows that nothing was published. */
export function failEditorCommit(
  sessionId: string,
  store: SessionStore,
  sessionData: SessionData,
  options: { operationId: string; errorType: string },
): EditorCommitReceipt {
  const receipts = receiptMap(sessionData);
  const now = Date.now() / 1000;
  const receipt = {
    ...existingReceipt(receipts, options.operationId, now),
    status: "failed",
    editor_content_revision: getEditorContentRevision(sessionData),
    error_type: options.errorType,
    updated_at: now,
  } as EditorCommitReceipt;
  receipts[options.operationId] = receipt;
  persistReceipts(sessionId, store, sessionData, receipts);
  return structuredClone(receipt);
}

/** Read one receipt. Never guess a result from the content version. */
export function getEditorCommitReceipt(sessionData: SessionData, operationId: string): EditorCommitReceipt | null {
  const receipts = receiptMap(sessionData);
  return Object.hasOwn(receipts, operationId) ? receipts[operationId] : null;
}

function persistReceipts(
  sessionId: string,
  store: SessionStore,
  sessionData: SessionData,
  receipts: Receipts,
): void {
  const ordered = Object.entries(receipts).sort(([, a], [, b]) => (a.updated_at || 0) - (b.updated_at || 0));
  const bounded = Object.fromEntries(ordered.slice(-EDITOR_COMMIT_RECEIPT_LIMIT));
  sessionData[EDITOR_COMMIT_RECEIPTS_KEY] = bounded;
  store.put(sessionId, EDITOR_COMMIT_RECEIPTS_KEY, bounded);
}
