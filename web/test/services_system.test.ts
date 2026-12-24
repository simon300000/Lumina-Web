// SPDX-License-Identifier: AGPL-3.0-only
// Reference: tools/oracle/gen_services_system.py (the original api/routers/system.py and slicer.py, utils/stats.py).
// Level E (exact): statuses, JSON bodies, stored settings and counts must be equal. Nothing is rounded. The
// numbers of the cache cleanup are also checked against what really left the file storage.
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { handleRequest } from "../src/api/app";
import { fileRegistry, sessionStore } from "../src/api/dependencies";
import { resetEnv, setEnv } from "../src/api/environ";
import { router as slicerRouter } from "../src/api/routers/slicer";
import {
  CLEANABLE_EXTENSIONS, CLEAR_CACHE_FORBIDDEN_DETAIL, PROTECTED_FILES, type OutputDir, type OutputEntry,
  cleanupOutputDir, performCacheCleanup, resolveSettingsFile, router as systemRouter, storageOutputDir,
} from "../src/api/routers/system";
import {
  type DeviceProfileView, type SystemPorts, setSystemPorts,
} from "../src/api/system_ports";
import { transaction } from "../src/engine/db";
import { CoreValidationError } from "../src/core/errors";
import { FileNotFoundError, JSONDecodeError, KeyError, OSError, ValueError } from "../src/engine/errors";
import { type EngineRequest, HTTPException, type RequestBody } from "../src/engine/http";
import { RequestValidationError, dispatch } from "../src/engine/router";
import { jsonResponse } from "../src/engine/http";
import {
  fileExists, getEngineId, holdFile, listFilePaths, readFile, removeFile, setEngineId, writeFile,
} from "../src/engine/storage";
import { Stats } from "../src/utils/stats";

const fixture = <T>(name: string): T =>
  JSON.parse(readFileSync(new URL(`../../tests/fixtures/services/system/${name}.json`, import.meta.url), "utf8")) as T;

interface Answer { status: number; body: unknown }

const routes = [...slicerRouter.routes, ...systemRouter.routes];

/** Like the app: errors become the same responses. */
async function call(
  method: string, path: string, options: { json?: unknown; text?: string; form?: Record<string, string | File> } = {},
): Promise<Answer> {
  const url = new URL(path, "http://x");
  let body: RequestBody = null;
  const headers = new Headers();
  if (options.json !== undefined) {
    body = { kind: "text", text: JSON.stringify(options.json) };
    headers.set("content-type", "application/json");
  } else if (options.text !== undefined) {
    body = { kind: "text", text: options.text };
    headers.set("content-type", "application/json");
  } else if (options.form) {
    body = { kind: "form", entries: Object.entries(options.form) };
  }
  const request: EngineRequest = {
    method, path: url.pathname, query: url.searchParams, headers, body, signal: new AbortController().signal,
  };
  try {
    const response = await dispatch(routes, request);
    const text = typeof response.body === "string" ? response.body : "";
    return { status: response.status, body: text ? (JSON.parse(text) as unknown) : null };
  } catch (error) {
    if (error instanceof HTTPException) return { status: error.status_code, body: { detail: error.detail } };
    if (error instanceof RequestValidationError) {
      return { status: 422, body: { detail: error.issues.map(({ loc, msg, type }) => ({ loc, msg, type })) } };
    }
    throw error;
  }
}

const same = (actual: Answer, expected: Answer) => {
  expect(actual.status).toBe(expected.status);
  expect(actual.body).toEqual(expected.body);
};

async function putKv(key: string, text: string | null): Promise<void> {
  await transaction("kv", "readwrite", async (tx) => {
    if (text === null) await tx.delete("kv", key);
    else await tx.put("kv", { key, value: text });
  });
}

async function getKv(key: string): Promise<string | null> {
  return transaction("kv", "readonly", async (tx) => (await tx.get<{ value: string }>("kv", key))?.value ?? null);
}

function parsedOrRaw(text: string | null): unknown {
  if (text === null) return null;
  try { return JSON.parse(text) as unknown; } catch { return { _raw: text }; }
}

beforeEach(() => setSystemPorts(null));

// ------------------------------------------------------------------------------------------------ settings

describe("settings", () => {
  const settings = fixture<{
    get: (Answer & { name: string; file: string | null })[];
    post: (Answer & { name: string; existing?: string | null; request?: unknown; raw?: string | null; file_after?: unknown })[];
    resolve: { env: Record<string, string>; result?: string; error?: string }[];
  }>("settings");

  it.each(settings.get.map((c) => [c.name, c] as const))("GET %s", async (_name, expected) => {
    await putKv("user_settings.json", expected.file);
    same(await call("GET", "/api/system/settings"), expected);
  });

  it.each(settings.post.map((c) => [c.name, c] as const))("POST %s", async (_name, expected) => {
    await putKv("user_settings.json", expected.existing ?? null);
    const answer = expected.raw !== undefined
      ? await call("POST", "/api/system/settings", expected.raw === null ? {} : { text: expected.raw })
      : await call("POST", "/api/system/settings", { json: expected.request });
    same(answer, expected);
    if (expected.file_after !== undefined) {
      expect(parsedOrRaw(await getKv("user_settings.json"))).toEqual(expected.file_after);
    }
  });

  it("resolves the settings file like the original", () => {
    for (const c of settings.resolve) {
      if (c.error !== undefined) expect(() => resolveSettingsFile(c.env)).toThrowError(c.error);
      else expect(resolveSettingsFile(c.env)).toBe(c.result === "user_settings.json" ? "user_settings.json" : c.result);
    }
  });

  const env = fixture<{ LUMINA_SETTINGS_PATH: { value: string; web: boolean; result?: string; error?: string }[] }>("env");
  it.each(env.LUMINA_SETTINGS_PATH.filter((c) => c.web).map((c) => [JSON.stringify(c.value), c] as const))(
    "LUMINA_SETTINGS_PATH=%s", (_name, c) => {
      const resolve = () => resolveSettingsFile({ LUMINA_SETTINGS_PATH: c.value });
      if (c.error !== undefined) {
        expect(resolve).toThrowError(ValueError);
        expect(resolve).toThrowError(new RegExp(`^${c.error}$`));
      } else expect(resolve()).toBe(c.result);
    });

  it("does not read LUMINA_SETTINGS_PATH, because a browser has no such file", async () => {
    setEnv("LUMINA_SETTINGS_PATH", "/elsewhere/settings.json");
    try {
      await putKv("user_settings.json", null);
      same(await call("POST", "/api/system/settings", { json: { language: "en" } }), { status: 200, body: { status: "success", message: "Settings saved" } });
      expect(await getKv("user_settings.json")).toContain('"language": "en"');
      expect(await getKv("/elsewhere/settings.json")).toBeNull();
    } finally {
      resetEnv();
    }
  });

  it("keeps the stored text valid and the fields of newer versions when many saves overlap", async () => {
    await putKv("user_settings.json", JSON.stringify({ future: { keep: true }, conversion_preferences: { a: 1 } }));
    const saves = Array.from({ length: 24 }, (_, index) =>
      call("POST", "/api/system/settings", { json: { last_lut: `lut-${index}`, theme: index % 2 ? "dark" : "light" } }));
    for (const answer of await Promise.all(saves)) {
      expect(answer).toEqual({ status: 200, body: { status: "success", message: "Settings saved" } });
    }
    const stored = JSON.parse((await getKv("user_settings.json"))!) as Record<string, unknown>;
    // The state is one complete save, never a mix of two.
    const index = Number(String(stored.last_lut).slice(4));
    expect(index).toBeGreaterThanOrEqual(0);
    expect(index).toBeLessThan(24);
    expect(stored.theme).toBe(index % 2 ? "dark" : "light");
    expect(stored.future).toEqual({ keep: true });
    expect(stored.conversion_preferences).toEqual({ a: 1 });
    const loaded = await call("GET", "/api/system/settings");
    expect((loaded.body as { settings: { last_lut: string } }).settings.last_lut).toBe(`lut-${index}`);
  });

  it("applies saves in the order they were made", async () => {
    await putKv("user_settings.json", null);
    for (let index = 0; index < 5; index += 1) await call("POST", "/api/system/settings", { json: { last_lut: `s${index}` } });
    expect(JSON.parse((await getKv("user_settings.json"))!).last_lut).toBe("s4");
  });
});

// ------------------------------------------------------------------------------------------------ stats

describe("stats", () => {
  const stats = fixture<{
    cases: (Answer & {
      name: string; file: string | null; increments?: number[]; file_after?: string; increment_error?: string;
    })[];
    reset: Record<string, number>; reset_file: string;
  }>("stats");

  it.each(stats.cases.map((c) => [c.name, c] as const))("%s", async (_name, expected) => {
    await putKv("output/lumina_stats.txt", expected.file);
    same(await call("GET", "/api/system/stats"), expected);
    if (expected.increments !== undefined) {
      const values = [await Stats.increment("conversions"), await Stats.increment("calibrations"),
        await Stats.increment("other")];
      expect(values).toEqual(expected.increments);
      // Python writes the same lines; the order of the keys is that of the dictionary.
      expect(await getKv("output/lumina_stats.txt")).toBe(expected.file_after);
    }
  });

  it("resets all counters", async () => {
    expect(await Stats.resetAll()).toEqual(stats.reset);
    expect(await getKv("output/lumina_stats.txt")).toBe(stats.reset_file);
  });

  it("does not lose counts when increments overlap", async () => {
    await putKv("output/lumina_stats.txt", null);
    await Promise.all(Array.from({ length: 30 }, () => Stats.increment("conversions")));
    expect((await Stats.getAll()).conversions).toBe(30);
  });
});

// ------------------------------------------------------------------------------------------------ printers

interface RegistryDevice {
  device_profile_id: string; machine_profile_id: string; slicer_id: string; display_name: string; brand: string;
  bed_width: number; bed_depth: number; bed_height: number; thumbnail: string; nozzle_size: string;
  source_profile_name: string; revision: string; supported: boolean; default_build_plate_id: string;
  build_plates: { id: string; display_name: string; display_name_zh: string; image: string }[];
}
interface PrinterCase extends Answer {
  name: string;
  profiles: {
    id: string; display_name: string; brand: string; bed_width: number; bed_depth: number; bed_height: number;
    thumbnail: string; supported_nozzle_sizes: string[];
  }[];
  registry: "default" | null | { error: string } | { devices: RegistryDevice[] };
  files: string[];
}

function deviceView(row: RegistryDevice): DeviceProfileView {
  return {
    deviceProfileId: row.device_profile_id, machineProfileId: row.machine_profile_id, slicerId: row.slicer_id,
    displayName: row.display_name, brand: row.brand, bedWidth: row.bed_width, bedDepth: row.bed_depth,
    bedHeight: row.bed_height, thumbnail: row.thumbnail, nozzleSize: row.nozzle_size,
    sourceProfileName: row.source_profile_name, revision: row.revision, supported: row.supported,
    buildPlates: row.build_plates.map((plate) => ({
      id: plate.id, displayName: plate.display_name, displayNameZh: plate.display_name_zh, image: plate.image,
    })),
    defaultBuildPlateId: row.default_build_plate_id,
  };
}

function printerPorts(c: PrinterCase, defaults: PrinterCase, slicers: { id: string; display_name: string }[]): SystemPorts {
  const registry = (c.registry === "default" ? defaults.registry : c.registry) as Exclude<PrinterCase["registry"], "default">;
  const files = new Set(c.name === "default" || c.files.length > 0 ? c.files : defaults.files);
  return {
    listPrinterProfiles: () => c.profiles.map((p) => ({
      id: p.id, displayName: p.display_name, brand: p.brand, bedWidth: p.bed_width, bedDepth: p.bed_depth,
      bedHeight: p.bed_height, thumbnail: p.thumbnail, supportedNozzleSizes: p.supported_nozzle_sizes,
    })),
    supportedSlicers: slicers,
    defaultSlicerId: "BambuStudio",
    loadMachineRegistry: async () => {
      if (registry === null) return null;
      if ("error" in registry) {
        throw registry.error === "JSONDecodeError" ? new JSONDecodeError("bad", "x", 0) : new KeyError("schema");
      }
      const devicesById = new Map(registry.devices.map((row) => [row.device_profile_id, deviceView(row)]));
      return {
        devicesById,
        getDeviceProfile(id: string) {
          const device = devicesById.get(id);
          if (device === undefined) throw new KeyError(id);
          return device;
        },
      };
    },
    machineRegistryAssetExists: async (path: string) => files.has(path),
    resolveInstalledBedModel: () => null,
  } as unknown as SystemPorts;
}

describe("printers and slicers", () => {
  const { cases } = fixture<{ cases: PrinterCase[] }>("printers");
  const slicerList = fixture<{ response: { body: { slicers: { id: string; display_name: string }[] } } }>("slicers");
  const slicers = slicerList.response.body.slicers;
  const defaults = cases[0];

  it.each(cases.map((c) => [c.name, c] as const))("printers: %s", async (_name, expected) => {
    setSystemPorts(printerPorts(expected, defaults, slicers));
    same(await call("GET", "/api/system/printers"), expected);
  });

  it("lists the supported slicers", async () => {
    setSystemPorts(printerPorts(defaults, defaults, slicers));
    same(await call("GET", "/api/system/slicers"), slicerList.response as unknown as Answer);
  });

  it("fails clearly when the configuration is not connected", async () => {
    await expect(call("GET", "/api/system/slicers")).rejects.toThrowError(/setSystemPorts/);
  });

  const bed = fixture<{ cases: (Answer & { name: string; query: string; registry: string })[]; known_ids: string[] }>("bed_model");
  it.each(bed.cases.map((c) => [c.name, c] as const))("bed model: %s", async (_name, expected) => {
    const base = expected.registry === "empty"
      ? { ...defaults, registry: null }
      : defaults;
    setSystemPorts(printerPorts(base, defaults, slicers));
    same(await call("GET", `/api/system/machine-registry/bed-model${expected.query ? `?${expected.query}` : ""}`), expected);
  });
});

// ------------------------------------------------------------------------------------------------ other routes with ports

describe("routes that use other modules", () => {
  const basePorts = (over: Partial<SystemPorts>): SystemPorts => ({
    listPrinterProfiles: () => [], supportedSlicers: [], defaultSlicerId: "BambuStudio",
    loadMachineRegistry: async () => null, machineRegistryAssetExists: async () => false, resolveInstalledBedModel: () => null,
    templates: {
      listTemplates: async () => [{ id: "a" }],
      importTemplate: async () => ({ id: "t1" }),
      deleteTemplate: async () => undefined,
    },
    heightmapLoadAndValidate: async () => ({ success: true, original_size: [3, 4] }),
    prepareBrowserPreview: async () => ({ width: 1, height: 1, converted: null }),
    validatePreviewContext: (context) => context,
    registerPreviewResourceUpload: async () => { throw new Error("unused"); },
    registerPreviewForArtifact: async () => { throw new Error("unused"); },
    ...over,
  });
  const png = (name: string, type = "image/png") => new File([new Uint8Array([1, 2, 3])], name, { type });

  it("lists, imports and deletes templates with the original error mapping", async () => {
    setSystemPorts(basePorts({}));
    same(await call("GET", "/api/system/3mf-templates"), { status: 200, body: { templates: [{ id: "a" }] } });
    same(await call("POST", "/api/system/3mf-templates", { form: { file: png("x.3mf") } }), { status: 200, body: { id: "t1" } });
    const seen: unknown[] = [];
    setSystemPorts(basePorts({
      templates: {
        listTemplates: async () => [],
        importTemplate: async (_payload, name, options) => { seen.push([name, options]); return { id: "t2" }; },
        deleteTemplate: async () => undefined,
      },
    }));
    await call("POST", "/api/system/3mf-templates", { form: { file: png("My.Model.3mf"), name: "  ", slicer: "OrcaSlicer" } });
    await call("POST", "/api/system/3mf-templates", { form: { file: png("Other.3mf"), name: " Named " } });
    expect(seen).toEqual([["My.Model", { slicerHint: "OrcaSlicer" }], ["Named", {}]]);
    setSystemPorts(basePorts({
      templates: {
        listTemplates: async () => [],
        importTemplate: async () => { throw new ValueError("bad template"); },
        deleteTemplate: async (id) => {
          if (id === "gone") throw new FileNotFoundError(2, "No such file or directory", "x");
          throw new ValueError("bad id");
        },
      },
    }));
    same(await call("POST", "/api/system/3mf-templates", { form: { file: png("x.3mf") } }),
      { status: 422, body: { detail: "bad template" } });
    same(await call("DELETE", "/api/system/3mf-templates/gone"), { status: 404, body: { detail: "Custom 3MF template was not found." } });
    same(await call("DELETE", "/api/system/3mf-templates/odd"), { status: 400, body: { detail: "bad id" } });
    setSystemPorts(basePorts({
      templates: {
        listTemplates: async () => [],
        importTemplate: async () => { throw new CoreValidationError("template is wrong"); },
        deleteTemplate: async () => undefined,
      },
    }));
    expect((await call("POST", "/api/system/3mf-templates", { form: { file: png("x.3mf") } })).status).toBeGreaterThanOrEqual(400);
  });

  it("validates heightmaps like the original", async () => {
    setSystemPorts(basePorts({}));
    same(await call("POST", "/api/system/validate-heightmap", { form: { file: png("h.PNG") } }),
      { status: 200, body: { width: 3, height: 4 } });
    const unreadable = { status: 422, body: { detail: "Invalid or damaged heightmap image." } };
    same(await call("POST", "/api/system/validate-heightmap", { form: { file: png("h.gif", "image/gif") } }), unreadable);
    same(await call("POST", "/api/system/validate-heightmap", { form: { file: png("h.png", "image/webp") } }), unreadable);
    same(await call("POST", "/api/system/validate-heightmap", { form: { file: png("h.txt") } }), unreadable);
    for (const result of [{ success: false, original_size: [1, 1] }, { success: true, original_size: null },
      { success: true, original_size: [0, 5] }] as const) {
      setSystemPorts(basePorts({ heightmapLoadAndValidate: async () => result as never }));
      same(await call("POST", "/api/system/validate-heightmap", { form: { file: png("h.png") } }), unreadable);
    }
    setSystemPorts(basePorts({ heightmapLoadAndValidate: async () => { throw new ValueError("cv"); } }));
    same(await call("POST", "/api/system/validate-heightmap", { form: { file: png("h.png") } }), unreadable);
    // The temporary file is removed in every case.
    expect(await listFilePaths()).toEqual([]);
  });

  it("registers a PNG preview and reports unreadable images", async () => {
    setSystemPorts(basePorts({ prepareBrowserPreview: async () => ({ width: 7, height: 9, converted: null }) }));
    const ok = await call("POST", "/api/system/image-preview", { form: { file: png("a.png") } });
    expect(ok.status).toBe(200);
    const body = ok.body as { preview_url: string; width: number; height: number };
    expect([body.width, body.height]).toEqual([7, 9]);
    const id = body.preview_url.replace("/api/files/", "");
    const entry = await fileRegistry.getEntry(id);
    expect(entry).toMatchObject({ filename: "preview.png", ttl_seconds: 600, lifecycle: "ephemeral" });
    expect(entry!.path.endsWith(".png")).toBe(true);
    // A JPEG upload becomes a `.png` file that holds the converted bytes.
    setSystemPorts(basePorts({
      prepareBrowserPreview: async () => ({ width: 2, height: 2, converted: new Uint8Array([9, 9]) }),
    }));
    const jpeg = await call("POST", "/api/system/image-preview", { form: { file: png("b.jpg", "image/jpeg") } });
    const jpegEntry = await fileRegistry.getEntry((jpeg.body as { preview_url: string }).preview_url.replace("/api/files/", ""));
    expect(jpegEntry!.path.endsWith(".png")).toBe(true);
    expect(new Uint8Array(await (await readFile(jpegEntry!.path))!.arrayBuffer())).toEqual(new Uint8Array([9, 9]));
    expect((await listFilePaths()).length).toBe(2);
    setSystemPorts(basePorts({ prepareBrowserPreview: async () => { throw new OSError("cannot identify"); } }));
    same(await call("POST", "/api/system/image-preview", { form: { file: png("c.png") } }),
      { status: 422, body: { detail: "无法读取图片尺寸：无效或损坏的图片文件" } });
    expect((await listFilePaths()).length).toBe(2);
    same(await call("POST", "/api/system/image-preview", { form: { file: png("c.xyz") } }),
      { status: 422, body: { detail: "不支持的图像文件类型: 请上传 PNG、JPEG、SVG、WebP、HEIC/HEIF、RAW、BMP、GIF 或 TIFF 图片。" } });
    await fileRegistry.clearAll();
  });
});

// ------------------------------------------------------------------------------------------------ slicer

describe("slicer", () => {
  const slicer = fixture<{
    detect: Answer;
    validate: (Answer & { name: string; path: unknown })[];
    launch: (Answer & { name: string; web: boolean; request: Record<string, string> })[];
  }>("slicer");

  it("detects no slicer, like the original in an environment without one", async () => {
    same(await call("GET", "/api/slicer/detect"), slicer.detect);
  });

  it.each(slicer.validate.map((c) => [c.name, c] as const))("custom path: %s", async (_name, expected) => {
    const body = expected.name === "no_body" ? {} : { path: expected.path };
    same(await call("POST", "/api/slicer/custom-path/validate", { json: body }), expected);
  });

  it.each(slicer.launch.filter((c) => c.web).map((c) => [c.name, c] as const))("launch: %s", async (_name, expected) => {
    // The output folder is the file storage: `OUT:` names are files that exist there.
    const files: Record<string, string> = {};
    for (const [token, name, bytes] of [["ok", "ok.3mf", 3], ["up", "UP.3MF", 3], ["note", "note.txt", 1]] as const) {
      files[token] = await writeFile(new Uint8Array(bytes), `.${name.split(".")[1]}`);
    }
    const ids: Record<string, string> = {
      ID_PUBLIC: await fileRegistry.registerPath("s", files.ok, "ok.3mf"),
      ID_UPPER: await fileRegistry.registerPath("s", files.up, "UP.3MF"),
      ID_PRIVATE: await fileRegistry.registerPath("s", files.ok, "ok.3mf", { isPublic: false }),
      ID_TXT: await fileRegistry.registerPath("s", files.note, "note.txt"),
    };
    const gone = await writeFile(new Uint8Array(3), ".3mf");
    ids.ID_GONE = await fileRegistry.registerPath("s", gone, "gone.3mf");
    await (await import("../src/engine/storage")).removeFile(gone);
    const request: Record<string, string> = { ...expected.request };
    for (const key of ["file_path", "download_url"]) {
      let value = request[key];
      if (typeof value !== "string") continue;
      for (const [token, id] of Object.entries(ids)) value = value.replace(`{${token}}`, id);
      if (value.startsWith("OUT:")) {
        const name = value.slice(4);
        value = name === "ok.3mf" ? files.ok : name === "UP.3MF" ? files.up : `${getEngineId()}/${name}`;
      } else if (value.startsWith("NOTE:")) value = files.note;
      request[key] = value;
    }
    const answer = await call("POST", "/api/slicer/launch", { json: request });
    same(answer, expected);
    await fileRegistry.clearAll();
  });
});

// ------------------------------------------------------------------------------------------------ cache cleanup

interface FakeNode { name: string; size: number }

/** The folder tree of the oracle as an `OutputDir`. */
function fakeDir(tree: Record<string, number | null> | null): { dir: OutputDir; files: Map<string, number> } {
  const files = new Map(Object.entries(tree ?? {}).filter((item): item is [string, number] => item[1] !== null));
  const entries = (prefix: string): OutputEntry[] => {
    const names = new Map<string, FakeNode & { isFile: boolean }>();
    for (const [path, size] of files) {
      if (!path.startsWith(prefix)) continue;
      const rest = path.slice(prefix.length);
      const first = rest.split("/")[0];
      names.set(first, { name: first, size, isFile: !rest.includes("/") });
    }
    return [...names.values()].map((node) => ({
      name: node.name,
      isFile: node.isFile,
      size: async () => node.size,
      remove: async () => { files.delete(prefix + node.name); },
    }));
  };
  const hasDir = (sub: string) => [...files.keys()].some((path) => path.startsWith(`${sub}/`));
  return {
    files,
    dir: {
      exists: async () => tree !== null,
      isDir: async (sub) => hasDir(sub),
      scan: async (sub) => entries(sub === null ? "" : `${sub}/`),
    },
  };
}

describe("cache cleanup", () => {
  const cache = fixture<{
    cleanup: { name: string; tree: Record<string, number | null> | null; deleted: number; freed: number; remaining: string[] }[];
    referenced: {
      name: string; files: Record<string, number>; registry: string[]; held: string[];
      deleted: number; freed: number; remaining: string[];
    }[];
    endpoint: (Answer & { registry: number; sessions: number; tree: Record<string, number> })[];
    forbidden_origin: Answer;
    constants: { cleanable: string[]; protected: string[]; forbidden_detail: string };
  }>("clear_cache");

  it("keeps the extension and protected lists and the forbidden text", () => {
    expect([...CLEANABLE_EXTENSIONS].sort()).toEqual(cache.constants.cleanable);
    expect([...PROTECTED_FILES].sort()).toEqual(cache.constants.protected);
    expect(CLEAR_CACHE_FORBIDDEN_DETAIL).toBe(cache.constants.forbidden_detail);
    expect(cache.forbidden_origin.body).toEqual({ detail: CLEAR_CACHE_FORBIDDEN_DETAIL });
  });

  it.each(cache.cleanup.map((c) => [c.name, c] as const))("cleanup_output_dir: %s", async (_name, expected) => {
    const { dir, files } = fakeDir(expected.tree);
    expect(await cleanupOutputDir(dir)).toEqual([expected.deleted, expected.freed]);
    expect([...files.keys()].sort()).toEqual(expected.remaining);
  });

  it("answers an empty cleanup like the original", async () => {
    same(await call("POST", "/api/system/clear-cache"), cache.endpoint[0]);
  });

  describe("against the real storage", () => {
    const sizes = new Map<string, number>();

    async function make(size: number, suffix: string): Promise<string> {
      const path = await writeFile(new Uint8Array(size).fill(7), suffix);
      sizes.set(path, size);
      return path;
    }
    async function runOtherEngine<T>(fn: () => Promise<T>): Promise<T> {
      const own = getEngineId();
      setEngineId("other-engine");
      try { return await fn(); } finally { setEngineId(own); }
    }
    async function clean(): Promise<void> {
      await fileRegistry.clearAll();
      await sessionStore.clearAll();
      await transaction(["files", "large_files", "user_files", "kv"], "readwrite", async (tx) => {
        for (const store of ["files", "large_files", "user_files", "kv"] as const) {
          for (const key of await tx.getAllKeys(store)) await tx.delete(store, key);
        }
      });
      for (const path of await listFilePaths()) await (await import("../src/engine/storage")).removeFile(path);
      sizes.clear();
    }
    beforeEach(clean);

    it("counts exactly what was deleted and keeps what must stay", async () => {
      // Registered downloads of two sessions (with different sizes and suffixes), one of them already expired.
      const downloads = [await make(1000, ".3mf"), await make(2000, ".glb"), await make(300, ".png")];
      await fileRegistry.registerPath("s1", downloads[0], "a.3mf");
      await fileRegistry.registerPath("s2", downloads[1], "b.glb", { ttlSeconds: 3600 });
      await fileRegistry.registerPath("s2", downloads[2], "c.png", { ttlSeconds: 1 });
      // Two sessions with temporary files, one without.
      const sessionFiles = [await make(40, ".npz"), await make(50, ".txt")];
      const sessionA = sessionStore.create();
      const sessionB = sessionStore.create();
      sessionStore.create();
      sessionStore.registerTempFile(sessionA, sessionFiles[0]);
      sessionStore.registerTempFile(sessionB, sessionFiles[1]);
      // Files of the output folder: cleanable and not cleanable orphans.
      const orphans = [await make(7, ".3mf"), await make(8, ".png"), await make(9, ".jpg"), await make(11, ".txt")];
      const keptOrphan = await make(13, ".bin");
      // A rebuildable cache that a record points to, a user library file, other data in the database.
      const cached = await make(500, ".3mf");
      await transaction("large_files", "readwrite", (tx) =>
        tx.put("large_files", { key: "solver_cache/x.npz", path: cached, size: 500, updated_at: 1, meta: null }));
      await transaction(["user_files", "kv"], "readwrite", async (tx) => {
        await tx.put("user_files", { path: "materials/a/material.json", data: new Blob(["{}"]), size: 2, mtime: 1 });
        await tx.put("kv", { key: "user_settings.json", value: "{}" });
        await tx.put("kv", { key: "output/lumina_stats.txt", value: "conversions:3\n" });
      });
      const before = new Set(await listFilePaths());

      const answer = await call("POST", "/api/system/clear-cache");
      const after = new Set(await listFilePaths());
      const gone = [...before].filter((path) => !after.has(path));
      const goneBytes = gone.reduce((sum, path) => sum + sizes.get(path)!, 0);
      const body = answer.body as {
        deleted_files: number; freed_bytes: number; message: string;
        details: { registry_cleaned: number; sessions_cleaned: number; output_files_cleaned: number };
      };
      expect(answer.status).toBe(200);
      // Three registry files, two sessions with files (and a third without) and the four cleanable orphans.
      // Nine files were deleted: three registry files, two session files and four orphans.
      expect(body.details).toEqual({ registry_cleaned: 3, sessions_cleaned: 3, output_files_cleaned: 4 });
      expect(body.deleted_files).toBe(gone.length);
      expect(body.deleted_files).toBe(9);
      expect(body.message).toBe("Cache cleared: 9 files deleted");
      // Every file that left the storage is counted, and only those: bytes are equal to the size of the files.
      expect(new Set(gone)).toEqual(new Set([...downloads, ...sessionFiles, ...orphans]));
      expect(body.freed_bytes).toBe(goneBytes);
      expect(body.freed_bytes).toBe(1000 + 2000 + 300 + 40 + 50 + 7 + 8 + 9 + 11);
      // What must stay is still there.
      expect(await fileExists(keptOrphan)).toBe(true);
      expect(await fileExists(cached)).toBe(true);
      expect(await getKv("user_settings.json")).toBe("{}");
      expect(await getKv("output/lumina_stats.txt")).toBe("conversions:3\n");
      expect(await transaction("user_files", "readonly", (tx) => tx.getAll("user_files"))).toHaveLength(1);
      expect(await transaction("large_files", "readonly", (tx) => tx.getAll("large_files"))).toHaveLength(1);
      expect(sessionStore.exists(sessionA)).toBe(false);
      // Running it again deletes nothing.
      expect((await call("POST", "/api/system/clear-cache")).body).toMatchObject({
        deleted_files: 0, freed_bytes: 0,
        details: { registry_cleaned: 0, sessions_cleaned: 0, output_files_cleaned: 0 },
      });
    });

    it("does not touch the files of another open tab, and takes those of closed tabs", async () => {
      const otherPath = await runOtherEngine(() => make(100, ".3mf"));
      const otherOrphan = await runOtherEngine(() => make(10, ".png"));
      await runOtherEngine(() => fileRegistry.registerPath("s-other", otherPath, "o.3mf"));
      const own = await make(5, ".3mf");
      await fileRegistry.registerPath("s-own", own, "own.3mf");
      // The other engine is running while it holds its lock.
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => { release = resolve; });
      const started = new Promise<void>((resolve) => {
        void navigator.locks.request("lumina-engine:other-engine", () => { resolve(); return held; });
      });
      await started;
      try {
        const body = (await call("POST", "/api/system/clear-cache")).body as { freed_bytes: number; deleted_files: number };
        expect(body).toMatchObject({ deleted_files: 1, freed_bytes: 5 });
        expect(await fileExists(otherPath)).toBe(true);
        expect(await fileExists(otherOrphan)).toBe(true);
      } finally {
        release();
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
      // Now the other engine has stopped: its record and its orphan are cleared.
      const body = (await call("POST", "/api/system/clear-cache")).body as {
        details: { registry_cleaned: number; output_files_cleaned: number }; freed_bytes: number;
      };
      expect(body.details).toMatchObject({ registry_cleaned: 1, output_files_cleaned: 1 });
      expect(body.freed_bytes).toBe(110);
      expect(await listFilePaths()).toEqual([]);
    });

    it("leaves unregistered files of this tab alone while a task is running", async () => {
      const result = await make(77, ".3mf");
      const dir = await storageOutputDir(() => true);
      expect(await cleanupOutputDir(dir)).toEqual([0, 0]);
      expect(await fileExists(result)).toBe(true);
      const idle = await storageOutputDir(() => false);
      expect(await cleanupOutputDir(idle)).toEqual([1, 77]);
    });

    it.each(cache.referenced.map((c) => [c.name, c] as const))("keeps files that are still used: %s", async (_name, expected) => {
      const paths = new Map<string, string>();
      for (const [name, size] of Object.entries(expected.files)) {
        paths.set(name, await make(size, name.slice(name.indexOf("."))));
      }
      for (const name of expected.registry) await fileRegistry.registerPath("s", paths.get(name)!, name);
      const result = await withBusyFiles(expected.held.map((name) => paths.get(name)!), async () =>
        cleanupOutputDir(await storageOutputDir(() => false)));
      expect(result).toEqual([expected.deleted, expected.freed]);
      const left = new Set(await listFilePaths());
      expect([...paths].filter(([, path]) => left.has(path)).map(([name]) => name)).toEqual(expected.remaining);
    });

    it("does not delete a file that got a record after the scan", async () => {
      const path = await make(33, ".3mf");
      const dir = await storageOutputDir(() => false);
      await fileRegistry.registerPath("late", path, "late.3mf");
      expect(await cleanupOutputDir(dir)).toEqual([0, 0]);
      expect(await fileExists(path)).toBe(true);
    });

    it("reports the same numbers as the sum of its parts for a direct call", async () => {
      const a = await make(21, ".3mf");
      await fileRegistry.registerPath("s", a, "a.3mf");
      const result = await performCacheCleanup(fileRegistry, sessionStore, await storageOutputDir(() => false));
      expect(result).toEqual({
        registry_cleaned: 1, sessions_cleaned: 0, output_files_cleaned: 0, total_deleted_files: 1, total_freed_bytes: 21,
      });
    });

    it("does not count an output file that something else deleted after the scan", async () => {
      const [first, second, kept] = [await make(5, ".png"), await make(6, ".png"), await make(7, ".png")];
      const dir = await storageOutputDir(() => false);
      await removeFile(first);
      const [, entry] = await dir.scan(null);
      const size = await entry.size();
      await removeFile(second);
      expect(size).toBe(6);
      await expect(entry.remove()).rejects.toBeInstanceOf(FileNotFoundError);
      expect(await cleanupOutputDir(dir)).toEqual([1, 7]);
      expect(await fileExists(kept)).toBe(false);
    });

    // ---- Complete snapshots before and after. Rules: see `gen_services_system.py` (written before this code).

    /** Every file with its size, and every record of the database except the log. */
    async function snapshot(): Promise<{ files: Map<string, number>; data: Map<string, string> }> {
      const files = new Map<string, number>();
      for (const path of await listFilePaths()) files.set(path, (await readFile(path))!.size);
      const data = new Map<string, string>();
      const stores = [
        "kv", "user_files", "large_files", "catalog_cache", "contributions", "feedback_tickets", "workshop",
      ] as const;
      const rows = await transaction([...stores], "readonly", (tx) => Promise.all(stores.map((name) => tx.getAll(name))));
      for (const [index, values] of rows.entries()) data.set(stores[index], JSON.stringify(values));
      return { files, data };
    }

    interface CleanupBody {
      status: string; message: string; deleted_files: number; freed_bytes: number;
      details: { registry_cleaned: number; sessions_cleaned: number; output_files_cleaned: number };
    }

    /** The answers together report exactly the files that are missing now. */
    function expectExact(answers: CleanupBody[], existed: Map<string, number>, after: Map<string, number>): string[] {
      const gone = [...existed].filter(([path]) => !after.has(path));
      expect(answers.reduce((sum, body) => sum + body.deleted_files, 0)).toBe(gone.length);
      expect(answers.reduce((sum, body) => sum + body.freed_bytes, 0)).toBe(gone.reduce((sum, [, size]) => sum + size, 0));
      for (const body of answers) expect(body.message).toBe(`Cache cleared: ${body.deleted_files} files deleted`);
      return gone.map(([path]) => path);
    }

    /** Every registry entry still has its file. */
    async function expectNoBrokenEntries(): Promise<void> {
      const entries = await transaction("files", "readonly", (tx) => tx.getAll<{ path: string }>("files"));
      for (const entry of entries) expect(await fileExists(entry.path)).toBe(true);
    }

    async function send(method: string, path: string, body: RequestBody = null): Promise<{ status: number; body: unknown }> {
      const headers = new Headers(body?.kind === "text" ? { "content-type": "application/json" } : {});
      const response = await handleRequest({
        method, path, query: new URLSearchParams(), headers, body, signal: new AbortController().signal,
      });
      return { status: response.status, body: JSON.parse(response.body as string) as unknown };
    }
    const clearCache = async (): Promise<CleanupBody> => {
      const answer = await send("POST", "/api/system/clear-cache");
      expect(answer.status).toBe(200);
      return answer.body as CleanupBody;
    };

    /** Deleting these files fails while `fn` runs. The in-memory storage keeps the files in a Map. */
    async function withFailingDeletes<T>(paths: Iterable<string>, fn: () => Promise<T>): Promise<T> {
      const failing = new Set(paths);
      const attempts = new Set<unknown>();
      // eslint-disable-next-line @typescript-eslint/unbound-method
      const original = Map.prototype.delete;
      const spy = vi.spyOn(Map.prototype, "delete").mockImplementation(function (this: Map<unknown, unknown>, key) {
        if (failing.has(key as string)) {
          attempts.add(key);
          throw new OSError("injected failure");
        }
        return original.call(this, key);
      });
      try {
        return await fn();
      } finally {
        spy.mockRestore();
        expect(attempts).toEqual(failing);
      }
    }

    async function withBusyFiles<T>(paths: Iterable<string>, fn: () => Promise<T>): Promise<T> {
      const releases = await Promise.all([...paths].map(holdFile));
      try { return await fn(); } finally { for (const release of releases) release(); }
    }

    const full = fixture<{ cases: (Answer & {
      name: string; files: Record<string, number>; registry: string[]; sessions: string[][]; fail: string[];
      missing: string[]; body: CleanupBody; remaining: string[]; gone_files: number; gone_bytes: number;
    })[] }>("clear_cache_full");
    it.each(full.cases.flatMap((c) => [
      ["failing", c.name, c, withFailingDeletes], ["busy", c.name, c, withBusyFiles],
    ] as const))("%s files: %s", async (_kind, _name, expected, withProblem) => {
        const paths = new Map<string, string>();
        for (const [name, size] of Object.entries(expected.files)) {
          paths.set(name, await make(size, name.slice(name.indexOf("."))));
        }
        const at = (name: string) => paths.get(name)!;
        for (const name of expected.registry) await fileRegistry.registerPath("s", at(name), name);
        for (const names of expected.sessions) {
          const id = sessionStore.create();
          for (const name of names) sessionStore.registerTempFile(id, at(name));
        }
        for (const name of expected.missing) await removeFile(at(name));
        const before = await snapshot();
        const answer = await withProblem(expected.fail.map(at), () => call("POST", "/api/system/clear-cache"));
        const after = await snapshot();
        const body = answer.body as CleanupBody;
        expect(answer.status).toBe(expected.status);
        expect(Object.keys(body)).toEqual(Object.keys(expected.body));
        expect(body.status).toBe(expected.body.status);
        expect(body.details).toEqual(expected.body.details);
        expect([...paths].filter(([, path]) => after.files.has(path)).map(([name]) => name)).toEqual(expected.remaining);
        expect([body.deleted_files, body.freed_bytes]).toEqual([expected.gone_files, expected.gone_bytes]);
        expectExact([body], before.files, after.files);
        // The files can be deleted once the problem is over, and then they count.
        const next = await clearCache();
        const last = await snapshot();
        expectExact([next], after.files, last.files);
        expect([...last.files.values()]).toEqual(expected.files["d.bin"] === undefined ? [] : [40]);
      });

    it("keeps files that another tab reads or has a record of, and does not count them", async () => {
      const [busy, shared, own] = [await make(100, ".3mf"), await make(20, ".3mf"), await make(3, ".3mf")];
      const inOtherTab = await runOtherEngine(() => make(1000, ".3mf"));
      for (const path of [busy, shared, own, inOtherTab]) await fileRegistry.registerPath("s", path, "x.3mf");
      const session = sessionStore.create();
      for (const path of [busy, shared, own, inOtherTab]) sessionStore.registerTempFile(session, path);
      await runOtherEngine(() => fileRegistry.registerPath("other", shared, "shared.3mf"));
      let release: () => void = () => undefined;
      await new Promise<void>((resolve) => {
        void navigator.locks.request("lumina-engine:other-engine", () => {
          resolve();
          return new Promise<void>((done) => { release = done; });
        });
      });
      const before = await snapshot();
      const body = await withBusyFiles([busy], clearCache);
      const after = await snapshot();
      release();
      // Upstream e31d78c8: this tab gives up its record of `shared`, which the other tab's record keeps, and the
      // session ends because the records keep its files.
      expect(body).toMatchObject({
        deleted_files: 1, freed_bytes: 3, details: { registry_cleaned: 2, sessions_cleaned: 1, output_files_cleaned: 0 },
      });
      expect(expectExact([body], before.files, after.files)).toEqual([own]);
      await expectNoBrokenEntries();
    });

    it("never deletes user data, even if something also registered its file", async () => {
      const attachment = await make(50, ".png");
      await transaction([
        "kv", "user_files", "large_files", "catalog_cache", "contributions", "feedback_tickets", "workshop",
      ], "readwrite", async (tx) => {
        await tx.put("kv", { key: "user_settings.json", value: '{"language": "en"}' });
        await tx.put("kv", { key: "output/lumina_stats.txt", value: "conversions:3\n" });
        await tx.put("user_files", { path: "lut-preset/Custom/a.png", blob: new Blob(["1"]), size: 1, mtime: 1 });
        await tx.put("large_files", { key: "feedback/t/a.png", path: attachment, size: 50, updated_at: 1, meta: null });
        await tx.put("catalog_cache", { key: "catalog", value: 1 });
        await tx.put("contributions", { key: "queue/1", value: 2 });
        await tx.put("feedback_tickets", { key: "t", created_at: 3 });
        await tx.put("workshop", { key: "module", value: 4 });
      });
      await fileRegistry.registerPath("s", attachment, "a.png");
      sessionStore.registerTempFile(sessionStore.create(), attachment);
      const before = await snapshot();
      const body = await clearCache();
      const after = await snapshot();
      expect(body).toMatchObject({ deleted_files: 0, freed_bytes: 0 });
      expect(after).toEqual(before);
      await transaction(["catalog_cache", "contributions", "feedback_tickets", "workshop"], "readwrite", async (tx) => {
        for (const name of ["catalog_cache", "contributions", "feedback_tickets", "workshop"] as const) {
          for (const key of await tx.getAllKeys(name)) await tx.delete(name, key);
        }
      });
    });

    it("keeps a file that another request of this tab has not registered yet", async () => {
      const orphan = await make(9, ".png");
      let arrived: (path: string) => void = () => undefined;
      let finish: () => void = () => undefined;
      const started = new Promise<string>((resolve) => { arrived = resolve; });
      const gate = new Promise<void>((resolve) => { finish = resolve; });
      setSystemPorts({
        prepareBrowserPreview: async (path: string) => {
          arrived(path);
          await gate;
          return { width: 1, height: 1, converted: null };
        },
      } as unknown as SystemPorts);
      const png = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], "a.png", { type: "image/png" });
      const preview = send("POST", "/api/system/image-preview", { kind: "form", entries: [["file", png]] });
      const path = await started;
      const before = await snapshot();
      const first = await clearCache();
      const after = await snapshot();
      expect(expectExact([first], before.files, after.files)).toEqual([]);
      expect(after.files.has(path)).toBe(true);
      finish();
      const answer = await preview;
      expect(answer.status).toBe(200);
      const id = (answer.body as { preview_url: string }).preview_url.split("/").at(-1)!;
      expect((await fileRegistry.resolve(id))?.path).toBe(path);
      // The tab is idle now: the file without a record and the preview are deleted.
      const second = await clearCache();
      expect(second).toMatchObject({ deleted_files: 2, freed_bytes: 9 + png.size });
      expect((await snapshot()).files.size).toBe(0);
      expect(await fileExists(orphan)).toBe(false);
    });

    it("reports exactly what disappeared while files, settings and counts are being written", async () => {
      for (let round = 0; round < 5; round++) {
        await clean();
        // Also note the files that are created and deleted between the two snapshots.
        const existed = new Map<string, number>();
        // eslint-disable-next-line @typescript-eslint/unbound-method
        const set = Map.prototype.set;
        const spy = vi.spyOn(Map.prototype, "set").mockImplementation(function (this: Map<unknown, unknown>, key, value) {
          if (value instanceof File && typeof key === "string") set.call(existed, key, value.size);
          return set.call(this, key, value) as Map<unknown, unknown>;
        });
        try {
          for (let i = 0; i < 10; i++) {
            await fileRegistry.registerPath("s", await make(100 + i, ".3mf"), "a.3mf");
            sessionStore.registerTempFile(sessionStore.create(), await make(200 + i, ".npz"));
            await make(300 + i, ".png");
          }
          const before = await snapshot();
          expect(before.files).toEqual(existed);
          setSystemPorts({
            prepareBrowserPreview: async () => ({ width: 1, height: 1, converted: null }),
          } as unknown as SystemPorts);
          const pause = (i: number) => new Promise((resolve) => setTimeout(resolve, (i * 7 + round) % 23));
          const writers = Array.from({ length: 40 }, async (_, i) => {
            await pause(i);
            if (i % 4 === 0) return send("POST", "/api/system/settings", { kind: "text", text: JSON.stringify({ language: "en" }) });
            if (i % 4 === 1) return Stats.increment("conversions");
            if (i % 4 === 2) return fileRegistry.registerPath("new", await writeFile(new Uint8Array(1000 + i), ".bin"));
            const file = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], "a.png", { type: "image/png" });
            return send("POST", "/api/system/image-preview", { kind: "form", entries: [["file", file]] });
          });
          const answers = await Promise.all([
            clearCache(), clearCache(), ...[3, 8, 15].map(async (delay) => { await pause(delay); return clearCache(); }),
          ]);
          for (const result of await Promise.all(writers)) {
            if (typeof result === "object") expect(result.status).toBe(200);
          }
          answers.push(await clearCache());
          const after = await snapshot();
          expect(existed.size).toBe(before.files.size + 20);
          expectExact(answers, existed, after.files);
          expect(answers.some((body) => body.deleted_files > 0)).toBe(true);
          expect(JSON.parse((await getKv("user_settings.json"))!)).toMatchObject({ language: "en" });
          expect((await Stats.getAll()).conversions).toBe(10);
          await expectNoBrokenEntries();
        } finally {
          spy.mockRestore();
        }
      }
    });
  });
});

void jsonResponse;
