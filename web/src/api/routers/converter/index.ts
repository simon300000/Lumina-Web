// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/routers/converter/__init__.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

// Large-format and batch are separate files here; upstream has them in generate.py.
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
import { router as reliefRouter } from "./relief";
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
router.include(reliefRouter);
router.include(similarRecipesRouter);
