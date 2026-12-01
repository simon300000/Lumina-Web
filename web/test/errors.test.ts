// SPDX-License-Identifier: AGPL-3.0-only
// Tolerance: exact. Messages, error types and fields follow core/errors.py.
import { describe, expect, it } from "vitest";
import * as errors from "../src/core/errors.ts";

describe("core errors", () => {
  it("base classes", () => {
    const base = new errors.CoreError("boom");
    expect([base.detail, base.errorType, String(base), base.message]).toEqual(["boom", "core_error", "boom", "boom"]);
    expect(new errors.CoreValidationError("x").errorType).toBe("core_validation_error");
    expect(new errors.CoreDependencyError("x").errorType).toBe("core_dependency_error");
    expect(new errors.CoreProcessingError("x").errorType).toBe("core_processing_error");
    expect(new errors.CachedPreviewAnalysisError("x").errorType).toBe("cached_preview_analysis_error");
    expect(new errors.WipeTowerLayoutError("x").errorType).toBe("wipe_tower_layout_unavailable");
    expect(new errors.MaterialArchiveUnavailableError("x").errorType).toBe("material_archive_unavailable");
    expect(new errors.CoatingLayerHeightError("x").errorType).toBe("core_validation_error");
    expect(new errors.ExternalSpoolSelectionError("x") instanceof errors.CoreValidationError).toBe(true);
  });

  it("material registry errors keep their RuntimeError/ValueError bases", () => {
    const busy = new errors.MaterialSyncBusyError();
    expect([busy.errorType, busy.isRuntimeError, busy.isValueError]).toEqual(["material_sync_busy", true, false]);
    expect(busy.detail).toBe("耗材库正在入库，请稍候重试。 / The material library is busy; please retry shortly.");
    const network = new errors.MaterialRegistryNetworkError();
    expect([network.errorType, network.isRuntimeError]).toEqual(["material_registry_network", true]);
    expect(network.detail).toBe("耗材下载连接失败，请检查网络后重试。 / Material download failed; check your network and retry.");
    const timeout = new errors.MaterialRegistryTimeoutError();
    expect([timeout.errorType, timeout.isRuntimeError, timeout instanceof errors.MaterialRegistryNetworkError]).toEqual(
      ["material_registry_timeout", true, true]);
    expect(timeout.detail).toBe("耗材下载连接超时，请检查网络后重试。 / Material download timed out; check your network and retry.");
    const pkg = new errors.MaterialRegistryPackageError();
    expect([pkg.errorType, pkg.isValueError, pkg.isRuntimeError, pkg instanceof errors.CoreValidationError]).toEqual(
      ["material_registry_package_invalid", true, false, true]);
    expect(pkg.detail).toBe("耗材包完整性校验失败，请重新下载。 / Material package validation failed; download it again.");
    expect(new errors.MaterialSyncBusyError("custom").detail).toBe("custom");
  });

  it("keychain placement", () => {
    expect(errors.KeychainPlacementError.detached().detail).toBe(
      "挂件环与主体没有实体接合。请调整挂件环的位置、角度或偏移。 / " +
        "The keychain loop has no solid joint to the model. Adjust its position, angle or offsets.");
    expect(errors.KeychainPlacementError.blocked().detail).toBe(
      "挂孔已被主体完全堵住。请调整挂件环的位置、角度或偏移。 / " +
        "The model completely blocks the keychain hole. Adjust the loop position, angle or offsets.");
    expect(errors.KeychainPlacementError.blocked() instanceof errors.KeychainPlacementError).toBe(true);
  });

  it("template errors", () => {
    const capacity = new errors.TemplateSlotCapacityError(5, 4);
    expect([capacity.requiredSlots, capacity.availableSlots, capacity.errorType]).toEqual([5, 4, "template_slot_capacity"]);
    expect(capacity.detail).toBe(
      "This model needs 5 material slots, but the selected 3MF template has 4. Choose a template with at least " +
        "5 slots or use fewer materials.");
    const mapping = new errors.TemplateMaterialMappingError("filament_nozzle_map", 3, 2, "Manual");
    expect([mapping.field, mapping.materialCount, mapping.valueCount, mapping.mappingMode, mapping.errorType]).toEqual(
      ["filament_nozzle_map", 3, 2, "Manual", "template_material_mapping"]);
    expect(mapping.detail).toBe(
      "The selected 3MF template has incomplete nozzle assignments (2 entries for 3 materials) in Manual mode. " +
        "Open it in Bambu Studio, assign every material to a nozzle, then save and import the project again. " +
        "Alternatively, select automatic material grouping in Bambu Studio before saving and importing the template.");
    const layout = new errors.TemplateLayoutError({ field: "f", domain: "d", ignored: 1, reason: "r", source_slots: 2 });
    expect(layout.layout).toEqual({ field: "f", domain: "d", source_slots: 2, reason: "r" });
    expect(Object.keys(layout.layout)).toEqual(["field", "domain", "source_slots", "reason"]);
    expect(layout.errorType).toBe("template_layout_error");
    expect(layout.detail).toBe(
      "自定义 3MF 模板的 f 无法对应到本次导出的耗材槽位。请在原切片软件中检查耗材与喷头配置，重新保存并导入模板。 / " +
        "The custom 3MF template field f cannot be mapped to the exported material slots. " +
        "Check the material and nozzle settings in the original slicer, then save and import the template again.");
    expect(new errors.TemplateLayoutError({}).detail).toContain("的 settings 无法对应");
  });

  it("native material selection", () => {
    const selection = { issues: [{ message: "pick one" }, { message: "other" }], extra: 1 };
    const error = new errors.NativeMaterialSelectionError(selection);
    expect([error.detail, error.errorType]).toEqual(["pick one", "native_material_selection_required"]);
    expect(error.materialSelection).toEqual(selection);
    expect(error.materialSelection).not.toBe(selection);
    for (const issues of [[], null, undefined, 0, ""]) {
      expect(new errors.NativeMaterialSelectionError({ issues }).detail).toBe("Resolve native material selections.");
    }
  });

  it("preview cache errors", () => {
    const storage = new errors.PreviewCacheStorageError("field", 10, null);
    expect([storage.field, storage.requestedBytes, storage.freeBytes, storage.code, storage.errorType]).toEqual(
      ["field", 10, null, "preview_cache_insufficient_storage", "preview_cache_insufficient_storage"]);
    expect(storage.detail).toBe(
      "预览缓存所在磁盘空间不足。请在该磁盘释放空间后重试。 / There is not enough disk space for the preview cache. " +
        "Free up space on the drive that stores temporary files and try again.");
    const short = new errors.PreviewCacheShortWriteError("f", null, 3);
    expect([short.code, short.errorType, short instanceof errors.PreviewCacheStorageError]).toEqual(
      ["preview_cache_short_write", "preview_cache_short_write", true]);
    expect(short.detail).toBe(
      "预览缓存未能写完。请检查临时目录所在磁盘的可用空间、配额及目录的写入权限，然后重试。 / " +
        "The preview cache could not be written in full. Check free space, disk quota, " +
        "and write access to the temporary directory, then try again.");
  });

  it("native SVG errors", () => {
    const invalid = new errors.NativeSvgInvalidError("bad", { reasonCode: "r1" });
    expect([invalid.detail, invalid.reasonCode, invalid.errorType]).toEqual(["bad", "r1", "core_validation_error"]);
    const internal = new errors.NativeSvgInternalError("oops", { reasonCode: "r2" });
    expect([internal.reasonCode, internal.errorType, internal instanceof errors.CoreProcessingError]).toEqual(
      ["r2", "core_processing_error", true]);
  });
});
