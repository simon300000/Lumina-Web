// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/routers/converter/__init__.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// Sub-routers in the original order. Only the ported ones are included so far; generate, puzzle, replace,
// similar_recipes, color_card, model_surface and export_materials are added by their ports, in this order:
// preview, generate, gradient_groups, puzzle, replace, similar_recipes, cleanup, color_card, model_surface,
// export_materials.
import { APIRouter } from "../../../engine/router";
import { router as cleanupRouter } from "./cleanup";
import { router as gradientGroupsRouter } from "./gradient_groups";
import { router as previewRouter } from "./preview";

export const router = new APIRouter("/api/convert");
router.include(previewRouter);
router.include(gradientGroupsRouter);
router.include(cleanupRouter);
