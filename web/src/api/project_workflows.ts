// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/project_workflows.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// Only `resolve_project_lut` (for the LUT router) and `extractor_pages_dir` (for the extractor router) are ported. The rest of api/project_workflows.py (project
// sessions, imports and exports) is not ported yet.
import { HTTPException } from "../engine/http";
import { LUTManager } from "../utils/lut_manager";
import { sessionStore } from "./dependencies";
import type { SessionStore } from "./session_store";

/** The path of a LUT name: from the project's own LUTs when a project context is given, else from the library. */
export async function resolveProjectLut(
  name: string, contextId: string | null, store: SessionStore | null = null,
): Promise<string | null> {
  if (contextId) {
    const session = (store ?? sessionStore).get(contextId);
    if (session === null || !("project_luts" in session)) {
      throw new HTTPException(404, "Project color resources have expired; reopen the project");
    }
    const projectLuts = session.project_luts as Record<string, string> | Map<string, string>;
    if (projectLuts instanceof Map ? projectLuts.has(name) : Object.hasOwn(projectLuts, name)) {
      return projectLuts instanceof Map ? projectLuts.get(name)! : projectLuts[name]!;
    }
  }
  return LUTManager.getLutPath(name);
}

/** The pages folder of an extraction workspace session, or null without one. */
export function extractorPagesDir(store: SessionStore, sessionId: string | null): string | null {
  if (!sessionId) return null;
  const session = store.get(sessionId);
  if (!session || !session.project_extractor_pages_dir) {
    throw new HTTPException(404, "Extraction workspace has expired; reopen the project");
  }
  return session.project_extractor_pages_dir as string;
}
