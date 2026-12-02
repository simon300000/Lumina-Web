// SPDX-License-Identifier: AGPL-3.0-only
// Small working versions of the modules that other parts of the port own, for the LUT registry tests.
// They are not used by the app. They follow upstream for the data in these tests.
import { readFileSync } from "node:fs";
import { wireLutRegistry } from "../src/api/lut_registry_wiring";
import { setResourceContribution } from "../src/core/single_stage/material_ports";
import {
  type Dict, get, isDict, pyJsonLoads, toPlainJson,
} from "../src/core/single_stage/python_support";
import {
  type ArrayView, setLutManager, setLutRouter, setMsgpack, setNativeReference,
} from "../src/api/services/lut_registry_ports";
import { toFloat } from "../src/api/services/lut_registry_libs";
import { transaction } from "../src/engine/db";
import { ValueError } from "../src/engine/errors";
import { listUserFiles } from "../src/engine/user_files";
import { PyFloat } from "../src/lib/python_json";

export const FIXTURES = new URL("../../tests/fixtures/registry_lut/", import.meta.url);

/** Read a reference file. Numbers keep their Python type, as in the app. */
export function fixture(name: string): any {
  return pyJsonLoads(readFileSync(new URL(name, FIXTURES), "utf8"));
}

export const fromBase64 = (text: string): Uint8Array<ArrayBuffer> => new Uint8Array(Buffer.from(text, "base64"));

// --- utils/lut_manager.py ---

function rgbRows(entries: unknown[]): { rgb: ArrayView } {
  const rows = entries.filter((entry): entry is Dict => isDict(entry) && Array.isArray(get(entry, "rgb")))
    .map((entry) => (entry.rgb as unknown[]).map((value) => Math.max(0, Math.min(255, Math.trunc(toFloat(value))))));
  return { rgb: { shape: [rows.length, 3], data: Uint8Array.from(rows.flat()) } };
}

async function getAllLutFiles(): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  const paths = (await listUserFiles("lut-preset")).map(({ path }) => path.slice("lut-preset/".length));
  for (const extension of [".npy", ".npz", ".json", ".msgpack"]) {
    for (const path of paths) {
      if (!path.endsWith(extension) || path.startsWith("_sync/")) continue;
      files.set(path.slice(0, -extension.length).replaceAll("/", " - "), `lut-preset/${path}`);
    }
  }
  return new Map([...files].sort(([left], [right]) => (left < right ? -1 : 1)));
}

// --- msgpack ---

class UnpackException extends Error {}

function unpackb(bytes: Uint8Array): unknown {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 0;
  const take = (size: number): number => {
    if (at + size > bytes.length) throw new ValueError("Unpack failed: incomplete input");
    at += size;
    return at - size;
  };
  const unsigned = (size: 1 | 2 | 4): number => {
    const start = take(size);
    return size === 1 ? view.getUint8(start) : size === 2 ? view.getUint16(start) : view.getUint32(start);
  };
  const sizes = [1, 2, 4] as const;
  const float = (value: number) => (Number.isInteger(value) ? new PyFloat(value) : value);
  const bin = (size: number) => bytes.slice(take(size), at);
  const text = (size: number) => new TextDecoder().decode(bin(size));
  const list = (size: number): unknown[] => {
    if (size > bytes.length) throw new ValueError(`${size} exceeds max_array_len(${bytes.length})`);
    return Array.from({ length: size }, read);
  };
  const map = (size: number): Dict =>
    Object.fromEntries(Array.from({ length: size }, () => [read() as string, read()]));
  function read(): unknown {
    const type = unsigned(1);
    if (type < 0x80) return type;
    if (type < 0x90) return map(type & 15);
    if (type < 0xa0) return list(type & 15);
    if (type < 0xc0) return text(type & 31);
    if (type >= 0xe0) return type - 256;
    if (type === 0xc0) return null;
    if (type === 0xc2 || type === 0xc3) return type === 0xc3;
    if (type >= 0xc4 && type <= 0xc6) return bin(unsigned(sizes[type - 0xc4]));
    if (type === 0xca) return float(view.getFloat32(take(4)));
    if (type === 0xcb) return float(view.getFloat64(take(8)));
    if (type >= 0xcc && type <= 0xce) return unsigned(sizes[type - 0xcc]);
    if (type >= 0xd9 && type <= 0xdb) return text(unsigned(sizes[type - 0xd9]));
    if (type === 0xdc || type === 0xdd) return list(unsigned(type === 0xdc ? 2 : 4));
    if (type === 0xde || type === 0xdf) return map(unsigned(type === 0xde ? 2 : 4));
    throw new UnpackException(`unsupported type ${type}`);
  }
  const result = read();
  if (at !== bytes.length) throw new ValueError("unpack(b) received extra data.");
  return result;
}

function buildModelPackageRuntimePayload(_path: string, payload: unknown): unknown {
  const usable = ((payload as Dict).modes as Dict[]).filter((mode) => {
    const size = (key: string) => (mode[key] as Uint8Array).length;
    const count = Number(mode.num_candidates);
    return count > 0 && size("candidate_recipes") === count * Number(mode.color_layers) && size("pred_lab") === count * 12;
  });
  if (usable.length === 0) throw new ValueError("Model package contains no usable runtime modes");
  return { modes: usable };
}

export const calls = { invalidations: 0, downloads: [] as unknown[][] };

export function connectPorts(): void {
  if (process.env.REGISTRY_SMALL_LUT_PORTS !== "1") {
    // The ports of the normal site (`api/lut_registry_wiring.ts`): the real LUTManager, native reference and msgpack.
    // `REGISTRY_SMALL_LUT_PORTS=1` uses the small test versions below, which check the same files.
    wireLutRegistry();
    setResourceContribution({
      recordDownload: async (...args) => {
        calls.downloads.push(args);
        return true;
      },
    });
    setLutRouter({ invalidateLutDetailsServiceCache: () => (calls.invalidations += 1) });
    return;
  }
  setLutManager({
    getAllLutFiles,
    invalidatePresetCache: () => undefined,
    isModelPackagePayload: (payload) => isDict(payload) && Array.isArray(get(payload, "modes")) &&
      (payload.modes as Dict[]).some((mode) => isDict(mode) && mode.num_candidates && "pred_lab" in mode),
    loadKeyedJsonFlatList: (data) => rgbRows(data),
    loadKeyedPayload: (data) => rgbRows(Array.isArray(data.entries) ? data.entries : []),
  });
  setNativeReference({ buildModelPackageRuntimePayload });
  setMsgpack({ unpackb, isUnpackException: (error) => error instanceof UnpackException });
  setLutRouter({ invalidateLutDetailsServiceCache: () => (calls.invalidations += 1) });
  setResourceContribution({
    recordDownload: async (...args) => {
      calls.downloads.push(args);
      return true;
    },
  });
}

const ALL_STORES = ["kv", "user_files", "catalog_cache"] as const;

export async function clearStorage(): Promise<void> {
  await transaction([...ALL_STORES], "readwrite", async (tx) => {
    for (const store of ALL_STORES) for (const key of await tx.getAllKeys(store)) await tx.delete(store, key);
  });
}

/** Library files in the same form as the reference data. */
export async function libraryFiles(): Promise<Dict> {
  const result: Dict = {};
  for (const { path, blob } of await listUserFiles("")) {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    result[path] = /(?:^|\/)(?:index|seed)\.json$/.test(path)
      ? new TextDecoder().decode(bytes)
      : Buffer.from(await crypto.subtle.digest("SHA-256", bytes)).toString("hex");
  }
  return result;
}

/** The result or error of `fn`, in the same form as the reference data. */
export async function outcome(fn: () => unknown): Promise<Dict> {
  try {
    return toPlainJson({ value: (await fn()) ?? null });
  } catch (error) {
    const { name, message, status_code } = error as Error & { status_code?: number };
    return { error: name, message, ...(status_code === undefined ? {} : { status_code }) };
  }
}

export function expected({ value, error, message, status_code }: Dict): Dict {
  if (error === undefined) return toPlainJson({ value });
  return { error, message, ...(status_code === undefined ? {} : { status_code }) };
}
