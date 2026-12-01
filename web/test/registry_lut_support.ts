// SPDX-License-Identifier: AGPL-3.0-only
// Small working versions of the modules that other parts of the port own, for the LUT registry tests.
// They are not used by the app. They follow upstream for the data in these tests.
import { readFileSync } from "node:fs";
import { type FilamentDisplayPort, setFilamentDisplay, setResourceContribution } from "../src/core/single_stage/material_ports";
import {
  type Dict, dumpJson, get, isDict, isPyInt, isoformatUtc, pyJsonLoads, toPlainJson,
} from "../src/core/single_stage/python_support";
import {
  type ArrayView, setLutManager, setLutRouter, setMsgpack, setNativeReference, setResourceSeed,
} from "../src/api/services/lut_registry_ports";
import { toFloat } from "../src/api/services/lut_registry_libs";
import { transaction, withLock } from "../src/engine/db";
import { ValueError } from "../src/engine/errors";
import { changeUserFiles, getUserFile, listUserFiles, readUserFileText } from "../src/engine/user_files";
import { PyFloat } from "../src/lib/python_json";

export const FIXTURES = new URL("../../tests/fixtures/registry_lut/", import.meta.url);

/** Read a reference file. Numbers keep their Python type, as in the app. */
export function fixture(name: string): any {
  return pyJsonLoads(readFileSync(new URL(name, FIXTURES), "utf8"));
}

export const fromBase64 = (text: string): Uint8Array<ArrayBuffer> => new Uint8Array(Buffer.from(text, "base64"));

// --- core/filament_display.py and published_lut_board() ---

function previewRgb(value: unknown, bgr = false): number[] | null {
  if (isDict(value)) {
    const key = ["hex_color", "hex", "rgb", "bgr"].find((name) => Object.hasOwn(value as Dict, name));
    if (key) {
      value = get(value, key);
      bgr = key === "bgr";
    }
  }
  if (typeof value === "string" && /^#?[0-9a-fA-F]{6}$/.test(value)) {
    const raw = value.replace("#", "");
    return [0, 2, 4].map((at) => parseInt(raw.slice(at, at + 2), 16));
  }
  if (Array.isArray(value) && value.length === 3 && value.every((c) => isPyInt(c) && c >= 0 && c <= 255)) {
    return bgr ? [...value].reverse() : [...value];
  }
  return null;
}

function steps(count: number, limit: number): number[] {
  if (count > limit) throw new Error("not needed by these tests");
  return Array.from({ length: count }, (_, index) => index);
}

function publishedBoard(value: unknown): Dict {
  if (!isDict(value) || !["five", "eight", "full", "board", "index"].includes(value.family)) return {};
  if (!isPyInt(value.set_size) || !Array.isArray(value.pages) || value.pages.length === 0) return {};
  const pages: Dict[] = [];
  for (const { number, rows, cols, padding, count, png } of value.pages) {
    const header = fromBase64(png);
    const view = new DataView(header.buffer);
    if (view.getUint32(16) !== Math.min(cols, 48) || view.getUint32(20) !== Math.min(rows, 48)) return {};
    pages.push({ number, rows, cols, padding, count, png });
  }
  const board: Dict = { family: value.family, set_size: value.set_size, pages };
  if (typeof value.block_fraction === "number") board.block_fraction = value.block_fraction;
  return { lut_board_preview: board };
}

function filamentPreview(value: unknown): Dict {
  if (!isDict(value)) return {};
  const result = publishedBoard(get(value, "lut_board_preview"));
  const swatches: unknown = get(value, "preview_swatches");
  if (isDict(swatches) && Array.isArray(swatches.black) && Array.isArray(swatches.white)) {
    const rows = (colors: unknown[]) => steps(colors.length, 18).map((index) => previewRgb(colors[index]));
    result.preview_swatches = { source: swatches.source, black: rows(swatches.black), white: rows(swatches.white) };
    if (get(swatches, "board_thickness_mm") !== null) {
      result.preview_swatches.board_thickness_mm = swatches.board_thickness_mm;
    }
  }
  const palette: unknown = get(value, "palette_rgb");
  if (Array.isArray(palette) && palette.length > 0) {
    const colors = steps(palette.length, 16).map((index) => previewRgb(palette[index]));
    if (!colors.includes(null)) result.palette_rgb = colors;
  }
  return result;
}

const PREVIEW_FIELDS = ["preview_swatches", "palette_rgb", "lut_board_preview"];
const DISPLAY_KEYS = [
  "brand", "manufacturer", "vendor", "material_name", "name", "display_name", "lut_name", "title", "material_type",
  "color_name", "market_names", "localized_names", "aliases", "sku", "color_code", "fila_color_code", "brand_identity",
  "series", "description", "contributor_name", "author", "license", "original_name",
];

const filamentDisplay: FilamentDisplayPort = {
  filamentDisplay(value) {
    if (!isDict(value)) return {};
    return {
      ...Object.fromEntries(DISPLAY_KEYS.filter((key) => Object.hasOwn(value, key)).map((key) => [key, value[key]])),
      ...filamentPreview(value),
    };
  },
  catalogThumbnailMetadata(item) {
    const row = { ...item };
    const projected = filamentPreview(item);
    for (const key of PREVIEW_FIELDS) delete row[key];
    for (const key of ["card_metadata", "compatibility", "display"]) {
      const block: unknown = get(row, key);
      if (!isDict(block)) continue;
      Object.assign(projected, filamentPreview(block));
      if (PREVIEW_FIELDS.some((field) => Object.hasOwn(block, field))) {
        row[key] = Object.fromEntries(Object.entries(block).filter(([field]) => !PREVIEW_FIELDS.includes(field)));
      }
    }
    if (Object.keys(projected).length > 0) row.display = { ...(isDict(row.display) ? row.display : {}), ...projected };
    return row;
  },
};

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

// --- core/resource_seed.py ---

async function readSeedState(directory: string): Promise<Dict> {
  const path = `${directory}/seed.json`;
  if (!(await getUserFile(path))) return { state: "uninitialized" };
  const payload: unknown = pyJsonLoads(await readUserFileText(path));
  if (isDict(payload) && ["initializing", "ready", "failed"].includes(payload.state)) return payload;
  return { state: "failed", error: "Resource initialization record is unreadable", needs_restore: true };
}

const writeSeedState = (directory: string, fields: Dict): Promise<void> =>
  changeUserFiles((files) =>
    files.write(`${directory}/seed.json`, dumpJson({ schema_version: 1, updated_at: isoformatUtc(), ...fields })));

export const calls = { invalidations: 0, downloads: [] as unknown[][] };

export function connectPorts(): void {
  setFilamentDisplay(filamentDisplay);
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
  setResourceSeed({
    readSeedState,
    initializeSeed: ({ stateDir, hasContent, install, restore = false }) =>
      withLock("test-seed", async () => {
        const state = await readSeedState(stateDir);
        if (!restore) {
          if (state.state === "ready" || state.needs_restore) return null;
          if (state.state === "uninitialized" && (await hasContent())) {
            await writeSeedState(stateDir, { state: "ready", reason: "existing_library" });
            return null;
          }
        }
        await writeSeedState(stateDir, { state: "initializing" });
        const result = await install();
        await writeSeedState(stateDir, { state: "ready", reason: "no_bundled_seed" });
        return result;
      }),
  });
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
