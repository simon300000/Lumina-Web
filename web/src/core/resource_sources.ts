// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/resource_sources.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Per-workspace public catalog preferences. `resource-sources.json` lives in the IndexedDB `kv` store as the
 * text of the same JSON file (key `resource-sources.json`), so the size limit, schema check and the error for a
 * newer schema stay as they were. Account endpoints stay independent.
 */
import { getValue, setValue } from "../engine/db";
import { AttributeError, OSError, PyTypeError, ValueError } from "../engine/errors";
import { isPySpace, pyStrip, pyTypeName } from "../lib/py_builtins";
import { type JsonValue, PyFloat, pyJsonDumps, pyJsonLoads } from "../lib/python_json";
import { urlsplit } from "../lib/python_url";

export const SOURCES_KEY = "resource-sources.json";
const MAX_BYTES = 4096;

export interface SourcePreferences {
  mode: string;
  mirror_url: string;
}

const textBytes = (text: string) => new TextEncoder().encode(text).length;

export function normalizeSource(mode: unknown, mirrorUrl: unknown = ""): SourcePreferences {
  // Python: `mode not in {…}` needs a hashable value.
  const type = pyTypeName(mode);
  if (type === "list" || type === "dict") throw new PyTypeError(`unhashable type: '${type}'`);
  if (typeof mode !== "string" || !["default", "github", "mirror"].includes(mode)) {
    throw new ValueError("Choose the default source, GitHub or a static mirror.");
  }
  if (mode !== "mirror") return { mode, mirror_url: "" };
  if (typeof mirrorUrl !== "string") throw new AttributeError(`'${pyTypeName(mirrorUrl)}' object has no attribute 'strip'`);
  const value = pyStrip(mirrorUrl).replace(/\/+$/, "");
  try {
    const parsed = urlsplit(value);
    void parsed.port;
    if (
      [...value].length > 2048 || // Python len() counts code points
      !parsed.hostname ||
      parsed.username ||
      parsed.password ||
      parsed.query ||
      parsed.fragment ||
      [...value].some(isPySpace) ||
      value.includes("%") ||
      value.includes("\\") ||
      parsed.path.split("/").some((part) => part === "." || part === "..") ||
      !["https", "http"].includes(parsed.scheme) ||
      (parsed.scheme === "http" && !["localhost", "127.0.0.1", "::1"].includes(parsed.hostname))
    ) {
      throw new ValueError("invalid");
    }
  } catch (error) {
    if (!(error instanceof ValueError)) throw error;
    throw new ValueError("Use an HTTPS static catalog address without credentials, query or fragment.", {
      cause: error,
    });
  }
  return { mode, mirror_url: value };
}

/** IndexedDB reports most failures as a `DOMException`. File access of upstream raises `OSError`. */
async function storage<T>(operation: Promise<T>): Promise<T> {
  try {
    return await operation;
  } catch (error) {
    if (error instanceof DOMException) throw new OSError(error.message, { cause: error });
    throw error;
  }
}

/** `except (OSError, ValueError, TypeError, AttributeError)` */
const isSettingsError = (error: unknown) =>
  error instanceof OSError || error instanceof ValueError || error instanceof PyTypeError || error instanceof AttributeError;

export async function sourcePreferences(): Promise<SourcePreferences> {
  const text = await storage(getValue<string>(SOURCES_KEY));
  if (text === undefined) return normalizeSource("default");
  if (textBytes(text) > MAX_BYTES) throw new ValueError("Resource source settings exceed the supported size.");
  const data = pyJsonLoads(text) as JsonValue;
  const version = data !== null && typeof data === "object" && !Array.isArray(data) && !(data instanceof PyFloat)
    ? (data as Record<string, unknown>).schema_version
    : undefined;
  // Python: `data.get("schema_version") != 1`, and 1.0 == 1 == True.
  const isOne = version === 1 || version === 1n || version === true || (version instanceof PyFloat && version.value === 1);
  if (!isOne) {
    throw new ValueError("Unsupported resource source settings. Restore the settings file before changing sources.");
  }
  const record = data as Record<string, unknown>;
  return normalizeSource(Object.hasOwn(record, "mode") ? record.mode : "", Object.hasOwn(record, "mirror_url") ? record.mirror_url : "");
}

/** A broken optional preference must not prevent startup or local conversion. */
export async function effectivePreferences(): Promise<SourcePreferences> {
  try {
    return await sourcePreferences();
  } catch (error) {
    if (isSettingsError(error)) return normalizeSource("default");
    throw error;
  }
}

export async function saveSourcePreferences(mode: string, mirrorUrl = ""): Promise<SourcePreferences> {
  const value = normalizeSource(mode, mirrorUrl);
  await sourcePreferences(); // Preserve unknown/newer schemas rather than overwrite them.
  await storage(setValue(SOURCES_KEY, pyJsonDumps({ schema_version: 1, ...value })));
  return value;
}

export async function sourceSettingsStatus(): Promise<SourcePreferences & { error: string | null }> {
  try {
    return { ...(await sourcePreferences()), error: null };
  } catch (error) {
    if (isSettingsError(error)) {
      return { ...normalizeSource("default"), error: "invalid_settings" };
    }
    throw error;
  }
}
