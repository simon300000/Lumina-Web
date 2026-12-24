// SPDX-License-Identifier: AGPL-3.0-only
// TEMPORARY. Changes the error responses in references made with upstream ec3df716 to what e31d78c8 answers.
//
// Upstream e31d78c8 replaced the plain texts of many errors by {code, message, recoverable, ...}. The references
// of a route are made again by whoever ports the other changes of that route; then its test must stop using this
// file. Until then, only the error responses are changed here. The new format, the texts that became
// `preview_session_expired` and the `recoverable` value of each code are read from
// tests/fixtures/engine/api_errors.json, which upstream e31d78c8 made (tools/oracle/gen_api_errors.py).
import { readFileSync } from "node:fs";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Json = any;

const reference: Json = JSON.parse(
  readFileSync(new URL("../../../tests/fixtures/engine/api_errors.json", import.meta.url), "utf8"));
const expiredMessages = (reference.expired_messages as string[]).map((source) =>
  // Python's re.escape also escapes characters that JavaScript takes as they are.
  new RegExp(source.replace(/\\([^A-Za-z0-9^$\\.*+?()[\]{}|/])/g, "$1"), "s"));
const recoverable = new Map<string, boolean>();
for (const { http } of reference.core) {
  if (typeof http.detail?.recoverable === "boolean") recoverable.set(http.detail.code, http.detail.recoverable);
}

export interface OldErrorOptions {
  /** `stage` of internal errors: the value of `stages` in api_errors.json for the route. */
  stage: string;
  /** Texts that were the message of a CoreValidationError (other 422 texts stay as they are). */
  validation?: readonly string[];
  /** Names of cases in which the worker process stopped (BrokenProcessPool). */
  brokenWorker?: readonly string[];
  /** `name` or `label` of cases whose answer did not change. */
  unchanged?: readonly string[];
}

const brokenWorkerDetail = reference.other.find((item: Json) =>
  item.detail.code === "processing_worker_unavailable").detail;

/** The [status, detail] that upstream e31d78c8 answers instead of an old one. */
export function currentError(status: number, detail: Json, { stage, validation = [] }: OldErrorOptions): [number, Json] {
  const expired = reference.preview_session_expired;
  if (typeof detail === "string") {
    if (status === 404 && /^(Session .* not found|Project preview session expired)$/s.test(detail)) return [expired.status, { ...expired.detail }];
    if ((status === 404 || status === 409) && expiredMessages.some((pattern) => pattern.test(detail))) {
      return [expired.status, { ...expired.detail, message: detail }];
    }
    if (status === 500) return [500, { ...reference.internal_processing_error.detail, stage }];
    if (validation.includes(detail)) {
      return [status, { code: "core_validation_error", message: detail, recoverable: recoverable.get("core_validation_error") }];
    }
  } else if (detail !== null && typeof detail === "object" && !("recoverable" in detail) && recoverable.has(detail.code)) {
    return [status, { ...detail, recoverable: recoverable.get(detail.code) }];
  }
  return [status, detail];
}

/**
 * Change every error in a reference, in place. Errors are {status, response: {detail}}, {status, body: {detail}}
 * or {http: [status, detail]}.
 */
export function currentErrors<T>(value: T, options: OldErrorOptions): T {
  if (Array.isArray(value)) {
    for (const item of value) currentErrors(item, options);
  } else if (value !== null && typeof value === "object") {
    const item = value as Json;
    const name = item.name ?? item.label;
    if (options.unchanged?.includes(name)) return value;
    if (options.brokenWorker?.includes(name)) {
      item.response = { detail: { ...brokenWorkerDetail, stage: options.stage } };
    }
    for (const key of ["response", "body"]) {
      if (typeof item.status === "number" && item.status >= 400 && item[key]?.detail !== undefined) {
        const [status, detail] = currentError(item.status, item[key].detail, options);
        item.status = status;
        item[key] = { ...item[key], detail };
      }
    }
    if (Array.isArray(item.http) && item.http.length === 2 && typeof item.http[0] === "number") {
      item.http = currentError(item.http[0], item.http[1], options);
    }
    for (const child of Object.values(item)) currentErrors(child, options);
  }
  return value;
}

/** Add the response fields that upstream e31d78c8 has in api/schemas/responses.py, with their default values. */
export function withNewMaterialFields<T>(body: T): T {
  if (Array.isArray(body)) {
    for (const item of body) withNewMaterialFields(item);
  } else if (body !== null && typeof body === "object") {
    for (const child of Object.values(body)) withNewMaterialFields(child);
    const item = body as Json;
    if ("directory_name" in item && "verification_history" in item) item.backing_ref ??= null;
    if ("index_state" in item && "registries" in item) item.restricted_directories ??= [];
    if ("package_sha256" in item && "card_metadata" in item) item.calibration_provenance ??= null;
  }
  return body;
}
