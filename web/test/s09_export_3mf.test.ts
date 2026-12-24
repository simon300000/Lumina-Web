// SPDX-License-Identifier: AGPL-3.0-only
// Compares S09 and core/print_layers.ts with Python (tests/fixtures/s09_export/cases.json.gz from
// tools/oracle/gen_s09_export.py). The exporter itself is compared in bambu_3mf_writer.test.ts.
//
// Rules, committed before the first Web run (mesh_vertices_mm allows 1e-9 mm; these are stricter):
// - the meshes in the scene after S09, also after an error: names, order, float64 coordinates (identical
//   bytes, so even -0 and 0 differ; NaN is at the same places), faces and their order, metadata, part ranges: exact;
// - 3MF files: the rules of bambu_3mf_writer.test.ts (all content except PNG bytes is identical, so the
//   float32 coordinates are too), the projects in an outer ZIP and their compression method, warnings;
// - the context: the new keys, the error text, timing keys and transform metadata are exact. Web also
//   sets `out_filename`: `out_path` is a storage path, and the name in the original `out_path` must be
//   the same as `out_filename`;
// - calls of the keychain check and the file name function, progress calls, number of UUIDs: exact;
// - log calls: level, text and all fields are exact, except for measured times. Web also passes `error`,
//   which adds the stack trace of Python's `log.exception`;
// - arguments of the exporter: exact, without the `scene`. Integers and floats are not distinguished
//   here, because the results above show that they are used in the same way;
// - errors: same type and text; only the directory in a file-not-found message may differ. The exporter's
//   ValueError, TypeError, RuntimeError and OSError (and subclasses) are caught. All other errors are
//   passed on, and so are JavaScript's own errors, because they are bugs and not Python errors;
// - the original meshes are shared: neither their arrays nor their metadata may change;
// - `print_layers` and the `:g` text: exact.
import { gunzipSync } from "fflate";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryTemplateStore, importTemplate, setTemplateStore } from "../src/core/custom_3mf_templates.ts";
import * as coreErrors from "../src/core/errors.ts";
import { run } from "../src/core/pipeline/s09_export_3mf.ts";
import { resolveCoatingHeightMm, resolveLayerHeightMm } from "../src/core/print_layers.ts";
import * as errors from "../src/engine/errors.ts";
import { readFile, readFileBytes, writeFile } from "../src/engine/storage.ts";
import { formatGeneral } from "../src/lib/py_builtins.ts";
import { readExportWarnings } from "../src/utils/slicer_3mf_writer.ts";
import { loadFatcat } from "../src/wasm/fatcat.ts";
import { buildScene, describeOutput, describeScene } from "./support/s09_export.ts";
import { fixtureBytes } from "./support/threemf.ts";
import { METADATA_DATE, fixedUuids, installMachineRegistry } from "./support/threemf_package.ts";

const state = vi.hoisted(() => ({
  log: [] as [string, string, Record<string, unknown>][],
  exporter: null as null | ((options: any) => Promise<string>),
}));

vi.mock("../src/api/structured_logging.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/api/structured_logging.ts")>();
  const record = (level: string) => (message: string, extra: Record<string, unknown> = {}) => {
    state.log.push([level, message, extra]);
  };
  return {
    ...original,
    getLogger: (name: string) => (name === "core.pipeline.s09_export_3mf"
      ? { debug: record("debug"), info: record("info"), warning: record("warning"), error: record("error") }
      : original.getLogger(name)),
  };
});

vi.mock("../src/utils/slicer_3mf_writer.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/utils/slicer_3mf_writer.ts")>();
  return {
    ...original,
    exportSceneWithSlicerMetadata: (options: any) =>
      (state.exporter ?? original.exportSceneWithSlicerMetadata)(options),
  };
});

const reference = JSON.parse(
  new TextDecoder().decode(gunzipSync(fixtureBytes("s09_export/cases.json.gz"))),
) as any;
let coverPath = "";

function normalize(value: unknown): unknown {
  if (typeof value !== "string") return value;
  return value.replaceAll(coverPath, "<cover>").replace(/^export_3mf done: \d+\.\d{3}s$/, "export_3mf done: <time>")
    .replace(/'[^']*\/([0-9a-f]{32}\.json)'/, "'$1'");
}

const normalizeLog = (lines: any[]): any[] => lines.map(([level, message, { error: _, ...extra }]) => [
  level, normalize(message), Object.fromEntries(Object.entries(extra).map(([key, value]) => [key, normalize(value)])),
]);

const toMap = (value: any): any =>
  (value !== null && typeof value === "object" ? new Map(Object.entries(value)) : value);

/** `make_context` of tools/oracle/gen_s09_export.py. */
function makeContext(scene: any[], values: any): any {
  const ctx: any = {
    scene: buildScene(scene), valid_slot_names: scene.map((item) => item.name),
    color_mode: "4-Color", image_path: "images/My photo.v2.png", modeling_mode: "pixel",
    target_w: 100, pixel_scale: 0.42, ...values,
    preview_colors: new Map(values.preview_colors ?? scene.map((_, i) => [i, [200 - i * 20, 30 * i, 10, 255]])),
  };
  for (const key of ["material_types", "native_filament_profiles"]) if (key in ctx) ctx[key] = toMap(ctx[key]);
  if (ctx.cover_source_path === "<cover>") ctx.cover_source_path = coverPath;
  if (ctx._preview) {
    const [height, width] = ctx._preview;
    const pixels = Array.from({ length: height * width }, (_, i) => [i % width, Math.floor(i / width)] as const);
    ctx.matched_rgb = {
      data: Uint8Array.from(pixels.flatMap(([x, y]) => [x * 7 + y * 3, x * 5, y * 11])), width, height, channels: 3,
    };
    ctx.mask_solid = { dtype: "bool", shape: [height, width], data: Uint8Array.from(pixels, ([x, y]) => +((x + y) % 5 !== 0)) };
    delete ctx._preview;
  }
  for (const key of values._remove ?? []) delete ctx[key];
  delete ctx._remove;
  return ctx;
}

function makeDependencies(values: any, uuid4?: () => string): { calls: any[]; dependencies: any } {
  const calls: any[] = [];
  return {
    calls,
    dependencies: {
      generateModelFilename: (baseName: string, modelingMode: string, colorMode: string) => {
        calls.push(["name", baseName, modelingMode, colorMode]);
        return `${baseName}_Lumina.3mf`;
      },
      validateKeychainExport: (scene: any, options: { separateBacking: boolean }) => {
        calls.push(["keychain", [...scene.geometry.keys()], options.separateBacking]);
        if (values.keychain_error === "detached") throw coreErrors.KeychainPlacementError.detached();
        if (values.keychain_error === "blocked") throw coreErrors.KeychainPlacementError.blocked();
      },
      uuid4,
      metadataDate: METADATA_DATE,
    },
  };
}

async function execute(item: any): Promise<any> {
  const values = structuredClone(item.ctx);
  const ctx = makeContext(item.scene, values);
  const progress: any[] = [];
  if (values.progress) ctx.progress = (value: number, text: string) => progress.push([value, text]);
  const before = new Set(Object.keys(ctx));
  const uuids = fixedUuids();
  const { calls, dependencies } = makeDependencies(values, uuids.next);
  const result: any = {};
  try {
    expect(await run(ctx, dependencies)).toBe(ctx);
    result.uuid_count = uuids.count();
  } catch (error: any) {
    if (!("type" in (item.expected.raised ?? {}))) throw error;
    result.raised = { type: error.name, message: normalize(error.message) };
  }
  expect("out_filename" in ctx).toBe("out_path" in ctx);
  result.new_keys = Object.keys(ctx).filter((key) => !before.has(key) && key !== "out_filename").sort();
  result.error = normalize(ctx.error ?? null);
  if ("out_path" in ctx) {
    result.file_name = ctx.out_filename;
    result.output = await describeOutput(await readFileBytes(ctx.out_path), ctx.out_filename.endsWith(".zip"));
    result.warnings = await readExportWarnings((await readFile(ctx.out_path))!);
  }
  result._hifi_timings = "_hifi_timings" in ctx
    ? Object.fromEntries(Object.entries(ctx._hifi_timings).map(
      ([key, value]) => [key, key === "export_3mf_s" ? (typeof value === "number" ? "<time>" : value) : value],
    ))
    : null;
  if (ctx.cloisonne_bed_to_artwork) result.bed_to_artwork = ctx.cloisonne_bed_to_artwork.map((value: number) => value + 0);
  result.export_transform_metadata = ctx.export_transform_metadata ?? null;
  result.scene = "scene" in ctx ? describeScene(ctx.scene) : null;
  return { ...result, calls, progress, log: normalizeLog(state.log) };
}

function expected(item: any): any {
  const result = { ...item.expected, log: normalizeLog(item.expected.log), error: normalize(item.expected.error) };
  if (result.raised) result.raised = { ...result.raised, message: normalize(result.raised.message) };
  return result;
}

beforeAll(async () => {
  installMachineRegistry();
  await loadFatcat();
  setTemplateStore(new MemoryTemplateStore());
  for (const [index, { file, slicer, id }] of (reference.templates as any[]).entries()) {
    await importTemplate(new Blob([fixtureBytes(`threemf/templates/${file}`)]), `Template ${index}`, {
      slicerHint: slicer, idFactory: () => id,
    });
  }
  coverPath = await writeFile(new Uint8Array(Buffer.from(reference.cover, "base64")), ".png");
});

beforeEach(() => {
  state.log.length = 0;
  state.exporter = null;
});

describe("S09", () => {
  const groups = new Map<string, any[]>();
  for (const item of reference.cases) {
    const group = item.name.split(" ")[0];
    groups.set(group, [...(groups.get(group) ?? []), item]);
  }
  it("has all cases", () => {
    expect(reference.cases.length).toBe(274);
    const slicers = new Set(reference.cases.filter((item: any) => item.name.startsWith("slicer ")
      && item.expected.output).map((item: any) => item.ctx.slicer));
    expect(slicers.size).toBe(8);
  });
  for (const [group, items] of groups) {
    it(`${group} (${items.length})`, async () => {
      for (const item of items) {
        state.log.length = 0;
        expect({ name: item.name, ...await execute(item) }).toEqual({ name: item.name, ...expected(item) });
      }
    }, 120_000);
  }

  it("does not change shared meshes", async () => {
    const item = reference.cases.find((entry: any) => entry.name.startsWith("transform zeros 单面 True"));
    const ctx = makeContext(item.scene, { ...item.ctx });
    const meshes = [...ctx.scene.geometry.values()];
    const before = describeScene(ctx.scene);
    const copy = { geometry: new Map(ctx.scene.geometry) } as any;
    for (const mesh of meshes) for (const array of [mesh.vertices, mesh.faces]) expect(array.length).toBeGreaterThan(0);
    await run(ctx, makeDependencies({}).dependencies);
    expect(describeScene(copy)).toEqual(before);
    [...ctx.scene.geometry.values()].forEach((mesh: any, index) => {
      expect(mesh).not.toBe(meshes[index]);
      expect(mesh.metadata).toEqual(meshes[index].metadata);
    });
  });
});

it(`passes the same arguments to the exporter (${reference.arguments.length})`, async () => {
  const snake = (key: string): string => (key === "custom3mfTemplateId" ? "custom_3mf_template_id"
    : key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`));
  for (const item of reference.arguments) {
    let received: any = {};
    state.exporter = async (options) => {
      received = Object.fromEntries(Object.entries(options)
        .filter(([key]) => !["scene", "previewColors", "uuid4", "metadataDate"].includes(key))
        .map(([key, value]) => [snake(key), value instanceof Map ? Object.fromEntries(value) : value ?? null]));
      return "engine/stored";
    };
    const ctx = makeContext(item.scene, item.ctx);
    let raised: any = null;
    try {
      await run(ctx, makeDependencies({}).dependencies);
    } catch (error: any) {
      if (!item.raised) throw error;
      raised = { type: error.name, message: error.message };
    }
    expect({
      ctx: item.ctx, arguments: received, file_name: ctx.out_filename ?? null, error: ctx.error ?? null, raised,
    }).toEqual({
      ctx: item.ctx, arguments: item.arguments, file_name: item.file_name, error: item.error, raised: item.raised,
    });
    if (!raised) expect(ctx.out_path).toBe("engine/stored");
  }
});

describe("errors of the exporter", () => {
  function create(item: any): Error {
    const { type, args } = item;
    if (type === "NativeMaterialSelectionError") {
      return new coreErrors.NativeMaterialSelectionError({ ready: false, issues: [] });
    }
    const name = type === "TypeError" ? "PyTypeError" : type;
    const errorClass = (errors as any)[name] ?? (coreErrors as any)[name];
    return args.length > 1 ? new errorClass(...args) : new errorClass(item.type === "KeyError" ? "key" : args[0] ?? "");
  }

  for (const [index, item] of (reference.raised as any[]).entries()) {
    it(`${item.type} ${index}`, async () => {
      const error = create(item);
      expect({ type: error.name, message: error.message }).toEqual({ type: item.type, message: item.message });
      state.exporter = () => Promise.reject(error);
      const ctx = makeContext(reference.arguments[0].scene, {});
      const before = new Set(Object.keys(ctx));
      const result = await run(ctx, makeDependencies({}).dependencies).catch((value: unknown) => value);
      expect(result).toBe(item.raised ? error : ctx);
      expect(ctx.error ?? null).toBe(item.error);
      expect(Object.keys(ctx).filter((key) => !before.has(key))).toEqual(item.new_keys);
      const logged = state.log.filter(([level]) => level === "error");
      expect(normalizeLog(logged)).toEqual(item.log);
      if (!item.raised) expect(logged[0]![2].error).toBe(error);
    });
  }

  for (const error of [new TypeError("bug"), new RangeError("bug"), new SyntaxError("bug"), new Error("bug")]) {
    it(`passes on JavaScript's ${error.name}`, async () => {
      state.exporter = () => Promise.reject(error);
      const ctx = makeContext(reference.arguments[0].scene, {});
      await expect(run(ctx, makeDependencies({}).dependencies)).rejects.toBe(error);
      expect("error" in ctx).toBe(false);
      expect(state.log.some(([level]) => level === "error")).toBe(false);
    });
  }
});

it("resolves layer and coating heights like Python", () => {
  expect(reference.layers.length).toBeGreaterThan(200);
  for (const { ctx, value, text } of reference.layers) {
    const actual = resolveLayerHeightMm(ctx);
    expect({ ctx, value: actual, text: formatGeneral(actual) }).toEqual({ ctx, value, text });
  }
  for (const [value, height] of reference.coatings) {
    expect([value, resolveCoatingHeightMm(value)]).toEqual([value, height]);
  }
  expect(resolveCoatingHeightMm(undefined)).toBe(0.08);
});
