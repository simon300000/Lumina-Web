// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/resource_contribution.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

/** Prepare selected local calibration data for the existing Registry intake. */
import {
  AttributeError, FileNotFoundError, KeyError, PyTypeError, UnicodeDecodeError, UnicodeEncodeError, ValueError,
} from "../engine/errors";
import { getUserFile } from "../engine/user_files";
import { pyBool, pyGet, pyGetItem, pyStr } from "../lib/py_builtins";
import { type JsonValue, PyFloat, isPyNumber, pyFloat, pyJsonDumps, pyJsonLoads, toNumber } from "../lib/python_json";
import { ZipReader, writeZip } from "../lib/zip";
import { type Dict, isDict, isNonBlankString, toPlain, unpack } from "./python_dict";
import { BACKING_SIDES, containsLocalPath, publicBackingFields } from "./single_stage/measurement";
import { contributionDeps as library } from "./resource_contribution_deps";

export type ResourceKind = "materials" | "luts";
export type Bytes = Uint8Array<ArrayBuffer>;
export const MAX_FILE_BYTES = 50 * 1024 * 1024;
export const DATA_LICENSE_ID = "LicenseRef-Lumina-Data-1.0";

/** `text.encode("utf-8")` */
export function encodeUtf8(text: string): Bytes {
  // With the `u` flag, this only matches surrogates that are not part of a pair.
  const match = /[\ud800-\udfff]+/u.exec(text);
  if (match) {
    const start = [...text.slice(0, match.index)].length;
    throw new UnicodeEncodeError("utf-8", text, start, start + match[0].length, "surrogates not allowed");
  }
  return new TextEncoder().encode(text);
}

export function jsonBytes(value: unknown): Bytes {
  return encodeUtf8(pyJsonDumps(value, { ensureAscii: false, sortKeys: true, allowNan: false }));
}

/** `json.loads(bytes)`, which detects the encoding like Python. */
export function jsonLoads(bytes: Uint8Array): JsonValue {
  const at = (index: number) => bytes[index] ?? -1;
  const [a, b, c, d] = [at(0), at(1), at(2), at(3)];
  let encoding = "utf-8";
  let offset = 0;
  if (a === 0 && b === 0 && c === 0xfe && d === 0xff) [encoding, offset] = ["utf-32-be", 4];
  else if (a === 0xff && b === 0xfe && c === 0 && d === 0) [encoding, offset] = ["utf-32-le", 4];
  else if (a === 0xfe && b === 0xff) [encoding, offset] = ["utf-16-be", 2];
  else if (a === 0xff && b === 0xfe) [encoding, offset] = ["utf-16-le", 2];
  else if (a === 0xef && b === 0xbb && c === 0xbf) offset = 3;
  else if (bytes.length >= 4) {
    if (a === 0) encoding = b === 0 ? "utf-32-be" : "utf-16-be";
    else if (b === 0) encoding = c === 0 && d === 0 ? "utf-32-le" : "utf-16-le";
  } else if (bytes.length === 2) {
    if (a === 0) encoding = "utf-16-be";
    else if (b === 0) encoding = "utf-16-le";
  }
  const unit = encoding.startsWith("utf-32") ? 4 : encoding.startsWith("utf-16") ? 2 : 1;
  if (bytes.length % unit !== 0) {
    throw new UnicodeDecodeError(encoding, bytes, bytes.length - bytes.length % unit, bytes.length, "truncated data");
  }
  const data = bytes.subarray(offset);
  try {
    if (unit < 4) return pyJsonLoads(new TextDecoder(encoding, { fatal: true, ignoreBOM: true }).decode(data));
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    let text = "";
    for (let index = 0; index < data.length; index += 4) {
      text += String.fromCodePoint(view.getUint32(index, encoding === "utf-32-le"));
    }
    return pyJsonLoads(text);
  } catch (error) {
    // Invalid bytes are a JavaScript `TypeError` or `RangeError`. The exact position is never shown.
    if (error instanceof ValueError || !(error instanceof TypeError || error instanceof RangeError)) throw error;
    throw new UnicodeDecodeError(encoding, bytes, 0, bytes.length, "invalid data");
  }
}

/** `hashlib.sha256(value).hexdigest()` */
export async function sha(value: Bytes): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", value));
  return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** A `ZIP_STORED` archive like `ZipFile.writestr` creates, with the current local time. */
export function storedZip(entries: [name: string, data: Uint8Array][]): Bytes {
  const now = new Date(Date.now());
  const dateTime = [
    now.getFullYear(), now.getMonth() + 1, now.getDate(), now.getHours(), now.getMinutes(), now.getSeconds(),
  ] as const;
  return writeZip(entries.map(([name, data]) => ({ name, data, compression: "store", dateTime }))) as Bytes;
}

/** `Path(path).suffix` */
function pathSuffix(path: string): string {
  const name = path.split("/").filter((part) => part !== "" && part !== ".").at(-1) ?? "";
  const dot = name.lastIndexOf(".");
  return dot > 0 && dot < name.length - 1 ? name.slice(dot) : "";
}

export async function readResource(path: string): Promise<Bytes> {
  const file = await getUserFile(path);
  if (!file) throw new FileNotFoundError(2, "No such file or directory", path);
  if (file.size > MAX_FILE_BYTES) throw new ValueError("The selected resource exceeds the 50 MiB contribution limit.");
  return new Uint8Array(await file.blob.arrayBuffer());
}

export class PreparedContribution {
  constructor(
    readonly kind: ResourceKind,
    readonly key: string,
    readonly fingerprint: string,
    public display: Dict,
    readonly compatibility: Dict,
    readonly files: Map<string, Bytes>,
    public resource_id: string | null = null,
  ) {}

  summary(): Dict {
    return {
      kind: this.kind, key: this.key, fingerprint: this.fingerprint,
      display: this.display, compatibility: this.compatibility,
      bytes: [...this.files.values()].reduce((total, value) => total + value.length, 0),
    };
  }
}

/** Keep the listed fields that exist. */
function pick(source: Dict, fields: string[]): Dict {
  return Object.fromEntries(fields.filter((field) => Object.hasOwn(source, field)).map((field) => [field, source[field]]));
}

/** Device extensions inside otherwise public summaries may contain local evidence. */
export function publicCalibration(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(publicCalibration);
  if (typeof value === "string") return containsLocalPath(value) ? null : value;
  if (!isDict(value)) return value;
  return Object.fromEntries(Object.entries(value).flatMap(([key, item]): [string, unknown][] => {
    if (key === "calibration_ref" || key === "path" || key.endsWith("_path")) return [];
    if (key === "warnings" && Array.isArray(item)) {
      return [[key, item.filter((text) => typeof text === "string" && !containsLocalPath(text))]];
    }
    return [[key, publicCalibration(item)]];
  }));
}

async function prepareMaterial(key: string): Promise<PreparedContribution> {
  const directory = await library.resolveSavedMaterialDir(key);
  const archiveBytes = await readResource(`${directory}/material.json`);
  const archive = jsonLoads(archiveBytes);
  if (!isDict(archive)) throw new ValueError("The material archive must contain a JSON object.");
  const paramsBytes = await readResource(await library.resolveStageAParamsPath(directory, archive));
  const params = jsonLoads(paramsBytes);
  if (!isDict(params) || !isDict(params.parameters)) {
    throw new ValueError("The material archive needs fitted Stage A parameters.");
  }
  for (const [document, fields] of [
    [archive, ["material_summary", "fit_summary"]], [params, ["meta", "source"]],
  ] as [Dict, string[]][]) {
    if (fields.some((field) => Object.hasOwn(document, field) && !isDict(document[field]))) {
      throw new ValueError("Calibration metadata must contain JSON objects.");
    }
  }
  const display: Dict = {
    ...await library.displayPayloadFromMaterialArchive(archive, key),
    ...await library.measuredGradientPreview(archive),
  };
  const picker = await library.pickerMetadataFromArchive(archive, {
    material_name: pyGetItem(display, "material_name"), relative_directory_name: key,
  });
  const materialType = pyGet(picker, "material_type");
  display.material_type = pyBool(materialType) ? materialType : pyGet(display, "material_type", "");
  // Only distribution data: no source photos, local paths, verification history or usage.
  const publicArchive: Dict = {
    ...pick(archive, [
      "schema_version", "kind", "material_name", "brand", "created_at", "updated_at",
      "fit_summary", "material_summary", "verification_count",
    ]),
    stage_a_params_file: "stage_A_parameters.json",
  };
  if (Object.hasOwn(archive, "backing_snapshot")) {
    const snapshots = archive.backing_snapshot;
    publicArchive.backing_snapshot = Object.fromEntries(
      BACKING_SIDES.map((side) => [side, publicBackingFields(pyGetItem(snapshots, side))]),
    );
  }
  const publicParams: Dict = {
    ...pick(params, ["param_type", "parameters", "fitted_substrates", "validation"]),
    meta: pick(pyGet(params, "meta", {}) as Dict, [
      "schema_version", "generated_at", "workflow", "image_source", "verification_count", "aggregation_method",
    ]),
    // Geometry is needed to reproduce model previews; file provenance is not.
    source: { spec: pyGet(pyGet(params, "source", {}), "spec", {}) },
  };
  const layerHeight = pyGet(pyGet(archive, "material_summary", {}), "layer_height_mm");
  const separator = new Uint8Array(1);
  const fingerprint = await sha(new Uint8Array(await new Blob([archiveBytes, separator, paramsBytes]).arrayBuffer()));
  return new PreparedContribution("materials", key, fingerprint, display, {
    material_schema_version: pyStr(pyGet(archive, "schema_version", "1.1")),
    layer_height_mm: isPyNumber(layerHeight) && Number.isFinite(toNumber(layerHeight))
      ? pyFloat(toNumber(layerHeight)) : null,
  }, new Map([
    ["material.json", jsonBytes(publicCalibration(publicArchive))],
    ["stage_A_parameters.json", jsonBytes(publicCalibration(publicParams))],
  ]));
}

async function prepareLut(key: string): Promise<PreparedContribution> {
  const path = await library.getLutPath(key);
  if (!path) throw new FileNotFoundError("The selected LUT is no longer in the local library.");
  const payload = await readResource(path);
  const parsed = await library.parseLut(key, path);
  const { metadata } = parsed;
  const display: Dict = {
    ...await library.filamentDisplay(parsed.raw_metadata),
    ...await library.lutBoardPreview(parsed.rgb, parsed.color_mode, parsed.raw_metadata),
    name: key, brand: metadata.manufacturer, material_type: metadata.type,
  };
  // Product metadata is indexed by the actual zero-based channel. Never infer
  // channel order from a product name or from the order of metadata records.
  const slots = pyGet(display, "filaments", []) as Dict[];
  // As in Python, 1.0 is not a valid slot.
  const numbers = new Set(slots.map((row) => row.slot).filter((slot) => Number.isInteger(slot)));
  const count = metadata.palette.length;
  const complete = slots.every((row) => Number.isInteger(row.slot)) && slots.length === count &&
    metadata.palette.every((_entry, index) => numbers.has(index));
  const bySlot = new Map(complete ? slots.map((row) => [row.slot as number, row]) : []);
  display.filaments = metadata.palette.map((entry, index) => {
    const row = bySlot.get(index) ?? {};
    const colorName = pyGet(row, "color_name");
    return {
      ...row,
      slot: index,
      color_name: pyBool(colorName) ? colorName : entry.color_name || entry.color,
      ...(entry.hex_color ? { color_hex: entry.hex_color } : {}),
    };
  });
  return new PreparedContribution("luts", key, await sha(payload), display, {
    color_mode: parsed.color_mode,
    layer_height_mm: metadata.layer_height_mm,
    max_color_layers: metadata.max_color_layers,
    base_channel_idx: metadata.base_channel_idx,
    layer_order: metadata.layer_order,
  }, new Map([[`calibration${pathSuffix(path).toLowerCase()}`, payload]]));
}

export function prepareContribution(kind: ResourceKind, key: string): Promise<PreparedContribution> {
  return kind === "materials" ? prepareMaterial(key) : prepareLut(key);
}

/** Preserve declared terms; the new agreement applies only to declared originals. */
export function withContributionLicense(prepared: PreparedContribution, display: Dict): Dict {
  const { license: declared, ...result } = display;
  let license: unknown = [pyGet(prepared.display, "license"), declared].find(isNonBlankString);
  const attribution = pyGet(display, "attribution");
  if (!license && pyBool(attribution) && pyGet(attribution, "relationship") === "original") license = DATA_LICENSE_ID;
  return license ? { ...result, license } : result;
}

/** Keep LUT bytes untouched and assign a contributor-scoped resource identity. */
export async function contributionPackage(
  prepared: PreparedContribution, inputDisplay: Dict, subject: string,
): Promise<{ payload: Bytes; resource_id: string; revision_id: string }> {
  const display = withContributionLicense(prepared, inputDisplay);
  const files = new Map(prepared.files);
  const isMaterial = prepared.kind === "materials";
  const resourceId = prepared.resource_id ||
    `${isMaterial ? "mat" : "lut"}_${(await sha(encodeUtf8(`${subject}\n${prepared.key}`))).slice(0, 26)}`;
  let prefix = "";
  let roles: Map<string, string>;
  if (isMaterial) {
    const source = files.get("material.json");
    if (!source) throw new KeyError("material.json");
    const archive = jsonLoads(source);
    if (!isDict(archive)) {
      throw new AttributeError(`'${Array.isArray(archive) ? "list" : typeof archive}' object has no attribute 'update'`);
    }
    files.set("material.json", jsonBytes({ ...archive, ...display, display }));
    prefix = `materials/${resourceId}/`;
    roles = new Map([["material.json", "material_archive"], ["stage_A_parameters.json", "stage_a_parameters"]]);
  } else {
    roles = new Map([...files.keys()].map((name) => [name, "lut_file"]));
  }
  const records: Dict[] = [];
  for (const [name, data] of files) {
    const role = roles.get(name);
    if (role === undefined) throw new KeyError(name);
    records.push({ path: prefix + name, role, sha256: await sha(data), bytes: data.length, required: true });
  }
  const contentHash = isMaterial
    ? await library.materialContentHashFromFileRecords(records)
    : `sha256:${pyGetItem(records[0], "sha256") as string}`;
  // A corrected public description can form a new revision of the same calibration.
  const revisionId = `rev_${(await sha(jsonBytes({ content: contentHash, display }))).slice(0, 26)}`;
  const item: Dict = {
    [isMaterial ? "material_id" : "lut_id"]: resourceId,
    revision_id: revisionId, content_hash: contentHash,
    display, compatibility: prepared.compatibility, files: records,
  };
  const [manifestName, manifest] = isMaterial
    ? ["lumina_material_bundle.json", {
        kind: "lumina_material_bundle", schema_version: "2.0",
        packages: [{ ...item, local_directory: resourceId, channel: "community", visibility: "community" }],
      }] as const
    : ["lumina_lut_bundle.json", { kind: "lumina_lut_bundle", schema_version: "1.0", ...item }] as const;
  // Small calibration files need no aggressive compression; predictable size guards
  // also apply to highly repetitive LUTs.
  const payload = storedZip([
    ...[...files].map(([name, data]): [string, Uint8Array] => [prefix + name, data]),
    [manifestName, jsonBytes(manifest)],
  ]);
  return { payload, resource_id: resourceId, revision_id: revisionId };
}

/** Rebuild an owner-only revision from verified distribution files, without installation. */
export async function prepareOwnedRevision(
  kind: ResourceKind, resourceId: string, revisionId: string, payload: Bytes, display: unknown,
): Promise<PreparedContribution> {
  if (payload.length > MAX_FILE_BYTES) throw new ValueError("The selected revision exceeds the contribution limit.");
  const isMaterial = kind === "materials";
  const archive = new ZipReader(payload);
  const read = (name: string) => archive.read(name).slice();
  if (archive.entries.length > 20 || archive.entries.reduce((total, entry) => total + entry.size, 0) > MAX_FILE_BYTES) {
    throw new ValueError("The selected revision exceeds the contribution limit.");
  }
  if (new Set(archive.names).size !== archive.names.length) {
    throw new ValueError("The revision archive contains duplicate entries.");
  }
  const manifest = jsonLoads(read(isMaterial ? "lumina_material_bundle.json" : "lumina_lut_bundle.json"));
  if (!isDict(manifest)) throw new ValueError("Invalid revision manifest.");
  const packages = pyGet(manifest, "packages");
  if (isMaterial && (!Array.isArray(packages) || packages.length !== 1)) {
    throw new ValueError("Select a single material revision.");
  }
  const item = isMaterial ? (packages as unknown[])[0] : manifest;
  if (!isDict(item) || !Array.isArray(item.files)) throw new ValueError("Invalid revision files.");
  if (pyGet(item, isMaterial ? "material_id" : "lut_id") !== resourceId || pyGet(item, "revision_id") !== revisionId) {
    throw new ValueError("The server revision identity changed. Refresh your submissions.");
  }
  const files = new Map<string, Bytes>();
  const roles = new Map<unknown, string>([
    ["material_archive", "material.json"], ["stage_a_parameters", "stage_A_parameters.json"],
  ]);
  for (const record of item.files as unknown[]) {
    if (!isDict(record) || typeof record.path !== "string" || typeof record.sha256 !== "string") {
      throw new ValueError("Invalid revision file declaration.");
    }
    if (record.path.startsWith("/") || record.path.split("/").includes("..")) {
      throw new ValueError("Invalid revision file path.");
    }
    const data = read(record.path);
    const size = toPlain(pyGetItem(record, "bytes"));
    const matches = data.length === (typeof size === "boolean" ? Number(size) : size);
    if (!matches || await sha(data) !== record.sha256.replace(/^sha256:/, "")) {
      throw new ValueError("The revision file failed its integrity check.");
    }
    let name: string | undefined;
    if (isMaterial) {
      const role = pyGetItem(record, "role");
      if (role !== null && typeof role === "object" && !(role instanceof PyFloat)) {
        throw new PyTypeError(`unhashable type: '${Array.isArray(role) ? "list" : "dict"}'`);
      }
      name = roles.get(role);
    } else {
      name = `calibration${pathSuffix(record.path).toLowerCase()}`;
    }
    if (!name || files.has(name)) throw new ValueError("Unsupported revision files.");
    files.set(name, data);
  }
  if (files.size !== (isMaterial ? roles.size : 1)) throw new ValueError("Incomplete revision files.");
  const compatibility = pyGet(item, "compatibility");
  return new PreparedContribution(
    kind, `revision:${resourceId}:${revisionId}`, await sha(payload), { ...unpack(display) },
    isDict(compatibility) ? compatibility : {}, files, resourceId,
  );
}
