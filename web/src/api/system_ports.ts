// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a port of Lumina-Layers (Lumina Studio)
// https://github.com/lumina-layer-studio/Lumina-Layers

// Narrow interfaces for the modules that `api/routers/system.ts` needs from other parts of the port. Each is
// implemented by another branch (see the comments). Until the implementation is connected with
// `setSystemPorts`, using it throws `NotImplementedError`; nothing here is a stand-in for real behavior.
import { NotImplementedError } from "../engine/errors";
import type { FileRegistry } from "./file_registry";

/** `config.PrinterProfile` (threemf: `config/printers.ts` `PrinterProfile`). */
export interface PrinterProfileView {
  readonly id: string;
  readonly displayName: string;
  readonly brand: string;
  readonly bedWidth: number;
  readonly bedDepth: number;
  readonly bedHeight: number;
  readonly thumbnail: string;
  readonly supportedNozzleSizes: readonly string[];
}

/** `core.machine_registry.BuildPlateProfile`. */
export interface BuildPlateView {
  readonly id: string;
  readonly displayName: string;
  readonly displayNameZh: string;
  readonly image: string;
}

/** `core.machine_registry.DeviceProfile`. */
export interface DeviceProfileView {
  readonly deviceProfileId: string;
  readonly machineProfileId: string;
  readonly slicerId: string;
  readonly displayName: string;
  readonly brand: string;
  readonly bedWidth: number;
  readonly bedDepth: number;
  readonly bedHeight: number;
  readonly thumbnail: string;
  readonly nozzleSize: string;
  readonly sourceProfileName: string;
  readonly revision: string;
  readonly supported: boolean;
  readonly buildPlates: readonly BuildPlateView[];
  readonly defaultBuildPlateId: string;
}

/** `core.machine_registry.MachineRegistry` (threemf: `core/machine_registry.ts` `MachineRegistry`). */
export interface MachineRegistryView {
  readonly devicesById: ReadonlyMap<string, DeviceProfileView>;
  /** Throws `KeyError` for an unknown ID. */
  getDeviceProfile(deviceProfileId: string): DeviceProfileView;
}

/** `core.custom_3mf_templates` (threemf: `core/custom_3mf_templates.ts`). */
export interface TemplatePort {
  listTemplates(): Promise<Record<string, unknown>[]>;
  importTemplate(
    payload: Uint8Array, name: string, options: { slicerHint?: string },
  ): Promise<Record<string, unknown> & { id: string }>;
  deleteTemplate(templateId: string): Promise<void>;
}

export interface PreviewResourceResult {
  resource_id: string;
  preview_id: string;
  preview_url: string;
  full_width: number;
  full_height: number;
  preview_width: number;
  preview_height: number;
  source_type: string | null;
}

export interface SystemPorts {
  /** `config.list_printer_profiles()` (threemf `config/printers.ts` `listPrinterProfiles`). */
  listPrinterProfiles(): readonly PrinterProfileView[];
  /** `config.SUPPORTED_SLICERS` (threemf `config/printers.ts`). */
  readonly supportedSlicers: readonly { readonly id: string; readonly display_name: string }[];
  /** `config.DEFAULT_SLICER_ID`. */
  readonly defaultSlicerId: string;
  /**
   * `core.machine_registry.resolve_machine_registry_root()` + `registry.json` + `load_machine_registry()`:
   * null when there is no `registry.json`; rejects with what `load_machine_registry` throws when it cannot be
   * loaded (threemf `loadMachineRegistry(resolveMachineRegistryRoot())`, the source from
   * `api/machine_registry_source.ts`). Asynchronous, because the site data and FatCat are loaded on first use.
   */
  loadMachineRegistry(): Promise<MachineRegistryView | null>;
  /**
   * `(registry_root / path).is_file()` for a path inside the registry root. The files are the static assets
   * that the service worker serves at `/api/system/machine-registry/assets/<path>` (`web/static-data.ts`).
   */
  machineRegistryAssetExists(relativePath: string): Promise<boolean>;
  /** `core.machine_registry.resolve_installed_bed_model` (threemf; always null in a browser). */
  resolveInstalledBedModel(profile: DeviceProfileView): string | null;
  templates: TemplatePort;
  /** `core.heightmap_loader.HeightmapLoader.load_and_validate(path)` (numerics). */
  heightmapLoadAndValidate(path: string): Promise<{ success: boolean; original_size: [number, number] | null }>;
  /**
   * `api.routers.system._prepare_browser_preview(path)`: decode the file and, when it is not a PNG or has an
   * EXIF orientation, encode a PNG. Python overwrites the file in place; here `converted` has the PNG bytes
   * (null when the file is already a browser-readable PNG). Throws `OSError`/`ValueError` for an invalid image.
   * Needs the image decoder of numerics-image.
   */
  prepareBrowserPreview(path: string): Promise<{ width: number; height: number; converted: Uint8Array | null }>;
  /** `api.preview_resources.validate_preview_context` (throws `HTTPException`). */
  validatePreviewContext(context: string): string;
  /** `api.preview_resources.register_preview_resource_upload`. */
  registerPreviewResourceUpload(
    registry: FileRegistry, file: File, options: { context: string },
  ): Promise<PreviewResourceResult>;
  /** `api.preview_resources.register_preview_for_artifact`. */
  registerPreviewForArtifact(
    registry: FileRegistry, options: { context: string; resource_id: string },
  ): Promise<Pick<PreviewResourceResult, "preview_url" | "preview_width"> & {
    preview_id: string; preview_height: number;
  }>;
}

let current: Partial<SystemPorts> | null = null;

/**
 * Connect the implementations that exist (at engine start: `api/ports_wiring.ts`, or in a test with a test
 * double). Replaces what was connected before; null disconnects everything.
 */
export function setSystemPorts(ports: Partial<SystemPorts> | null): void {
  current = ports;
}

const OWNERS = "threemf (config/printers, core/machine_registry, core/custom_3mf_templates), services " +
  "(machineRegistryAssetExists) and the preview_resources owner must provide it";

/** The connected implementations. Using one that is not connected throws `NotImplementedError`. */
export function systemPorts(): SystemPorts {
  const ports = current;
  return new Proxy({} as SystemPorts, {
    get(_target, name) {
      const value: unknown = ports === null ? undefined : Reflect.get(ports, name);
      if (value === undefined) {
        throw new NotImplementedError(
          `api/system_ports: ${String(name)} is not connected with setSystemPorts(); ${OWNERS}`,
        );
      }
      return value;
    },
  });
}
