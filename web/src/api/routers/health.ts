// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/routers/health.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

import { APIRouter } from "../../engine/router";
import { workerPool } from "../dependencies";
import { feedbackServerUrl } from "../feedback_hosted";
import { HealthResponse } from "../schemas/health";

export const router = new APIRouter("/api");

const startTime = performance.now();

/** Return health and Worker Pool state. */
router.get("/health", { response: HealthResponse }, () => ({
  status: "ok",
  version: "2.0",
  feedback_upload_enabled: feedbackServerUrl() !== null,
  uptime_seconds: Math.round((performance.now() - startTime) / 10) / 100,
  worker_pool: { healthy: workerPool.isAlive, max_workers: workerPool.maxWorkers },
}));
