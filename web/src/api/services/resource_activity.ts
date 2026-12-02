// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/services/resource_activity.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

/** Resolve account resource identities from verified local installations. */
import { KeyError, OSError, ValueError } from "../../engine/errors";
import { readUserFileBytes } from "../../engine/user_files";
import { type Dict, isDict, isNonBlankString } from "../../core/python_dict";
import { pyBool, pyGet, pyGetItem } from "../../lib/py_builtins";
import { type ResourceKind, jsonLoads, sha } from "../../core/resource_contribution";
import { contributionDeps as library } from "../../core/resource_contribution_deps";

const removePrefix = (hash: string) => hash.replace(/^sha256:/, "");

async function lutRows(): Promise<unknown[]> {
  return Object.values(pyGet(await library.readInstalledLutIndex(), "luts", {}) as Dict);
}

async function localMaterial(key: string): Promise<{ metadata: unknown; hash: string | null }> {
  const directory = await library.resolveSavedMaterialDir(key);
  const metadata = jsonLoads(await readUserFileBytes(`${directory}/material.json`));
  return { metadata, hash: await library.localMaterialContentHash(directory, metadata) };
}

/** Link installed data by verified identity, never by a display name alone. */
export async function localResourceReferences(kind: ResourceKind): Promise<Dict> {
  const items: Dict = {};
  if (kind === "luts") {
    const byHash = new Map<string, Dict>();
    const ambiguous = new Set<string>();
    for (const row of await lutRows()) {
      if (!["lut_id", "revision_id", "content_hash"].every((key) => pyBool(pyGet(row, key)))) continue;
      const digest = removePrefix(pyGetItem(row, "content_hash") as string);
      const other = byHash.get(digest);
      if (other && other.lut_id !== (row as Dict).lut_id) ambiguous.add(digest);
      byHash.set(digest, row as Dict);
    }
    for (const [name, path] of await library.getAllLutFiles()) {
      try {
        const digest = await sha(await readUserFileBytes(path));
        const row = ambiguous.has(digest) ? undefined : byHash.get(digest);
        if (row) {
          items[name] = { resource_id: row.lut_id, revision_id: row.revision_id, content_hash: row.content_hash };
        }
      } catch (error) {
        if (!(error instanceof OSError)) throw error;
      }
    }
    return { items };
  }
  for (const row of await library.installedMaterials()) {
    try {
      if (!pyBool(pyGet(row, "material_file_exists")) || await library.catalogMaterialSource(row) === null) continue;
      const directory = pyGetItem(row, "local_directory") as string;
      if ((await localMaterial(directory)).hash !== pyGetItem(row, "content_hash")) continue;
      items[directory] = {
        resource_id: pyGetItem(row, "material_id"), revision_id: pyGetItem(row, "revision_id"),
        content_hash: row.content_hash,
      };
    } catch (error) {
      if (!(error instanceof OSError || error instanceof ValueError || error instanceof KeyError)) throw error;
    }
  }
  return { items };
}

async function materialOrigin(key: string): Promise<{ row: Dict; hash: string | null; metadata: Dict } | null> {
  let row: Dict | undefined;
  for (const entry of await library.installedMaterials()) {
    if (pyGet(entry, "local_directory") === key && await library.catalogMaterialSource(entry) === "catalog") {
      row = entry;
      break;
    }
  }
  if (!row) return null;
  const { metadata, hash } = await localMaterial(key);
  return { row, hash, metadata: metadata as Dict };
}

/** The source could be one of several authors. */
const UNKNOWN_SOURCE = { reference: null, modified: false, original_author: "", rights_basis: "" };

async function lutOrigin(key: string): Promise<{ row: Dict; hash: string } | null | typeof UNKNOWN_SOURCE> {
  const path = await library.getLutPath(key);
  if (!path) return null;
  const hash = `sha256:${await sha(await readUserFileBytes(path))}`;
  const rows = (await lutRows()).filter(isDict).map((row): Dict => ({
    ...row, content_hash: `sha256:${removePrefix(Object.hasOwn(row, "content_hash") ? String(row.content_hash) : "")}`,
  }));
  let best: Dict | undefined;
  for (const row of rows) {
    if (await library.safeIndexInstalledPath(row) !== path) continue;
    // Like `max`, keep the first of several equal rows.
    const rank = (entry: Dict) => [Number(entry.content_hash === hash), String(entry.installed_at || "")] as const;
    if (!best) {
      best = row;
      continue;
    }
    const [current, next] = [rank(best), rank(row)];
    if (next[0] > current[0] || (next[0] === current[0] && next[1] > current[1])) best = row;
  }
  if (!best) {
    const matches = rows.filter((row) => row.content_hash === hash);
    // The bytes are public, but the actual source cannot be inferred
    // from several authors' identical calibrations.
    if (new Set(matches.map((row) => row.lut_id)).size > 1) return UNKNOWN_SOURCE;
    best = matches[0];
  }
  return best ? { row: best, hash } : null;
}

/** Retain the installed source even after local edits; inspect only this item. */
export async function localResourceOrigin(kind: ResourceKind, key: string): Promise<Dict | null> {
  const found = kind === "materials" ? await materialOrigin(key) : await lutOrigin(key);
  if (found === null || "reference" in found) return found;
  const { row, hash } = found;
  const idField = kind === "materials" ? "material_id" : "lut_id";
  if ([idField, "revision_id", "content_hash"].some((field) => typeof row[field] !== "string" || !row[field])) {
    throw new ValueError("The installed resource has incomplete source metadata.");
  }
  let display = isDict(row.display) ? row.display : {};
  if ("metadata" in found && !pyBool(display)) {
    const metadata = found.metadata as Dict;
    display = { ...metadata, ...(isDict(metadata.display) ? metadata.display : {}) };
  }
  const attribution = isDict(display.attribution) ? display.attribution : {};
  const author = [attribution.original_author, display.contributor_name, display.author].find(isNonBlankString) ?? "";
  const license = typeof display.license === "string" ? display.license : null;
  return {
    reference: {
      kind, resource_id: row[idField], revision_id: row.revision_id, content_hash: row.content_hash,
    },
    modified: hash !== row.content_hash,
    original_author: [...author].slice(0, 200).join(""),
    rights_basis: [...(license ?? "")].slice(0, 1000).join(""),
    license,
  };
}

/** Carry the installed manifest's declaration into a contribution snapshot. */
export function preserveOriginLicense(display: Dict, origin: Dict | null): Dict {
  const license = origin ? pyGet(origin, "license") : null;
  return isNonBlankString(license) ? { ...display, license } : display;
}
