// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/machine_registry.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

import {
  PRINTER_PROFILES,
  formatNativeNozzleSize,
  normalizePrinterProfileId,
  normalizeSlicerSoftwareId,
} from "../config/printers.ts";
import {
  PyException,
  pyBool,
  pyCasefold,
  pyInt,
  pyKeyError,
  pyRepr,
  pyStr,
  pyStrip,
  pyTypeError,
  pyValueError,
} from "../lib/py_builtins.ts";
import { PyFloat, pyJsonLoads } from "../lib/python_json.ts";
import { nativeProjectSourceCatalog } from "../utils/fatcat_metadata.ts";

/** Build plate identity and artwork for the device picker. */
export interface BuildPlateProfile {
  readonly id: string;
  readonly displayName: string;
  readonly displayNameZh: string;
  readonly image: string;
  readonly sourcePath: string;
  readonly sourceVersion: string;
  readonly revision: string;
}

/** UI device identity and hardware at slicer + machine + nozzle grain. */
export interface DeviceProfile {
  readonly deviceProfileId: string;
  readonly machineProfileId: string;
  readonly slicerId: string;
  readonly slicerDisplayName: string;
  readonly sourceVersion: string;
  readonly displayName: string;
  readonly brand: string;
  readonly vendorKey: string;
  readonly bedWidth: number;
  readonly bedDepth: number;
  readonly bedHeight: number;
  readonly thumbnail: string;
  readonly bedModel: string;
  readonly nozzleSize: string;
  readonly sourceProfileName: string;
  readonly revision: string;
  readonly supported: boolean;
  readonly buildPlates: readonly BuildPlateProfile[];
  readonly defaultBuildPlateId: string;
}

/** In-memory index for generated Lumina machine registry data. */
export class MachineRegistry {
  readonly schemaVersion: number;
  readonly generatedAt: string;
  readonly devicesById: Map<string, DeviceProfile>;
  readonly buildPlatesByDeviceId: Map<string, Map<string, BuildPlateProfile>>;

  constructor(
    schemaVersion: number,
    generatedAt: string,
    devicesById: Map<string, DeviceProfile>,
    buildPlatesByDeviceId: Map<string, Map<string, BuildPlateProfile>>,
  ) {
    this.schemaVersion = schemaVersion;
    this.generatedAt = generatedAt;
    this.devicesById = devicesById;
    this.buildPlatesByDeviceId = buildPlatesByDeviceId;
  }

  /** Raises a Python `KeyError` (`PyException`) for an unknown ID. */
  getDeviceProfile(deviceProfileId: string): DeviceProfile {
    const device = this.devicesById.get(deviceProfileId);
    if (device === undefined) throw pyKeyError(deviceProfileId);
    return device;
  }

  /**
   * Resolve and validate a build plate for one device profile.
   * Without an ID, the machine's upstream default is used.
   */
  resolveBuildPlate(deviceProfileId: string, buildPlateId?: string | null): BuildPlateProfile {
    const device = this.getDeviceProfile(deviceProfileId);
    const selectedId = pyStrip(pyBool(buildPlateId) ? pyStr(buildPlateId) : device.defaultBuildPlateId);
    if (!selectedId) throw pyKeyError(`Device profile has no build plate default: ${deviceProfileId}`);
    const plate = this.buildPlatesByDeviceId.get(deviceProfileId)?.get(selectedId);
    if (plate === undefined) {
      throw pyKeyError(`Unsupported build plate ${pyRepr(selectedId)} for ${deviceProfileId}`);
    }
    return plate;
  }
}

/** Raised when an export device selection conflicts with the registry (a `ValueError`). */
export class MachineRegistrySelectionError extends Error {
  readonly isValueError = true;

  constructor(message: string) {
    super(message);
    this.name = "MachineRegistrySelectionError";
  }
}

/**
 * Where the runtime machine-registry data comes from. A static site has no file
 * system, so the engine fetches `machine_registry/registry.json` and the
 * `slicers/PrusaSlicer/<version>/picker-assets.json` index and injects the text.
 */
export interface MachineRegistrySource {
  /** Text of `machine_registry/registry.json`. */
  readonly registryJson: string;
  /** Texts of asset index files keyed by path relative to the registry root. */
  readonly assetIndexJson?: Readonly<Record<string, string>>;
}

let currentSource: MachineRegistrySource | null = null;
const registryCache = new WeakMap<MachineRegistrySource, MachineRegistry>();

/** Inject the registry data (at startup, after the engine has fetched it). */
export function setMachineRegistrySource(source: MachineRegistrySource | null): void {
  currentSource = source;
}

/** The single runtime machine-registry source, or null when none was injected. */
export function resolveMachineRegistryRoot(): MachineRegistrySource | null {
  return currentSource;
}

/**
 * Resolve a native bed STL from the user's matching slicer installation.
 * A browser cannot see installed slicers, so none is ever detected.
 */
export function resolveInstalledBedModel(
  _profile: DeviceProfile,
  _options: { detectedSlicers?: Iterable<object> | null } = {},
): null {
  return null;
}

export function registryPrinterSlug(value: string): string {
  return pyStrip(value).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

function orString(value: unknown): string {
  return pyBool(value) ? pyStr(value) : "";
}

/**
 * Validate one export device and optional build plate selection.
 * Throws {@link MachineRegistrySelectionError} if any selection component conflicts.
 */
export function validateDeviceProfileSelection(
  registry: MachineRegistry,
  options: {
    deviceProfileId: string;
    printerId: string;
    slicer: string;
    nozzleSize: string;
    buildPlateId?: string | null;
  },
): [DeviceProfile, BuildPlateProfile | null] {
  const { deviceProfileId, printerId, slicer, nozzleSize, buildPlateId = null } = options;
  let profile: DeviceProfile;
  try {
    profile = registry.getDeviceProfile(deviceProfileId);
  } catch (error) {
    if (error instanceof PyException && error.pyType === "KeyError") {
      throw new MachineRegistrySelectionError(`Unknown machine registry device profile: ${deviceProfileId}`);
    }
    throw error;
  }

  if (!profile.supported) {
    throw new MachineRegistrySelectionError(`Machine registry device profile is not supported: ${deviceProfileId}`);
  }

  const normalizedSlicer = normalizeSlicerSoftwareId(orString(slicer));
  const normalizedNozzle = formatNativeNozzleSize(nozzleSize) || pyStrip(orString(nozzleSize));
  if (profile.slicerId !== normalizedSlicer || profile.nozzleSize !== normalizedNozzle) {
    throw new MachineRegistrySelectionError(
      "Machine registry device profile does not match requested slicer/nozzle: " +
        `${deviceProfileId} != ${normalizedSlicer}/${normalizedNozzle}`,
    );
  }

  const normalizedPrinterId = normalizePrinterProfileId(orString(printerId));
  const requestedPrinter = PRINTER_PROFILES.get(normalizedPrinterId);
  let printerMatches: boolean;
  if (requestedPrinter !== undefined) {
    printerMatches =
      pyCasefold(profile.displayName) === pyCasefold(requestedPrinter.displayName) &&
      pyCasefold(profile.brand) === pyCasefold(requestedPrinter.brand);
  } else {
    const registryPrinterIds = new Set([
      registryPrinterSlug(profile.displayName),
      registryPrinterSlug(`${profile.brand}-${profile.displayName}`),
      pyCasefold(profile.machineProfileId),
    ]);
    printerMatches = registryPrinterIds.has(normalizedPrinterId);
  }
  if (!printerMatches) {
    throw new MachineRegistrySelectionError(
      `Machine registry device profile does not match requested printer: ${deviceProfileId} != ${printerId}`,
    );
  }

  let plate: BuildPlateProfile | null = null;
  const selectedPlateId = pyStrip(orString(buildPlateId));
  if (selectedPlateId) {
    try {
      plate = registry.resolveBuildPlate(deviceProfileId, selectedPlateId);
    } catch (error) {
      if (error instanceof PyException && error.pyType === "KeyError") {
        throw new MachineRegistrySelectionError(pyStrip(error.message, "'"));
      }
      throw error;
    }
  }
  return [profile, plate];
}

type Mapping = Record<string, any>;

const hasOwn = (target: object, key: string): boolean => Object.prototype.hasOwnProperty.call(target, key);

function requireMapping(value: any, label: string): Mapping {
  if (value === null || typeof value !== "object" || Array.isArray(value) || value instanceof PyFloat) {
    throw pyValueError(`Machine registry ${label} must be an object`);
  }
  return value as Mapping;
}

/** `mapping[key]`: raises KeyError when missing. */
function item(mapping: Mapping, key: string): any {
  if (!hasOwn(mapping, key)) throw pyKeyError(key);
  return mapping[key];
}

/** `mapping.get(key, fallback)`. */
function get(mapping: Mapping, key: string, fallback: any = null): any {
  return hasOwn(mapping, key) ? mapping[key] : fallback;
}

function iterate(value: any): any[] {
  if (Array.isArray(value)) return value;
  if (typeof value === "string") return Array.from(value);
  if (value !== null && typeof value === "object" && !(value instanceof PyFloat)) return Object.keys(value);
  const typeName = value === null ? "NoneType" : typeof value === "boolean" ? "bool" : typeof value === "string" ? "str" : "int";
  throw pyTypeError(`'${typeName}' object is not iterable`);
}

function intValue(value: any): number {
  return Number(pyInt(value));
}

/**
 * Load registry entries and current native Prusa devices from FatCat.
 * Parsed results are cached per source object.
 */
export function loadMachineRegistry(source: MachineRegistrySource | null = currentSource): MachineRegistry {
  if (source === null) throw new Error("Machine registry source has not been set (setMachineRegistrySource)");
  const cached = registryCache.get(source);
  if (cached !== undefined) return cached;
  const registry = parseMachineRegistry(source);
  registryCache.set(source, registry);
  return registry;
}

function parseMachineRegistry(source: MachineRegistrySource): MachineRegistry {
  const data = requireMapping(pyJsonLoads(source.registryJson), "root");
  const devices = new Map<string, DeviceProfile>();
  const buildPlatesByDeviceId = new Map<string, Map<string, BuildPlateProfile>>();

  iterate(get(data, "slicers", [])).forEach((slicerValue, slicerIndex) => {
    const slicer = requireMapping(slicerValue, `slicers[${slicerIndex}]`);
    const slicerId = pyStr(item(slicer, "slicer_id"));
    const slicerBuildPlates = new Map<string, BuildPlateProfile>();
    iterate(get(slicer, "build_plates", [])).forEach((plateValue, plateIndex) => {
      const plate = requireMapping(plateValue, `slicers[${slicerIndex}].build_plates[${plateIndex}]`);
      const buildPlate: BuildPlateProfile = {
        id: pyStr(item(plate, "id")),
        displayName: pyStr(item(plate, "display_name")),
        displayNameZh: pyStr(
          pyBool(get(plate, "display_name_zh")) ? get(plate, "display_name_zh") : item(plate, "display_name"),
        ),
        image: pyStr(item(plate, "image")),
        sourcePath: pyStr(item(plate, "source_path")),
        sourceVersion: pyStr(item(plate, "source_version")),
        revision: pyStr(item(plate, "revision")),
      };
      if (slicerBuildPlates.has(buildPlate.id)) {
        throw pyValueError(`Duplicate machine registry build plate: ${slicerId}:${buildPlate.id}`);
      }
      slicerBuildPlates.set(buildPlate.id, buildPlate);
    });
    iterate(get(slicer, "machines", [])).forEach((machineValue, machineIndex) => {
      const machine = requireMapping(machineValue, `machines[${machineIndex}]`);
      const supportedPlateIds = iterate(get(machine, "supported_build_plate_ids", [])).map(pyStr);
      for (const buildPlateId of supportedPlateIds) {
        if (!slicerBuildPlates.has(buildPlateId)) {
          throw pyValueError(`Unknown machine registry build plate: ${slicerId}:${buildPlateId}`);
        }
      }
      const rawDefault = get(machine, "default_build_plate_id");
      const defaultBuildPlateId = pyBool(rawDefault) ? pyStr(rawDefault) : "";
      if (defaultBuildPlateId && !supportedPlateIds.includes(defaultBuildPlateId)) {
        throw pyValueError(
          "Machine registry default build plate is not supported: " +
            `${pyStr(get(machine, "machine_profile_id"))}:${defaultBuildPlateId}`,
        );
      }
      const machineBuildPlates = supportedPlateIds.map((id) => slicerBuildPlates.get(id)!);
      iterate(get(machine, "nozzles", [])).forEach((nozzleValue, nozzleIndex) => {
        const nozzle = requireMapping(nozzleValue, `nozzles[${nozzleIndex}]`);
        const device: DeviceProfile = {
          deviceProfileId: pyStr(item(nozzle, "device_profile_id")),
          machineProfileId: pyStr(item(machine, "machine_profile_id")),
          slicerId,
          slicerDisplayName: pyStr(item(slicer, "display_name")),
          sourceVersion: pyStr(item(slicer, "source_version")),
          displayName: pyStr(item(machine, "display_name")),
          brand: pyStr(item(machine, "brand")),
          vendorKey: pyStr(item(machine, "vendor_key")),
          bedWidth: intValue(item(machine, "bed_width")),
          bedDepth: intValue(item(machine, "bed_depth")),
          bedHeight: intValue(item(machine, "bed_height")),
          thumbnail: pyStr(get(machine, "thumbnail", "")),
          bedModel: pyStr(get(machine, "bed_model", "")),
          nozzleSize: pyStr(item(nozzle, "nozzle_size")),
          sourceProfileName: pyStr(item(nozzle, "source_profile_name")),
          revision: pyStr(item(nozzle, "revision")),
          supported: pyBool(get(nozzle, "supported", true)),
          buildPlates: machineBuildPlates,
          defaultBuildPlateId,
        };
        if (devices.has(device.deviceProfileId)) {
          throw pyValueError(`Duplicate machine registry device profile: ${device.deviceProfileId}`);
        }
        devices.set(device.deviceProfileId, device);
        buildPlatesByDeviceId.set(
          device.deviceProfileId,
          new Map(machineBuildPlates.map((plate) => [plate.id, plate])),
        );
      });
    });
  });

  addPrusaDevices(devices, buildPlatesByDeviceId, source);
  return new MachineRegistry(
    intValue(item(data, "schema_version")),
    pyStr(item(data, "generated_at")),
    devices,
    buildPlatesByDeviceId,
  );
}

function addPrusaDevices(
  devices: Map<string, DeviceProfile>,
  buildPlates: Map<string, Map<string, BuildPlateProfile>>,
  source: MachineRegistrySource,
): void {
  const catalog = nativeProjectSourceCatalog("PrusaSlicer");
  const version = pyStr(catalog["application_version"]);
  const assetIndexPath = `slicers/PrusaSlicer/${version}/picker-assets.json`;
  const assetIndexText = source.assetIndexJson !== undefined && hasOwn(source.assetIndexJson, assetIndexPath)
    ? source.assetIndexJson[assetIndexPath]!
    : null;
  const thumbnails: Mapping = assetIndexText !== null
    ? item(requireIndex(pyJsonLoads(assetIndexText)), "thumbnails")
    : {};
  for (const sourceRow of catalog["sources"] as Mapping[]) {
    const hardware = sourceRow["hardware_settings"];
    const bed = hardware["bed"];
    const sheet = hardware["sheet"];
    const plateId = `prusa-sheet:${pyStr(sheet["type"])}`;
    const plate: BuildPlateProfile = {
      id: plateId,
      displayName: pyStr(sheet["name"]),
      displayNameZh: pyStr(sheet["name"]),
      image: "",
      sourcePath: "",
      sourceVersion: version,
      revision: version,
    };
    const machineId = pyStr(sourceRow["machine_uid"]).replaceAll(":", "-");
    let nozzle = pyStr(sourceRow["nozzle_uid"]);
    if (nozzle.startsWith("nozzle:")) nozzle = nozzle.slice("nozzle:".length);
    if (nozzle.endsWith("mm")) nozzle = nozzle.slice(0, -2);
    const deviceId = `PrusaSlicer:${machineId}:${nozzle}`;
    const machineUid = sourceRow["machine_uid"];
    const device: DeviceProfile = {
      deviceProfileId: deviceId,
      machineProfileId: machineId,
      slicerId: "PrusaSlicer",
      slicerDisplayName: `PrusaSlicer ${version}`,
      sourceVersion: version,
      displayName: pyStr(sourceRow["display_name"]),
      brand: "Prusa",
      vendorKey: "PrusaResearch",
      bedWidth: intValue(bed["width"]),
      bedDepth: intValue(bed["height"]),
      bedHeight: intValue(bed["max_print_height"]),
      thumbnail: pyStr(typeof machineUid === "string" && hasOwn(thumbnails, machineUid) ? thumbnails[machineUid] : ""),
      bedModel: "",
      nozzleSize: nozzle,
      sourceProfileName: pyStr(sourceRow["source_machine_profile_name"]),
      revision: version,
      supported: true,
      buildPlates: [plate],
      defaultBuildPlateId: plateId,
    };
    devices.set(deviceId, device);
    buildPlates.set(deviceId, new Map([[plateId, plate]]));
  }
}

function requireIndex(value: any): Mapping {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw pyTypeError("list indices must be integers or slices, not str");
  }
  return value as Mapping;
}
