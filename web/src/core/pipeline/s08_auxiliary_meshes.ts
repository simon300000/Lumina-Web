// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/pipeline/s08_auxiliary_meshes.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * S08 — Auxiliary meshes: backing, outline, cloisonné wire, free colors, coating and keychain loop.
 *
 * In cloisonné mode, S07 has already made the wire, the free colours and the coating, and sometimes the outline and
 * the backing.
 */

import { getLogger } from "../../api/structured_logging.ts";
import {
  AttributeError, IndexError, KeyError, OSError, PyTypeError, RuntimeError, ValueError,
} from "../../engine/errors.ts";
import { interp } from "../../lib/np_math.ts";
import { roundDecimals } from "../../lib/np_round.ts";
import { union1d, unique } from "../../lib/np_sort.ts";
import { pyInt, pyIntNumber, pyLower, pyRoundInt, pyStr } from "../../lib/py_builtins.ts";
import { compareCodePoints } from "../../lib/python_json.ts";
import type { ReserveMemory } from "../../lib/reserve.ts";
import { Trimesh } from "../../lib/trimesh.ts";
import { type Matrix4, concatenate } from "../../lib/trimesh_ops.ts";
import type { ImageArray } from "../../lib/types.ts";
import { Cv2Error } from "../../wasm/opencv.ts";
import { initEarcut } from "../../wasm/earcut.ts";
import { initGeos } from "../../wasm/geos.ts";
import { initManifold } from "../../wasm/manifold.ts";
import { LoopMaterialError } from "../errors.ts";
import { createKeychainLoop } from "../geometry_utils.ts";
import { buildMaterialPreviewWarningExtra, resolveMaterialPreview } from "./preview_color_utils.ts";
import { modelPlateZRange } from "../keychain_attachment.ts";
import { fitKeychainLoop } from "../keychain_fit.ts";
import { type NdArray, type SurfaceMesh, buildLabeledSurfaceMesh } from "../layered_meshing.ts";
import { copyMeshExportPartRanges, setConcatenatedMeshExportPartRanges } from "../mesh_export_parts.ts";
import { rasterizeBoundaryGeometry } from "../mesh_generators.ts";
import { planFrameLayers } from "../outline_backing_policy.ts";
import { dilateRasterOutline, outlineWidths } from "../outline_geometry.ts";
import { resolveCoatingHeightMm, resolveLayerHeightMm } from "../print_layers.ts";
import {
  type FrameContext, RasterFrame, type RasterMask, outlineRadiusPx, padMask, prepareRasterFrame,
} from "../raster_frame.ts";
import { diagonalMatrix, meshBytes, surfaceToTrimesh, transformMesh } from "./mesh_transforms.ts";
import { toShaped } from "./pipeline_context.ts";
import type { BackingMetadata, Mask } from "./s06_voxel_building.ts";
import type { MeshContext } from "./s07_mesh_generation.ts";

const log = getLogger("core.pipeline.s08_auxiliary_meshes");

/** S08_HANDLED_ERRORS: logged and skipped for a free colour or wire, a ValueError for the coating and loop. */
const HANDLED_ERRORS = [
  ValueError, PyTypeError, KeyError, IndexError, AttributeError, OSError, RuntimeError, Cv2Error,
] as const;
const isHandled = (error: unknown): error is Error => HANDLED_ERRORS.some((type) => error instanceof type);

type Rgba = readonly number[];
type PreviewColors = Map<number | string, Rgba> | Record<string, Rgba>;

/** The S08 keys of the pipeline context. Keys and defaults are those of upstream. */
export interface AuxiliaryContext extends Omit<MeshContext, "preview_colors"> {
  /** Either array form (toShaped). */
  mask_solid: Mask | ImageArray;
  backing_mask?: Mask | ImageArray | null;
  frame_crop?: FrameContext["frame_crop"];
  outline_ring?: RasterMask;
  outline_through_backing?: boolean;
  matched_rgb: ImageArray;
  target_w?: number;
  total_layers: number;
  /** From S07 in cloisonné mode. Not registered: S08 does that. */
  cloisonne_outline_mesh?: Trimesh | null;
  cloisonne_vector_backing_mesh?: Trimesh;
  cloisonne_coating_mesh?: Trimesh;
  backing_metadata: Pick<BackingMetadata, "is_cloisonne" | "is_relief"> & Partial<Pick<BackingMetadata, "backing_z_range">>;
  preview_colors: PreviewColors;
  separate_backing?: boolean;
  separate_backing_color_id?: unknown;
  backing_color_id?: unknown;
  enable_cloisonne?: boolean;
  enable_coating?: boolean;
  coating_height_mm?: unknown;
  structure_mode?: unknown;
  free_color_set?: Iterable<string> | null;
  /** S06 gave the free colours their own labels. */
  free_colors_in_optical_stack?: boolean;
  /** With "separate_project", the backing is on its own plate and the loop has the height of the model. */
  backing_output?: unknown;
  add_loop?: boolean;
  loop_info?: Record<string, unknown> | null;
  bambu_face_orientation?: string | null;
  material_base_channel_idx?: unknown;
  resolved_coating_material?: { rgb: readonly number[]; name: string } | null;
  batch_preview?: boolean;
  color_conf?: unknown;
  // Results
  loop_added?: boolean;
  outline_added?: boolean;
  /** With `batch_preview`: copies as seen from the viewing side. They are not registered. */
  preview_outline_mesh?: Trimesh;
  preview_backing_mesh?: Trimesh;
}

export interface AuxiliaryOptions {
  /** Registers the arrays of the new meshes, which the caller releases. */
  reserve?: ReserveMemory;
}

// ---------------------------------------------------------------- helpers

/** Parse an outline color slot such as "Slot 2" to a material index, clamped to the valid range. */
export function parseOutlineSlot(slot: unknown, materialCount: number): number {
  if (typeof slot !== "string") return 0; // AttributeError of replace()
  try {
    const index = pyIntNumber(slot.replaceAll("Slot ", "")) - 1;
    return Math.max(0, Math.min(index, materialCount - 1));
  } catch (error) {
    if (error instanceof ValueError) return 0;
    throw error;
  }
}

/**
 * `_generate_outline_mesh`: a standalone full-height frame for callers without a RasterFrame. Without `innerWidthMm`,
 * the frame inside holes is as wide as outside.
 */
export function generateOutlineMesh(
  mask: Mask, pixelScale: number, outlineWidthMm: number, outlineThicknessMm: number, layerHeightMm: number,
  { innerWidthMm = null, reserve }: { innerWidthMm?: number | null; reserve?: ReserveMemory } = {},
): Trimesh | null {
  const body: RasterMask = { data: mask.data, height: mask.shape[0], width: mask.shape[1] };
  const outer = outlineRadiusPx(outlineWidthMm, pixelScale);
  const inner = innerWidthMm === null ? outer : outlineRadiusPx(innerWidthMm, pixelScale);
  const { pad, ...envelope } = dilateRasterOutline(body, outer, inner);
  const layers = Math.max(1, pyRoundInt(outlineThicknessMm / layerHeightMm));
  const padded = padMask(body, pad).data;
  const ring = { ...envelope, data: envelope.data.map((value, index) => value & (padded[index] === 0 ? 1 : 0)) };
  return new RasterFrame(body, ring, pad, planFrameLayers(layers, [], { through: true }))
    .mesh("outline", diagonalMatrix([pixelScale, pixelScale, layerHeightMm]), reserve);
}

/** Cover the highest occupied layer of each column with one coating thickness. */
export function generateFaceUpCoatingMesh(
  volume: NdArray, zEdges: BigInt64Array | null, footprint: RasterMask, pixelScale: number,
  options: { layerHeightMm: number; coatingHeightMm: number; frame: RasterFrame | null; reserve?: ReserveMemory },
): Trimesh | null {
  const { layerHeightMm, coatingHeightMm, frame, reserve } = options;
  const { data: solid } = footprint;
  let { height, width } = footprint;
  let roof = new Int32Array(solid.length);
  for (let z = 0; z < volume.shape[0]; z++) {
    const top = zEdges === null ? z + 1 : Number(BigInt.asIntN(32, zEdges[z + 1]));
    for (let cell = 0, at = z * roof.length; cell < roof.length; cell++, at++) {
      if (solid[cell] !== 0 && Number(volume.data[at]) !== -1) roof[cell] = top;
    }
  }
  let pad = 0;
  if (frame !== null) {
    pad = frame.pad;
    const { data: ring, width: paddedWidth } = frame.ring;
    const frameTop = frame.bands.at(-1)?.stop ?? 0;
    const padded = Int32Array.from(ring, (value) => (value !== 0 ? frameTop : 0));
    for (let y = 0, cell = 0; y < height; y++) {
      for (let x = 0, at = (y + pad) * paddedWidth + pad; x < width; x++, cell++, at++) {
        if (ring[at] === 0) padded[at] = roof[cell];
      }
    }
    roof = padded;
    ({ height, width } = frame.ring);
  }

  // Keep the main stack on its own lattice. Coincident transitions must collapse even when float
  // multiplication and addition differ by a ULP.
  const roofMm = roundDecimals(Float64Array.from(roof, (value) => value * layerHeightMm), 12);
  const coatEndMm = roundDecimals(roofMm.map((value) => value + coatingHeightMm), 12);
  for (let cell = 0; cell < roof.length; cell++) if (roof[cell] === 0) coatEndMm[cell] = 0;
  const roofTops = unique(roofMm).values.filter((value) => value > 0);
  if (roofTops.length === 0) return null;
  // Widely separated relief faces share a compact schedule. Empty spans take one plane.
  const transitions = union1d(roofTops, roundDecimals(roofTops.map((value) => value + coatingHeightMm), 12));
  const planes = transitions.length - 1;
  const coating = new Uint8Array(planes * roof.length);
  for (let plane = 0; plane < planes; plane++) {
    const bottom = transitions[plane];
    for (let cell = 0; cell < roof.length; cell++) {
      coating[plane * roof.length + cell] = roofMm[cell] <= bottom && bottom < coatEndMm[cell] ? 1 : 0;
    }
  }
  const surface = buildLabeledSurfaceMesh(
    { data: coating, shape: [planes, height, width], dtype: "bool" }, { materialId: true, heightPx: height, reserve },
  );
  if (surface === null) return null;
  // The walls are in interval-index space, with integer or half-integer vertices.
  const z = new Float64Array(surface.vertices.length / 3);
  for (let vertex = 0; vertex < z.length; vertex++) z[vertex] = surface.vertices[vertex * 3 + 2];
  const mapped = interp(z, Float64Array.from({ length: transitions.length }, (_, index) => index), transitions);
  for (let vertex = 0; vertex < z.length; vertex++) surface.vertices[vertex * 3 + 2] = mapped[vertex];
  const offset = -pad * pixelScale;
  return transformMesh(
    surfaceToTrimesh(surface, reserve), diagonalMatrix([pixelScale, pixelScale, 1], [offset, offset, 0]), reserve,
  );
}

/** `_coerce_preview_rgba`: RGB or RGBA as integers, or white. */
export function coercePreviewRgba(color: unknown): number[] {
  const isSequence = Array.isArray(color) || (ArrayBuffer.isView(color) && !(color instanceof DataView));
  const values = color as ArrayLike<unknown>;
  if (isSequence && values.length >= 3) {
    try {
      const alpha = values.length >= 4 ? pyIntNumber(values[3]) : 255;
      return [pyIntNumber(values[0]), pyIntNumber(values[1]), pyIntNumber(values[2]), alpha];
    } catch (error) {
      if (!(error instanceof PyTypeError || error instanceof ValueError)) throw error;
    }
  }
  return [255, 255, 255, 255];
}

function getColor(colors: PreviewColors, key: number | string): Rgba | undefined {
  if (colors instanceof Map) return colors.get(key);
  return Object.hasOwn(colors, key) ? colors[key] : undefined;
}

function setColor(colors: PreviewColors, key: string, color: Rgba): void {
  if (colors instanceof Map) colors.set(key, color);
  else colors[key] = color;
}

function deleteColor(colors: PreviewColors, key: string): void {
  if (colors instanceof Map) colors.delete(key);
  else delete colors[key];
}

/**
 * `_resolve_loop_material_style`: the colour and material name of the loop. A colour and name carried by
 * `loopInfo` are kept when they agree with `slot_names`; otherwise they are resolved again and written to
 * `loopInfo`. Throws LoopMaterialError when the material or its colour is unknown.
 */
export function resolveLoopMaterialStyle(
  ctx: Pick<AuxiliaryContext, "slot_names" | "color_conf" | "preview_colors" | "material_source">,
  loopInfo: Record<string, unknown>,
): [color: number[], materialName: string] {
  const materialId = loopInfo.color_id;
  const slotNames = ctx.slot_names;
  const colorConf = (ctx.color_conf || {}) as Record<string, unknown>;
  const carriedRgba = loopInfo.color_rgba;
  const carriedName = loopInfo.material_name;
  if (carriedRgba !== undefined && carriedRgba !== null && carriedName !== undefined && carriedName !== null) {
    const carried = resolveMaterialPreview({
      materialId, slotNames, previewColors: new Map([[materialId, carriedRgba]]), colorConf: {},
    });
    if (carried.isResolved && carried.material_name === pyStr(carriedName)) {
      return [[...carried.rgba!], carried.material_name!];
    }
  }
  const previewColors = ctx.preview_colors;
  const resolution = resolveMaterialPreview({ materialId, slotNames, previewColors, colorConf });
  if (!resolution.isResolved) {
    log.warning("Loop material preview metadata is unresolved", buildMaterialPreviewWarningExtra(resolution, {
      slotNames, previewColors, colorConf, materialSource: ctx.material_source ?? "lut",
    }));
    throw LoopMaterialError.unresolved(resolution.material_id, resolution.source);
  }
  loopInfo.material_name = resolution.material_name;
  loopInfo.color_rgba = [...resolution.rgba!];
  loopInfo.color_source = resolution.source;
  return [[...resolution.rgba!], resolution.material_name!];
}

/** `int(value)` with a default for TypeError and ValueError. */
function intOr(value: unknown, fallback: number): number {
  try {
    return pyIntNumber(value);
  } catch (error) {
    if (error instanceof PyTypeError || error instanceof ValueError) return fallback;
    throw error;
  }
}

/** The color and material name of the backing and outline. */
export function resolveMaterialArchiveBaseAuxStyle(
  ctx: Pick<AuxiliaryContext, "material_source" | "material_base_channel_idx" | "slot_names">, colors: PreviewColors,
): [color: number[], materialName: string | null] {
  if (pyStr(ctx.material_source || "lut") !== "material_archive") {
    const first = getColor(colors, 0);
    return [coercePreviewRgba(first !== undefined && first.length > 0 ? first : getColor(colors, "0")), null];
  }
  const index = intOr(ctx.material_base_channel_idx ?? 0, 0);
  const color = getColor(colors, index) ?? getColor(colors, String(index));
  const slotNames = ctx.slot_names ?? [];
  return [coercePreviewRgba(color), index >= 0 && index < slotNames.length ? pyStr(slotNames[index]) : null];
}

/** `copy.deepcopy()` of mesh metadata, which only holds plain values. */
const copyMetadata = (metadata: Record<string, unknown>): Record<string, unknown> => structuredClone(metadata);

/** `mesh.copy()`, with its face colours but without export parts. To do: use a shared copy once there is one. */
function copyMesh(mesh: Trimesh): Trimesh {
  const copy = new Trimesh(
    Float64Array.from(mesh.vertices), Uint32Array.from(mesh.faces), copyMetadata(mesh.metadata),
  );
  copy.visual.copyFrom(mesh.visual);
  return copy;
}

/** The copy of a frame part for the preview, which shows the viewing side on top. */
function previewCopy(mesh: Trimesh, heightMm: number, isFaceDown: boolean): Trimesh {
  const preview = copyMesh(mesh);
  if (!isFaceDown) return preview;
  const { vertices, faces } = preview;
  for (let at = 2; at < vertices.length; at += 3) vertices[at] = heightMm - vertices[at];
  // Trimesh.invert() reverses the order of the corners.
  for (let at = 0; at < faces.length; at += 3) [faces[at], faces[at + 2]] = [faces[at + 2], faces[at]];
  return preview;
}

/** The model without its frame: the picture and the backing, inside the boundary of the piece. */
function resolveFootprint(ctx: AuxiliaryContext, mask: Mask): RasterMask {
  const [height, width] = mask.shape;
  const backing = ctx.backing_mask ? toShaped<Mask>(ctx.backing_mask, { mask: true }).data : null;
  const boundary = ctx.boundary_geometry ?? null;
  const inside = ctx.mesher!.boundaryMask?.data ??
    (boundary === null ? null : rasterizeBoundaryGeometry(boundary, { heightPx: height, widthPx: width }));
  const data = Uint8Array.from(mask.data, (value, cell) =>
    ((value !== 0 || (backing !== null && backing[cell] !== 0)) && (inside === null || inside[cell] !== 0) ? 1 : 0));
  return { data, height, width };
}

// ---------------------------------------------------------------- stage

/**
 * Add the auxiliary meshes to the scene of S07. A wire or free colour that fails with one of upstream's handled
 * errors is logged and skipped; the other parts are requested, so their errors are thrown. The caller releases the
 * arrays of the new meshes, as for S07.
 */
export async function run(ctx: AuxiliaryContext, options: AuxiliaryOptions = {}): Promise<AuxiliaryContext> {
  const start = performance.now();
  const { reserve } = options;
  const scene = ctx.scene!;
  const validSlotNames = ctx.valid_slot_names!;
  const volume = ctx.full_matrix;
  const zEdges = ctx.voxel_z_edges ?? null;
  // Either array form (toShaped): S02 gives { dtype, shape, data }, the vector branch ImageArrays.
  const mask = toShaped<Mask>(ctx.mask_solid, { mask: true });
  const rgb = ctx.matched_rgb;
  const targetH = ctx.target_h;
  const pixelScale = ctx.pixel_scale;
  const layerHeightMm = resolveLayerHeightMm(ctx);
  const totalLayers = ctx.total_layers;
  const colors = ctx.preview_colors;
  const matrix = Array.from(ctx.transform!) as Matrix4;
  const mesher = ctx.mesher!;
  const separateBacking = ctx.separate_backing ?? false;
  const separateBackingColorId = "separate_backing_color_id" in ctx
    ? ctx.separate_backing_color_id : (ctx.backing_color_id ?? 0);
  const structureMode = pyStr(ctx.structure_mode || "");
  const isDoubleSided = structureMode.includes("双面") || structureMode.includes("Double");
  let frame = ctx.raster_frame ?? null;
  if (outlineWidths(ctx).some(Boolean) && frame === null && !("cloisonne_outline_mesh" in ctx)) {
    if (ctx.boundary_geometry) await initGeos();
    frame = await prepareRasterFrame(ctx as unknown as FrameContext, mesher.boundaryMask);
  }
  const footprint = frame?.body ?? resolveFootprint(ctx, mask);

  const meshOptions = { zEdges, reserve };
  /** A mesh of S07's voxels, moved like the meshes of S07. */
  const voxelMesh = (surface: SurfaceMesh | null): Trimesh | null =>
    surface && transformMesh(surfaceToTrimesh(surface, reserve), matrix, reserve);
  /** Registered meshes that are not in the scene. */
  const pending = new Set<Trimesh>();
  const added: Trimesh[] = [];
  const hasPrintParts = ctx.cloisonne_parts_built ?? false;
  /** A part that S07 made without registering it. */
  const adopt = (mesh: Trimesh | null | undefined): Trimesh | null => {
    if (!mesh) return null;
    reserve?.(meshBytes(mesh));
    return track(mesh);
  };
  const release = (mesh: Trimesh): void => {
    if (pending.delete(mesh)) reserve?.(-meshBytes(mesh));
  };
  const track = <T extends Trimesh | null>(mesh: T): T => {
    if (mesh !== null) pending.add(mesh);
    return mesh;
  };
  /** The mesh goes from `pending` to the scene. */
  const addToScene = (mesh: Trimesh, name: string, color: Rgba): void => {
    mesh.visual.faceColors = color;
    mesh.metadata.name = name;
    scene.addGeometry(mesh, name, name);
    pending.delete(mesh);
    added.push(mesh);
    validSlotNames.push(name);
  };
  const optionalPart = (name: string, build: () => Trimesh | null, add: (mesh: Trimesh) => void): void => {
    let mesh: Trimesh | null = null;
    try {
      mesh = track(build());
      if (mesh !== null && mesh.vertices.length > 0) add(mesh);
    } catch (error) {
      if (!isHandled(error)) throw error;
      log.error(`${name} generation failed: ${error.message}`, { error });
    } finally {
      if (mesh !== null) release(mesh);
    }
  };

  try {
    let [baseColor, baseMaterialName] = resolveMaterialArchiveBaseAuxStyle(ctx, colors);
    const hasExplicitBackingColor = "separate_backing_color_id" in ctx &&
      ctx.separate_backing_color_id !== (ctx.material_base_channel_idx ?? null);
    if (separateBacking && (pyStr(ctx.material_source || "lut") !== "material_archive" || hasExplicitBackingColor)) {
      const index = intOr(separateBackingColorId, 0);
      const color = getColor(colors, index) ?? getColor(colors, String(index));
      if (color !== undefined) baseColor = coercePreviewRgba(color);
      const slotNames = ctx.slot_names ?? [];
      if (index >= 0 && index < slotNames.length) baseMaterialName = pyStr(slotNames[index]);
    }

    // Finish both structural parts before changing the scene or the material table.
    let backing = adopt(ctx.cloisonne_vector_backing_mesh);
    if (separateBacking && backing === null) {
      backing = track(voxelMesh(mesher.generateBackingMesh(volume, targetH, { ...meshOptions, frame })));
      if (backing === null) {
        const size = footprint.data.length;
        for (let at = 0; at < volume.data.length; at++) {
          if (footprint.data[at % size] !== 0 && Number(volume.data[at]) === -2) {
            throw new ValueError("Separated backing is empty after meshing");
          }
        }
      }
    }
    const outline = frame === null ? adopt(ctx.cloisonne_outline_mesh) : track(frame.mesh("outline", matrix, reserve));
    for (const [name, mesh] of [["Backing", backing], ["Outline", outline]] as const) {
      if (mesh === null) continue;
      if (mesh.faces.length === 0) throw new ValueError(`${name} has no printable faces`);
      mesh.metadata.name = name;
      if (name === "Backing") mesh.metadata.lumina_print_role = "backing";
      if (baseMaterialName) mesh.metadata.bambu_material_name = baseMaterialName;
      setColor(colors, name, baseColor);
      addToScene(mesh, name, baseColor);
    }
    const outlineAdded = outline !== null;
    if (ctx.batch_preview && outlineAdded) {
      const isFaceDown = (ctx.bambu_face_orientation ?? "down") === "down";
      const height = totalLayers * layerHeightMm;
      ctx.preview_outline_mesh = previewCopy(outline, height, isFaceDown);
      if (backing !== null) ctx.preview_backing_mesh = previewCopy(backing, height, isFaceDown);
    }

    if (ctx.enable_cloisonne && ctx.backing_metadata.is_cloisonne && !hasPrintParts) {
      optionalPart("Wire", () => voxelMesh(mesher.generateMesh(volume, -3, targetH, meshOptions)), (mesh) => {
        addToScene(mesh, "Wire", [218, 165, 32, 255]);
      });
    }

    if (ctx.free_color_set && !hasPrintParts && !ctx.free_colors_in_optical_stack) {
      const freeColors = [...new Set([...ctx.free_color_set].filter(Boolean).map(pyLower))].sort(compareCodePoints);
      for (const hex of freeColors) {
        let color: number[] = [];
        optionalPart(`Free color ${hex}`, () => {
          const points = Array.from(hex);
          const [red, green, blue] = [1, 3, 5].map((at) => Number(pyInt(points.slice(at, at + 2).join(""), 16)));
          color = [red, green, blue, 255];
          const layerSize = rgb.height * rgb.width;
          const colorMask = new Uint8Array(layerSize);
          let isUsed = false;
          for (let cell = 0; cell < layerSize; cell++) {
            const at = cell * rgb.channels;
            if (rgb.data[at] === red && rgb.data[at + 1] === green && rgb.data[at + 2] === blue && mask.data[cell] !== 0) {
              colorMask[cell] = 1;
              isUsed = true;
            }
          }
          if (!isUsed) return null;
          const data = new Int8Array(volume.data.length);
          for (let at = 0; at < data.length; at++) {
            data[at] = colorMask[at % layerSize] !== 0 && Number(volume.data[at]) >= 0 ? 0 : -1;
          }
          return voxelMesh(mesher.generateMesh({ data, shape: volume.shape, dtype: "int64" }, 0, targetH, meshOptions));
        }, (mesh) => {
          addToScene(mesh, `Free_${Array.from(hex).slice(1).join("")}`, color);
        });
      }
    }

    const coatingHeightMm = ctx.enable_coating ? resolveCoatingHeightMm(ctx.coating_height_mm) : 0;
    const orientation = ctx.bambu_face_orientation || (isDoubleSided ? "double" : "down");
    if (ctx.enable_coating) {
      try {
        let mesh: Trimesh | null;
        if (hasPrintParts) {
          mesh = adopt(ctx.cloisonne_coating_mesh);
        } else if (orientation === "up") {
          mesh = track(generateFaceUpCoatingMesh(volume, zEdges, footprint, pixelScale, {
            layerHeightMm, coatingHeightMm, frame, reserve,
          }));
        } else {
          const pad = frame?.pad ?? 0;
          let { data, height, width } = footprint;
          if (frame !== null) {
            const { ring } = frame;
            ({ data, height, width } = padMask(footprint, pad));
            for (let cell = 0; cell < data.length; cell++) data[cell] |= ring.data[cell];
          }
          const surface = buildLabeledSurfaceMesh(
            { data, shape: [1, height, width], dtype: "bool" }, { materialId: true, heightPx: height, reserve },
          );
          const offset = -pad * pixelScale;
          mesh = track(surface && transformMesh(
            surfaceToTrimesh(surface, reserve),
            diagonalMatrix([pixelScale, pixelScale, coatingHeightMm], [offset, offset, -coatingHeightMm]), reserve,
          ));
        }
        if (mesh === null || mesh.vertices.length === 0) throw new ValueError("Coating mesh is empty");
        // Upstream reads it after the concatenation, which has no other effect.
        const material = ctx.resolved_coating_material;
        if (material === undefined) throw new KeyError("resolved_coating_material");
        if (material === null) throw new AttributeError("'NoneType' object has no attribute 'rgb'");
        if (orientation === "double") {
          const bottom = mesh;
          const copy = copyMesh(bottom);
          copyMeshExportPartRanges(bottom, copy);
          // Not registered: it only lives until the concatenation.
          const top = transformMesh(copy, diagonalMatrix([1, 1, 1], [0, 0, totalLayers * layerHeightMm + coatingHeightMm]));
          mesh = concatenate([bottom, top]);
          setConcatenatedMeshExportPartRanges(mesh, [bottom, top]);
          reserve?.(meshBytes(mesh));
          track(mesh);
          release(bottom);
        }
        mesh.metadata.name = "Coating";
        mesh.metadata.bambu_material_name = material.name;
        addToScene(mesh, "Coating", [...material.rgb, 255]);
      } catch (error) {
        if (!isHandled(error)) throw error;
        throw new ValueError(`Coating generation failed: ${error.message}`, { cause: error });
      }
    }

    let loopAdded = false;
    if (ctx.add_loop && ctx.loop_info) {
      // An unresolved material keeps its own error.
      const [loopColor, loopMaterialName] = resolveLoopMaterialStyle(ctx, ctx.loop_info);
      const loopInfo = ctx.loop_info;
      let colorAdded = false;
      try {
        await Promise.all([initGeos(), initEarcut()]);
        const value = (key: string, fallback?: number): number => {
          const item = key in loopInfo ? loopInfo[key] : fallback;
          if (item === undefined) throw new KeyError(key);
          if (typeof item !== "number") throw new PyTypeError(`unsupported operand type for ${key}`);
          return item;
        };
        let [bottom, top] = [0, totalLayers * layerHeightMm];
        if (ctx.backing_output === "separate_project") [bottom, top] = modelPlateZRange(scene);
        else if (ctx.enable_coating && orientation !== "up" && (outlineAdded || hasPrintParts)) bottom = -coatingHeightMm;
        const mesh = createKeychainLoop(
          value("width_mm"), value("length_mm"), value("hole_dia_mm"), top - bottom,
          value("attach_x_mm"), value("attach_y_mm"), value("angle_deg", 0.0),
        );
        if (mesh.vertices.length === 0) throw new RuntimeError("Keychain loop geometry is empty");
        if (bottom !== 0) for (let at = 2; at < mesh.vertices.length; at += 3) mesh.vertices[at] += bottom;
        mesh.metadata.name = "Keychain_Loop"; // before the material, in upstream's key order
        mesh.metadata.bambu_material_name = loopMaterialName;
        if (getColor(colors, "Keychain_Loop") === undefined) {
          setColor(colors, "Keychain_Loop", [...loopColor]);
          colorAdded = true;
        }
        reserve?.(meshBytes(mesh));
        track(mesh);
        addToScene(mesh, "Keychain_Loop", loopColor);
        loopAdded = true;
        log.debug("Loop added successfully");
      } catch (error) {
        if (!isHandled(error)) throw error;
        if (colorAdded) deleteColor(colors, "Keychain_Loop");
        throw new ValueError(`Could not create Keychain_Loop: ${error.message}`, { cause: error });
      }
    }

    // Seat the loop against the completed shell, including any bed-side coating.
    if (loopAdded && (outlineAdded || hasPrintParts)) {
      await initManifold();
      const loop = added.pop()!;
      pending.add(loop);
      const fitted = fitKeychainLoop(scene);
      reserve?.(meshBytes(fitted));
      scene.geometry.set("Keychain_Loop", fitted);
      added.push(fitted);
      release(loop);
    }

    ctx.loop_added = loopAdded;
    ctx.outline_added = outlineAdded;
  } catch (error) {
    for (const mesh of [...added, ...pending]) reserve?.(-meshBytes(mesh));
    throw error;
  }
  const seconds = (performance.now() - start) / 1000;
  log.debug(`aux_meshes done: ${seconds.toFixed(3)}s`);
  (ctx._hifi_timings ??= {}).aux_meshes_s = seconds;
  return ctx;
}
