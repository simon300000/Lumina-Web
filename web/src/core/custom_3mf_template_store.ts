// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a port of Lumina-Layers (Lumina Studio)
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * The browser {@link TemplateStore} of core/custom_3mf_templates.ts.
 *
 * - User templates: the original keeps them in the user-data directory (`3mf-templates/<id>.json`). Here
 *   they are library files in IndexedDB with the same path, so they survive reloads and cache clearing,
 *   and every Worker of the site sees them.
 * - Project templates: the original writes them to `TEMP_DIR/project_3mf_templates/<id>.json` and
 *   registers that file with the session, so they go with the session. Here they are temporary files of
 *   this engine ({@link projectTemplatePath}), which the projects route registers in the same way.
 */
import { withLock } from "../engine/db";
import { OSError, UnicodeDecodeError } from "../engine/errors";
import { fileExists, getEngineId, listFilePaths, openFileWriter, readFile, removeFile } from "../engine/storage";
import { changeUserFiles, getUserFile, listUserFiles } from "../engine/user_files";
import type { TemplateScope, TemplateStore } from "./custom_3mf_templates";

const USER_DIRECTORY = "3mf-templates";
const PROJECT_PREFIX = "project_3mf_templates.";

/** The storage path of a project template of this engine, for the session's temp file list. */
export function projectTemplatePath(id: string): string {
  return `${getEngineId()}/${PROJECT_PREFIX}${id}.json`;
}

const userPath = (id: string): string => `${USER_DIRECTORY}/${id}.json`;

/** Writes and deletes of user templates hold this lock, which all tabs share. */
const LOCK = "3mf-templates";

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** `Path.read_text(encoding="utf-8")`. */
function decode(bytes: Uint8Array): string {
  try {
    return utf8.decode(bytes);
  } catch {
    throw new UnicodeDecodeError("utf-8", bytes, 0, 1, "invalid start byte");
  }
}

/** `glob("*.json")`: no subfolders, and no names that start with ".". */
const isDocument = (name: string): boolean => !name.includes("/") && !name.startsWith(".") && name.endsWith(".json");

export class BrowserTemplateStore implements TemplateStore {
  async list(scope: TemplateScope): Promise<string[]> {
    if (scope === "user") {
      return (await listUserFiles(USER_DIRECTORY))
        .map(({ path }) => path.slice(USER_DIRECTORY.length + 1))
        .filter(isDocument)
        .map((name) => name.slice(0, -".json".length));
    }
    const prefix = `${getEngineId()}/${PROJECT_PREFIX}`;
    return (await listFilePaths())
      .filter((path) => path.startsWith(prefix) && isDocument(path.slice(prefix.length)))
      .map((path) => path.slice(prefix.length, -".json".length));
  }

  async read(scope: TemplateScope, id: string): Promise<string | null> {
    const blob = scope === "user" ? (await getUserFile(userPath(id)))?.blob : await readFile(projectTemplatePath(id));
    if (!blob) return null;
    return decode(new Uint8Array(await blob.arrayBuffer()));
  }

  async write(scope: TemplateScope, id: string, text: string): Promise<void> {
    if (scope === "user") {
      // One transaction, so the document is replaced as a whole, like `os.replace`.
      await withLock(LOCK, () => changeUserFiles((files) => files.write(userPath(id), text)));
      return;
    }
    const writer = await openFileWriter(projectTemplatePath(id));
    try {
      writer.write(new TextEncoder().encode(text));
    } catch (error) {
      await writer.abort();
      throw error;
    }
    await writer.close();
  }

  async delete(scope: TemplateScope, id: string): Promise<boolean> {
    if (scope === "user") {
      return withLock(LOCK, () => changeUserFiles(async (files) => {
        if (!(await files.get(userPath(id)))) return false;
        await files.remove(userPath(id));
        return true;
      }));
    }
    const path = projectTemplatePath(id);
    if (!(await fileExists(path))) return false;
    if (!(await removeFile(path))) throw new OSError(16, "Device or resource busy", path);
    return true;
  }
}
