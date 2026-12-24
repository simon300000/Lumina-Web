// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/routers/converter/export_materials.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

// Native material and build-plate preflight API. The selection itself is core/export_material_selection
// (threemf); this file supplies its dependencies.
import { ColorSystem } from "../../../config/color_system";
import type { LUTMetadata } from "../../../config/lut_metadata";
import { CoreValidationError } from "../../../core/errors";
import { resolveMaterialArchiveBackingColorId } from "../../../core/converter";
import { loadMaterials } from "../../../core/material_lut_provider";
import { materialOutputNames } from "../../../core/material_lut_synthesis";
import {
  type MaterialSelection, type MaterialSelectionDependencies, requireExportMaterialSelection,
  resolveExportMaterialSelection,
} from "../../../core/export_material_selection";
import { buildLutMaterialTypes, buildPalettePreviewColors } from "../../../core/pipeline/preview_color_utils";
import { FileNotFoundError, NotImplementedError, ValueError } from "../../../engine/errors";
import { HTTPException } from "../../../engine/http";
import { APIRouter } from "../../../engine/router";
import * as t from "../../../engine/schema";
import { LUTManager } from "../../../utils/lut_manager";
import { loadFatcat } from "../../../wasm/fatcat";
import { sessionStore } from "../../dependencies";
import { toHttpException } from "../../errors";
import { validateExportDeviceSelection } from "../../export_device_validation";
import { getPreviewCacheMetadata, isDict } from "../../preview_cache_artifacts";
import { type ProjectResources, discardProjectResources, stageProjectResources } from "../../project_resources";
import { resolveRecipeOverrides } from "../../recipe_override_resolution";
import {
  ConvertGenerateRequest, validateDynamicMaterialSettings, validateSparseBackingContract,
} from "../../schemas/converter";
import { validateSourceSelection } from "../../schemas/lut";
import type { SessionData } from "../../session_store";
import { requireSession, resolveMaterialBacking, resolveSessionMaterialBackingIndex } from "./common";

export const router = new APIRouter();

/** The functions of other modules that core/export_material_selection needs. */
export const MATERIAL_SELECTION_DEPENDENCIES: MaterialSelectionDependencies = {
  loadMaterials: (directoryNames, options) => loadMaterials(directoryNames, options),
  async resolveSourceSelection({ sourceKind, lutName, lutNames, materialType, vendor, dbNames }) {
    const [path] = await LUTManager.resolveSourceSelection({
      source_kind: sourceKind, lut_name: lutName, lut_names: lutNames, material_type: materialType, vendor,
      db_names: dbNames,
    });
    return path;
  },
  async loadLutMetadata(path) {
    return (await LUTManager.loadLutWithMetadata(path)).metadata;
  },
  getColorSystem(colorMode) {
    const conf = ColorSystem.get(colorMode);
    return { ...conf, preview: new Map(Object.entries(conf.preview).map(([key, rgba]) => [Number(key), rgba])) };
  },
  buildPalettePreviewColors: (palette, colorConfig) => buildPalettePreviewColors(palette as never, colorConfig as never),
  // `getattr(metadata, …, None)`: no metadata is an empty one.
  buildLutMaterialTypes: (metadata, names) => buildLutMaterialTypes((metadata ?? {}) as LUTMetadata, names),
  resolveMaterialArchiveBackingColorId: (selectedMaterials, index) =>
    resolveMaterialArchiveBackingColorId(selectedMaterials as readonly string[] | null, index),
};

/** `model_dump(mode="json")` of a validated request: sets become lists. */
export function jsonDump(value: unknown): any {
  if (value instanceof Set) return [...value].map(jsonDump);
  if (Array.isArray(value)) return value.map(jsonDump);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, jsonDump(item)]));
  }
  return value;
}

export const ExportMaterialsParams = ConvertGenerateRequest.extend("ExportMaterialsParams", {
  selected_materials: t.list(t.str()).default(() => []),
})
  .after(validateSourceSelection as never)
  .after(validateSparseBackingContract as never)
  .after(validateDynamicMaterialSettings as never);
export type ExportMaterialsParams = t.Infer<typeof ExportMaterialsParams>;

export const ExportMaterialsRequest = t.model("ExportMaterialsRequest", {
  session_id: t.str().nullable().default(null),
  params: ExportMaterialsParams,
});

/** `except NotImplementedError`: an unported dependency answers 501. */
function rethrowNotPorted(error: unknown): void {
  if (error instanceof NotImplementedError) throw new HTTPException(501, error.message);
}

router.post("/project-export-materials", {
  form: {
    request_json: t.str(),
    project_lut: t.file().nullable().default(null),
    project_materials: t.file().nullable().default(null),
  },
}, async ({ form }) => {
  let resources: ProjectResources | null = null;
  try {
    const request = ExportMaterialsRequest.parseJson(form.request_json);
    const params = jsonDump(request.params);
    let names = request.params.selected_materials;
    if (request.params.material_source === "material_archive") {
      const [index, independent] = resolveMaterialBacking(
        names, request.params.material_backing_material_index, request.params.material_backing_material_dir_name,
      );
      params.material_backing_material_index = index;
      params.material_backing_material_dir_name = independent;
      names = materialOutputNames(names, independent);
    }
    resources = await stageProjectResources(form.project_lut, form.project_materials, names);
    if (resources) {
      params.lut_path = resources.lut_path;
      params.materials_dir = resources.materials_dir;
    }
    await loadFatcat();
    return await resolveExportMaterialSelection(params, { dependencies: MATERIAL_SELECTION_DEPENDENCIES });
  } catch (error) {
    if (error instanceof CoreValidationError) throw toHttpException(error, "Native material selection");
    if (error instanceof ValueError || error instanceof FileNotFoundError) throw new HTTPException(422, error.message);
    rethrowNotPorted(error);
    throw error;
  } finally {
    await discardProjectResources(resources);
  }
});

function materialSourceContext(session: SessionData | null, request: ConvertGenerateRequest): Record<string, any> | null {
  if (session === null) return null;
  const cache = getPreviewCacheMetadata(isDict(session.preview_cache) ? { ...session.preview_cache } : {});
  return {
    material_source: session.material_source ?? "lut",
    image_path: session.image_path ?? null,
    surface_overlay_enabled: Boolean(session.surface_overlay_enabled),
    material_layer_height_mm: session.material_layer_height_mm || session.layer_height_mm || null,
    selected_materials: session.selected_materials || [],
    material_backing_material_dir_name: session.material_backing_material_dir_name ?? null,
    material_backing_material_index: session.material_source === "material_archive"
      ? resolveSessionMaterialBackingIndex(session, request) : null,
    materials_dir: session.project_materials_dir ?? null,
    lut_path: session.lut_path ?? null,
    lut_metadata: cache.lut_metadata ?? null,
    slot_names: cache.slot_names ?? null,
    preview_colors: cache.preview_colors ?? null,
    color_conf: cache.color_conf ?? null,
    recipe_overrides: resolveRecipeOverrides({ ...session }, request),
  };
}

/** Enforce the same native choices for API clients before generation. */
export async function requireMaterialSelection(
  request: ConvertGenerateRequest | Record<string, any>,
  sessionData: SessionData | null = null,
): Promise<MaterialSelection> {
  try {
    const isRequest = t.isModel(request);
    const params = isRequest ? jsonDump(request) : request;
    const selectionRequest = (isRequest ? request : ConvertGenerateRequest.parse(params)) as ConvertGenerateRequest;
    const sourceContext = materialSourceContext(sessionData, selectionRequest);
    await loadFatcat();
    return await requireExportMaterialSelection(params, {
      sourceContext, dependencies: MATERIAL_SELECTION_DEPENDENCIES,
    });
  } catch (error) {
    if (error instanceof CoreValidationError) throw toHttpException(error, "Native material selection");
    if (error instanceof ValueError || error instanceof FileNotFoundError) {
      throw toHttpException(new CoreValidationError(error.message), "Native material selection");
    }
    rethrowNotPorted(error);
    throw error;
  }
}

/** Return native choices and compatible plates for the actual generation input. */
router.post("/export-materials", { body: ExportMaterialsRequest }, async ({ body }) => {
  const request = body.params;
  await validateExportDeviceSelection({
    printerId: request.printer_id, slicer: request.slicer, nozzleSize: request.nozzle_size,
    deviceProfileId: request.device_profile_id, buildPlateId: request.build_plate_id,
    custom3mfTemplateId: request.custom_3mf_template_id, supportsCustomTemplate: true,
  });
  const session = body.session_id ? requireSession(sessionStore, body.session_id) : null;
  try {
    await loadFatcat();
    return await resolveExportMaterialSelection(jsonDump(request), {
      sourceContext: materialSourceContext(session, request), dependencies: MATERIAL_SELECTION_DEPENDENCIES,
    });
  } catch (error) {
    if (error instanceof CoreValidationError) throw toHttpException(error, "Native material selection");
    if (error instanceof ValueError || error instanceof FileNotFoundError) {
      throw toHttpException(new CoreValidationError(error.message), "Native material selection");
    }
    rethrowNotPorted(error);
    throw error;
  }
});
