// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/mesh_export_parts.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

import { ValueError } from "../engine/errors.ts";
/** Lightweight contracts for preserving independent 3MF mesh leaves. */


/** The mesh sizes needed here; satisfied by `Trimesh`. */
export interface ExportPartMesh {
  readonly vertexCount: number;
  readonly faceCount: number;
}

/** Contiguous vertex/face ranges for one independently closed mesh leaf. */
export interface MeshExportPartRange {
  readonly vertexStart: number;
  readonly vertexStop: number;
  readonly faceStart: number;
  readonly faceStop: number;
}

export type MeshExportPartRangeInput =
  | MeshExportPartRange
  | readonly [vertexStart: number, vertexStop: number, faceStart: number, faceStop: number]
  /** A row of four, such as a row of a NumPy array. */
  | Float64Array | Float32Array | Int32Array | Uint32Array;

interface ExportPartContract {
  readonly ranges: readonly MeshExportPartRange[];
  readonly onlyWhenCombinedUnsafe: boolean;
}

// Like the private Python attributes, the contract belongs to one mesh object:
// copies, concatenations and messages to another thread do not carry it.
const contracts = new WeakMap<ExportPartMesh, ExportPartContract>();

function coercePartRange(value: MeshExportPartRangeInput): MeshExportPartRange {
  if (!Array.isArray(value) && !ArrayBuffer.isView(value)) return value as MeshExportPartRange;
  const items = Array.from(value as ArrayLike<number>);
  if (items.length !== 4 || !items.every((item) => Number.isFinite(item))) {
    throw new ValueError("Invalid 3MF mesh part range");
  }
  const [vertexStart, vertexStop, faceStart, faceStop] = items.map(Math.trunc) as
    [number, number, number, number];
  return { vertexStart, vertexStop, faceStart, faceStop };
}

function validateRanges(mesh: ExportPartMesh, ranges: readonly MeshExportPartRange[]): void {
  let expectedVertexStart = 0;
  let expectedFaceStart = 0;
  for (const part of ranges) {
    if (
      part.vertexStart !== expectedVertexStart
      || part.faceStart !== expectedFaceStart
      || part.vertexStop <= part.vertexStart
      || part.faceStop <= part.faceStart
      || part.vertexStop > mesh.vertexCount
      || part.faceStop > mesh.faceCount
    ) {
      throw new ValueError("3MF mesh part ranges must be contiguous and non-empty");
    }
    expectedVertexStart = part.vertexStop;
    expectedFaceStart = part.faceStop;
  }
  if (
    !ranges.length
    || expectedVertexStart !== mesh.vertexCount
    || expectedFaceStart !== mesh.faceCount
  ) {
    throw new ValueError("3MF mesh part ranges must cover the complete mesh");
  }
}

/** Return validated contiguous export ranges attached to `mesh`. */
export function getMeshExportPartRanges(mesh: ExportPartMesh): readonly MeshExportPartRange[] {
  const contract = contracts.get(mesh);
  if (!contract) return [];
  validateRanges(mesh, contract.ranges);
  return contract.ranges;
}

/**
 * Attach the trusted internal contract for independently closed leaves.
 *
 * Callers must only attach ranges after constructing or validating every
 * leaf as an independently closed mesh. The 3MF writer may trust this
 * contract instead of repeating a full topology audit.
 */
export function setMeshExportPartRanges(
  mesh: ExportPartMesh,
  ranges: Iterable<MeshExportPartRangeInput>,
  options: { onlyWhenCombinedUnsafe?: boolean } = {},
): void {
  const normalized = Array.from(ranges, coercePartRange);
  // As in Python, a failed validation also removes an earlier contract.
  contracts.delete(mesh);
  validateRanges(mesh, normalized);
  contracts.set(mesh, {
    ranges: normalized,
    onlyWhenCombinedUnsafe: options.onlyWhenCombinedUnsafe ?? false,
  });
}

/** Return whether attached leaves are used only for an unsafe aggregate. */
export function meshExportPartsAreConditional(mesh: ExportPartMesh): boolean {
  if (!getMeshExportPartRanges(mesh).length) return false;
  return contracts.get(mesh)!.onlyWhenCombinedUnsafe;
}

/** Copy the explicit shell-range contract between equivalent meshes. */
export function copyMeshExportPartRanges(source: ExportPartMesh, target: ExportPartMesh): void {
  const ranges = getMeshExportPartRanges(source);
  if (!ranges.length) return;
  setMeshExportPartRanges(target, ranges, {
    onlyWhenCombinedUnsafe: meshExportPartsAreConditional(source),
  });
}

/**
 * Attach source shell ranges after an index-preserving concatenation.
 *
 * Concatenation drops the contract. This helper reconstructs the offset ranges.
 * The aggregate remains conditional only when every source already carried that
 * stronger canonical contract; otherwise the writer exposes the independent
 * leaves unconditionally.
 */
export function setConcatenatedMeshExportPartRanges(
  combined: ExportPartMesh,
  sources: Iterable<ExportPartMesh>,
): void {
  const normalizedSources = [...sources];
  if (!normalizedSources.length) {
    throw new ValueError("Concatenated 3MF mesh sources must not be empty");
  }

  const ranges: MeshExportPartRange[] = [];
  let vertexOffset = 0;
  let faceOffset = 0;
  let allConditional = true;
  for (const source of normalizedSources) {
    const { vertexCount, faceCount } = source;
    if (vertexCount <= 0 || faceCount <= 0) {
      throw new ValueError("Concatenated 3MF mesh sources must be non-empty");
    }

    const sourceRanges = getMeshExportPartRanges(source);
    if (sourceRanges.length) {
      for (const part of sourceRanges) {
        ranges.push({
          vertexStart: vertexOffset + part.vertexStart,
          vertexStop: vertexOffset + part.vertexStop,
          faceStart: faceOffset + part.faceStart,
          faceStop: faceOffset + part.faceStop,
        });
      }
      allConditional = allConditional && meshExportPartsAreConditional(source);
    } else {
      ranges.push({
        vertexStart: vertexOffset,
        vertexStop: vertexOffset + vertexCount,
        faceStart: faceOffset,
        faceStop: faceOffset + faceCount,
      });
      allConditional = false;
    }
    vertexOffset += vertexCount;
    faceOffset += faceCount;
  }

  if (vertexOffset !== combined.vertexCount || faceOffset !== combined.faceCount) {
    throw new ValueError("Concatenated 3MF mesh arrays do not match their sources");
  }
  setMeshExportPartRanges(combined, ranges, { onlyWhenCombinedUnsafe: allConditional });
}
