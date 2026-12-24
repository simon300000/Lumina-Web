// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/dependencies.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

// The shared objects of this engine. Import them where Python uses `Depends(get_…)`.
import computeEntryUrl from "../engine/compute_entry?worker&url";
import { startComputeWorker } from "../engine/compute_client";
import type { EngineRequest } from "../engine/http";
import { FileRegistry } from "./file_registry";
import { SessionStore } from "./session_store";
import { WorkerPoolManager } from "./worker_pool";

export const sessionStore = new SessionStore(1800);

export const fileRegistry = new FileRegistry();
sessionStore.fileRegistry = fileRegistry;

/** The requests that this engine is answering now. They may use files that have no record yet. */
export const activeRequests = new Set<EngineRequest>();

export const workerPool = new WorkerPoolManager({
  createWorker:
    typeof Worker === "undefined"
      ? null
      : () => startComputeWorker(computeEntryUrl),
});
