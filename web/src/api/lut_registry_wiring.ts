// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a port of Lumina-Layers (Lumina Studio)
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Connects the public LUT registry (`api/services/lut_registry_sync.ts`) to the modules it uses: `utils/lut_manager`,
 * `core/native_reference`, `lib/msgpack` and the LUT router. `api/ports_wiring.ts` calls `wireLutRegistry()`.
 *
 * The registry code reads JSON and msgpack as plain objects (`lib/python_json.ts`). The LUT code reads them as
 * `Map`s, because a Python dict keeps its order and a JavaScript object moves integer-like keys such as "2" in front.
 * The two conversions below are the only place that knows both. A conversion to a plain object can reorder such
 * keys; the registry only checks that a LUT file is valid and does not use the order.
 */
import { buildModelPackageRuntimePayload } from "../core/native_reference";
import { PyFloat } from "../lib/python_json";
import { UnpackException } from "../lib/msgpack";
import { lutMsgpackLoads } from "../core/lut_payload";
import { setKey } from "../core/single_stage/python_support";
import { LUTManager } from "../utils/lut_manager";
import { invalidateLutDetailsServiceCache } from "./routers/lut";
import { setLutManager, setLutRouter, setMsgpack, setNativeReference } from "./services/lut_registry_ports";

/** A plain JSON value as the `Map` form that the LUT code reads. */
function toMaps(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(toMaps);
  if (value !== null && typeof value === "object" && !(value instanceof PyFloat) && !(value instanceof Uint8Array) &&
      !(value instanceof Map)) {
    return new Map(Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, toMaps(item)]));
  }
  return value;
}

/** A value of the LUT code as the plain form that the registry code reads. */
function toPlain(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(toPlain);
  if (value instanceof Map) {
    const result: Record<string, unknown> = {};
    for (const [key, item] of value) setKey(result, String(key), toPlain(item));
    return result;
  }
  return value;
}

export function wireLutRegistry(): void {
  setLutManager({
    // Another tab can have installed or removed LUTs since this engine scanned the folder, and upstream has one
    // process that forgets the scan itself. So the registry always reads the folder again.
    getAllLutFiles: () => {
      LUTManager.invalidatePresetCache();
      return LUTManager.getAllLutFiles();
    },
    invalidatePresetCache: () => LUTManager.invalidatePresetCache(),
    isModelPackagePayload: (payload) => LUTManager.isModelPackagePayload(toMaps(payload)),
    loadKeyedJsonFlatList: (data, displayName, filePath) =>
      LUTManager.loadKeyedJsonFlatList(toMaps(data) as unknown[], displayName, filePath),
    loadKeyedPayload: (data, displayName, filePath, options) =>
      LUTManager.loadKeyedPayload(toMaps(data), displayName, filePath, options),
  });
  setNativeReference({
    buildModelPackageRuntimePayload: (path, payload) => buildModelPackageRuntimePayload(path, toMaps(payload)),
  });
  setMsgpack({
    unpackb: (data) => toPlain(lutMsgpackLoads(data)),
    isUnpackException: (error) => error instanceof UnpackException,
  });
  setLutRouter({ invalidateLutDetailsServiceCache });
}
