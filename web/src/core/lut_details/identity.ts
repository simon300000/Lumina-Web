// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/lut_details/identity.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Shared LUT identity normalization. The alias table is fixed static data, so it is loaded once per Worker, like
// upstream's lru_cache. Async because static data is fetched.
import { pyBool, pyStr, pyStrip } from "../../lib/py_builtins";
import { AliasResolver } from "./aliases";

export const DEFAULT_ALIAS_PATH = "assets/lut_details_aliases.json";

let defaultResolver: Promise<AliasResolver> | null = null;

function defaultAliasResolver(): Promise<AliasResolver> {
  defaultResolver ??= AliasResolver.fromFile(DEFAULT_ALIAS_PATH).catch((error: unknown) => {
    // lru_cache does not keep a failed call.
    defaultResolver = null;
    throw error;
  });
  return defaultResolver;
}

/** The canonical manufacturer name used by LUT catalogs. */
export async function canonicalizeLutManufacturer(value: unknown): Promise<string> {
  const rawValue = pyStrip(pyBool(value) ? pyStr(value) : "");
  if (!rawValue) return "";
  return pyStrip((await defaultAliasResolver()).canonicalizeManufacturer(rawValue));
}
