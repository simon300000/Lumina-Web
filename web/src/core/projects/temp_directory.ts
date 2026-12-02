// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a port of Lumina-Layers (Lumina Studio)
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * A temporary directory in engine storage, for the code of core/projects and api/project_* that uses
 * `tempfile.mkdtemp(dir=TEMP_DIR)` and writes files below it.
 *
 * Engine storage has no directories (a path is `<engine id>/<name>`, name `[\w.-]+`), so a directory is a name
 * prefix: `<engine id>/<label>_<random hex>.`. A relative path below it (`dependencies/0.json`) is encoded into
 * the name: every UTF-8 byte other than `A-Z a-z 0-9 . -` is written as `_` and two hex digits, so `/` becomes
 * `_2f`. The encoding is reversible, keeps the file extension, and different paths never share a name.
 */
import { getEngineId, listFilePaths, openFileWriter, removeFile } from "../../engine/storage";

const KEEP = /[A-Za-z0-9.-]/;

function encodeName(relative: string): string {
  let out = "";
  for (const byte of new TextEncoder().encode(relative)) {
    const char = String.fromCharCode(byte);
    out += byte < 0x80 && KEEP.test(char) ? char : `_${byte.toString(16).padStart(2, "0")}`;
  }
  return out;
}

function decodeName(name: string): string | null {
  const bytes: number[] = [];
  for (let index = 0; index < name.length; index++) {
    const char = name[index]!;
    if (char === "_") {
      const hex = name.slice(index + 1, index + 3);
      if (!/^[0-9a-f]{2}$/.test(hex)) return null;
      bytes.push(parseInt(hex, 16));
      index += 2;
    } else if (KEEP.test(char)) {
      bytes.push(char.charCodeAt(0));
    } else {
      return null;
    }
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(bytes));
  } catch {
    return null;
  }
}

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export class TempDirectory {
  private constructor(readonly prefix: string) {}

  /** `tempfile.mkdtemp(prefix=label + "_", dir=TEMP_DIR)`; nothing is written until a file is. */
  static create(label: string): TempDirectory {
    if (!/^[A-Za-z0-9_]+$/.test(label)) throw new Error(`Invalid temporary directory label: ${label}`);
    return new TempDirectory(`${getEngineId()}/${label}_${crypto.randomUUID().replaceAll("-", "")}.`);
  }

  /** The directory whose prefix is `prefix` (a value from {@link TempDirectory.prefix}). */
  static at(prefix: string): TempDirectory {
    return new TempDirectory(prefix);
  }

  /** The storage path of a relative path below this directory. */
  path(relative: string): string {
    return this.prefix + encodeName(relative);
  }

  /** `directory / name` as a directory. */
  subdirectory(name: string): TempDirectory {
    return new TempDirectory(this.path(`${name}/`));
  }

  /** The relative path of a storage path below this directory, or null. A subdirectory prefix ends with "/". */
  relativeName(path: string): string | null {
    if (!path.startsWith(this.prefix)) return null;
    return decodeName(path.slice(this.prefix.length));
  }

  /** Relative paths of the files below this directory, recursively, in code point order. */
  async names(): Promise<string[]> {
    const names: string[] = [];
    for (const path of await this.paths()) {
      const name = this.relativeName(path);
      if (name !== null) names.push(name);
    }
    return names.sort(compare);
  }

  /** Storage paths of the files below this directory. */
  async paths(): Promise<string[]> {
    return (await listFilePaths()).filter((path) => path.startsWith(this.prefix) && this.relativeName(path) !== null);
  }

  /** `(directory / relative).write_bytes(data)`. Returns the storage path. */
  async write(relative: string, data: Uint8Array): Promise<string> {
    const writer = await openFileWriter(this.path(relative));
    try {
      writer.write(data as Uint8Array<ArrayBuffer>);
    } catch (error) {
      await writer.abort();
      throw error;
    }
    await writer.close();
    return writer.path;
  }

  /** `shutil.rmtree(directory, ignore_errors=True)`. */
  async remove(): Promise<void> {
    for (const path of await this.paths()) await removeFile(path).catch(() => false);
  }
}
