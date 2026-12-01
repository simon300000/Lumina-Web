// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio)
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Functions of other modules that the public LUT registry needs. Each module calls its `set…` function
 * once, for example when it is loaded. Using a function that is not connected is an error. The ports
 * of `core/filament_display.py` and `api/services/resource_contribution.py` are in
 * `core/single_stage/material_ports.ts`.
 *
 * Paths are relative to the user's library, such as `lut-preset/Custom/x.npy`. JSON and msgpack values
 * follow `lib/python_json.ts`; msgpack bin values are `Uint8Array`. Errors are the same Python errors.
 */
import type { Dict } from "../../core/single_stage/python_support";

function port<T extends object>(module: string): [get: () => T, set: (implementation: T) => void] {
  let current: T | null = null;
  return [
    () => {
      if (current === null) throw new Error(`${module} is not connected`);
      return current;
    },
    (implementation) => {
      current = implementation;
    },
  ];
}

/** The parts of a NumPy array that the checks read: its shape and its values in C order. */
export interface ArrayView {
  readonly shape: readonly number[];
  readonly data: ArrayLike<number | bigint | string | Uint8Array>;
}

/** `utils/lut_manager.py` `LUTManager` */
export interface LutManagerPort {
  /** `get_all_lut_files()`: display name → path, sorted by name. */
  getAllLutFiles(): Promise<Map<string, string>>;
  /** `invalidate_preset_cache()` */
  invalidatePresetCache(): void;
  /** `_is_model_package_payload(payload)` */
  isModelPackagePayload(payload: unknown): boolean;
  /**
   * `_load_keyed_json_flat_list(data, display_name, file_path)`; only `rgb` is used. `file_path` does not
   * exist in the library, so it has no companion files, like the temporary file upstream.
   */
  loadKeyedJsonFlatList(
    data: unknown[],
    displayName: string,
    filePath: string,
  ): { rgb: ArrayView } | Promise<{ rgb: ArrayView }>;| Promise<{ rgb: ArrayView }>;
  /** `_load_keyed_payload(data, display_name, file_path, skip_malformed_recipes=…)`, with the same path rule. */
  loadKeyedPayload(
    data: Dict,
    displayName: string,
    filePath: string,
    options: { skipMalformedRecipes: boolean },
  ): { rgb: ArrayView } | Promise<{ rgb: ArrayView }>;
}
export const [lutManagerPort, setLutManager] = port<LutManagerPort>("utils/lut_manager");

/** `core/native_reference.py` */
export interface NativeReferencePort {
  /** `build_model_package_runtime_payload(path, payload)` */
  buildModelPackageRuntimePayload(path: string, payload: unknown): unknown;
}
export const [nativeReferencePort, setNativeReference] = port<NativeReferencePort>("core/native_reference");

/** `msgpack` */
export interface MsgpackPort {
  /** `msgpack.unpackb(data, raw=False)`. Other errors than `ValueError` are `msgpack.UnpackException`. */
  unpackb(data: Uint8Array): unknown;
  /** `isinstance(error, msgpack.UnpackException)` */
  isUnpackException(error: unknown): boolean;
}
export const [msgpackPort, setMsgpack] = port<MsgpackPort>("msgpack");

/** `core/resource_seed.py` */
export interface ResourceSeedPort {
  /** `read_seed_state(state_dir)` */
  readSeedState(stateDir: string): Promise<Dict>;
  /** `initialize_seed(…)`. `install` returns null when there is no offline collection. */
  initializeSeed(options: {
    stateDir: string;
    hasContent: () => Promise<boolean>;
    install: () => Promise<Dict | null>;
    restore?: boolean;
  }): Promise<Dict | null>;
}
export const [resourceSeedPort, setResourceSeed] = port<ResourceSeedPort>("core/resource_seed");

/** `api/routers/lut.py` */
export interface LutRouterPort {
  /** `invalidate_lut_details_service_cache()` */
  invalidateLutDetailsServiceCache(): void;
}
export const [lutRouterPort, setLutRouter] = port<LutRouterPort>("api/routers/lut");
