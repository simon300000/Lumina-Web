// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/mesh_generators.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Mesh generation strategies.
 *
 * - High-fidelity mode: exact labeled surfaces with optional material dilation.
 * - Pixel art mode: exact labeled surfaces without material dilation.
 *
 * Same-material cells share one exposed surface; edge/point-only contacts retain independent closed index
 * domains. Puzzle boundaries are sampled onto that same printable pixel lattice before meshing.
 *
 * Call `await initGeos()` before using a boundary geometry. A mesher with only a mask does not need it.
 */

import { getLogger } from "../api/structured_logging.ts";
import { ValueError } from "../engine/errors.ts";
import type { ReserveMemory } from "../lib/reserve.ts";
import { type Geometry, GeometryCollection, MultiPolygon, Polygon, unionAll, withPrepared } from "../wasm/geos.ts";
import {
  type LayerGroup, type LayeredMeshStats, MeshArrays, type NdArray, type SurfaceMesh, buildLabeledSurfaceMesh, equalMasks,
  groupIdenticalMaterialLayers, selectMaterial,
} from "./layered_meshing.ts";
import { checkTaskCancelled } from "./task_cancellation.ts";

const log = getLogger("core.mesh_generators");

/** `ModelingMode` of config.py. To do: use config.ts once it is in main. */
export type ModelingMode = "high-fidelity" | "pixel" | "vector" | "color-card";

/** A sampled boundary: 1 in cells whose center is inside. */
export interface BoundaryMask {
  data: Uint8Array;
  height: number;
  width: number;
}

export interface BoundaryOptions {
  /** Height and width of the shared grid. The mesher then samples its boundary only once. */
  boundaryShape?: readonly [height: number, width: number] | null;
  /** The boundary of this mesher when another Worker has already sampled it. */
  boundaryMask?: BoundaryMask | null;
  /** Owns the mask that `boundaryShape` creates. */
  allocations?: MeshArrays;
}

export interface MeshOptions {
  zEdges?: BigInt64Array | null;
  reserve?: ReserveMemory;
}

export interface HighFidelityMeshOptions extends MeshOptions {
  /** Replaces the boundary of the mesher. */
  boundaryGeometry?: Geometry | null;
  /** Replaces the setting of the mesher. */
  disableMaterialDilation?: boolean | null;
}

/** Everything needed to create the same mesher in another Worker. */
export interface MesherConfig {
  mode: ModelingMode;
  disableMaterialDilation: boolean;
  boundaryMask: BoundaryMask | null;
}

export abstract class BaseMesher {
  abstract readonly name: "VoxelMesher" | "HighFidelityMesher";

  /** Material IDs are 0 and above, -2 for backing and -3 for wire. Returns null if it is not used. */
  abstract generateMesh(
    volume: NdArray, materialId: number, heightPx: number, options?: HighFidelityMeshOptions,
  ): SurfaceMesh | null;

  generateBackingMesh(volume: NdArray, heightPx: number, options?: MeshOptions): SurfaceMesh | null {
    return this.generateMesh(volume, -2, heightPx, options);
  }
}

const meshType = (materialId: number): string => (materialId === -2 ? "Backing" : `Mat ID ${materialId}`);

const patchCountOf = (mesh: SurfaceMesh): number =>
  (mesh.metadata.layered_mesh_stats as LayeredMeshStats).merged_patch_count;

/** Normalize polygonal geometry and drop the other parts. */
export function normalizePolygonalGeometry(geometry: Geometry | null): Polygon | MultiPolygon | null {
  if (geometry === null || geometry.isEmpty) return null;
  const candidate = geometry.isValid ? geometry : geometry.buffer(0);
  if (candidate.isEmpty) return null;
  if (candidate instanceof Polygon || candidate instanceof MultiPolygon) return candidate;
  if (!(candidate instanceof GeometryCollection)) return null;
  const parts = candidate.geoms.filter(
    (part) => (part instanceof Polygon || part instanceof MultiPolygon) && !part.isEmpty,
  );
  return parts.length === 0 ? null : normalizePolygonalGeometry(unionAll(parts));
}

/**
 * Sample a puzzle boundary, in pixels with y down, at the cell centers of the printable lattice (0 or 1).
 * `allocations` owns the result.
 */
export function rasterizeBoundaryGeometry(
  geometry: Geometry | null, options: { heightPx: number; widthPx: number }, allocations = new MeshArrays(),
): Uint8Array {
  const height = Math.trunc(options.heightPx);
  const width = Math.trunc(options.widthPx);
  if (height <= 0 || width <= 0) throw new ValueError("Boundary raster dimensions must be positive");
  const normalized = normalizePolygonalGeometry(geometry);
  const mask = allocations.create(Uint8Array, height * width);
  if (normalized === null) return mask;
  const xs = Float64Array.from({ length: width }, (_, x) => x + 0.5);
  const ys = new Float64Array(width);
  withPrepared(normalized, (prepared) => {
    for (let y = 0; y < height; y++) {
      checkTaskCancelled();
      mask.set(prepared.containsXY(xs, ys.fill(y + 0.5)), y * width);
    }
  });
  return mask;
}

/**
 * cv2.dilate() with a 3x3 kernel of ones, but enclosed voids stay open.
 *
 * Upstream finds the voids with cv2.connectedComponents(connectivity=8). Only the connection to the
 * border matters, not the numbers of the components, so a flood fill from the border is the same.
 */
export function dilateMaskPreservingEnclosedVoids(mask: Uint8Array, height: number, width: number): Uint8Array {
  if (!mask.includes(1)) return mask;
  const dilated = new Uint8Array(mask.length);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (mask[y * width + x] === 0) continue;
      for (let row = Math.max(0, y - 1); row <= Math.min(height - 1, y + 1); row++) {
        dilated.fill(1, row * width + Math.max(0, x - 1), row * width + Math.min(width, x + 2));
      }
    }
  }
  // Remove the dilation from every background cell that is not connected to the border.
  const exterior = new Uint8Array(mask.length);
  const pending: number[] = [];
  const visit = (y: number, x: number): void => {
    const index = y * width + x;
    if (mask[index] !== 0 || exterior[index] !== 0) return;
    exterior[index] = 1;
    pending.push(index);
  };
  for (let x = 0; x < width; x++) {
    visit(0, x);
    visit(height - 1, x);
  }
  for (let y = 0; y < height; y++) {
    visit(y, 0);
    visit(y, width - 1);
  }
  for (let index = pending.pop(); index !== undefined; index = pending.pop()) {
    const x = index % width;
    const y = (index - x) / width;
    for (let row = Math.max(0, y - 1); row <= Math.min(height - 1, y + 1); row++) {
      for (let column = Math.max(0, x - 1); column <= Math.min(width - 1, x + 1); column++) visit(row, column);
    }
  }
  for (let index = 0; index < mask.length; index++) {
    if (mask[index] === 0 && exterior[index] === 0) dilated[index] = 0;
  }
  return dilated;
}

/**
 * Merge identical vertical layers after dilation, which keeps thin features printable.
 *
 * As in upstream, the last group ends at the last layer.
 */
export function mergeLayersWithDilation(volume: NdArray, materialId: number): LayerGroup[] {
  const [layers, height, width] = volume.shape;
  const groups: LayerGroup[] = [];
  let previous: Uint8Array | null = null;
  let startZ = 0;
  for (let z = 0; z < layers; z++) {
    checkTaskCancelled();
    const current = new Uint8Array(height * width);
    if (selectMaterial(volume, materialId, current, z) === 0) {
      if (previous !== null) groups.push({ startZ, endZ: z - 1, mask: previous });
      previous = null;
      continue;
    }
    const dilated = dilateMaskPreservingEnclosedVoids(current, height, width);
    if (previous === null) {
      startZ = z;
      previous = dilated;
    } else if (!equalMasks(dilated, previous)) {
      groups.push({ startZ, endZ: z - 1, mask: previous });
      startZ = z;
      previous = dilated;
    }
  }
  if (previous !== null) groups.push({ startZ, endZ: layers - 1, mask: previous });
  return groups;
}

/** Pixel art mode: one exact exposed surface from the material label volume. */
export class VoxelMesher extends BaseMesher {
  readonly name = "VoxelMesher";

  generateMesh(
    volume: NdArray, materialId: number, heightPx: number, options: MeshOptions = {},
  ): SurfaceMesh | null {
    const mesh = buildLabeledSurfaceMesh(volume, {
      materialId, heightPx, zEdges: options.zEdges, reserve: options.reserve,
    });
    if (mesh !== null) {
      const patchCount = patchCountOf(mesh);
      log.info(`${meshType(materialId)}: built exact surface from ${patchCount} patches`, {
        event: "voxel_mesher_mesh_built",
        mesh_type: meshType(materialId),
        patch_count: patchCount,
        vertex_count: mesh.vertices.length / 3,
        face_count: mesh.faces.length / 3,
      });
    }
    return mesh;
  }
}

/** High-fidelity mode: a closed surface of the exact material, or after thickening thin features. */
export class HighFidelityMesher extends BaseMesher {
  readonly name = "HighFidelityMesher";

  readonly boundaryGeometry: Polygon | MultiPolygon | null;
  readonly boundaryMask: BoundaryMask | null;

  constructor(
    readonly disableMaterialDilation = false, boundaryGeometry: Geometry | null = null, options: BoundaryOptions = {},
  ) {
    super();
    this.boundaryGeometry = normalizePolygonalGeometry(boundaryGeometry);
    const { boundaryShape = null, boundaryMask = null, allocations } = options;
    if (this.boundaryGeometry !== null && boundaryShape !== null) {
      const [height, width] = boundaryShape;
      const data = rasterizeBoundaryGeometry(
        this.boundaryGeometry, { heightPx: height, widthPx: width }, allocations,
      );
      this.boundaryMask = { data, height, width };
    } else {
      this.boundaryMask = boundaryMask;
    }
  }

  generateMesh(
    volume: NdArray, materialId: number, heightPx: number, options: HighFidelityMeshOptions = {},
  ): SurfaceMesh | null {
    const replacement = options.boundaryGeometry ?? null;
    const boundary = replacement === null ? this.boundaryGeometry : normalizePolygonalGeometry(replacement);
    const ownMask = replacement === null ? this.boundaryMask : null;
    const isBounded = boundary !== null || ownMask !== null;
    const [layers, height, width] = volume.shape;
    const withoutDilation = options.disableMaterialDilation ?? this.disableMaterialDilation;
    const allocations = new MeshArrays(options.reserve);
    let mesh: SurfaceMesh | null;
    try {
      const surface = { heightPx, zEdges: options.zEdges, reserve: options.reserve };
      if (withoutDilation && !isBounded) {
        mesh = buildLabeledSurfaceMesh(volume, { ...surface, materialId });
      } else {
        const groups = withoutDilation ? groupIdenticalMaterialLayers(volume, materialId)
          : mergeLayersWithDilation(volume, materialId);
        if (groups.length === 0) return null;
        for (const { mask } of groups) allocations.track(mask);
        const notes = `${withoutDilation ? " [no-dilation]" : ""}${isBounded ? " [boundary-aware]" : ""}`;
        log.info(`${meshType(materialId)}: merged ${layers} layers into ${groups.length} groups${notes}`, {
          event: "mesh_layers_merged",
          mesh_type: meshType(materialId),
          layer_count: layers,
          group_count: groups.length,
          no_dilation: withoutDilation,
          boundary_enabled: isBounded,
        });
        const data = allocations.create(Uint8Array, volume.data.length);
        for (const { startZ, endZ, mask } of groups) {
          for (let z = startZ; z <= endZ; z++) data.set(mask, z * mask.length);
          allocations.release(mask);
        }
        if (isBounded) {
          const isUsable = ownMask !== null && ownMask.height === height && ownMask.width === width;
          if (!isUsable && boundary === null) throw new Error("The boundary mask does not match the volume");
          const inside = isUsable ? ownMask.data
            : rasterizeBoundaryGeometry(boundary, { heightPx: height, widthPx: width }, allocations);
          for (let index = 0; index < data.length;) {
            for (let cell = 0; cell < inside.length; cell++) data[index++] &= inside[cell];
          }
          if (!isUsable) allocations.release(inside);
        }
        mesh = buildLabeledSurfaceMesh({ data, shape: volume.shape, dtype: "bool" }, { ...surface, materialId: true });
      }
    } finally {
      allocations.releaseAll();
    }
    if (mesh !== null) {
      const patchCount = patchCountOf(mesh);
      mesh.metadata.raster_surface_stats = {
        patch_count: patchCount,
        lattice_patch_count: patchCount,
        boundary_rasterized: isBounded,
        boundary_enabled: isBounded,
        material_dilation_applied: !withoutDilation,
      };
      log.info(`${meshType(materialId)}: built high-fidelity surface from ${patchCount} patches`, {
        event: "high_fidelity_mesh_built",
        mesh_type: meshType(materialId),
        patch_count: patchCount,
        vertex_count: mesh.vertices.length / 3,
        face_count: mesh.faces.length / 3,
      });
    }
    return mesh;
  }
}

/** Return the mesher for a mode. Vector mode and unknown modes use the high-fidelity mesher. */
export function getMesher(
  mode: ModelingMode, disableMaterialDilation = false, boundaryGeometry: Geometry | null = null,
  options: BoundaryOptions = {},
): BaseMesher {
  const mesher = mode === "pixel" ? new VoxelMesher()
    : new HighFidelityMesher(disableMaterialDilation, boundaryGeometry, options);
  const isKnown = mode === "pixel" || mode === "high-fidelity" || mode === "vector";
  const message = !isKnown ? "Unknown mode; defaulting to HighFidelityMesher"
    : mode === "vector" ? "Selected HighFidelityMesher for vector mode" : `Selected ${mesher.name}`;
  log.info(message, { event: isKnown ? "mesher_selected" : "mesher_defaulted", mode, mesher: mesher.name });
  return mesher;
}
