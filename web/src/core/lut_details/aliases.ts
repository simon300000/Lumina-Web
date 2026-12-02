// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/lut_details/aliases.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Alias resolution for LUT details search. The alias file is static data (`readStaticData`).
import { PyTypeError } from "../../engine/errors";
import { readStaticData } from "../../engine/static_data";
import { isPySpace, pyCasefold, pyStr, pyStrip } from "../../lib/py_builtins";
import { dictGet, isDict, lutJsonLoads } from "../lut_payload";

const SEPARATORS = new Set(["-", "_", "&", "/", "\\"]);

/** Normalize a free-form token for lookup and prefix matching: casefold, strip, drop spaces and separators. */
export function normalizeLookupToken(value: string | null | undefined): string {
  const raw = pyStrip(pyCasefold(value || ""));
  return Array.from(raw).filter((char) => !isPySpace(char) && !SEPARATORS.has(char)).join("");
}

/** `re.split(pattern, text)` where the pattern is one or more characters of `isSeparator`. */
export function splitOnRuns(text: string, isSeparator: (char: string) => boolean): string[] {
  const parts: string[] = [];
  let current = "";
  let inRun = false;
  for (const char of text) {
    if (isSeparator(char)) {
      if (!inRun) parts.push(current);
      current = "";
      inRun = true;
    } else {
      current += char;
      inRun = false;
    }
  }
  parts.push(current);
  return parts;
}

function iterTokenVariants(value: string): string[] {
  const text = pyStrip(value || "");
  if (!text) return [];
  const variants = [normalizeLookupToken(text)];
  for (const part of splitOnRuns(text, (char) => isPySpace(char) || SEPARATORS.has(char))) {
    const token = normalizeLookupToken(part);
    if (token) variants.push(token);
  }
  return [...new Set(variants.filter((variant) => variant))];
}

/** Resolve canonical manufacturer/material names and search tokens. Maps keep the file's order. */
export class AliasResolver {
  constructor(
    readonly manufacturers: ReadonlyMap<string, readonly string[]>,
    readonly materials: ReadonlyMap<string, readonly string[]>,
  ) {}

  /** Load alias data from a static data JSON file. */
  static async fromFile(path: string): Promise<AliasResolver> {
    const data = lutJsonLoads(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await readStaticData(path)));
    const table = (key: string) => {
      const raw = dictGet(data, key, new Map());
      const result = new Map<string, string[]>();
      // dict(data.get(...)): the alias file has objects here.
      if (!isDict(raw)) throw new PyTypeError(`alias table ${key} is not an object`);
      for (const [name, value] of raw) if (Array.isArray(value)) result.set(pyStr(name), value.map(pyStr));
      return result;
    };
    return new AliasResolver(table("manufacturers"), table("materials"));
  }

  aliasesForManufacturer(canonical: string): readonly string[] {
    return this.manufacturers.get(canonical) ?? [];
  }

  aliasesForMaterial(canonical: string): readonly string[] {
    return this.materials.get(canonical) ?? [];
  }

  canonicalizeManufacturer(rawValue: string): string {
    return this.canonicalize(rawValue, this.manufacturers);
  }

  canonicalizeMaterial(rawValue: string): string {
    return this.canonicalize(rawValue, this.materials);
  }

  /** Unique normalized search tokens from the canonical value, the raw values and the aliases, in that order. */
  buildSearchTokens({ canonical, rawValues = null, aliases = null }: {
    canonical: string;
    rawValues?: Iterable<string> | null;
    aliases?: Iterable<string> | null;
  }): string[] {
    const ordered: string[] = [];
    const seen = new Set<string>();
    for (const value of [canonical, ...(rawValues ?? []), ...(aliases ?? [])]) {
      for (const token of iterTokenVariants(pyStr(value))) {
        if (token && !seen.has(token)) {
          seen.add(token);
          ordered.push(token);
        }
      }
    }
    return ordered;
  }

  private canonicalize(rawValue: string, mapping: ReadonlyMap<string, readonly string[]>): string {
    const token = normalizeLookupToken(rawValue);
    if (!token) return rawValue || "";
    for (const [canonical, aliases] of mapping) {
      if (normalizeLookupToken(canonical) === token) return canonical;
      if (aliases.some((alias) => normalizeLookupToken(alias) === token)) return canonical;
    }
    return rawValue || "";
  }
}
