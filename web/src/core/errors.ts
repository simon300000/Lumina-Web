// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/errors.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

import { RuntimeError, ValueError, registerError } from "../engine/errors";

// Core modules should raise these errors instead of API-specific errors.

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

/** Raised when caller input/parameters are invalid for core logic. */
export class CoreValidationError extends CoreError {
  constructor(detail: string) {
    super(detail, "core_validation_error");
  }
}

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

  constructor(requiredSlots: number, availableSlots: number) {
    super(
      `This model needs ${requiredSlots} material slots, but the selected ` +
        `3MF template has ${availableSlots}. Choose a template with at least ` +
        `${requiredSlots} slots or use fewer materials.`,
    );
    this.required_slots = requiredSlots;
    this.available_slots = availableSlots;
    this.error_type = "template_slot_capacity";
  }
}

/** An imported template has unresolved material-to-nozzle assignments. */
export class TemplateMaterialMappingError extends CoreValidationError {
  readonly field: string;
  readonly material_count: number;
  readonly value_count: number;
  readonly mapping_mode: string;

  constructor(field: string, materialCount: number, valueCount: number, mappingMode: string) {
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
    this.error_type = "template_material_mapping";
  }
}

const TEMPLATE_LAYOUT_FIELDS = [
  "field", "domain", "source_slots", "target_slots", "actual_length",
  "source_slicer", "source_version", "reason",
];

/** A source project's native settings cannot be projected without data loss. */
export class TemplateLayoutError extends CoreValidationError {
  readonly layout: Record<string, unknown>;

  constructor(layout: Record<string, unknown>) {
    const projected: Record<string, unknown> = {};
    for (const key of TEMPLATE_LAYOUT_FIELDS) if (key in layout) projected[key] = layout[key];
    const field = "field" in projected ? projected.field : "settings";
    super(
      `自定义 3MF 模板的 ${field} 无法对应到本次导出的耗材槽位。` +
        "请在原切片软件中检查耗材与喷头配置，重新保存并导入模板。 / " +
        `The custom 3MF template field ${field} cannot be mapped to the exported material slots. ` +
        "Check the material and nozzle settings in the original slicer, then save and import the template again.",
    );
    this.layout = projected;
    this.error_type = "template_layout_error";
  }
}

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
  CoreError, CoreValidationError, MaterialRegistryTimeoutError, CoatingLayerHeightError,
  KeychainPlacementError, MaterialArchiveUnavailableError, TemplateSlotCapacityError,
  TemplateMaterialMappingError, TemplateLayoutError, NativeMaterialSelectionError,
  ExternalSpoolSelectionError, WipeTowerLayoutError, CoreDependencyError, CoreProcessingError,
  PreviewCacheStorageError, PreviewCacheShortWriteError, NativeSvgInvalidError,
  NativeSvgInternalError, CachedPreviewAnalysisError,
})) registerError(name, errorClass);

// These have a second Python base class. MaterialRegistryTimeoutError inherits it.
registerError("MaterialSyncBusyError", MaterialSyncBusyError, RuntimeError);
registerError("MaterialRegistryNetworkError", MaterialRegistryNetworkError, RuntimeError);
registerError("MaterialRegistryPackageError", MaterialRegistryPackageError, ValueError);
