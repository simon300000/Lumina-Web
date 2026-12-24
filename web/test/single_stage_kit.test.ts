// SPDX-License-Identifier: AGPL-3.0-only
// Compares core/single_stage/kit.ts with Python (tests/fixtures/services/kit/cases.json from
// tools/oracle/gen_services_kit.py).
//
// Rules, fixed before the first Web run (copied from the generator; they may only become stricter):
// - errors: same Python type name and the same text;
// - exporter arguments: slot_names, preview_colors, settings, color_mode, printer_id, slicer, nozzle_size,
//   device_profile_id, build_plate_id, cover_source and material_types (ordered pairs) exact; the base name of
//   output_path exact (Web writes to a storage path);
// - the scene given to the exporter: geometry names and order, float64 vertices (identical bytes, SHA-256), int32
//   faces in order (SHA-256), vertex and face counts, face colours (identical bytes, SHA-256), and metadata entries
//   whose values are str/int/float/bool: exact;
// - the 3MF inside the kit: threemf_common.describe() exact (every member except PNG is identical bytes; PNG
//   pixels identical; member order, method, time and flags identical; L1 watermark and L2 flag identical);
// - the kit ZIP: member names and order, compression method, size and SHA-256 of each member, and the text of the
//   text members (manifest.json, README, placeholder, colorchecker files): exact. Not compared: member times,
//   flag bits, external attributes and the compressed bytes (upstream uses the file times and a seekable
//   zipfile.ZipFile; Web streams the ZIP with data descriptors);
// - the manifest file (result.manifest_path): text exact; the file names of zip_path and manifest_path exact;
// - preview_image: mode, width, height and SHA-256 of the pixel bytes exact;
// - _compose_preview_grid: mode, size and SHA-256 of the pixel bytes exact (labels use the default font);
// - helpers (_sanitize_token, _parse_hex_rgb, _resolve_rgb, _resolve_substrate_rgb, _format_hex_rgb,
//   _build_shared_stage_entry, _build_stage_matrix, _build_preview_lookup): exact;
// - result.jobs and result.message: exact.
// Stricter here: the number of UUIDs the writer used is exact; Web leaves no file of a failed kit behind.
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  type SingleStageKitResult, buildSharedStageEntry, buildStageMatrix, composePreviewGrid, formatHexRgb,
  generateSingleStageKit, parseHexRgb, PREVIEW_LOOKUP, resolveColorcheckerBundle, resolveRgb, resolveSubstrateRgb,
  sanitizeToken, singleStageSpec,
} from "../src/core/single_stage/kit.ts";
import { paletteEntry } from "../src/config/lut_metadata.ts";
import { serializeError } from "../src/engine/errors.ts";
import { listFilePaths, readFileBytes } from "../src/engine/storage.ts";
import { Image } from "../src/lib/pillow_image.ts";
import { toNumber } from "../src/lib/python_json.ts";
import { openZipFile } from "../src/lib/zip_file.ts";
import { fixtureLoads } from "./support/threemf.ts";
import { METADATA_DATE, describePackage, fixedUuids, installMachineRegistry } from "./support/threemf_package.ts";

const captured = vi.hoisted(() => ({ calls: [] as any[] }));

vi.mock("../src/utils/bambu_3mf_writer.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/utils/bambu_3mf_writer.ts")>();
  return {
    ...original,
    exportSceneWithBambuMetadata: (options: any) => {
      captured.calls.push(describeExport(options));
      return original.exportSceneWithBambuMetadata({ ...options, metadataDate: METADATA_DATE });
    },
  };
});

/**
 * Known differences (handoff-calibration-kit.md, "已知差异"): case → the compared parts that differ.
 * Every kit that is written has a 3MF whose top_1.png and pick_1.png thumbnails are encoded 1 byte shorter
 * (same pixels: the 3MF description, which compares PNG by pixels, is identical), so the size and SHA-256 of the
 * 3MF member of the ZIP differ. This is the PNG difference that the 3MF writer's own rules accept.
 */
const ZIP_3MF_BYTES = ["zip"];
const KNOWN_SPECIAL: Record<string, string[]> = {
  // Upstream writes the template folder into the parent of its work directory (and puts the work directory's
  // files twice into the ZIP); Web refuses a substrate_id that leaves the work directory.
  parent_substrate: ["outcome"],
  // Upstream's text names the volume; Web says "browser storage". Same type (ExportStorageError).
  long_token_substrate: ["error_text"],
};

const sha256 = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");
const bytesOf = (array: ArrayBufferView): Uint8Array => new Uint8Array(array.buffer, array.byteOffset, array.byteLength);

function describeExport(options: any): any {
  const scene = [...options.scene.geometry].map(([name, mesh]: [string, any]) => {
    const bounds = mesh.bounds;
    return {
      name,
      vertex_count: mesh.vertexCount,
      face_count: mesh.faceCount,
      vertices_sha256: sha256(bytesOf(Float64Array.from(mesh.vertices))),
      faces_sha256: sha256(bytesOf(Int32Array.from(mesh.faces))),
      face_colors_sha256: sha256(mesh.visual.faceColors),
      bounds: [bounds.slice(0, 3), bounds.slice(3)],
      metadata: Object.fromEntries(Object.entries(mesh.metadata as Record<string, unknown>)
        .filter(([, value]) => ["string", "number", "boolean"].includes(typeof value))),
    };
  });
  return {
    output_name: String(options.outputPath).split("/").at(-1),
    slot_names: [...options.slotNames],
    preview_colors: [...options.previewColors].map(([name, color]: [string, number[]]) => [name, [...color]]),
    settings: options.settings,
    color_mode: options.colorMode,
    printer_id: options.printerId,
    slicer: options.slicer,
    nozzle_size: options.nozzleSize ?? null,
    device_profile_id: options.deviceProfileId ?? null,
    build_plate_id: options.buildPlateId ?? null,
    cover_source: options.coverSource ?? null,
    material_types: [...options.materialTypes],
    scene,
  };
}

const reference = fixtureLoads("services/kit/cases.json") as any;
const plain = (value: unknown): any => JSON.parse(JSON.stringify(value, (_key, item) =>
  (item !== null && typeof item === "object" && "value" in item && Object.keys(item).length === 1 ? item.value : item)));

const BUNDLE_JSON_TEXT = '{"name": "ColorChecker test", "patches": [[0.1, 0.2, 0.3]]}\n';
const BUNDLE_DESC_TEXT = "Test ColorChecker description.\nZweite Zeile ü\n";

/** The Python name of a registered error; JavaScript errors are bugs and keep a "js:" prefix. */
function errorType(error: unknown): string {
  const registered = serializeError(error).registered;
  return registered === null ? `js:${(error as Error)?.name}` : registered.split(".").at(-1)!;
}

async function describeKitZip(path: string): Promise<any[]> {
  const zip = await openZipFile(new Blob([await readFileBytes(path)]));
  const members: any[] = [];
  for (const info of zip.entries) {
    const data = await zip.read(info.name);
    const entry: any = { name: info.name, method: info.method, size: data.length, sha256: sha256(data) };
    if (info.name.endsWith(".3mf")) entry.package = await describePackage(new Uint8Array(data));
    else if (info.name.endsWith(".json") || info.name.endsWith(".txt")) entry.text = new TextDecoder().decode(data);
    members.push(entry);
  }
  return members;
}

/** Paths where two JSON-like values differ (at most 20), for readable failures. */
function differencesOf(web: unknown, python: unknown, path = "", out: string[] = []): string[] {
  if (out.length >= 20 || isDeepStrictEqual(web, python)) return out;
  if (web !== null && python !== null && typeof web === "object" && typeof python === "object" &&
    Array.isArray(web) === Array.isArray(python)) {
    const keys = new Set([...Object.keys(web), ...Object.keys(python)]);
    for (const key of keys) differencesOf((web as any)[key], (python as any)[key], `${path}/${key}`, out);
    return out;
  }
  out.push(`${path}: web ${JSON.stringify(web)?.slice(0, 200)} python ${JSON.stringify(python)?.slice(0, 200)}`);
  return out;
}

interface Outcome {
  /** Compared part → the paths that differ. */
  differences: Record<string, string[]>;
  /** "Type: text" of the Web error. */
  webError?: string;
}

async function runCase(item: any): Promise<Outcome> {
  captured.calls.length = 0;
  const uuids = fixedUuids();
  const kwargs = { ...plain(item.kwargs) };
  if (typeof kwargs.substrate_id === "string") kwargs.substrate_id = kwargs.substrate_id.replace("<U+D800>", "\ud800");
  if ("layer_height_mm" in item.kwargs) kwargs.layer_height_mm = toNumber(item.kwargs.layer_height_mm);
  const spec = item.spec === null ? undefined : singleStageSpec(item.spec);
  const bundle = async (): Promise<[Uint8Array | null, Uint8Array | null]> => {
    if (item.bundle === "none") return resolveColorcheckerBundle();
    const json = new TextEncoder().encode(BUNDLE_JSON_TEXT);
    return [json, item.bundle === "both" ? new TextEncoder().encode(BUNDLE_DESC_TEXT) : null];
  };
  const before = new Set(await listFilePaths());
  const differences: Outcome["differences"] = {};
  const compare = (part: string, web: unknown, python: unknown) => {
    if (!isDeepStrictEqual(web, python)) differences[part] = differencesOf(web, python);
  };
  let result: SingleStageKitResult;
  try {
    result = await generateSingleStageKit(
      { palette: item.palette.map((entry: any) => paletteEntry(plain(entry))), spec, ...kwargs },
      { now: () => new Date(2026, 0, 2, 3, 4, 5), uuid4: uuids.next, resolveColorcheckerBundle: bundle },
    );
  } catch (error) {
    const webError = `${errorType(error)}: ${(error as Error).message}`;
    if (!item.error) {
      differences.outcome = [`web ${webError}`, "python: success"];
      return { differences, webError };
    }
    compare("error_type", errorType(error), item.error[0]);
    compare("error_text", (error as Error).message, item.error[1]);
    compare("exporter", captured.calls, plain(item.exporter));
    compare("uuid_count", uuids.count(), item.uuid_count);
    compare("files_left", [...await listFilePaths()].filter((path) => !before.has(path)), []);
    return { differences, webError };
  }
  if (item.error) {
    differences.outcome = ["web: success", `python ${item.error.join(": ")}`];
    return { differences };
  }
  const expected = item.result;
  compare("uuid_count", uuids.count(), item.uuid_count);
  compare("exporter", captured.calls, plain(item.exporter));
  compare("zip_name", result.zip_filename, expected.zip_name);
  compare("manifest_name", result.manifest_filename, expected.manifest_name);
  compare("manifest_text", new TextDecoder().decode(await readFileBytes(result.manifest_path)), expected.manifest_text);
  compare("zip", await describeKitZip(result.zip_path), plain(expected.zip));
  const preview = result.preview_image;
  compare("preview", { mode: preview.channels === 3 ? "RGB" : String(preview.channels),
    size: [preview.width, preview.height], sha256: sha256(preview.data) }, expected.preview);
  compare("jobs", result.jobs, expected.jobs);
  compare("message", result.message, expected.message);
  // The 3MF of the work directory is removed; only the ZIP and the manifest are new.
  compare("files_left", [...await listFilePaths()].filter((path) => !before.has(path)).sort(),
    [result.zip_path, result.manifest_path].sort());
  return { differences };
}

const outcomes = new Map<string, Outcome>();

beforeAll(async () => {
  installMachineRegistry();
  for (const item of reference.cases) outcomes.set(item.name, await runCase(item));
}, 600_000);

const knownDifferences = (): Record<string, string[]> => Object.fromEntries(reference.cases.map((item: any) => [
  item.name, KNOWN_SPECIAL[item.name] ?? (item.error ? [] : ZIP_3MF_BYTES),
]).filter(([, parts]: [string, string[]]) => parts.length > 0));

describe("generate_single_stage_kit", () => {
  for (const item of reference.cases) {
    const known = knownDifferences()[item.name] ?? [];
    if (known.length > 0) {
      it.skip(`known differences: ${item.name}`, () => {
        expect(outcomes.get(item.name)!.differences).toEqual({});
      });
    }
    // Everything else of the case is compared in full.
    it(item.name, () => {
      const rest = Object.fromEntries(Object.entries(outcomes.get(item.name)!.differences)
        .filter(([part]) => !known.includes(part)));
      expect(rest).toEqual({});
    });
  }

  it("has exactly the known differences", () => {
    const actual = Object.fromEntries([...outcomes].filter(([, outcome]) => Object.keys(outcome.differences).length > 0)
      .map(([name, outcome]) => [name, Object.keys(outcome.differences).sort()]));
    expect(actual).toEqual(knownDifferences());
  });

  it("the ZIP differs only in the bytes of the 3MF member (its description is identical)", () => {
    for (const [name, outcome] of outcomes) {
      const zip = outcome.differences.zip;
      if (zip === undefined) continue;
      expect([name, zip.map((line) => line.split(":")[0])]).toEqual([name, ["/0/size", "/0/sha256"]]);
    }
  });

  it("long_token_substrate is the same ExportStorageError", () => {
    const outcome = outcomes.get("long_token_substrate")!;
    expect(Object.keys(outcome.differences)).toEqual(["error_text"]);
    expect(outcome.webError).toBe("ExportStorageError: Could not save the 3MF on browser storage (replace).");
  });

  it("parent_substrate is refused with a ValueError", () => {
    expect(outcomes.get("parent_substrate")!.webError)
      .toBe("ValueError: Single-stage kit path leaves the work directory: dataset_template/../Sample/PUT_PHOTOS_AND_LABELME_JSON_HERE.txt");
  });
});

describe("kit helpers", () => {
  const helpers = reference.helpers;
  const entryOf = (item: any) => paletteEntry(plain(item));

  it("_resolve_colorchecker_bundle finds no bundle, as in the upstream copy", async () => {
    expect(await resolveColorcheckerBundle()).toEqual([null, null]);
    expect(plain(helpers.real_bundle)).toEqual([null, null]);
  });

  it("_sanitize_token", () => {
    for (const [value, expected] of helpers.sanitize) expect([value, sanitizeToken(value)]).toEqual([value, expected]);
  });

  it("_parse_hex_rgb", () => {
    for (const [value, expected] of helpers.parse_hex) expect([value, parseHexRgb(value)]).toEqual([value, plain(expected)]);
  });

  it("_format_hex_rgb", () => {
    for (const [rgb, expected] of helpers.format_hex) expect(formatHexRgb(plain(rgb))).toBe(expected);
  });

  it("_PREVIEW_LOOKUP", () => {
    expect([...PREVIEW_LOOKUP].map(([key, value]) => [key, [...value]])).toEqual(plain(helpers.preview_lookup));
  });

  it("_resolve_rgb", () => {
    for (const [item, expected] of helpers.resolve_rgb) expect([item, resolveRgb(entryOf(item))]).toEqual([item, plain(expected)]);
  });

  it("_resolve_substrate_rgb", () => {
    const palette = helpers.resolve_rgb.map(([item]: any[]) => entryOf(item));
    for (const [sid, name, expected] of helpers.resolve_substrate) {
      expect([sid, name, resolveSubstrateRgb(sid, name, palette)]).toEqual([sid, name, plain(expected)]);
    }
  });

  it("_build_shared_stage_entry", () => {
    for (const [palette, sid, name, fallback, expected] of helpers.shared_entry) {
      const result = buildSharedStageEntry(palette.map(entryOf), sid, name, fallback);
      expect(result).toEqual(plain(expected));
    }
  });

  it("_build_stage_matrix", () => {
    for (const item of helpers.stage_matrix) {
      const values = { ...item.spec };
      const matrix = buildStageMatrix(singleStageSpec(values));
      const shape = [matrix.layers, matrix.height, matrix.width];
      const head = new TextEncoder().encode(`<i2|${shape.join(",")}|`);
      const digest = sha256(new Uint8Array([...head, ...bytesOf(matrix.data)]));
      expect({ shape, dtype: "int16", digest }).toEqual({ shape: item.shape, dtype: item.dtype, digest: item.digest });
    }
  });
});

describe("_compose_preview_grid", () => {
  function makeImage(spec: string): Image {
    const [width, height] = spec.slice(1).split("x").map(Number) as [number, number];
    if (spec[0] === "s") return Image.new("RGB", width, height, [(width * 9) % 256, 120, height]);
    const data = new Uint8Array(width * height * 3);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        for (let c = 0; c < 3; c++) data[(y * width + x) * 3 + c] = (x * 7 + y * 3 + c * 50) % 256;
      }
    }
    return Image.fromArray({ data, width, height, channels: 3 });
  }

  for (const grid of reference.grids) {
    it(grid.name, async () => {
      const options = plain(grid.options);
      const image = await composePreviewGrid(grid.items.map(([label, spec]: [string, string]) => [label, makeImage(spec)]), {
        tilePadding: options.tile_padding, labelHeight: options.label_height, columns: options.columns,
      });
      const raster = image.load();
      expect({ mode: image.mode, size: [image.width, image.height], sha256: sha256(bytesOf(raster.data)) })
        .toEqual(grid.image);
    });
  }
});
