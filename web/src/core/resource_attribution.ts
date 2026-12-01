// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/resource_attribution.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

/** Bounded public source declarations; account identity is owned by Registry. */
import { ValueError } from "../engine/errors";
import { pyBool, pyGet, pyStrip } from "../lib/py_builtins";
import { urlsplit } from "../lib/python_url";
import { type Dict, isDict } from "./python_dict";

const RELATIONSHIPS = ["original", "adapted", "redistributed"];
// eslint-disable-next-line no-control-regex
const CONTROL = /[\0-\x1f]/;
// eslint-disable-next-line no-control-regex
const CONTROL_EXCEPT_LINES = /[\0-\x08\x0b\x0c\x0e-\x1f]/;

function isPublicUrl(value: string): boolean {
  try {
    const parsed = urlsplit(value);
    return ["http", "https"].includes(parsed.scheme) && !!parsed.hostname && !parsed.username && !parsed.password;
  } catch (error) {
    if (error instanceof ValueError) return false;
    throw error;
  }
}

/** Validate a declaration without interpreting it as proof of authorship. */
export function normalizeAttribution(value: unknown): Dict {
  if (!isDict(value)) throw new ValueError("Resource attribution must be an object.");
  const relationship = pyGet(value, "relationship");
  if (typeof relationship !== "string" || !RELATIONSHIPS.includes(relationship)) {
    throw new ValueError("Choose whether this is your calibration, an adaptation or a redistribution.");
  }
  // Names and IDs for original work come from the authenticated contributor,
  // never from an editable author field in an uploaded package.
  if (relationship === "original") return { relationship };
  const result: Dict = { relationship };
  for (const [field, limit] of [["original_author", 200], ["source_url", 2048], ["rights_basis", 1000]] as const) {
    const text = pyGet(value, field, "");
    if (typeof text !== "string" || [...pyStrip(text)].length > limit ||
        (field === "rights_basis" ? CONTROL_EXCEPT_LINES : CONTROL).test(text)) {
      throw new ValueError(`Invalid attribution field: ${field}.`);
    }
    result[field] = pyStrip(text);
  }
  if (!result.original_author || !result.rights_basis) {
    throw new ValueError("Name the original author and describe the original license or permission.");
  }
  if (result.source_url && !isPublicUrl(result.source_url as string)) {
    throw new ValueError("Use an HTTP(S) source link without credentials.");
  }
  const source = pyGet(value, "source");
  if (source !== null) {
    if (!isDict(source) || typeof source.kind !== "string" || !["materials", "luts"].includes(source.kind)) {
      throw new ValueError("Invalid original resource reference.");
    }
    const reference: Dict = { kind: source.kind };
    for (const field of ["resource_id", "revision_id"]) {
      const text = pyGet(source, field);
      if (typeof text !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,199}$/.test(text)) {
        throw new ValueError("Invalid original resource identity.");
      }
      reference[field] = text;
    }
    const contentHash = pyGet(source, "content_hash");
    if (typeof contentHash !== "string" || !/^sha256:[a-f0-9]{64}$/.test(contentHash)) {
      throw new ValueError("Invalid original resource content hash.");
    }
    reference.content_hash = contentHash;
    result.source = reference;
  }
  if (!pyBool(result.source_url) && !("source" in result)) throw new ValueError("Provide the original source link.");
  return result;
}
