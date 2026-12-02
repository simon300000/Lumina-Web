// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/routers/converter/similar_recipes.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// Recipes whose colour is near a target colour: from the session's LUT (measured and, if available, predicted
// colours) or, for material archives, from the colours of the image. Reference:
// tools/oracle/gen_converter_replace_f.py.
import {
  type SimilarRecipeCandidate, parseHexColor, rankImageColors, rankSimilarRecipes, rgbToHex, uniqueColorHexes,
} from "../../../core/color_similarity";
import type { NdArray } from "../../../core/ndarray";
import { opencvLabToRgbUint8 } from "../../../core/native_reference";
import { convertRecipeBetweenOrders } from "../../../core/recipe_order";
import { KeyError, OSError, PyTypeError, ValueError } from "../../../engine/errors";
import { HTTPException } from "../../../engine/http";
import { APIRouter } from "../../../engine/router";
import { pyRound } from "../../../lib/py_builtins";
import { type OpenCV, loadOpenCV } from "../../../wasm/opencv";
import { sessionStore } from "../../dependencies";
import { isPreviewCacheArtifactRef } from "../../preview_cache_artifacts";
import { SimilarRecipesRequest } from "../../schemas/converter";
import { SimilarRecipesResponse } from "../../schemas/responses";
import type { SessionData } from "../../session_store";
import { getLogger } from "../../structured_logging";
import { getValidVisibleRegionCache } from "../../visible_region_cache";
import {
  PREVIEW_CACHE_UNAVAILABLE_DETAIL, loadSessionLutRuntime, lutRowIndicesForColors, requirePreviewCache, requireSession,
} from "./common";

export const router = new APIRouter();
const log = getLogger("api.routers.converter.similar_recipes");

const SIMILAR_RECIPES_LUT_UNAVAILABLE_DETAIL = "The LUT for this session could not be loaded. Re-run preview and try again.";
const RESPONSE_LAYER_ORDER = "Top2Bottom";
const IMAGE_COLOR_FIELDS = new Set(["matched_rgb", "mask_solid"]);
const IMAGE_SUGGESTION_FIELDS = new Set(["matched_rgb", "mask_solid", "material_matrix"]);

let openCV: Promise<OpenCV> | null = null;
const sharedOpenCV = () => (openCV ??= loadOpenCV().catch((error: unknown) => {
  openCV = null;
  throw error;
}));

/** A NumPy-style array from an NdArray or an ImageArray of the pipeline. */
function asArray(value: unknown): NdArray | null {
  if (value === null || typeof value !== "object" || !("data" in value)) return null;
  const v = value as Record<string, any>;
  if (Array.isArray(v.shape)) return v as NdArray;
  if (typeof v.height === "number") {
    const channels = v.channels ?? 1;
    return { dtype: "uint8", shape: channels === 1 ? [v.height, v.width] : [v.height, v.width, channels], data: v.data } as NdArray;
  }
  return null;
}

/** `_session_layer_params` */
function sessionLayerParams(sessionData: SessionData): [number, number] {
  let cache: unknown = sessionData.preview_cache ?? null;
  if (cache === null) throw new HTTPException(409, PREVIEW_CACHE_UNAVAILABLE_DETAIL);
  if (isPreviewCacheArtifactRef(cache)) cache = (cache as Record<string, unknown>).metadata || {};
  if (cache === null || typeof cache !== "object" || Array.isArray(cache)) cache = {};
  const c = cache as Record<string, unknown>;
  const layers = c.color_layers || sessionData.color_layers;
  if (!layers) throw new HTTPException(409, PREVIEW_CACHE_UNAVAILABLE_DETAIL);
  return [Math.trunc(Number(layers)), Number(c.layer_height_mm || sessionData.layer_height_mm || 0.08)];
}

/** `_image_color_hexes` */
async function imageColorHexes(sessionData: SessionData): Promise<Set<string>> {
  const componentCache = getValidVisibleRegionCache(sessionData);
  if (componentCache !== null) {
    const components = componentCache.components as unknown;
    const values = components instanceof Map ? [...components.values()] : Object.values(components as object);
    return new Set(values.map((item: any) => String(item.color_hex).toLowerCase()));
  }
  const cache = await requirePreviewCache(sessionData, IMAGE_COLOR_FIELDS);
  const matched = asArray(cache.matched_rgb ?? null);
  if (matched === null) return new Set();
  return uniqueColorHexes(matched, asArray(cache.mask_solid ?? null));
}

/** `_lut_suggestions` */
async function lutSuggestions(
  sessionData: SessionData, body: SimilarRecipesRequest, reference: [number, number, number],
): Promise<[SimilarRecipeCandidate[], Record<string, string>, boolean]> {
  const [colorLayers, layerHeightMm] = sessionLayerParams(sessionData);
  let lut;
  try {
    lut = await loadSessionLutRuntime(sessionData, { colorLayers, layerHeightMm });
  } catch (error) {
    if (error instanceof KeyError || error instanceof OSError || error instanceof PyTypeError || error instanceof ValueError) {
      log.warning("Similar recipes LUT could not be loaded", {
        event: "converter_similar_recipes_lut_failed", error_type: error.name, error_message: error.message,
      });
      throw new HTTPException(409, SIMILAR_RECIPES_LUT_UNAVAILABLE_DETAIL);
    }
    throw error;
  }
  if (lut === null) throw new HTTPException(409, SIMILAR_RECIPES_LUT_UNAVAILABLE_DETAIL);
  const lutRgb = lut.lut_rgb as unknown as { data: ArrayLike<number> };
  const stacks = lut.ref_stacks as unknown as NdArray;
  const rows = Math.trunc(lutRgb.data.length / 3);
  if (lutRgb.data.length === 0 || stacks.shape.length !== 2 || stacks.shape[0] !== rows) {
    throw new HTTPException(409, SIMILAR_RECIPES_LUT_UNAVAILABLE_DETAIL);
  }
  const cv = await sharedOpenCV();
  let predictive: [Uint8Array, NdArray, string] | null = null;
  const runtime = body.include_predictive ? lut.predictive_runtime : null;
  if (runtime) {
    const recipes = runtime.candidate_recipes as unknown as NdArray;
    const predLab = runtime.pred_lab as unknown as NdArray;
    if (recipes.shape.length === 2 && recipes.shape[0]! > 0 && predLab.shape[0] === recipes.shape[0]) {
      predictive = [opencvLabToRgbUint8(cv, predLab.data as ArrayLike<number>), recipes, String(runtime.layer_order)];
    }
  }
  let candidates = rankSimilarRecipes(cv, reference, lutRgb.data, stacks, {
    limit: body.limit, predictiveRgb: predictive?.[0] ?? null, predictiveRecipes: predictive?.[1] ?? null,
  });
  // _with_applied_lut_recipes: the LUT row that region replacement writes for each measured colour
  const positions = candidates.flatMap((item, pos) => (item.source === "lut" ? [pos] : []));
  if (positions.length) {
    const colors = Uint8Array.from(positions.flatMap((pos) => candidates[pos]!.rgb));
    const lutRows = await lutRowIndicesForColors(lut, colors);
    if (lutRows !== null) {
      const width = stacks.shape[1]!;
      candidates = [...candidates];
      positions.forEach((pos, i) => {
        const row = Number(lutRows[i]);
        const recipe = Array.from({ length: width }, (_, z) => Math.trunc(Number(stacks.data[row * width + z]))).filter((v) => v >= 0);
        candidates[pos] = { ...candidates[pos]!, recipe };
      });
    }
  }
  const orders: Record<string, string> = { lut: String(lut.layer_order || RESPONSE_LAYER_ORDER) };
  if (predictive !== null) orders.predictive = predictive[2];
  return [candidates, orders, predictive !== null];
}

router.post("/similar-recipes", { body: SimilarRecipesRequest, response: SimilarRecipesResponse }, async ({ body }) => {
  const sessionData = requireSession(sessionStore, body.session_id);
  const reference = parseHexColor(body.target_color);
  let candidates: SimilarRecipeCandidate[];
  let orders: Record<string, string> = {};
  let predictiveAvailable = false;
  if (String(sessionData.material_source || "lut") === "material_archive") {
    const cache = await requirePreviewCache(sessionData, IMAGE_SUGGESTION_FIELDS);
    const matched = asArray(cache.matched_rgb ?? null);
    if (matched === null) throw new HTTPException(409, PREVIEW_CACHE_UNAVAILABLE_DETAIL);
    candidates = rankImageColors(await sharedOpenCV(), reference, matched, asArray(cache.mask_solid ?? null),
      asArray(cache.material_matrix ?? null), { limit: body.limit });
  } else {
    [candidates, orders, predictiveAvailable] = await lutSuggestions(sessionData, body, reference);
  }
  const imageColors = await imageColorHexes(sessionData);
  return {
    target_color: rgbToHex(reference),
    layer_order: RESPONSE_LAYER_ORDER,
    predictive_available: predictiveAvailable,
    items: candidates.map((candidate) => {
      const hex = rgbToHex(candidate.rgb);
      return {
        hex, rgb: [...candidate.rgb], delta_e00: pyRound(candidate.delta_e00, 3),
        recipe: convertRecipeBetweenOrders(candidate.recipe, orders[candidate.source] ?? RESPONSE_LAYER_ORDER, RESPONSE_LAYER_ORDER),
        source: candidate.source, in_image: candidate.source === "image" || imageColors.has(hex),
      };
    }),
  };
});
