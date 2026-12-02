// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/routers/single_stage.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// The /api/extractor routes of the single-stage material workbench. Ported so far: GET /gradient-card-materials.
//
// Differences from the server version:
// - `_enforce_material_library_request` (the local-origin check of the material library) is not needed: only this
//   page can reach the engine, as in api/routers/feedback.ts and system.ts.
// - With include_file_urls, the material files are copied into this engine's temporary files and registered there
//   (`/api/files/<id>`, 600 s TTL); upstream registers the library files themselves.
import { canonicalizeLutManufacturer } from "../../core/lut_details/identity";
import { rethrowSiteErrors } from "../../core/native_reference";
import { listSavedStageAMaterialArchives } from "../../core/single_stage/material_library";
import { OSError, PyTypeError, RuntimeError, ValueError } from "../../engine/errors";
import { HTTPException } from "../../engine/http";
import { APIRouter } from "../../engine/router";
import * as t from "../../engine/schema";
import { readUserFileBytes } from "../../engine/user_files";
import { pyStrip } from "../../lib/py_builtins";
import { fileRegistry } from "../dependencies";
import { GradientCardMaterialLibraryResponse, publicMaterialResponseItem } from "../schemas/responses";
import { getLogger } from "../structured_logging";

export const router = new APIRouter("/api/extractor");
const log = getLogger("api.routers.single_stage");

export const MATERIAL_LIBRARY_FILE_TTL_SECONDS = 600;
export const GRADIENT_CARD_MATERIAL_LIBRARY_LIST_FAILED_DETAIL =
  "Gradient-card material library could not be loaded. Check saved material storage and try again.";

type Item = Record<string, unknown>;

/** Return a response item with the LUT-canonical brand label. */
async function canonicalizeSavedMaterialBrand(item: Item): Promise<Item> {
  const brand = item.brand;
  if (typeof brand === "string" && pyStrip(brand)) return { ...item, brand: await canonicalizeLutManufacturer(brand) };
  return item;
}

const errorFields = (error: unknown) => (error instanceof Error
  ? { error_type: error.name.replace(/^Py/, ""), error_message: error.message }
  : { error_type: typeof error, error_message: String(error) });

/** A library file, copied into this engine's temporary files and registered for `/api/files/<id>`. */
async function registerLibraryFile(sessionId: string, path: string): Promise<string> {
  const id = await fileRegistry.registerBytes(sessionId, await readUserFileBytes(path), path.slice(path.lastIndexOf("/") + 1), {
    ttlSeconds: MATERIAL_LIBRARY_FILE_TTL_SECONDS,
  });
  return `/api/files/${id}`;
}

/** List saved gradient-card material archives. */
router.get("/gradient-card-materials", {
  query: { include_file_urls: t.bool().default(false) },
  response: GradientCardMaterialLibraryResponse,
}, async ({ query: { include_file_urls: includeFileUrls } }) => {
  let materials: Item[];
  try {
    materials = await listSavedStageAMaterialArchives();
  } catch (error) {
    if (
      error instanceof ValueError || error instanceof PyTypeError || error instanceof OSError ||
      error instanceof RuntimeError
    ) {
      log.error("Gradient card material library failed", {
        event: "extractor_gradient_card_material_library_failed",
        include_file_urls: includeFileUrls,
        ...errorFields(error),
      });
      throw new HTTPException(500, GRADIENT_CARD_MATERIAL_LIBRARY_LIST_FAILED_DETAIL);
    }
    throw error;
  }

  const sessionId = includeFileUrls ? `material-library:${crypto.randomUUID().replaceAll("-", "")}` : null;
  const responseItems: Item[] = [];
  try {
    for (const item of materials) {
      const materialFileUrl = sessionId === null ? null : await registerLibraryFile(sessionId, String(item.archive_path));
      const stageAPath = item.stage_a_params_path;
      const stageAParamsUrl = sessionId !== null && typeof stageAPath === "string" && stageAPath
        ? await registerLibraryFile(sessionId, stageAPath)
        : null;
      responseItems.push(await canonicalizeSavedMaterialBrand({
        ...publicMaterialResponseItem(item),
        material_file_url: materialFileUrl,
        stage_a_params_url: stageAParamsUrl,
      }));
    }
  } catch (error) {
    // A site file that could not be loaded (the manufacturer aliases) stays a 503, as elsewhere.
    rethrowSiteErrors(error);
    log.error("Gradient card material library file registration failed", {
      event: "extractor_gradient_card_material_library_registration_failed",
      include_file_urls: includeFileUrls,
      material_count: materials.length,
      ...errorFields(error),
    });
    throw new HTTPException(500, GRADIENT_CARD_MATERIAL_LIBRARY_LIST_FAILED_DETAIL);
  }

  return {
    status: "ok",
    message: `Loaded ${responseItems.length} saved materials`,
    materials: responseItems,
  };
});
