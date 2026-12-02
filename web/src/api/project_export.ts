// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/project_export.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// Explicit revision attachment at the final artifact boundary. Differences: the revision is returned as a
// Blob that is read on demand, and embedding writes a new file (see core/projects/export.ts), so
// `embedGeneratedProject` returns the path of the result and deletes the input when they differ.
// core/projects/export is imported when a revision is embedded: its ProjectValidationError and the one of
// wasm/fatcat.ts are both registered as "ProjectValidationError" in main, so loading both modules throws.
import { FileNotFoundError } from "../engine/errors";
import { HTTPException } from "../engine/http";
import { readFile, removeFile } from "../engine/storage";
import type { FileRegistry } from "./file_registry";

export async function revisionBytes(fileId: string | null | undefined, registry: FileRegistry): Promise<Blob | null> {
  if (!fileId) return null;
  const entry = await registry.getEntry(fileId);
  if (!entry || entry.purpose !== "project_revision" || entry.is_public !== false) {
    throw new HTTPException(422, "The requested project revision is unavailable");
  }
  const resolved = await registry.resolve(fileId);
  if (resolved === null) throw new HTTPException(422, "The requested project revision has expired");
  const file = await readFile(resolved.path);
  if (file === null) throw new FileNotFoundError(2, "No such file or directory", resolved.path);
  return file;
}

/** Embed the revision in a generated 3MF or ZIP. Returns the path of the result. */
export async function embedGeneratedProject(
  path: string, fileId: string | null | undefined, registry: FileRegistry,
): Promise<string> {
  const data = await revisionBytes(fileId, registry);
  if (data === null) return path;
  const { embedProjectInGeneratedFile } = await import("../core/projects/export");
  const embedded = await embedProjectInGeneratedFile(path, data);
  if (embedded !== path) await removeFile(path);
  return embedded;
}
