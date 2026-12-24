// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/pipeline/s09_export_3mf.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * S09 — Coordinate transform and 3MF export.
 *
 * - X mirroring in single-sided mode
 * - BambuStudio 3MF export (with embedded print settings)
 */

import { getLogger } from "../../api/structured_logging.ts";
import { getPrinterProfile } from "../../config/printers.ts";
import { AttributeError, KeyError, MemoryError, OSError, PyTypeError, RuntimeError, ValueError } from "../../engine/errors.ts";
import { readFile } from "../../engine/storage.ts";
import { pyBool, pyFloatValue, pyIterate, pyRound, pyStr, pyTypeName } from "../../lib/py_builtins.ts";
import { floatRepr } from "../../lib/python_json.ts";
import { basenameWithoutExtension } from "../../lib/python_path.ts";
import { type Scene, Trimesh } from "../../lib/trimesh.ts";
import { resolveExportCoverSource } from "../../utils/bambu_3mf_cover.ts";
import { type ExportSceneOptions } from "../../utils/bambu_3mf_writer.ts";
import { exportSceneWithSlicerMetadata } from "../../utils/slicer_3mf_writer.ts";
import { CoreError, isAllocationError } from "../errors.ts";
import { copyMeshExportPartRanges } from "../mesh_export_parts.ts";
import { resolveExportPlan } from "../print_layers.ts";
import { planarMaterials } from "./input_validation_common.ts";

const log = getLogger("core.pipeline.s09_export_3mf");

/** The functions of other modules that S09 uses. */
export interface S09Dependencies {
  /**
   * `core/keychain_attachment.validate_keychain_export`. Throws `KeychainPlacementError` unless the loop
   * has a solid joint and a through opening. Called only when `ctx.add_loop` is true.
   */
  validateKeychainExport(scene: Scene, options: { separateBacking: boolean }): void | Promise<void>;
  /** `core/naming.generate_model_filename` (a name without directory, ending in `.3mf`). */
  generateModelFilename(baseName: string, modelingMode: string, colorMode: string): string;
  /** `uuid.uuid4`, replaceable for reproducible tests. */
  uuid4?: () => string;
  /** The creation day in the metadata (`YYYY-MM-DD`), replaceable for reproducible tests. */
  metadataDate?: string;
}

/**
 * The pipeline context. All keys and defaults are the same as in Python. A missing key, or one that is
 * `undefined`, gives the default; `null` is Python's `None`. `preview_colors`, `material_types` and
 * `native_filament_profiles` are `Map`s.
 *
 * Paths: `image_path` is used for the name of the model, and for the cover if `cover_source_path` is empty.
 * Only its base name matters for the name of the model, so a storage path gives a meaningless name unless
 * `generateModelFilename` uses the name of the uploaded file. Covers are read from storage paths.
 * `export_only_3mf_path` is only an output name here, such as `piece-A1.3mf`; its result also has a new
 * storage path.
 *
 * Output keys: `out_path` is the storage path of the finished file, and `out_filename` (Web only) is the
 * name that `out_path` has in Python, such as `model.3mf`, or `model.zip` for `separate_project`.
 * After an error, `error` is set instead.
 */
export type S09Context = Record<string, any>;

/**
 * `mesh.apply_transform(matrix)` for an optional X mirror and a translation, as a new mesh, because meshes
 * are shared. trimesh reverses the vertex order of each face for a mirror, and keeps the metadata and the
 * part ranges. Each coordinate is one exact product and one rounded sum, so the order in which BLAS adds
 * does not matter. The zero terms turn -0 into 0 and spread NaN, as they do there.
 */
function transformMesh(mesh: Trimesh, mirrorX: boolean, dx: number, dy: number): Trimesh {
  const source = mesh.vertices;
  const vertices = new Float64Array(source.length);
  for (let index = 0; index < source.length; index += 3) {
    const x = source[index]!;
    const y = source[index + 1]!;
    const z = source[index + 2]!;
    vertices[index] = (mirrorX ? -x : x) + 0 * y + 0 * z + dx;
    vertices[index + 1] = 0 * x + y + 0 * z + dy;
    vertices[index + 2] = 0 * x + 0 * y + z + 0;
  }
  let { faces } = mesh;
  if (mirrorX) {
    faces = faces.slice();
    for (let index = 0; index < faces.length; index += 3) {
      const first = faces[index]!;
      faces[index] = faces[index + 2]!;
      faces[index + 2] = first;
    }
  }
  const result = new Trimesh(vertices, faces, mesh.metadata);
  result.visual = mesh.visual.copy(result);
  copyMeshExportPartRanges(mesh, result);
  return result;
}

function transformScene(scene: Scene, mirrorX: boolean, dx: number, dy: number): void {
  for (const [name, mesh] of [...scene.geometry]) {
    scene.geometry.set(name, transformMesh(mesh, mirrorX, dx, dy));
  }
}

/** Center the scene on the selected printer's bed and return the XY translation applied to its meshes. */
export function centerSceneOnPrinterBed(scene: Scene, printerId: string): [dx: number, dy: number] {
  const { bounds } = scene;
  if (bounds === null || !bounds.every(Number.isFinite)) return [0.0, 0.0];
  const [minX, minY, , maxX, maxY] = bounds;
  if (maxX <= minX || maxY <= minY) return [0.0, 0.0];
  if (typeof printerId !== "string") {
    throw new AttributeError(`'${pyTypeName(printerId)}' object has no attribute 'strip'`);
  }

  const profile = getPrinterProfile(printerId);
  const deltaX = profile.bedWidth / 2.0 - (minX + maxX) / 2.0;
  const deltaY = profile.bedDepth / 2.0 - (minY + maxY) / 2.0;
  // np.allclose(delta_xy, 0.0)
  if (Math.abs(deltaX) <= 1e-8 && Math.abs(deltaY) <= 1e-8) return [0.0, 0.0];

  transformScene(scene, false, deltaX, deltaY);

  log.debug("Centered export scene on printer bed", {
    event: "s09_scene_centered_on_bed",
    printer_id: profile.id,
    bed_width_mm: Math.trunc(profile.bedWidth),
    bed_depth_mm: Math.trunc(profile.bedDepth),
    delta_x_mm: pyRound(deltaX, 6),
    delta_y_mm: pyRound(deltaY, 6),
  });
  return [deltaX, deltaY];
}

type Get = (key: string, fallback?: unknown) => any;

/** `str(value) if value else ""`. */
const textOrEmpty = (value: unknown): string => (pyBool(value) ? pyStr(value) : "");

/** `str(ModelingMode(value))`. */
const modelingModeText = (value: unknown): string =>
  `ModelingMode.${pyStr(value).toUpperCase().replaceAll("-", "_")}`;

/** `os.path.getsize(path)`, or null if there is no such file. Other strings than storage paths do not exist. */
async function fileSize(path: string | null): Promise<number | null> {
  if (path === null) return null;
  try {
    return (await readFile(path))?.size ?? null;
  } catch (error) {
    if (error instanceof OSError) return null;
    throw error;
  }
}

/**
 * Apply coordinate transforms and export the scene to a 3MF file. See {@link S09Context} for the
 * differences in `out_path` and the input paths. The meshes in `ctx.scene` are replaced, not changed.
 */
export async function run<T extends S09Context>(ctx: T, dependencies: S09Dependencies): Promise<T> {
  const output: S09Context = ctx;
  const get: Get = (key, fallback = null) => (ctx[key] === undefined ? fallback : ctx[key]);
  const require = (key: string): any => {
    if (ctx[key] === undefined) throw new KeyError(key);
    return ctx[key];
  };

  const scene: Scene = require("scene");
  const plan = resolveExportPlan(ctx);
  const validSlotNames = pyIterate(require("valid_slot_names"));
  const slotNames = pyIterate(get("slot_names", validSlotNames));
  const previewColors = require("preview_colors");
  if (pyBool(get("add_loop"))) {
    await dependencies.validateKeychainExport(scene, { separateBacking: plan.splitBacking });
  }
  const colorMode = require("color_mode");
  const imagePath = require("image_path");
  const modelingMode = require("modeling_mode");
  const targetW = require("target_w");
  const pixelScale = require("pixel_scale");

  const benchEnabled = pyBool(get("_bench_enabled", true));
  const hifiTimings = get("_hifi_timings", {});

  // Face-down single-sided exports need an X mirror correction. Face-up
  // modes already print with the visible surface on top, so mirroring them
  // would make slicers display the model backwards.
  const xMirrored = plan.mirrorSingleSided;
  const mirrorSpanMm = targetW * pixelScale;
  const transformMetadata = get("export_transform_metadata");
  if (transformMetadata !== null && typeof transformMetadata === "object" && !Array.isArray(transformMetadata)) {
    transformMetadata.x_mirrored = xMirrored;
    transformMetadata.mirror_span_mm = mirrorSpanMm;
  }
  if (xMirrored) transformScene(scene, true, mirrorSpanMm, 0);

  let bedOffset: readonly [number, number] = [0.0, 0.0];
  if (pyBool(get("center_on_bed", true))) bedOffset = centerSceneOnPrinterBed(scene, get("printer_id", "bambu-h2d"));
  if (pyBool(get("cloisonne_parts_built")) && get("cloisonne_fill_mode", "printed") === "printed") {
    // The inverse of the mirror and the translation, as a row-major 4x4 matrix.
    const x = (xMirrored ? mirrorSpanMm : 0) + bedOffset[0];
    output.cloisonne_bed_to_artwork = [
      xMirrored ? -1 : 1, 0, 0, xMirrored ? x : -x,
      0, 1, 0, -bedOffset[1],
      0, 0, 1, 0,
      0, 0, 0, 1,
    ];
  }

  get("progress")?.(0.50, "导出 3MF 中... | Exporting 3MF...");

  log.debug("export_3mf start");
  const exportStart = performance.now();

  const piecePath = get("export_only_3mf_path");
  // The name that Python's out_path has, without its directory.
  const outputName: string = pyBool(piecePath)
    ? piecePath
    : dependencies.generateModelFilename(basenameWithoutExtension(imagePath), modelingMode, colorMode);

  // Check if scene has any geometry before exporting
  if (scene.geometry.size === 0) {
    log.error("No meshes generated, cannot export 3MF", {
      event: "s09_export_3mf_empty_scene",
      error_type: "EmptySceneError",
      error_message: "No valid meshes generated",
      geometry_count: 0,
      color_mode: pyStr(colorMode),
      modeling_mode: modelingModeText(modelingMode),
      out_path: outputName,
    });
    output.error = "[ERROR] Mesh generation failed: No valid meshes generated";
    return ctx;
  }

  // Geometry-driven values; shared product defaults belong to the writer.
  const printSettings = plan.layerSettings();

  let exportedPath: string;
  try {
    log.debug("Exporting with BambuStudio metadata...");
    const faceOrientation = pyStr(get("bambu_face_orientation", "down"));
    log.debug(
      `Base-layer modifier: enabled=${pyStr(pyBool(get("enable_base_layer_height_modifier", true)))} ` +
      `base_height_mm=${floatRepr(pyFloatValue(get("bambu_base_height_mm", 0.0)))} ` +
      `color_height_mm=${floatRepr(pyFloatValue(get("bambu_color_height_mm", 0.0)))} ` +
      `face_orientation=${faceOrientation}`,
    );

    // Prefer the colour-matched preview, so that 3MF covers show the print and not the raw artwork.
    const coverSource = resolveExportCoverSource(ctx, { piecePath });
    const coverPath = typeof coverSource === "string" ? coverSource : "";
    const coverSize = coverPath ? await fileSize(coverPath) : null;
    log.debug("Cover thumbnail source resolved", {
      event: "s09_cover_source_resolved",
      structure_mode: pyStr(get("structure_mode", "")),
      face_orientation: faceOrientation,
      color_mode: pyStr(colorMode),
      cover_source_kind: coverSource === null ? "none" : typeof coverSource === "string" ? "path" : "preview_image",
      cover_source_path_param: textOrEmpty(get("cover_source_path")),
      image_path: textOrEmpty(get("image_path")),
      resolved_cover_path: coverPath,
      resolved_cover_exists: coverSize !== null,
      resolved_cover_size_bytes: coverSize ?? 0,
      out_path: outputName,
    });

    const orNull = (key: string): any => (pyBool(get(key)) ? get(key) : null);
    const materialSource = get("material_source");
    const options: ExportSceneOptions = {
      scene,
      outputPath: outputName,
      slotNames: validSlotNames,
      previewColors,
      projectSlotNames: slotNames,
      materialTypes: get("material_types"),
      backingOutput: plan.splitBacking ? "separate_project" : "same_project",
      externalSpoolMaterial: get("external_spool_material"),
      nativeFilamentProfiles: get("native_filament_profiles"),
      selectedMaterials: planarMaterials(ctx, plan, piecePath),
      settings: printSettings,
      colorMode,
      printerId: get("printer_id", "bambu-h2d"),
      slicer: get("slicer", "BambuStudio"),
      nozzleSize: get("nozzle_size", "0.4"),
      enableBaseLayerHeightModifier: plan.backing.layerModifier,
      enableWipeTowerAutoPlacement: pyBool(get("enable_wipe_tower_auto_placement", true)),
      enableRelief: plan.relief,
      baseHeightMm: plan.baseHeightMm,
      colorHeightMm: plan.colorHeightMm,
      faceOrientation: plan.structure.face,
      backingPlanesMm: plan.backingPlanesMm,
      backingInfillDensityPercent: plan.backing.requestedDensity,
      coverSource,
      coatingHeightMm: plan.coatingHeightMm,
      deviceProfileId: orNull("device_profile_id"),
      custom3mfTemplateId: orNull("custom_3mf_template_id"),
      buildPlateId: orNull("build_plate_id"),
      preserveTemplateFilamentSlots:
        (pyBool(materialSource) ? pyStr(materialSource) : "lut") === "material_archive" ? false : null,
    };
    if (dependencies.uuid4) options.uuid4 = dependencies.uuid4;
    if (dependencies.metadataDate) options.metadataDate = dependencies.metadataDate;
    exportedPath = await exportSceneWithSlicerMetadata(options);
    if (benchEnabled) {
      const elapsed = (performance.now() - exportStart) / 1000;
      hifiTimings["export_3mf_s"] = elapsed;
      output._hifi_timings = hifiTimings;
      log.debug(`export_3mf done: ${elapsed.toFixed(3)}s`);
    }
    log.debug(`3MF exported with embedded settings: ${outputName}`);
  } catch (error) {
    if (error instanceof CoreError || error instanceof MemoryError) throw error;
    if (isAllocationError(error)) throw new MemoryError("Allocation failed during export.", { cause: error });
    if (!(
      error instanceof ValueError || error instanceof PyTypeError ||
      error instanceof RuntimeError || error instanceof OSError
    )) throw error;
    log.error("3MF export failed", {
      event: "s09_export_3mf_failed",
      error_type: error.name,
      error_message: error.message,
      geometry_count: scene.geometry.size,
      color_mode: pyStr(colorMode),
      modeling_mode: modelingModeText(modelingMode),
      printer_id: pyStr(get("printer_id", "bambu-h2d")),
      slicer: pyStr(get("slicer", "BambuStudio")),
      out_path: outputName,
      error,
    });
    output.error = `[ERROR] 3MF export failed: ${error.message}`;
    return ctx;
  }

  output.out_path = exportedPath;
  // As `Path(out_path).with_suffix(".zip")` in export_separate_backing_projects.
  output.out_filename = plan.splitBacking
    ? outputName.replace(/(?<=[^/])\.[^./]+$/, "") + ".zip"
    : outputName;
  return ctx;
}
