// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/export_plates.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

/** Original-size independent print projects for explicitly separated backing. */

import { ValueError } from "../engine/errors.ts";
import { pyBool, pyRepr, pyStr } from "../lib/py_builtins.ts";
import { compareCodePoints } from "../lib/python_json.ts";
import { Scene, Trimesh } from "../lib/trimesh.ts";

/** Compression of the outer ZIP entries (`zipfile.ZIP_DEFLATED`). */
export const OUTER_ZIP_COMPRESSION = "deflate";

export interface PlateExportOptions {
  scene: Scene;
  /** File name of the project; its stem is used as the model title. */
  outputPath: string;
  slotNames: string[];
  projectSlotNames: string[];
  preserveTemplateFilamentSlots: false;
  baseHeightMm: number;
  colorHeightMm: number;
}

export interface OuterZipEntry<T> {
  name: string;
  data: T;
}

function copyMetadataValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(copyMetadataValue);
  if (ArrayBuffer.isView(value)) return structuredClone(value);
  if (value instanceof Map) {
    return new Map([...value].map(([key, item]) => [key, copyMetadataValue(item)]));
  }
  if (value instanceof Set) return new Set([...value].map(copyMetadataValue));
  if (typeof value === "object" && value !== null
      && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, copyMetadataValue(item)]),
    );
  }
  return value;
}

/**
 * `Trimesh.copy()`: metadata is copied, export part ranges are not. The arrays of a
 * shared mesh are immutable here, so unlike trimesh they are not duplicated.
 */
function copyMesh(mesh: Trimesh): Trimesh {
  const result = new Trimesh(
    mesh.vertices,
    mesh.faces,
    copyMetadataValue(mesh.metadata) as Record<string, unknown>,
  );
  result.visual = mesh.visual.copy(result);
  return result;
}

/** `str(Path(path).with_suffix(".zip"))` for POSIX paths. */
function withZipSuffix(path: string): string {
  const parts = path.split("/").filter((part) => part && part !== ".");
  const name = parts.pop();
  if (name === undefined) {
    throw new ValueError(`PosixPath(${pyRepr(path || ".")}) has an empty name`);
  }
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 && dot < name.length - 1 ? name.slice(0, dot) : name;
  return (path.startsWith("/") ? "/" : "") + [...parts, `${stem}.zip`].join("/");
}

/**
 * Write two independently laid-out native projects without changing geometry.
 *
 * `exporter` is the native project writer with shared options bound; it resolves to
 * the project's contents. `writeOuterZip` is called once, after both projects are
 * finished, and stores the entries in order. Returns the path of the ZIP.
 */
export async function exportSeparateBackingProjects<T>(
  scene: Scene,
  outputPath: string,
  options: {
    /** Source palette ordering. */
    projectSlotNames: readonly string[];
    exporter: (options: PlateExportOptions) => Promise<T>;
    writeOuterZip: (
      target: string,
      entries: OuterZipEntry<T>[],
      compression: typeof OUTER_ZIP_COMPRESSION,
    ) => Promise<void>;
    baseHeightMm: number;
    /** Optical model thickness. */
    colorHeightMm: number;
  },
): Promise<string> {
  const modelMeshes: [string, Trimesh][] = [];
  const backingMeshes: [string, Trimesh][] = [];
  for (const entry of scene.geometry) {
    const isBacking = entry[1].metadata["lumina_print_role"] === "backing";
    (isBacking ? backingMeshes : modelMeshes).push(entry);
  }
  if (!backingMeshes.length || !modelMeshes.length) {
    throw new ValueError("Independent backing output requires both a model and an explicit backing part");
  }
  const target = withZipSuffix(outputPath);
  const entries: OuterZipEntry<T>[] = [];
  for (const { name, meshes, isBacking } of [
    { name: "plate_1_model.3mf", meshes: modelMeshes, isBacking: false },
    { name: "plate_2_backing.3mf", meshes: backingMeshes, isBacking: true },
  ]) {
    const part = new Scene();
    const used = new Set<string>();
    for (const [geometryName, mesh] of meshes) {
      part.addGeometry(copyMesh(mesh), geometryName);
      const materialName = mesh.metadata["bambu_material_name"];
      used.add(pyStr(pyBool(materialName) ? materialName : geometryName));
    }
    const palette = options.projectSlotNames.filter((slotName) => used.has(slotName));
    palette.push(
      ...[...used].filter((slotName) => !palette.includes(slotName)).sort(compareCodePoints),
    );
    const data = await options.exporter({
      scene: part,
      outputPath: name,
      slotNames: [...part.geometry.keys()],
      projectSlotNames: palette,
      preserveTemplateFilamentSlots: false,
      baseHeightMm: isBacking ? options.baseHeightMm : 0.0,
      colorHeightMm: isBacking ? 0.0 : options.colorHeightMm,
    });
    entries.push({ name, data });
  }
  // Both native projects are finished before the final download is exposed.
  await options.writeOuterZip(target, entries, OUTER_ZIP_COMPRESSION);
  return target;
}
