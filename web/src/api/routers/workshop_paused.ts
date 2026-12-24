// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/routers/workshop.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * The Creative Workshop is not available on the web version: its other routes answer 501, and its page shows that
 * the modules cannot be read. Only the four lists of the "测量记录" (Measurement records) tab are here, always
 * empty, because that tab is part of the filament library. Measurements only come from Workshop modules, so
 * there is no measurement store (`core/single_stage/measurement_store.py`).
 */
import { APIRouter } from "../../engine/router";
import * as t from "../../engine/schema";

export const router = new APIRouter("/api/workshop/v1");

const query = { source_scope_prefix: t.str().nullable().default(null) };

router.get("/v3/backings", {}, () => ({ backings: [] }));
router.get("/v3/measurements/inbox", { query }, () => ({ records: [] }));
router.get("/v3/recipe-validations", { query }, () => ({ records: [] }));
router.get("/v3/measurements/conflicts", { query }, () => ({ records: [] }));
