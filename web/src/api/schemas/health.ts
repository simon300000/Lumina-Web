// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/schemas/responses.py (health) @ ec3df716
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
  version: t.str(),
  uptime_seconds: t.float(),
  worker_pool: WorkerPoolStatus,
});
