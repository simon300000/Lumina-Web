// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/resource_seed.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Persistent, tab-safe initialization of a shared resource library.
 *
 * Paths are relative to the user's library (`engine/user_files.ts`). Differences from upstream:
 * - The state directory has no lock file: `seed_lock` holds a Web Lock (shared by all tabs) named after the
 *   state directory instead of an `flock` on `seed.lock`. Directories exist only through their files.
 * - `seed.json` is written with one put, so there is no temporary file to rename.
 * - `seed_catalog_signature` has no inode or ctime to read: a user file has a size and an mtime only.
 * - `LUMINA_<FAMILY>_SEED_SHA256` cannot be set in a browser, so the expected hash is always empty and
 *   `verify_seed_release` only checks a package that has a release descriptor.
 */
import { tryLock } from "../engine/db";
import {
  FileNotFoundError, KeyError, OSError, PyTypeError, RuntimeError, UnicodeDecodeError, UnicodeEncodeError, UnicodeError,
  ValueError, registerError,
} from "../engine/errors";
import { changeUserFiles, getUserFile, readUserFileBytes } from "../engine/user_files";
import { PyFloat, pyJsonLoads } from "../lib/python_json";
import { pyBool, pyTypeName } from "../lib/py_builtins";
import { sha256Hex } from "./download";
import { type Dict, dumpJson, get, hasKey, isDict, isoformatUtc, pyStr } from "./single_stage/python_support";

/** Another application instance is initializing this library. */
export class SeedBusyError extends RuntimeError {}
registerError("SeedBusyError", SeedBusyError);

const STATES = ["initializing", "ready", "failed"];

/**
 * `bytes.decode("utf-8")` with the position and reason of CPython's first error (`unicodeobject.c`,
 * `unicode_decode_utf8`).
 */
function decodeUtf8Strict(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    // Find the error below.
  }
  const continuation = (index: number): boolean => (bytes[index] & 0xc0) === 0x80;
  const fail = (start: number, end: number, reason: string): never => {
    throw new UnicodeDecodeError("utf-8", bytes, start, end, reason);
  };
  for (let position = 0; position < bytes.length;) {
    const first = bytes[position];
    const left = bytes.length - position;
    if (first < 0x80) {
      position += 1;
    } else if (first < 0xc2) {
      fail(position, position + 1, "invalid start byte");
    } else if (first < 0xe0) {
      if (left < 2) fail(position, bytes.length, "unexpected end of data");
      if (!continuation(position + 1)) fail(position, position + 1, "invalid continuation byte");
      position += 2;
    } else if (first < 0xf0) {
      const second = bytes[position + 1];
      if (left >= 2 && (!continuation(position + 1) || (first === 0xe0 && second < 0xa0) || (first === 0xed && second >= 0xa0))) {
        fail(position, position + 1, "invalid continuation byte");
      }
      if (left < 3) fail(position, bytes.length, "unexpected end of data");
      if (!continuation(position + 2)) fail(position, position + 2, "invalid continuation byte");
      position += 3;
    } else if (first < 0xf5) {
      const second = bytes[position + 1];
      if (left >= 2 && (!continuation(position + 1) || (first === 0xf0 && second < 0x90) || (first === 0xf4 && second >= 0x90))) {
        fail(position, position + 1, "invalid continuation byte");
      }
      if (left >= 3 && !continuation(position + 2)) fail(position, position + 2, "invalid continuation byte");
      if (left < 4) fail(position, bytes.length, "unexpected end of data");
      if (!continuation(position + 3)) fail(position, position + 3, "invalid continuation byte");
      position += 4;
    } else {
      fail(position, position + 1, "invalid start byte");
    }
  }
  throw new Error("The decoder rejected valid UTF-8");
}

/** `Path.read_text(encoding="utf-8")`: universal newlines turn \r\n and \r into \n. */
async function readText(path: string): Promise<string> {
  return decodeUtf8Strict(await readUserFileBytes(path)).replace(/\r\n?/g, "\n");
}

/** `path.parent.parent / "resource-release.json"` */
function releaseDescriptorPath(path: string): string {
  return [...path.split("/").slice(0, -2), "resource-release.json"].join("/");
}

/** `(size, mtime_ns)` of a file; upstream also has the inode and ctime. */
async function marker(path: string): Promise<[number, bigint]> {
  const file = await getUserFile(path);
  if (file === undefined) throw new FileNotFoundError(2, "No such file or directory", path);
  return [file.size, BigInt(Math.round(file.mtime * 1e9))];
}

/** Invalidate cached display metadata when the source or verification inputs change. */
export async function seedCatalogSignature(path: string, _family: string): Promise<unknown[]> {
  const descriptor = releaseDescriptorPath(path);
  return [await marker(path), (await getUserFile(descriptor)) !== undefined ? await marker(descriptor) : null, null];
}

/** `value == number` for a JSON value (`True == 1`, `1.0 == 1`). */
function equalsNumber(value: unknown, number: number): boolean {
  if (typeof value === "boolean") return Number(value) === number;
  if (typeof value === "number") return value === number;
  if (typeof value === "bigint") return value === BigInt(number);
  return value instanceof PyFloat && value.value === number;
}

/**
 * Verify packaged resources against their paired release descriptor. Standalone user-supplied legacy seeds
 * remain supported without a descriptor. Returns the dataset version, or null.
 */
export async function verifySeedRelease(path: string, family: string): Promise<string | null> {
  const descriptor = releaseDescriptorPath(path);
  let version: string | null = null;
  let artifact: unknown = null;
  const descriptorFile = await getUserFile(descriptor);
  if (descriptorFile !== undefined) {
    if (descriptorFile.size > 512 * 1024) throw new ValueError("Starter resource descriptor exceeds the size limit");
    const release = pyJsonLoads(await readText(descriptor));
    if (!isDict(release) || get(release, "kind") !== "lumina_resource_release" ||
        !equalsNumber(get(release, "schema_version"), 1)) {
      throw new ValueError("Unsupported starter resource descriptor");
    }
    const artifacts = get(release, "artifacts");
    artifact = isDict(artifacts) ? get(artifacts, family) : null;
    if (!isDict(artifact) || get(artifact, "path") !== path.split("/").at(-1) ||
        !equalsNumber(get(artifact, "bytes"), (await marker(path))[0])) {
      throw new ValueError(`Starter ${family} resource does not match its release`);
    }
    const datasetVersion = get(release, "dataset_version");
    if (typeof datasetVersion !== "string" || !datasetVersion) {
      throw new ValueError("Starter resource dataset version is missing");
    }
    version = datasetVersion;
  }
  if (artifact === null) return null;
  const digest = await sha256Hex(await readUserFileBytes(path));
  if (digest !== (artifact as Dict).sha256) throw new ValueError(`Starter ${family} resource does not match its release`);
  return version;
}

/**
 * Run `fn` while this library's initialization lock is held. A lock held by another tab, or by an earlier
 * call that has not finished, raises `SeedBusyError` at once.
 */
export async function seedLock<T>(stateDir: string, fn: () => Promise<T>): Promise<T> {
  const result = await tryLock(`seed:${stateDir}`, async () => ({ value: await fn() }));
  if (result === null) {
    throw new SeedBusyError("Resource library is being initialized by another instance");
  }
  return result.value;
}

export async function readSeedState(stateDir: string): Promise<Dict> {
  const path = `${stateDir}/seed.json`;
  if ((await getUserFile(path)) === undefined) return { state: "uninitialized" };
  try {
    const payload = pyJsonLoads(await readText(path));
    if (!isDict(payload)) throw new ValueError("Invalid seed state");
    const state = get(payload, "state");
    // `state not in {…}` hashes the value
    if (Array.isArray(state) || isDict(state)) throw new PyTypeError(`unhashable type: '${pyTypeName(state)}'`);
    if (typeof state !== "string" || !STATES.includes(state)) throw new ValueError("Invalid seed state");
    return payload;
  } catch (error) {
    if (!(error instanceof OSError || error instanceof ValueError || error instanceof UnicodeError)) throw error;
    // A damaged record must not silently authorize automatic reinstallation.
    return { state: "failed", error: "Resource initialization record is unreadable", needs_restore: true };
  }
}

export async function writeSeedState(stateDir: string, fields: Dict): Promise<void> {
  const text = dumpJson({ schema_version: 1, updated_at: isoformatUtc(), ...fields });
  // `write_text` cannot encode a lone surrogate. Positions count code points.
  let position = 0;
  for (const char of text) {
    const code = char.codePointAt(0)!;
    if (code >= 0xd800 && code <= 0xdfff) throw new UnicodeEncodeError("utf-8", text, position, position + 1, "surrogates not allowed");
    position += 1;
  }
  await changeUserFiles((files) => files.write(`${stateDir}/seed.json`, text));
}

/** Install once; retries retain the installer's revision-level idempotency. */
export function initializeSeed(options: {
  stateDir: string;
  hasContent: () => boolean | Promise<boolean>;
  install: () => Promise<Dict | null> | Dict | null;
  restore?: boolean;
}): Promise<Dict | null> {
  const { stateDir, hasContent, install, restore = false } = options;
  return seedLock(stateDir, async () => {
    const state = await readSeedState(stateDir);
    if (!restore) {
      if (state.state === "ready" || pyBool(get(state, "needs_restore"))) return null;
      if (state.state === "uninitialized" && (await hasContent())) {
        await writeSeedState(stateDir, { state: "ready", reason: "existing_library" });
        return null;
      }
    }
    await writeSeedState(stateDir, { state: "initializing" });
    let result: Dict | null;
    try {
      result = await install();
    } catch (error) {
      await writeSeedState(stateDir, { state: "failed", error: error instanceof Error ? error.message : pyStr(error) });
      throw error;
    }
    if (result === null) {
      // Remember that the library has been opened even without a bundled seed. A later application upgrade
      // must not resurrect deleted data.
      await writeSeedState(stateDir, { state: "ready", reason: "no_bundled_seed" });
    } else {
      if (!hasKey(result, "installed_count")) throw new KeyError("installed_count");
      await writeSeedState(stateDir, {
        state: "ready",
        installed_count: result.installed_count,
        dataset_version: get(result, "dataset_version"),
      });
    }
    return result;
  });
}
