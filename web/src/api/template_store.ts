// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a port of Lumina-Layers (Lumina Studio)
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * The `TemplateStore` of `core/custom_3mf_templates.ts` in the `lumina-web` IndexedDB database. The documents are
 * library files (`engine/user_files.ts`) with the original relative paths and the original text:
 * `3mf-templates/<id>.json` (the user data directory) and `project_3mf_templates/<id>.json` (upstream: the temp
 * directory). Like the original folders, only `*.json` files directly in the folder are documents.
 *
 * Writes and deletes hold the `3mf-templates` lock shared by all tabs. Each one is a single IndexedDB transaction,
 * so a document is replaced or removed as a whole, like `os.replace` and `unlink`.
 */
import type { TemplateScope, TemplateStore } from "../core/custom_3mf_templates";
import { withLock } from "../engine/db";
import { UnicodeDecodeError } from "../engine/errors";
import { changeUserFiles, getUserFile, listUserFiles } from "../engine/user_files";

const FOLDERS: Record<TemplateScope, string> = { user: "3mf-templates", project: "project_3mf_templates" };
const LOCK = "3mf-templates";

const documentPath = (scope: TemplateScope, id: string): string => `${FOLDERS[scope]}/${id}.json`;

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** `Path.read_text(encoding="utf-8")`. */
function decode(bytes: Uint8Array): string {
  try {
    return utf8.decode(bytes);
  } catch {
    throw new UnicodeDecodeError("utf-8", bytes, 0, 1, "invalid start byte");
  }
}

export const indexedDbTemplateStore: TemplateStore = {
  async list(scope) {
    const prefix = `${FOLDERS[scope]}/`;
    const ids: string[] = [];
    for (const file of await listUserFiles(FOLDERS[scope])) {
      const name = file.path.slice(prefix.length);
      // glob("*.json"): no subfolders, no names that start with ".".
      if (name.includes("/") || name.startsWith(".") || !name.endsWith(".json")) continue;
      ids.push(name.slice(0, -".json".length));
    }
    return ids;
  },

  async read(scope, id) {
    const file = await getUserFile(documentPath(scope, id));
    return file === undefined ? null : decode(new Uint8Array(await file.blob.arrayBuffer()));
  },

  write(scope, id, text) {
    return withLock(LOCK, () => changeUserFiles((files) => files.write(documentPath(scope, id), text)));
  },

  delete(scope, id) {
    return withLock(LOCK, () =>
      changeUserFiles(async (files) => {
        const path = documentPath(scope, id);
        if ((await files.get(path)) === undefined) return false;
        await files.remove(path);
        return true;
      }));
  },
};
