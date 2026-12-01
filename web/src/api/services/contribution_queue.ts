// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/services/contribution_queue.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

/** Save-event orchestration and a single, bounded background upload worker. */
import { tryLock } from "../../engine/db";
import { KeyError, OSError, PyTypeError, ValueError } from "../../engine/errors";
import { ContributionQueue, ContributionStorageError } from "../../core/contribution_queue";
import { type Dict, isDict } from "../../core/python_dict";
import { pyBool, pyGet } from "../../lib/py_builtins";
import { type ResourceKind, prepareContribution } from "../../core/resource_contribution";
import { getLogger } from "../structured_logging";
import { localResourceOrigin, preserveOriginLicense } from "./resource_activity";
import { ContributionError, connection } from "./resource_contribution";

const log = getLogger("api.services.contribution_queue");
const WORKER_INTERVAL_MS = 30_000;

/**
 * Upstream's queue belongs to the folder in `LUMINA_CONTRIBUTION_WORKSPACE` or the settings folder. A browser
 * has one library and one settings store for each site, so there is one workspace.
 */
const queue = new ContributionQueue("lumina-web");

export function queueStore(): ContributionQueue {
  return queue;
}

/** Errors that upstream handles wherever local data is read. `ContributionError` is a `ValueError`. */
function isDataError(error: unknown): boolean {
  return error instanceof OSError || error instanceof ValueError || error instanceof PyTypeError ||
    error instanceof KeyError;
}

const errorType = (error: unknown) => (error as Error).name;

/** A prior name alone cannot establish ownership after import or replacement. */
export async function ownsCalibration(kind: ResourceKind, key: string): Promise<boolean> {
  try {
    if (!await queue.exists()) return false;
    const server = connection.source();
    const grant = await queue.grant(server);
    return grant !== null && grant.enabled === 1 && (!connection.subject || connection.subject === grant.account) &&
      !await localResourceOrigin(kind, key) &&
      await queue.ownsSnapshot(server, grant.account, await prepareContribution(kind, key));
  } catch (error) {
    if (isDataError(error) || error instanceof ContributionStorageError) return false;
    throw error;
  }
}

function printImagesReady(kind: ResourceKind, images: unknown[] | null): boolean {
  if (!images || images.length === 0) return false;
  if (images.every((entry) => typeof entry === "string")) return true;
  if (!images.every(isDict)) return false;
  const roles = new Set((images as Dict[]).map((entry) => String(entry.role || "")));
  const required = kind === "materials"
    ? ["white_card", "black_card", "finished_print"]
    : ["calibration_board", "finished_print"];
  return required.every((role) => roles.has(role));
}

export type CaptureResult =
  | { id: string; state: "queued" | "needs_review" }
  | { state: "needs_attention"; reason: "snapshot_failed" };

/** Freeze only a just-saved calibration. No account or other network calls. */
export async function captureCalibration(
  kind: ResourceKind, key: string,
  { newCalibration = true, printImages = null }: { newCalibration?: boolean; printImages?: unknown[] | null } = {},
): Promise<CaptureResult | null> {
  try {
    if (!await queue.exists()) return null;
    const server = connection.source();
    const grant = await queue.grant(server);
    if (!grant?.enabled) return null;
    if (connection.subject && connection.subject !== grant.account) {
      await queue.pause(server);
      return null;
    }
    const prepared = await prepareContribution(kind, key);
    const origin = await localResourceOrigin(kind, key);
    prepared.display = preserveOriginLicense(prepared.display, origin);
    const display: Dict = { ...prepared.display };
    // Remeasurements must prove ownership against the pre-save bytes.
    let detailsReady = !origin && newCalibration;
    if (detailsReady) display.attribution = { relationship: "original" };
    if (kind === "materials") {
      detailsReady &&= pyBool(pyGet(display, "brand")) && pyBool(pyGet(display, "material_type"));
    } else {
      const slots = pyGet(display, "filaments", []) as Dict[];
      // Extraction records a whole-board brand/material. A mixed-board
      // calibration needs explicit per-channel details before publication.
      detailsReady &&= slots.length > 0 && slots.every((row) =>
        ["brand", "material_type", "color_name"].every((field) => pyBool(pyGet(row, field))));
    }
    const ready = detailsReady && printImagesReady(kind, printImages);
    const reason = ready ? "" : detailsReady ? "print_photo" : "details";
    const id = await queue.add(server, grant.account, prepared, display, origin, { ready, reason, printImages });
    return id ? { id, state: ready ? "queued" : "needs_review" } : null;
  } catch (error) {
    if (!isDataError(error) && !(error instanceof ContributionStorageError)) throw error;
    log.warning("Calibration saved; contribution could not be queued", {
      event: "contribution_snapshot_failed", kind,
      error_type: errorType(error),
      error_message: "Manage pending items in My submissions, then contribute the saved resource manually.",
    });
    return { state: "needs_attention", reason: "snapshot_failed" };
  }
}

export async function processOne(): Promise<void> {
  if (!await queue.exists()) return;
  const server = connection.source();
  const due = (await queue.items(server)).some((row) =>
    row.state === "sending" || (row.state === "queued" && row.next_attempt <= Date.now() / 1000));
  if (!due) return;
  // Same lock across tabs, including while a request is in flight.
  await tryLock("contribution-worker", () => connection.lock.run(async (held) => {
    const status = await connection.status(held);
    if (status.state !== "connected") return;
    const account = status.subject as string;
    if (!pyBool(pyGet(status, "email_verified"))) return;
    const id = await queue.claim(server, account);
    if (!id) return;
    try {
      const { prepared } = await queue.snapshot(server, id);
      const photos = await queue.printImages(server, id);
      const receipt = await connection.submit(prepared, prepared.display, account, photos, held);
      await queue.finish(id, { receipt });
    } catch (error) {
      if (error instanceof ContributionError) {
        await queue.finish(id, {
          reason: [401, 403].includes(error.status) ? "connection" : "upload",
          retryable: [408, 425, 429, 500, 502, 503, 504].includes(error.status),
        });
      } else if (isDataError(error)) {
        await queue.finish(id, { reason: "snapshot" });
        log.warning("Contribution needs review before retry", {
          event: "contribution_upload_failed", error_type: errorType(error),
          error_message: "The saved snapshot could not be processed; review My submissions.",
        });
      } else {
        throw error;
      }
    }
  }));
}

async function contributionWorker(): Promise<never> {
  for (;;) {
    try {
      await processOne();
    } catch (error) {
      log.debug("Contribution processing postponed", {
        event: "contribution_worker_deferred", error_type: errorType(error),
      });
      if (!(error instanceof OSError || error instanceof ValueError || error instanceof ContributionStorageError)) {
        throw error;
      }
    }
    await new Promise((done) => setTimeout(done, WORKER_INTERVAL_MS));
  }
}

/** Start the upload worker. Other errors stop it, as in Python. */
export function startContributionWorker(): void {
  contributionWorker().catch((error: unknown) =>
    log.error("Contribution worker stopped", { event: "contribution_worker_stopped", error }));
}
