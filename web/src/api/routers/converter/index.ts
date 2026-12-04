// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/routers/converter/__init__.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// Sub-routers in the original order. Only the ported ones are included so far; replace and
// similar_recipes are added by their ports, in this order:
// preview, generate, gradient_groups, puzzle, replace, similar_recipes, cleanup, color_card, model_surface,
// export_materials.
import { APIRouter } from "../../../engine/router";
import { router as cleanupRouter } from "./cleanup";
import { router as batchRouter } from "./batch";
import { router as colorCardRouter } from "./color_card";
import { router as exportMaterialsRouter } from "./export_materials";
import { router as generateRouter } from "./generate";
import { router as gradientGroupsRouter } from "./gradient_groups";
import { router as largeFormatRouter } from "./large_format";
import { router as puzzleRouter } from "./puzzle";
import { router as modelSurfaceRouter } from "./model_surface";
import { router as previewRouter } from "./preview";
import { router as replaceRouter } from "./replace";
import { router as similarRecipesRouter } from "./similar_recipes";

export const router = new APIRouter("/api/convert");
router.include(previewRouter);
router.include(generateRouter);
// /generate-large-format is defined in generate.py right after /generate.
router.include(largeFormatRouter);
router.include(batchRouter);
router.include(gradientGroupsRouter);
router.include(puzzleRouter);
router.include(cleanupRouter);
router.include(colorCardRouter);
router.include(modelSurfaceRouter);
router.include(exportMaterialsRouter);
router.include(replaceRouter);
router.include(similarRecipesRouter);
