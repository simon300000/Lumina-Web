// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/schemas/responses.py (health) @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

import * as t from "../../engine/schema";

export const WorkerPoolStatus = t.model("WorkerPoolStatus", {
  healthy: t.bool(),
  max_workers: t.int(),
});

export const HealthResponse = t.model("HealthResponse", {
  status: t.str(),
  service: t.str().default("lumina-studio"),
  desktop_instance_id: t.str().nullable().default(null),
  feedback_upload_enabled: t.bool().default(false),
  version: t.str(),
  uptime_seconds: t.float(),
  worker_pool: WorkerPoolStatus,
});
