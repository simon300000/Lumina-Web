// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/projects/materials.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Portable Stage A solver inputs. Archive names never become local paths.
 *
 * Differences: the material library is read as one `MaterialTree`, which cannot change while it is read, so the
 * checks for a replaced directory are not needed. The materials of a project are written to user files in one
 * transaction. The central directory is checked before the entries are read (`core/zip_budget.ts`).
 */
import {
  BadZipFile, EOFError, FileNotFoundError, KeyError, NotImplementedError, OSError, OverflowError, PyTypeError,
  RecursionError, ValueError, ZlibError, registerError,
} from "../../engine/errors";
import { changeUserFiles } from "../../engine/user_files";
import { PyFloat, pyFloat, pyJsonDumps } from "../../lib/python_json";
import { ZipReader, writeZip } from "../../lib/zip";
import { sha256Hex } from "../download";
import { CoreError, isAllocationError } from "../errors";
import { validateStageASolverParameters } from "../material_lut_synthesis";
import { decodeJsonBytes } from "../public_catalog";
import * as files from "../single_stage/material_files";
import * as bundle from "../single_stage/material_package";
import { MaterialTree, joinPath, relativeTo } from "../single_stage/material_tree";
import {
  type Dict, compareCodePoints, get, hasKey, isDict, pyBool, pyCasefold, pyInt, pyJsonLoads, setKey,
} from "../single_stage/python_support";
import { ZipBudget, preflightZipDirectory } from "../zip_budget";

type Bytes = Uint8Array<ArrayBuffer>;
export type MaterialSourceCode = "corrupt_archive" | "missing_material_file" | "integrity_mismatch";

const BUNDLE_NAME = bundle.MATERIAL_BUNDLE_MANIFEST_FILENAME;
const EXPORT_NAME = bundle.MATERIAL_EXPORT_MANIFEST_FILENAME;
// The limits of validateMaterialZipResourceLimits, for the bytes that the decompressor really returns.
const MAX_ENTRIES = 512;
const MAX_ENTRY_BYTES = 50 * 1024 * 1024;
const MAX_EXPANDED_BYTES = 150 * 1024 * 1024;

/** A stable reason that is safe to display and log, without archive contents. */
export class MaterialSourceError extends ValueError {
  readonly code: MaterialSourceCode;

  constructor(code: MaterialSourceCode, options?: ErrorOptions) {
    super(code, options);
    this.code = code;
  }
}
registerError("MaterialSourceError", MaterialSourceError);

const encode = (value: unknown): Bytes =>
  new TextEncoder().encode(pyJsonDumps(value, { ensureAscii: false, allowNan: false, separators: [",", ":"] }));

function readObject(data: Uint8Array): Dict {
  const value: unknown = pyJsonLoads(decodeJsonBytes(data));
  if (!isDict(value)) throw new ValueError("Expected a JSON object");
  return value;
}

/** `_relative` */
function relative(name: unknown): string {
  const path = bundle.safeManifestRelativePath(name);
  if (/[:\0]/.test(path)) throw new ValueError("Invalid material path");
  return path;
}

const METADATA_KEYS = [
  "material_name", "material_type", "material_id", "revision_id", "brand", "color_name", "schema_version",
];

/**
 * Keep only the solver's inputs. Calibration runs can contain paths, embedded images and any other data of one
 * computer.
 */
function solverFiles(material: Dict, stage: Dict): [filename: string, data: Bytes][] {
  const [E, k, white] = validateStageASolverParameters(stage, { materialLabel: "project" });
  bundle.validateArchiveExplicitIds(material);
  const metadata: Dict = {};
  for (const key of METADATA_KEYS) if (typeof get(material, key) === "string") metadata[key] = material[key];
  const summary: unknown = get(material, "material_summary");
  const rgb: unknown = isDict(summary) ? get(summary, "estimated_rgb") : null;
  if (Array.isArray(rgb) && rgb.length === 3) {
    const values = rgb.map((value: unknown) => (value instanceof PyFloat ? value.value : value));
    if (values.every((value) => typeof value === "number" && 0 <= value && value <= 255)) {
      metadata.material_summary = { estimated_rgb: (values as number[]).map(Math.trunc) };
    }
  }
  metadata.stage_a_params_file = "stage_a.json";
  const floats = (values: Float64Array) => Array.from(values, pyFloat);
  return [
    ["material.json", encode(metadata)],
    ["stage_a.json", encode({
      parameters: {
        channels: [{ E: floats(E), k: floats(k) }], substrates: [{ substrate_id: "white", C0: floats(white) }],
      },
    })],
  ];
}

function stageName(material: Dict): string {
  const name: unknown = get(material, "stage_a_params_file");
  return relative(pyBool(name) ? name : "stage_A_parameters.json");
}

/** Capture only the selected inputs in a standard version 2 bundle, which can be verified on its own. */
export async function packMaterialSource(
  directoryNames: unknown[], { materialsDir = null }: { materialsDir?: string | null } = {},
): Promise<Bytes> {
  const root = materialsDir || files.MATERIALS_DIR;
  const tree = await MaterialTree.load(root);
  const packages: Dict[] = [];
  const members: { name: string; data: Bytes }[] = [];
  for (const requested of files.normalizeMaterialDirectoryNames(directoryNames)) {
    const name = relative(requested);
    const directory = files.resolveSavedMaterialDir(tree, root, name);
    if (materialsDir === null && [name, relativeTo(directory, root) ?? ""].some(files.isInternalMaterialDirectory)) {
      throw new ValueError("Internal material directory");
    }
    const material = readObject(await tree.read(joinPath(directory, "material.json")));
    const stagePath = files.resolveStageAParamsPath(directory, { stage_a_params_file: stageName(material) });
    const payload = solverFiles(material, readObject(await tree.read(stagePath)));
    const records: Dict[] = [];
    for (const [filename, data] of payload) {
      const member = `materials/${name}/${filename}`;
      members.push({ name: member, data });
      records.push({
        path: member, bytes: data.length, sha256: await sha256Hex(data),
        role: bundle.materialBundleFileRole(filename, "stage_a.json"), required: true,
      });
    }
    packages.push(await bundle.bundlePackageManifest(name, readObject(payload[0]![1]), records));
  }
  members.push({ name: BUNDLE_NAME, data: encode({
    kind: "lumina_material_bundle", schema_version: bundle.MATERIAL_PACKAGE_SCHEMA_VERSION,
    material_count: packages.length, packages,
  }) });
  const output = writeZip(members) as Bytes;
  bundle.validateMaterialZipResourceLimits(new ZipReader(output), "project");
  if (output.length > bundle.materialPackageMaxArchiveBytes()) throw new ValueError("Oversized material archive");
  return output;
}

type Snapshot = Map<string, [filename: string, data: Bytes][]>;
type Members = Map<string, Uint8Array>;

/** `path.rpartition("/")`: the directory and the file name. */
function splitPath(path: string): [directory: string, filename: string] {
  const at = path.lastIndexOf("/");
  return [path.slice(0, Math.max(at, 0)), path.slice(at + 1)];
}

/** `path.rsplit("/", 1)[0]`, which is the whole path if there is no directory. */
const directoryOf = (path: string) => (path.includes("/") ? splitPath(path)[0] : path);

/** Compare material directories exactly, but file names without case. */
function fileKey(path: string): string {
  const [directory, filename] = splitPath(path);
  return `${directory}/${pyCasefold(filename)}`;
}

/** `_verify_package` */
async function verifyPackage(packageManifest: Dict, prefix: string, member: (path: string) => Uint8Array): Promise<void> {
  for (const key of ["material_id", "revision_id"]) bundle.validateMaterialPackageId(get(packageManifest, key), key);
  const records: unknown = get(packageManifest, "files");
  if (!Array.isArray(records) || records.length === 0) throw new MaterialSourceError("missing_material_file");
  const roles = new Map<unknown, string>();
  const seen = new Set<string>();
  for (const record of records as unknown[]) {
    if (!isDict(record)) throw new ValueError("Invalid file record");
    const path = relative(get(record, "path"));
    if (seen.has(path) || !path.startsWith(prefix)) throw new ValueError("Invalid package path");
    record.path = path;
    seen.add(path);
    const data = member(path);
    const size: unknown = get(record, "bytes");
    if ((size !== null && pyInt(size) !== BigInt(data.length)) || get(record, "sha256") !== await sha256Hex(data as Bytes)) {
      throw new MaterialSourceError("integrity_mismatch");
    }
    const role: unknown = get(record, "role");
    if (role === "material_archive" || role === "stage_a_parameters") {
      if (roles.has(role)) throw new ValueError("Duplicate role");
      roles.set(role, path);
    }
  }
  if (roles.size !== 2) throw new MaterialSourceError("missing_material_file");
  const metadata = `${prefix}material.json`;
  if (fileKey(roles.get("material_archive")!) !== fileKey(metadata)
    || fileKey(roles.get("stage_a_parameters")!) !== fileKey(prefix + stageName(readObject(member(metadata))))
    || get(packageManifest, "content_hash") !== await bundle.materialContentHashFromFileRecords(records as Dict[])) {
    throw new MaterialSourceError("integrity_mismatch");
  }
}

/** All files of an archive, after the checks of the sizes and paths. */
async function readMembers(data: Bytes): Promise<Members> {
  if (data.length > bundle.materialPackageMaxArchiveBytes()) throw new ValueError("Oversized material archive");
  await preflightZipDirectory(data, MAX_ENTRIES);
  const archive = new ZipReader(data);
  bundle.validateMaterialZipResourceLimits(archive, "project");
  const budget = new ZipBudget(MAX_ENTRIES, MAX_ENTRY_BYTES, MAX_EXPANDED_BYTES);
  const members: Members = new Map();
  for (const entry of archive.entries) {
    const path = relative(entry.name);
    if (members.has(path) || entry.flags & 1) throw new ValueError("Invalid archive entry");
    if (!entry.isDir) members.set(path, budget.read(archive, entry));
  }
  return members;
}

/** `_read_snapshot` */
async function readSnapshot(data: Bytes, requiredNames: readonly unknown[]): Promise<Snapshot> {
  let members = await readMembers(data);
  // A single raw brand can look like a wrapper. Keep the exact names of the recipe before trying the older layout
  // with one folder around everything.
  members = new Map([...members].filter(([path]) => !path.startsWith(".") && !path.startsWith("__MACOSX/")));
  const roots = new Set([...members.keys()].map((path) => path.split("/")[0]!));
  if (roots.size === 1) {
    const wrapper = `${[...roots][0]!}/`;
    const archives = new Set([...members.keys()].filter((path) => pyCasefold(path).endsWith("/material.json"))
      .map((path) => pyCasefold(splitPath(path)[0])));
    const required = requiredNames.map((name) => pyCasefold(relative(name)));
    const wrappedRaw = wrapper !== "materials/" && archives.size > 0 && !required.some((name) => archives.has(name))
      && (required.some((name) => archives.has(pyCasefold(wrapper) + name))
        || [...archives].every((name) => name.split("/").length > 2));
    if ([BUNDLE_NAME, EXPORT_NAME].some((name) => members.has(wrapper + name))
      || [...members.keys()].some((path) => path.startsWith(`${wrapper}materials/`)) || wrappedRaw) {
      members = new Map([...members].map(([path, value]) =>
        [path.startsWith(wrapper) ? path.slice(wrapper.length) : path, value]));
    }
  }
  const snapshot = await materialPayloads(members);
  if (members.has(BUNDLE_NAME)) return snapshot;

  // Version 1 exports came from file systems that ignore case. Resolve the spelling only inside this archive.
  if (new Set([...snapshot.keys()].map(pyCasefold)).size !== snapshot.size) {
    throw new ValueError("Ambiguous legacy material directory");
  }
  const requested = new Set(requiredNames.map(relative));
  const aliases = new Map([...requested].map((name) => [pyCasefold(name), name]));
  if (aliases.size !== requested.size) throw new ValueError("Duplicate legacy material reference");
  return new Map([...snapshot].map(([name, payload]) => [aliases.get(pyCasefold(name)) ?? name, payload]));
}

/** The directory names of an export manifest. */
function exportedNames(manifest: Dict): string[] {
  const directoryNames: unknown = get(manifest, "directory_names");
  if (get(manifest, "kind") !== "lumina_material_export" || !Array.isArray(directoryNames)) {
    throw new ValueError("Invalid material export");
  }
  const names = [...new Set(directoryNames.map(relative))];
  const count = materialCount(manifest, names.length);
  if (names.length === 0 || (count !== names.length && count !== directoryNames.length)) {
    throw new MaterialSourceError("integrity_mismatch");
  }
  return names;
}

function materialCount(manifest: Dict, fallback: number): unknown {
  const count: unknown = hasKey(manifest, "material_count") ? manifest.material_count : fallback;
  return count instanceof PyFloat ? count.value : typeof count === "boolean" ? Number(count) : count;
}

/** `_material_payloads` */
async function materialPayloads(members: Members): Promise<Snapshot> {
  const isBundle = members.has(BUNDLE_NAME);
  const base = [...members.keys()].some((path) => path.startsWith("materials/")) ? "materials/" : "";
  // Older archives were read on file systems that ignore case.
  const keyFor = (path: string) => fileKey(isBundle ? path : pyCasefold(path));
  const folded = new Map<string, Uint8Array>();
  for (const [path, data] of members) {
    const key = keyFor(path);
    if (folded.has(key)) throw new ValueError("Ambiguous material archive path");
    folded.set(key, data);
  }
  const member = (path: string): Uint8Array => {
    const data = folded.get(keyFor(path));
    if (data === undefined) throw new KeyError(path);
    return data;
  };

  let names: string[] = [];
  const exportManifest = members.get(EXPORT_NAME);
  if (exportManifest) names = exportedNames(readObject(exportManifest));
  if (isBundle) {
    const manifest = readObject(members.get(BUNDLE_NAME)!);
    const packages: unknown = get(manifest, "packages");
    if (get(manifest, "kind") !== "lumina_material_bundle" || !Array.isArray(packages)
      || get(manifest, "schema_version") !== bundle.MATERIAL_PACKAGE_SCHEMA_VERSION) {
      throw new ValueError("Invalid material bundle");
    }
    const verified: string[] = [];
    for (const item of packages as unknown[]) {
      if (!isDict(item)) throw new ValueError("Invalid material package");
      const name = relative(get(item, "local_directory"));
      if (verified.includes(name)) throw new ValueError("Duplicate material package");
      await verifyPackage(item, `materials/${name}/`, member);
      verified.push(name);
    }
    if (materialCount(manifest, verified.length) !== verified.length
      || (names.length > 0 && JSON.stringify(names) !== JSON.stringify(verified))) {
      throw new MaterialSourceError("integrity_mismatch");
    }
    names = verified;
  } else if (!exportManifest) {
    const directories = new Set([...members.keys()]
      .filter((path) => path.startsWith(base) && pyCasefold(path).endsWith("/material.json"))
      .map((path) => directoryOf(path.slice(base.length))));
    const isInside = (name: string) => name.split("/").slice(0, -1).some((_, i, parts) => directories.has(parts.slice(0, i + 1).join("/")));
    names = [...directories].filter((name) => !isInside(name)).sort(compareCodePoints);
  }
  if (names.length === 0) throw new MaterialSourceError("missing_material_file");
  const result: Snapshot = new Map();
  for (const name of names) {
    if (!name || result.has(name)) throw new ValueError("Invalid material name");
    const prefix = `${base}${name}/`;
    const material = readObject(member(`${prefix}material.json`));
    result.set(name, solverFiles(material, readObject(member(prefix + stageName(material)))));
  }
  return result;
}

/** Check the entire archive before any file is written to `directory` in the user files. */
export async function unpackMaterialSource(
  data: Bytes, directory: string, requiredNames: readonly unknown[] | null = null,
): Promise<string> {
  let snapshot: Snapshot;
  try {
    snapshot = await readSnapshot(data, requiredNames ?? []);
  } catch (error) {
    if (error instanceof MaterialSourceError || isAllocationError(error)) throw error;
    if (error instanceof KeyError || error instanceof FileNotFoundError) {
      throw new MaterialSourceError("missing_material_file", { cause: error });
    }
    if (error instanceof ValueError || error instanceof PyTypeError || error instanceof OverflowError
      || error instanceof RecursionError || error instanceof BadZipFile || error instanceof NotImplementedError
      || error instanceof EOFError || error instanceof ZlibError || error instanceof OSError || error instanceof CoreError) {
      throw new MaterialSourceError("corrupt_archive", { cause: error });
    }
    throw error;
  }
  await changeUserFiles(async (userFiles) => {
    const index: Dict = {};
    for (const [number, [name, payload]] of [...snapshot].entries()) {
      setKey(index, name, String(number));
      for (const [filename, content] of payload) await userFiles.write(joinPath(directory, String(number), filename), content);
    }
    await userFiles.write(joinPath(directory, files.PROJECT_MATERIALS_INDEX), encode(index));
  });
  return directory;
}
