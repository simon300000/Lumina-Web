// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/export_plates.py @ e31d78c8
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

/** The mesh moved by `offset` along Z. It keeps the metadata object; the source arrays may be shared. */
function translatedZ(mesh: Trimesh, offset: number): Trimesh {
  const vertices = Float64Array.from(mesh.vertices);
  for (let index = 2; index < vertices.length; index += 3) vertices[index]! += offset;
  const result = new Trimesh(vertices, mesh.faces, mesh.metadata);
  result.visual = mesh.visual.copy(result);
  return result;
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
  // One entry per scene node. The nodes of this Scene have no transforms to apply.
  for (const geometryName of scene.nodes.values()) {
    const mesh = scene.geometry.get(geometryName)!.copy();
    const isBacking = mesh.metadata["lumina_print_role"] === "backing";
    (isBacking ? backingMeshes : modelMeshes).push([geometryName, mesh]);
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
      part.addGeometry(mesh, geometryName, geometryName);
      const materialName = mesh.metadata["bambu_material_name"];
      used.add(pyStr(pyBool(materialName) ? materialName : geometryName));
    }
    // The assembled scene and each independent build plate have distinct origins.
    const floor = part.bounds![2];
    if (floor) for (const [key, mesh] of part.geometry) part.geometry.set(key, translatedZ(mesh, -floor));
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
