// SPDX-License-Identifier: AGPL-3.0-only
/** Reads and compares 3MF projects saved by Bambu Studio. Only for small test files. */
import { createHash } from "node:crypto";
import { decodePng } from "../../src/lib/pillow_cover_ops.ts";
import { pyJsonDumps, pyJsonLoads } from "../../src/lib/python_json.ts";
import { type XmlElement, parseXml } from "../../src/lib/xml_stream.ts";
import { openZipFile } from "../../src/lib/zip_file.ts";
import { closeTimes } from "./gcode.ts";

const CORE = "{http://schemas.microsoft.com/3dmanufacturing/core/2015/02}";
export const GCODE_PATH = "Metadata/plate_1.gcode";
const PROJECT_PATH = "Metadata/project_settings.config";
const MODEL_SETTINGS_PATH = "Metadata/model_settings.config";
const RANGES_PATH = "Metadata/layer_config_ranges.xml";

export interface SavedMesh {
  vertices: number[];
  triangles: number[];
}

export interface SavedPart {
  name: string;
  /** From 1, like the filament numbers in Bambu Studio. */
  extruder: string;
}

export interface SavedProject {
  files: Map<string, Uint8Array>;
  project: Record<string, any>;
  parts: SavedPart[];
  meshes: SavedMesh[];
  /** The transform of every build item and component, in the order of the files and elements. */
  transforms: number[][];
  ranges: string | null;
}

const metadata = (element: XmlElement, key: string): string | undefined =>
  element.findAll("metadata").find((item) => item.get("key") === key)?.get("value");

export async function readSavedProject(blob: Blob): Promise<SavedProject> {
  const source = await openZipFile(blob);
  if (new Set(source.names).size !== source.names.length) throw new Error("duplicate names in the 3MF");
  const files = new Map<string, Uint8Array>();
  // Reading an entry also checks its size and CRC.
  for (const name of source.names) if (!name.endsWith("/")) files.set(name, await source.read(name));
  const text = (name: string): string | null =>
    (files.has(name) ? new TextDecoder("utf-8", { fatal: true }).decode(files.get(name)!) : null);

  const meshes: SavedMesh[] = [];
  const transforms: number[][] = [];
  for (const name of [...files.keys()].filter((path) => path.endsWith(".model")).sort()) {
    for (const element of parseXml(files.get(name)!).descendants()) {
      if (element.tag === `${CORE}mesh`) {
        const rows = (container: string, row: string, keys: string[]): number[] =>
          element.find(CORE + container)!.findAll(CORE + row)
            .flatMap((item) => keys.map((key) => Number(item.get(key))));
        meshes.push({
          vertices: rows("vertices", "vertex", ["x", "y", "z"]),
          triangles: rows("triangles", "triangle", ["v1", "v2", "v3"]),
        });
      } else if (element.tag === `${CORE}item` || element.tag === `${CORE}component`) {
        transforms.push((element.get("transform") ?? "1 0 0 0 1 0 0 0 1 0 0 0").trim().split(/\s+/).map(Number));
      }
    }
  }
  const parts = parseXml(files.get(MODEL_SETTINGS_PATH)!).findAll("object").flatMap((object) =>
    object.findAll("part").map((part) => ({
      name: metadata(part, "name") ?? "",
      extruder: metadata(part, "extruder") ?? metadata(object, "extruder") ?? "",
    })));
  return {
    files, parts, meshes, transforms,
    project: pyJsonLoads(text(PROJECT_PATH)!) as Record<string, any>,
    ranges: text(RANGES_PATH),
  };
}

const sorted = (value: unknown): string => pyJsonDumps(value, { sortKeys: true });

const NUMBER_TEXT = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

/**
 * Bambu Studio writes numbers again in its own format, such as "280" for "280.0". Only between its input
 * and what it saved, two strings that are whole numbers, or arrays of them, are compared by value.
 */
function sameNumbers(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((item, i) => sameNumbers(item, b[i]));
  return typeof a === "string" && typeof b === "string" && NUMBER_TEXT.test(a) && NUMBER_TEXT.test(b) &&
    Number(a) === Number(b);
}

function settingDifferences(
  a: Record<string, any>, b: Record<string, any>, keys?: string[], byValue = false,
): string[] {
  return (keys ?? [...new Set([...Object.keys(a), ...Object.keys(b)])])
    .filter((key) => !(key in a) || !(key in b) ||
      (sorted(a[key]) !== sorted(b[key]) && !(byValue && sameNumbers(a[key], b[key]))))
    .map((key) => `${key}: ${key in a ? sorted(a[key]) : "missing"} and ${key in b ? sorted(b[key]) : "missing"}`);
}

/** The same meshes in the same order. Coordinates may differ by `tolerance` millimetres. */
function geometryDifferences(a: SavedProject, b: SavedProject, tolerance: number): string[] {
  const problems: string[] = [];
  const close = (x: readonly number[], y: readonly number[]): boolean =>
    x.length === y.length && x.every((value, index) =>
      Number.isFinite(value) && Math.abs(value - y[index]!) <= tolerance);
  if (a.meshes.length === 0 || a.meshes.length !== b.meshes.length) {
    problems.push(`number of meshes: ${a.meshes.length} and ${b.meshes.length}`);
  }
  a.meshes.forEach((mesh, index) => {
    const other = b.meshes[index];
    if (!other) return;
    if (mesh.vertices.length === 0 || !close(mesh.vertices, other.vertices)) problems.push(`vertices of mesh ${index}`);
    if (mesh.triangles.length === 0 || sorted(mesh.triangles) !== sorted(other.triangles)) {
      problems.push(`triangles of mesh ${index}`);
    }
  });
  if (a.transforms.length !== b.transforms.length || !a.transforms.every((row, i) => close(row, b.transforms[i]!))) {
    problems.push("transforms");
  }
  return problems;
}

/** The settings that must survive slicing, saving and opening again. */
export const MAIN_SETTINGS = [
  "printer_model", "printer_settings_id", "printer_variant", "nozzle_diameter", "curr_bed_type",
  "print_settings_id", "filament_settings_id", "filament_type", "filament_colour", "layer_height",
  "initial_layer_print_height", "min_layer_height", "max_layer_height", "wall_loops", "top_shell_layers",
  "bottom_shell_layers", "sparse_infill_density", "line_width", "initial_layer_line_width",
  "enable_prime_tower", "prime_tower_width", "wipe_tower_x", "wipe_tower_y", "brim_type", "enable_support",
  "flush_volumes_matrix", "flush_volumes_vector", "printable_area",
];

const sameParts = (a: SavedProject, b: SavedProject): string[] =>
  (sorted(a.parts) === sorted(b.parts) ? [] : [`parts: ${sorted(a.parts)} and ${sorted(b.parts)}`]);

/** Bambu Studio must keep the model, materials, main settings and layer heights of its input. */
export function compareInputWithSliced(input: SavedProject, sliced: SavedProject): string[] {
  const missing = MAIN_SETTINGS.filter((key) => !(key in input.project));
  return [
    ...missing.map((key) => `the input has no ${key}`),
    ...settingDifferences(input.project, sliced.project, MAIN_SETTINGS.filter((key) => key in input.project), true),
    ...sameParts(input, sliced),
    ...(input.ranges !== null && sliced.ranges === null ? ["the layer ranges are missing"] : []),
    ...(input.meshes.length === sliced.meshes.length &&
      input.meshes.every((mesh, i) => mesh.triangles.length === sliced.meshes[i]!.triangles.length)
      ? [] : ["number of meshes or triangles"]),
  ];
}

/**
 * The original's and Web's project after the same steps. Every file must be the same, except:
 * - the G-code, which `compareGcode` compares, and its MD5 file, which must match its own G-code;
 * - PNG files, whose decoded pixels must be the same;
 * - the values of CreationDate and ModificationDate in 3D/3dmodel.model;
 * - the random UUIDs of the parts in Metadata/model_settings.config, which Bambu Studio makes when it saves;
 * - with `otherPatchOrder` (`hasOtherPatchOrder` of the two G-codes), the estimated time in
 *   Metadata/slice_info.config, within `closeTimes`, because the travels are different.
 */
export function compareSlicedProjects(a: SavedProject, b: SavedProject, otherPatchOrder = false): string[] {
  const problems: string[] = [];
  if (sorted([...a.files.keys()].sort()) !== sorted([...b.files.keys()].sort())) {
    problems.push(`files: ${[...a.files.keys()].sort().join()} and ${[...b.files.keys()].sort().join()}`);
  }
  const normalize = (name: string, data: Uint8Array): string => {
    if (data[0] === 0x89 && data[1] === 0x50) {
      const image = decodePng(data);
      return `${image.mode} ${image.width} ${image.height} ` +
        createHash("sha256").update(image.data as Uint8Array).digest("hex");
    }
    const text = Buffer.from(data).toString("latin1");
    if (name === "3D/3dmodel.model") {
      return text.replace(/(<metadata name="(?:CreationDate|ModificationDate)">)[^<]*(?=<)/g, "$1");
    }
    // Bambu Studio gives every part a new random UUID when it saves.
    if (name === MODEL_SETTINGS_PATH) return text.replace(/(<part [^>]*\buuid=")[0-9a-f-]{36}(?=")/g, "$1");
    return text;
  };
  for (const [name, data] of a.files) {
    const other = b.files.get(name);
    if (!other || name === GCODE_PATH) continue;
    if (name === `${GCODE_PATH}.md5`) {
      for (const project of [a, b]) {
        const expected = createHash("md5").update(project.files.get(GCODE_PATH)!).digest("hex");
        const actual = Buffer.from(project.files.get(name)!).toString("latin1").trim();
        if (actual.toLowerCase() !== expected) problems.push(`${name}: ${actual}, expected ${expected}`);
      }
    } else if (name === "Metadata/slice_info.config" && otherPatchOrder) {
      const [x, y] = [data, other].map((bytes) => {
        const text = Buffer.from(bytes).toString("utf8");
        const times: number[] = [];
        const rest = text.replace(/(key="prediction" value=")(\d+)(?=")/g, (_, key, value) => (times.push(Number(value)), key));
        return { times, rest };
      });
      if (x!.rest !== y!.rest || !x!.times.every((time, index) => closeTimes(time, y!.times[index]!))) {
        problems.push(`different content: ${name}`);
      }
    } else if (normalize(name, data) !== normalize(name, other)) problems.push(`different content: ${name}`);
  }
  return [
    ...problems, ...settingDifferences(a.project, b.project), ...sameParts(a, b), ...geometryDifferences(a, b, 0),
  ];
}

/** Opened and saved again: nothing may be lost, and no file or setting may be added. */
export function compareReopened(sliced: SavedProject, reopened: SavedProject): string[] {
  // Saving without slicing has no G-code, so a relationship file that only points to G-code goes too.
  const onlyGcode = (name: string): boolean => {
    if (!name.endsWith(".rels")) return false;
    const targets = [...Buffer.from(sliced.files.get(name)!).toString("utf8").matchAll(/\bTarget="([^"]*)"/g)]
      .map((match) => match[1]!);
    return targets.length > 0 && targets.every((target) => /^\/Metadata\/plate_\d+\.gcode$/.test(target));
  };
  const needed = [...sliced.files.keys()]
    .filter((name) => /\.(config|xml|model|rels)$/.test(name) && !onlyGcode(name));
  return [
    ...needed.filter((name) => !reopened.files.has(name)).map((name) => `lost file: ${name}`),
    ...[...reopened.files.keys()].filter((name) => !sliced.files.has(name)).map((name) => `added file: ${name}`),
    ...settingDifferences(sliced.project, reopened.project),
    ...sameParts(sliced, reopened),
    // Float32 values are written with nine digits, so saving them again may only change the last digits.
    ...geometryDifferences(sliced, reopened, 1e-5),
    ...(sliced.ranges === reopened.ranges ? [] : ["layer ranges"]),
  ];
}

/** `result.json` without the only fields that depend on the computer: `times` and `peak_rss_mb`. */
export function normalizeResult(text: string): string {
  const clean = (value: any): any => {
    if (Array.isArray(value)) return value.map(clean);
    if (value === null || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) return value;
    return Object.fromEntries(Object.entries(value)
      .filter(([key]) => key !== "times" && key !== "peak_rss_mb").map(([key, item]) => [key, clean(item)]));
  };
  return sorted(clean(pyJsonLoads(text)));
}

/** The estimated times that contain travels. */
const TRAVEL_TIMES = new Set(["Travel", "Undefined", "main_predication", "total_predication"]);

/** Two texts of `normalizeResult`. With `otherPatchOrder`, only the times that contain travels may differ a little. */
export function compareResults(first: string, second: string, otherPatchOrder = false): string[] {
  const problems: string[] = [];
  const visit = (a: any, b: any, path: string, key: string): void => {
    if (a !== null && b !== null && typeof a === "object" && typeof b === "object") {
      for (const name of new Set([...Object.keys(a), ...Object.keys(b)])) visit(a[name], b[name], `${path}/${name}`, name);
    } else if (a !== b && !(otherPatchOrder && TRAVEL_TIMES.has(key) && closeTimes(a, b))) {
      problems.push(`${path}: ${a} and ${b}`);
    }
  };
  visit(JSON.parse(first), JSON.parse(second), "", "");
  return problems;
}
