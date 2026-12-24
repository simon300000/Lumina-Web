// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/errors.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

import { OSError, RuntimeError, ValueError, isMemoryError, registerError } from "../engine/errors";

// Core modules should raise these errors instead of API-specific errors.

const ENOMEM = 12;

/** Whether an allocation failed: `MemoryError` and the browser's own errors, `ENOMEM`, or OpenCV's `StsNoMem`. */
export function isAllocationError(error: unknown): boolean {
  if (isMemoryError(error)) return true;
  if (error instanceof OSError) return error.errno === ENOMEM;
  // `Cv2Error` of wasm/opencv.ts. This module must stay small, so it does not import that class.
  return error instanceof Error && error.name === "error" && /\(-4:/.test(error.message);
}

/** Base error for core-layer failures. */
export class CoreError extends Error {
  readonly detail: string;
  error_type: string;

  constructor(detail: string, errorType = "core_error") {
    super(detail);
    this.detail = detail;
    this.error_type = errorType;
  }
}

/** What is known about a failed write of an export file. */
export class ExportStorageError extends CoreError {
  readonly output_path: string;
  readonly stage: string;
  readonly volume: string;
  readonly available_bytes: number | null;
  readonly errno: number | null;
  readonly winerror: number | null;

  constructor(
    code: string, outputPath: string, stage: string, volume: string,
    availableBytes: number | null, errno: number | null, winerror: number | null = null,
  ) {
    super(`Could not save the 3MF on ${volume} (${stage}).`, code);
    this.output_path = outputPath;
    this.stage = stage;
    this.volume = volume;
    this.available_bytes = availableBytes;
    this.errno = errno;
    this.winerror = winerror;
  }
}

/** Raised when caller input/parameters are invalid for core logic. */
export class CoreValidationError extends CoreError {
  constructor(detail: string) {
    super(detail, "core_validation_error");
  }
}

/** Raised when an image exceeds safe pixel dimensions for decoding. */
export class SourceImageTooLargeError extends CoreValidationError {
  constructor(
    detail = "The image dimensions are too large to process safely. " +
      "Reduce the image resolution and upload it again.",
  ) {
    super(detail);
    this.error_type = "source_image_too_large";
  }
}

export class CloisonneChamberError extends CoreValidationError {
  constructor(detail: string) {
    super(detail);
    this.error_type = "cloisonne_no_printable_chamber";
  }
}

export class CloisonneSolidError extends CoreValidationError {
  constructor(detail: string) {
    super(detail);
    this.error_type = "cloisonne_invalid_solid";
  }
}

export class CloisonneBudgetError extends CoreValidationError {
  constructor(detail: string) {
    super(detail);
    this.error_type = "cloisonne_geometry_budget_exceeded";
  }
}

export class InvalidWireMapError extends CoreValidationError {
  constructor(
    detail = "请选择有效的 PNG、JPEG、WebP、BMP 或独立矢量 SVG 掐丝图。 / " +
      "Choose a valid PNG, JPEG, WebP, BMP or self-contained vector SVG wire map.",
  ) {
    super(detail);
    this.error_type = "cloisonne_invalid_wire_map";
  }
}

export class WireMapRequiredError extends CoreValidationError {
  constructor(detail = "请先上传自定义掐丝图，再生成模型。 / Upload a custom wire map before generating.") {
    super(detail);
    this.error_type = "cloisonne_wire_map_required";
  }
}

export class CloisonneHoleCompensationError extends CoreValidationError {
  constructor(
    detail = "掐丝生成请关闭 SVG 小洞补偿，或关闭掐丝以使用补偿。 / " +
      "Disable SVG hole compensation to generate cloisonné, or disable cloisonné to compensate holes.",
  ) {
    super(detail);
    this.error_type = "cloisonne_svg_hole_compensation_conflict";
  }
}

/** A saved template could be read but its document is damaged. */
export class InvalidSavedTemplateError extends CoreValidationError {}

export class MaterialSyncBusyError extends CoreError {
  constructor(detail = "耗材库正在入库，请稍候重试。 / The material library is busy; please retry shortly.") {
    super(detail, "material_sync_busy");
  }
}

export class MaterialRegistryNetworkError extends CoreError {
  constructor(
    detail = "耗材下载连接失败，请检查网络后重试。 / Material download failed; check your network and retry.",
  ) {
    super(detail, "material_registry_network");
  }
}

/** The system proxy could not be initialized for a registry request. A browser manages its proxy itself. */
export class MaterialRegistryProxyError extends MaterialRegistryNetworkError {
  constructor(detail: string) {
    super(detail);
    this.error_type = "material_registry_proxy";
  }
}

export class MaterialRegistryTimeoutError extends MaterialRegistryNetworkError {
  constructor(
    detail = "耗材下载连接超时，请检查网络后重试。 / Material download timed out; check your network and retry.",
  ) {
    super(detail);
    this.error_type = "material_registry_timeout";
  }
}

export class MaterialRegistryPackageError extends CoreValidationError {
  constructor(
    detail = "耗材包完整性校验失败，请重新下载。 / Material package validation failed; download it again.",
  ) {
    super(detail);
    this.error_type = "material_registry_package_invalid";
  }
}

/** The selected nozzle cannot divide the requested film into printable layers. */
export class CoatingLayerHeightError extends CoreValidationError {}

export class LoopMaterialError extends CoreValidationError {
  static unresolved(materialId: number, reason: string): LoopMaterialError {
    const error = new LoopMaterialError(
      `Loop material identity or preview color is unavailable for slot ${materialId}. ` +
        "Check the material palette and run preview again.",
    );
    error.error_type = reason;
    return error;
  }
}

/** The final ring cannot be printed as an attached part with an open bore. */
export class KeychainPlacementError extends CoreValidationError {
  static detached(): KeychainPlacementError {
    return new KeychainPlacementError(
      "挂件环与主体没有实体接合。请调整挂件环的位置、角度或偏移。 / " +
        "The keychain loop has no solid joint to the model. Adjust its position, angle or offsets.",
    );
  }

  static blocked(): KeychainPlacementError {
    return new KeychainPlacementError(
      "挂孔已被主体完全堵住。请调整挂件环的位置、角度或偏移。 / " +
        "The model completely blocks the keychain hole. Adjust the loop position, angle or offsets.",
    );
  }
}

/** A selected conversion material is missing or has unusable calibration data. */
export class MaterialArchiveUnavailableError extends CoreValidationError {
  constructor(detail: string) {
    super(detail);
    this.error_type = "material_archive_unavailable";
  }
}

/** The imported template cannot hold every material used by the model. */
export class TemplateSlotCapacityError extends CoreValidationError {
  readonly required_slots: number;
  readonly available_slots: number;
  /** More fields of the HTTP detail, such as `source_slicer`. */
  readonly source: Record<string, string>;

  constructor(requiredSlots: number, availableSlots: number, source: Readonly<Record<string, string>> | null = null) {
    super(
      `This model needs ${requiredSlots} material slots, but the selected ` +
        `3MF template has ${availableSlots}. Choose a template with at least ` +
        `${requiredSlots} slots or use fewer materials.`,
    );
    this.required_slots = requiredSlots;
    this.available_slots = availableSlots;
    this.source = { ...source };
    this.error_type = "template_slot_capacity";
  }
}

/** An imported template has unresolved material-to-nozzle assignments. */
export class TemplateMaterialMappingError extends CoreValidationError {
  readonly field: string;
  readonly material_count: number;
  readonly value_count: number;
  readonly mapping_mode: string;
  /** More fields of the HTTP detail. */
  readonly projection: Record<string, unknown>;

  constructor(
    field: string, materialCount: number, valueCount: number, mappingMode: string,
    projection: Readonly<Record<string, unknown>> | null = null,
  ) {
    super(
      `The selected 3MF template has incomplete nozzle assignments ` +
        `(${valueCount} entries for ${materialCount} materials) in ${mappingMode} mode. Open it in ` +
        "Bambu Studio, assign every material to a nozzle, then save and import " +
        "the project again. Alternatively, select automatic material grouping " +
        "in Bambu Studio before saving and importing the template.",
    );
    this.field = field;
    this.material_count = materialCount;
    this.value_count = valueCount;
    this.mapping_mode = mappingMode;
    this.projection = { ...projection };
    this.error_type = "template_material_mapping";
  }
}

const TEMPLATE_LAYOUT_FIELDS = [
  "field", "domain", "source_slots", "target_slots", "actual_length",
  "source_slicer", "source_version", "material_position", "reason",
];

function templateLayoutMessage(layout: Record<string, unknown>): string {
  const field = "field" in layout ? layout.field : "settings";
  const source = [layout.source_slicer, layout.source_version].filter(Boolean).join(" ");
  if (layout.domain === "hardware") {
    return `模板 ${source} 的 ${field} 与所选设备不匹配。请选择对应的切片软件、打印机或喷嘴。 / ` +
      `Template ${source} has incompatible ${field}. Select its slicer, printer and nozzle.`;
  }
  if (layout.material_position) {
    const position = layout.material_position;
    return `模板 ${source} 的 ${field} 在第 ${position} 种耗材处有无效值，请检查该槽位的喷头编号。 / ` +
      `Template ${source} has an invalid nozzle index for material ${position} in ${field}.`;
  }
  return `自定义 3MF 模板的 ${field} 无法对应到本次导出的耗材槽位。` +
    "请在原切片软件中检查耗材与喷头配置，重新保存并导入模板。 / " +
    `The custom 3MF template field ${field} cannot be mapped to the exported material slots. ` +
    "Check the material and nozzle settings in the original slicer, then save and import the template again.";
}

/** A source project's native settings cannot be projected without data loss. */
export class TemplateLayoutError extends CoreValidationError {
  readonly layout: Record<string, unknown>;

  constructor(layout: Readonly<Record<string, unknown>>) {
    const projected: Record<string, unknown> = {};
    for (const key of TEMPLATE_LAYOUT_FIELDS) if (key in layout) projected[key] = layout[key];
    super(templateLayoutMessage(projected));
    this.layout = projected;
    this.error_type = projected.domain === "hardware" ? "template_hardware_mismatch" : "template_layout_error";
  }
}

/** Native hardware mismatches, also caught as `ValueError`. */
export class TemplateHardwareMismatchError extends TemplateLayoutError {}

/** Report a native preset or plate choice the user must resolve. */
export class NativeMaterialSelectionError extends CoreValidationError {
  readonly material_selection: Record<string, unknown>;

  constructor(materialSelection: Record<string, unknown>) {
    const issues = materialSelection.issues as { message: unknown }[] | null | undefined;
    super(issues?.length ? String(issues[0].message) : "Resolve native material selections.");
    this.material_selection = { ...materialSelection };
    this.error_type = "native_material_selection_required";
  }
}

/** The requested material cannot be assigned to the X2D external spool. */
export class ExternalSpoolSelectionError extends CoreValidationError {}

/** Report a model-and-tower layout that cannot be safely exported. */
export class WipeTowerLayoutError extends CoreValidationError {
  constructor(detail: string) {
    super(detail);
    this.error_type = "wipe_tower_layout_unavailable";
  }
}

export class PuzzleLayoutError extends WipeTowerLayoutError {
  readonly reason: string;
  readonly measurements: Record<string, unknown>;

  constructor(detail: string, reason = "", measurements: Readonly<Record<string, unknown>> = {}) {
    super(detail);
    this.reason = reason;
    this.measurements = { ...measurements };
  }
}

/** Raised when optional dependencies or external resources are unavailable. */
export class CoreDependencyError extends CoreError {
  constructor(detail: string) {
    super(detail, "core_dependency_error");
  }
}

/** Raised for unexpected processing failures in core logic. */
export class CoreProcessingError extends CoreError {
  constructor(detail: string) {
    super(detail, "core_processing_error");
  }
}

/** The temporary volume could not accommodate a preview cache artifact. */
export class PreviewCacheStorageError extends CoreError {
  readonly code: string;
  readonly field: string;
  readonly requested_bytes: number | null;
  readonly free_bytes: number | null;

  constructor(
    field: string,
    requestedBytes: number | null,
    freeBytes: number | null,
    message =
      "预览缓存所在磁盘空间不足。请在该磁盘释放空间后重试。 / " +
      "There is not enough disk space for the preview cache. " +
      "Free up space on the drive that stores temporary files and try again.",
    code = "preview_cache_insufficient_storage",
  ) {
    super(message, code);
    this.code = code;
    this.field = field;
    this.requested_bytes = requestedBytes;
    this.free_bytes = freeBytes;
  }
}

/** The writer reported an incomplete array without confirming the reason. */
export class PreviewCacheShortWriteError extends PreviewCacheStorageError {
  constructor(field: string, requestedBytes: number | null, freeBytes: number | null) {
    super(
      field,
      requestedBytes,
      freeBytes,
      "预览缓存未能写完。请检查临时目录所在磁盘的可用空间、配额及目录的写入权限，然后重试。 / " +
        "The preview cache could not be written in full. Check free space, disk quota, " +
        "and write access to the temporary directory, then try again.",
      "preview_cache_short_write",
    );
  }
}

/** Report deterministic invalid input from the native SVG boundary. */
export class NativeSvgInvalidError extends CoreValidationError {
  readonly reason_code: string;

  constructor(detail: string, reasonCode: string) {
    super(detail);
    this.reason_code = reasonCode;
  }
}

/** Report a native SVG ABI or processing failure without legacy retry. */
export class NativeSvgInternalError extends CoreProcessingError {
  readonly reason_code: string;

  constructor(detail: string, reasonCode: string) {
    super(detail);
    this.reason_code = reasonCode;
  }
}

/** Raised when explicitly required preview analysis cannot be consumed. */
export class CachedPreviewAnalysisError extends CoreError {
  constructor(detail: string) {
    super(detail, "cached_preview_analysis_error");
  }
}

for (const [name, errorClass] of Object.entries({
  CoreError, ExportStorageError, CoreValidationError, CloisonneSolidError, CloisonneBudgetError, InvalidWireMapError,
  WireMapRequiredError, CloisonneHoleCompensationError, MaterialRegistryProxyError, MaterialRegistryTimeoutError,
  CoatingLayerHeightError, KeychainPlacementError, MaterialArchiveUnavailableError, TemplateSlotCapacityError,
  TemplateMaterialMappingError, TemplateLayoutError, NativeMaterialSelectionError,
  ExternalSpoolSelectionError, WipeTowerLayoutError, PuzzleLayoutError, CoreDependencyError, CoreProcessingError,
  PreviewCacheStorageError, PreviewCacheShortWriteError, NativeSvgInvalidError,
  NativeSvgInternalError, CachedPreviewAnalysisError,
})) registerError(name, errorClass);

// These have a second Python base class. MaterialRegistryProxyError and MaterialRegistryTimeoutError inherit it.
for (const [name, errorClass] of Object.entries({
  SourceImageTooLargeError, CloisonneChamberError, InvalidSavedTemplateError, MaterialRegistryPackageError,
  LoopMaterialError, TemplateHardwareMismatchError,
})) registerError(name, errorClass, ValueError);
registerError("MaterialSyncBusyError", MaterialSyncBusyError, RuntimeError);
registerError("MaterialRegistryNetworkError", MaterialRegistryNetworkError, RuntimeError);
