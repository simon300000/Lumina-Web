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
 * Unfinished: boundaries need GEOS (contains_xy, buffer and unary_union), which is not in main yet. Using
 * one fails explicitly.
 */

import { getLogger } from "../api/structured_logging.ts";
import { Allocations, type ReserveMemory } from "./allocations.ts";
import {
  type LayerGroup, type LayeredMeshStats, type NdArray, type SurfaceMesh, buildLabeledSurfaceMesh, equalMasks,
  groupIdenticalMaterialLayers, selectMaterial,
} from "./layered_meshing.ts";
import { checkTaskCancelled } from "./task_cancellation.ts";

const log = getLogger("core.mesh_generators");

/** `ModelingMode` of config.py. To do: use config.ts once it is in main. */
export type ModelingMode = "high-fidelity" | "pixel" | "vector" | "color-card";

/** To do: use the polygon type of wasm/geos.ts once it is in main. */
export type BoundaryGeometry = unknown;

export interface MeshOptions {
  zEdges?: BigInt64Array | null;
  reserve?: ReserveMemory;
}

export interface HighFidelityMeshOptions extends MeshOptions {
  boundaryGeometry?: BoundaryGeometry | null;
  /** Replaces the setting of the mesher. */
  disableMaterialDilation?: boolean | null;
}

/** Everything needed to create the same mesher in another Worker. */
export interface MesherConfig {
  mode: ModelingMode;
  disableMaterialDilation: boolean;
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

/** Sample a puzzle boundary at the cell centers of the printable lattice. */
export function rasterizeBoundaryGeometry(
  _geometry: BoundaryGeometry, _options: { heightPx: number; widthPx: number },
): Uint8Array {
  throw new Error("Boundary geometry needs GEOS, which is not in main yet");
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

  constructor(
    readonly disableMaterialDilation = false, readonly boundaryGeometry: BoundaryGeometry | null = null,
  ) {
    super();
    if (boundaryGeometry !== null) rasterizeBoundaryGeometry(boundaryGeometry, { heightPx: 1, widthPx: 1 });
  }

  generateMesh(
    volume: NdArray, materialId: number, heightPx: number, options: HighFidelityMeshOptions = {},
  ): SurfaceMesh | null {
    const boundary = options.boundaryGeometry ?? this.boundaryGeometry;
    if (boundary !== null) rasterizeBoundaryGeometry(boundary, { heightPx, widthPx: volume.shape[2] });
    const withoutDilation = options.disableMaterialDilation ?? this.disableMaterialDilation;
    const allocations = new Allocations(options.reserve);
    let mesh: SurfaceMesh | null;
    try {
      const surface = { heightPx, zEdges: options.zEdges, reserve: options.reserve };
      if (withoutDilation) {
        mesh = buildLabeledSurfaceMesh(volume, { ...surface, materialId });
      } else {
        const groups = mergeLayersWithDilation(volume, materialId);
        if (groups.length === 0) return null;
        for (const { mask } of groups) allocations.track(mask);
        log.info(`${meshType(materialId)}: merged ${volume.shape[0]} layers into ${groups.length} groups`, {
          event: "mesh_layers_merged",
          mesh_type: meshType(materialId),
          layer_count: volume.shape[0],
          group_count: groups.length,
          no_dilation: false,
          boundary_enabled: false,
        });
        const data = allocations.create(Uint8Array, volume.data.length);
        for (const { startZ, endZ, mask } of groups) {
          for (let z = startZ; z <= endZ; z++) data.set(mask, z * mask.length);
          allocations.release(mask);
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
        boundary_rasterized: false,
        boundary_enabled: false,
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
  mode: ModelingMode, disableMaterialDilation = false, boundaryGeometry: BoundaryGeometry | null = null,
): BaseMesher {
  const mesher = mode === "pixel" ? new VoxelMesher()
    : new HighFidelityMesher(disableMaterialDilation, boundaryGeometry);
  const isKnown = mode === "pixel" || mode === "high-fidelity" || mode === "vector";
  const message = !isKnown ? "Unknown mode; defaulting to HighFidelityMesher"
    : mode === "vector" ? "Selected HighFidelityMesher for vector mode" : `Selected ${mesher.name}`;
  log.info(message, { event: isKnown ? "mesher_selected" : "mesher_defaulted", mode, mesher: mesher.name });
  return mesher;
}
