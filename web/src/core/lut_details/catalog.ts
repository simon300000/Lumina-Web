// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/lut_details/catalog.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Indexes the LUT library into a manufacturer-grouped catalog. Roots and paths are library paths ("lut-preset",
// "lut-preset/Custom/a.json"). The browser has no LUMINA_CUSTOM_LUT_DIR or LUMINA_CLOUD_LUT_DIR, so the Custom and
// Cloud roots are always inside the preset root, and upstream skips them as extra roots; the "Custom" and "Cloud"
// labels then only come from folder names. glob() order is taken as path order within each extension, as in
// utils/lut_manager.ts. The file signature is (mtime, size) of the library file instead of (st_mtime_ns, st_size).
import { RuntimeError } from "../../engine/errors";
import { getUserFile, listUserFiles } from "../../engine/user_files";
import { isPySpace, pyCasefold, pyStr, pyStrip } from "../../lib/py_builtins";
import { initImageCodec } from "../../lib/pillow_open";
import { compareCodePoints } from "../../lib/python_json";
import { extensionOf, stemOf } from "../../utils/lut_manager";
import { filamentDisplay } from "../filament_display";
import { lutBoardPreview } from "../lut_board_preview";
import type { Dict } from "../python_dict";
import { resolveRelativePath, rethrowSiteErrors } from "../native_reference";
import { type AliasResolver, normalizeLookupToken, splitOnRuns } from "./aliases";
import type { LutParser, ParsedLut } from "./parser";

const ALLOWED_EXTENSIONS = [".json", ".msgpack", ".npz", ".npy"] as const;
const EXT_PRIORITY: Record<string, number> = { ".npy": 0, ".npz": 1, ".json": 2, ".msgpack": 3 };
const MODE_FOLDER_TOKENS = new Set(["bw", "2色", "4色", "5色", "6色", "8色", "4-color", "5-color", "6-color", "8-color"]);

/** Indexed summary for one LUT details entry. */
export interface LutCatalogItemSummary {
  name: string;
  path: string;
  color_mode: unknown;
  source_kind: string;
  compatibility_key: string;
  manufacturer: string;
  material_type: string;
  manufacturer_source: string;
  material_source: string;
  search_tokens: string[];
  revision: string;
  display: Dict | null;
}

export interface LutCatalogGroupSummary {
  manufacturer: string;
  items: LutCatalogItemSummary[];
}

export interface LutDetailsCatalog {
  groups: LutCatalogGroupSummary[];
}

export interface ResolvedLutIdentity {
  manufacturer: string;
  manufacturer_source: string;
  manufacturer_raw: string;
  material_type: string;
  material_source: string;
  material_raw: string;
}

type Signature = [mtime: number, size: number];

const baseName = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const compareCasefold = (a: string, b: string) => compareCodePoints(pyCasefold(a), pyCasefold(b));
const isAsciiLetter = (char: string | undefined) => char !== undefined && /^[A-Za-z]$/.test(char);
const resolvePath = (path: string) => resolveRelativePath(path) ?? path;

/**
 * Parsed metadata as the plain dicts of the display modules (`filament_display`, `lut_board_preview`). Keys that
 * look like integers would come first in a plain object; display metadata has none.
 */
function plainDicts(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(plainDicts);
  if (value instanceof Map) return Object.fromEntries([...value].map(([key, item]) => [key, plainDicts(item)]));
  return value;
}

export class LutCatalogIndexer {
  static readonly CATALOG_SIGNATURE_TTL_SECONDS = 5.0;

  private readonly presetDir: string;
  private readonly scanRoots: [label: string, root: string][];
  private readonly aliasResolver: AliasResolver;
  private readonly parser: LutParser;
  private candidateCache: Map<string, string[]> | null = null;
  private resolvedPathCache = new Map<string, string>();
  private resolvedPathSignatureCache = new Map<string, Signature>();
  private catalogCacheCheckedAt: number | null = null;
  private catalogCacheValue: LutDetailsCatalog | null = null;

  constructor({ presetDir, aliasResolver, parser, additionalRoots = [] }: {
    presetDir: string;
    aliasResolver: AliasResolver;
    parser: LutParser;
    additionalRoots?: readonly (readonly [label: string, root: string])[];
  }) {
    this.presetDir = resolvePath(presetDir);
    this.scanRoots = this.normalizeScanRoots(additionalRoots);
    this.aliasResolver = aliasResolver;
    this.parser = parser;
  }

  /** Build the manufacturer-grouped details catalog. A result is reused for 5 seconds, like upstream. */
  async buildCatalog(): Promise<LutDetailsCatalog> {
    const now = performance.now() / 1000;
    if (
      this.catalogCacheValue !== null && this.catalogCacheCheckedAt !== null &&
      now - this.catalogCacheCheckedAt <= LutCatalogIndexer.CATALOG_SIGNATURE_TTL_SECONDS
    ) {
      return this.catalogCacheValue;
    }

    const candidatesByName = await this.discoverFileCandidates(true);
    await initImageCodec();
    // time.monotonic_ns()
    const revision = String(Math.trunc(performance.now() * 1e6));
    const grouped = new Map<string, LutCatalogItemSummary[]>();
    const resolvedPaths = new Map<string, string>();
    const resolvedSignatures = new Map<string, Signature>();
    let parseFailureCount = 0;
    for (const [name, candidates] of candidatesByName) {
      let parsed: ParsedLut | null = null;
      let resolvedPath: string | null = null;
      for (const path of candidates) {
        try {
          parsed = await this.parser.parse({ name, path });
          resolvedPath = path;
          break;
        } catch (error) {
          rethrowSiteErrors(error);
          parseFailureCount += 1;
        }
      }
      if (parsed === null || resolvedPath === null) continue;
      resolvedPaths.set(name, resolvedPath);
      resolvedSignatures.set(name, await this.pathSignature(resolvedPath));
      const identity = this.resolveIdentity(resolvedPath, parsed);
      const tokens = this.buildItemSearchTokens(parsed, identity);
      const rawMetadata = plainDicts(parsed.raw_metadata) as Dict;
      const display: Dict = {
        ...filamentDisplay(rawMetadata),
        ...filamentDisplay(rawMetadata.display ?? null),
        ...lutBoardPreview(
          { dtype: "uint8", shape: [parsed.rgb.length / 3, 3], data: parsed.rgb },
          parsed.color_mode as string | null, rawMetadata,
        ),
      };
      const item: LutCatalogItemSummary = {
        name,
        path: resolvedPath,
        color_mode: parsed.color_mode,
        source_kind: parsed.source_kind,
        compatibility_key: parsed.compatibility_key,
        manufacturer: identity.manufacturer,
        material_type: identity.material_type,
        manufacturer_source: identity.manufacturer_source,
        material_source: identity.material_source,
        search_tokens: tokens,
        revision,
        display: Object.keys(display).length > 0 ? display : null,
      };
      const items = grouped.get(identity.manufacturer);
      if (items) items.push(item);
      else grouped.set(identity.manufacturer, [item]);
    }

    const groups = [...grouped]
      .sort(([a], [b]) => compareCasefold(a, b))
      .map(([manufacturer, items]) => ({
        manufacturer,
        items: items.sort((a, b) => compareCasefold(a.material_type, b.material_type) || compareCasefold(a.name, b.name)),
      }));
    if (groups.length === 0 && parseFailureCount > 0) {
      throw new RuntimeError("All discovered LUT detail files failed to parse");
    }
    this.resolvedPathCache = resolvedPaths;
    this.resolvedPathSignatureCache = resolvedSignatures;
    const catalog: LutDetailsCatalog = { groups };
    this.catalogCacheCheckedAt = now;
    this.catalogCacheValue = catalog;
    return catalog;
  }

  /** Resolve one catalog display name to a library path, or null. */
  async findPathByName(name: string): Promise<string | null> {
    const cachedPath = this.resolvedPathCache.get(name);
    if (cachedPath !== undefined) {
      const cachedSignature = this.resolvedPathSignatureCache.get(name);
      const signature = await this.pathSignature(cachedPath);
      if (
        (await this.isFile(cachedPath)) && cachedSignature !== undefined &&
        cachedSignature[0] === signature[0] && cachedSignature[1] === signature[1]
      ) {
        return cachedPath;
      }
      this.resolvedPathCache.delete(name);
      this.resolvedPathSignatureCache.delete(name);
      this.candidateCache = null;
      this.clearCatalogCache();
    }
    const candidates = (await this.discoverFileCandidates()).get(name) ?? [];
    let hadExistingCandidate = false;
    for (const candidate of candidates) {
      if (!(await this.isFile(candidate))) continue;
      hadExistingCandidate = true;
      try {
        await this.parser.parse({ name, path: candidate });
        this.resolvedPathCache.set(name, candidate);
        this.resolvedPathSignatureCache.set(name, await this.pathSignature(candidate));
        return candidate;
      } catch (error) {
        rethrowSiteErrors(error);
      }
    }
    if (hadExistingCandidate) throw new RuntimeError(`LUT detail source exists but failed to parse: ${name}`);
    return null;
  }

  /** Canonical manufacturer and material: metadata, then folders, then the file name. */
  resolveIdentity(path: string, parsed: ParsedLut): ResolvedLutIdentity {
    const [folderVendor, folderMaterial] = this.inferFromFolder(path);
    const [fileVendor, fileMaterial] = this.inferFromFilename(path);

    const [manufacturerRaw, manufacturerSource] = firstNonEmpty(
      [parsed.metadata.manufacturer, "metadata"],
      [folderVendor, "folder"],
      [fileVendor, "filename"],
      ["Unlabeled", "fallback"],
    );
    const [materialRaw, materialSource] = firstNonEmpty(
      [parsed.metadata.type, "metadata"],
      [folderMaterial, "folder"],
      [fileMaterial, "filename"],
      ["", "fallback"],
    );
    const manufacturer = this.aliasResolver.canonicalizeManufacturer(manufacturerRaw) || "Unlabeled";
    const materialType = this.aliasResolver.canonicalizeMaterial(materialRaw);
    return {
      manufacturer,
      manufacturer_source: manufacturerSource,
      manufacturer_raw: manufacturerRaw,
      material_type: materialType,
      material_source: materialSource,
      material_raw: materialRaw,
    };
  }

  private clearCatalogCache(): void {
    this.catalogCacheCheckedAt = null;
    this.catalogCacheValue = null;
  }

  private async discoverFileCandidates(refresh = false): Promise<Map<string, string[]>> {
    if (this.candidateCache !== null && !refresh) return this.candidateCache;
    const discovered = new Map<string, string[]>();
    const seenPaths = new Set<string>();
    for (const [, root] of this.scanRoots) {
      // glob("**/*.ext", recursive=True) leaves out names and folders that start with "."; extensions are
      // case-sensitive.
      const visible = (await listUserFiles(root))
        .map((file) => file.path.slice(root.length + 1))
        .filter((relative) => !relative.split("/").some((part) => part.startsWith(".")));
      for (const extension of ALLOWED_EXTENSIONS) {
        for (const relative of visible) {
          if (!relative.endsWith(extension)) continue;
          const resolved = `${root}/${relative}`;
          if (seenPaths.has(resolved)) continue;
          const virtualParts = this.virtualRelativeParts(resolved);
          if (virtualParts.length === 0 || virtualParts[0] === "_sync") continue;
          seenPaths.add(resolved);
          const name = this.displayNameForPath(resolved);
          const paths = discovered.get(name);
          if (paths) paths.push(resolved);
          else discovered.set(name, [resolved]);
        }
      }
    }

    const priority = (path: string) => EXT_PRIORITY[extensionOf(path).toLowerCase()]!;
    const candidates = new Map(
      [...discovered]
        .map(([name, paths]) => [name, [...paths].sort((a, b) => priority(b) - priority(a))] as [string, string[]])
        .sort(([a], [b]) => compareCasefold(a, b)),
    );
    this.candidateCache = candidates;
    return candidates;
  }

  private async isFile(path: string): Promise<boolean> {
    return (await getUserFile(path)) !== undefined;
  }

  private async pathSignature(path: string): Promise<Signature> {
    const file = await getUserFile(path);
    return file === undefined ? [-1, -1] : [file.mtime, file.size];
  }

  private displayNameForPath(path: string): string {
    const relParts = this.virtualRelativeParts(path);
    const stem = stemOf(path);
    if (relParts.length >= 2) return [...relParts.slice(0, -1), stem].join(" - ");
    return stem;
  }

  private inferFromFolder(path: string): [string, string] {
    const relParts = this.identityRelativeParts(path);
    if (relParts.length < 2 || relParts[0] === "Custom") return ["", ""];
    const vendor = relParts[0]!;
    let material = "";
    if (relParts.length >= 3) {
      const second = pyStrip(relParts[1]!);
      if (!MODE_FOLDER_TOKENS.has(pyCasefold(second))) material = second;
    }
    return [vendor, material];
  }

  private identityRelativeParts(path: string): string[] {
    let parts = this.virtualRelativeParts(path);
    // Cloud and revision directories describe storage, not manufacturers.
    if (parts[0] === "Cloud") parts = parts.slice(1);
    if (parts[0] === "_revisions") return [baseName(path)];
    return parts;
  }

  private inferFromFilename(path: string): [string, string] {
    const stem = stemOf(path);
    const parts = stem.split("&");
    if (parts.length >= 2) {
      const vendor = pyStrip(parts[0]!);
      for (const rawMaterial of parts.slice(1).map((part) => pyStrip(part)).filter((part) => part)) {
        const canonicalMaterial = this.aliasResolver.canonicalizeMaterial(rawMaterial);
        if (canonicalMaterial !== rawMaterial) return [vendor, canonicalMaterial];
        const inferredMaterial = this.inferMaterialFromStem(rawMaterial);
        if (inferredMaterial) return [vendor, inferredMaterial];
      }
      return [vendor, ""];
    }
    const material = this.inferMaterialFromStem(stem);
    const underscoreParts = stem.split("_").map((part) => pyStrip(part)).filter((part) => part);
    if (underscoreParts.length >= 2 && material) {
      const relParts = this.identityRelativeParts(path);
      if (
        relParts.length >= 2 && relParts[0] !== "Custom" &&
        pyCasefold(underscoreParts[0]!) === pyCasefold(pyStrip(relParts[0]!))
      ) {
        return [underscoreParts[0]!, material];
      }
    }
    return ["", material];
  }

  private inferMaterialFromStem(stem: string): string {
    const tokens: string[] = [];
    const wholeStem = normalizeLookupToken(stem);
    if (wholeStem) tokens.push(wholeStem);
    for (const part of splitOnRuns(stem, (char) => isPySpace(char) || "-_&".includes(char))) {
      const token = normalizeLookupToken(part);
      if (token) tokens.push(token);
    }
    for (const [canonical, aliases] of this.aliasResolver.materials) {
      const candidates = [normalizeLookupToken(canonical), ...aliases.map((alias) => normalizeLookupToken(alias))];
      for (const candidate of candidates) {
        if (tokens.some((token) => matchesMaterialCandidate(token, candidate))) return canonical;
      }
    }
    return "";
  }

  private normalizeScanRoots(additionalRoots: readonly (readonly [string, string])[]): [string, string][] {
    const roots: [string, string][] = [["Preset", this.presetDir]];
    const seen = new Set([this.presetDir]);
    for (const [rawLabel, rawRoot] of additionalRoots) {
      const label = pyStrip(pyStr(rawLabel));
      const root = resolvePath(rawRoot);
      if (!label || seen.has(root)) continue;
      // Path.relative_to(): a root inside the preset folder (or equal to it) is already scanned.
      if (relativeParts(root, this.presetDir) !== null) continue;
      roots.push([label, root]);
      seen.add(root);
    }
    return roots;
  }

  private virtualRelativeParts(path: string): string[] {
    const resolved = resolvePath(path);
    for (const [label, root] of this.scanRoots) {
      const relative = relativeParts(resolved, root);
      if (relative === null) continue;
      if (label === "Preset") return relative;
      return [label, ...relative];
    }
    return [];
  }

  private buildItemSearchTokens(parsed: ParsedLut, identity: ResolvedLutIdentity): string[] {
    const manufacturerTokens = this.aliasResolver.buildSearchTokens({
      canonical: identity.manufacturer,
      rawValues: [identity.manufacturer_raw],
      aliases: this.aliasResolver.aliasesForManufacturer(identity.manufacturer),
    });
    const materialTokens = this.aliasResolver.buildSearchTokens({
      canonical: identity.material_type,
      rawValues: [identity.material_raw],
      aliases: this.aliasResolver.aliasesForMaterial(identity.material_type),
    });
    const nameTokens = this.aliasResolver.buildSearchTokens({
      canonical: parsed.name,
      rawValues: [baseName(parsed.path), stemOf(parsed.path)],
    });
    return [...new Set([...manufacturerTokens, ...materialTokens, ...nameTokens].filter((token) => token))];
  }
}

/** `path.relative_to(root).parts`, or null when the path is not inside the root. */
function relativeParts(path: string, root: string): string[] | null {
  if (path === root) return [];
  if (root === "") return path.split("/");
  return path.startsWith(`${root}/`) ? path.slice(root.length + 1).split("/") : null;
}

function matchesMaterialCandidate(token: string, candidate: string): boolean {
  if (token === candidate) return true;
  if (token.startsWith(candidate)) {
    const remainder = token.slice(candidate.length);
    return remainder.length > 0 && !isAsciiLetter(remainder[0]);
  }
  return false;
}

function firstNonEmpty(...candidates: [value: string, source: string][]): [string, string] {
  for (const [value, source] of candidates) {
    if (pyStrip(pyStr(value))) return [pyStrip(pyStr(value)), source];
  }
  return ["", "fallback"];
}
