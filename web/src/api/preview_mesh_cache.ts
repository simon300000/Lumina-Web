// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/preview_mesh_cache.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// Differences: the mesh is built in a compute Worker, which only knows the key once it has loaded the
// arrays. The slot therefore lives in the engine and the Worker gets a snapshot of it (`RecentMeshSnapshot`):
// it copies the remembered file when the key matches, and the engine remembers a new result afterwards.
// Python also lets equal builds that run at the same time wait for each other; here both build (same
// result, more work). `mesh_input_digest` hashes a canonical encoding instead of pickle bytes; only equality
// of keys matters.
import { CoreError } from "../core/errors";
import { isNdArray } from "../core/ndarray";
import { OSError, PyTypeError, RuntimeError, ValueError, registerError } from "../engine/errors";
import { Cv2Error } from "../wasm/opencv";
import { readFile, removeFile, writeFile } from "../engine/storage";

const encoder = new TextEncoder();

/** SHA-256 (hex) of the inputs, with arrays hashed by dtype, shape and bytes. */
export async function meshInputDigest(...inputs: unknown[]): Promise<string> {
  const parts: Uint8Array[] = [];
  const text = (tag: string, value: string) => parts.push(encoder.encode(`${tag}${value.length}:${value}`));
  const visit = (value: unknown): void => {
    if (value === null || value === undefined) text("N", "");
    else if (typeof value === "boolean") text("B", value ? "1" : "0");
    else if (typeof value === "number") text("F", Object.is(value, -0) ? "-0" : String(value));
    else if (typeof value === "bigint") text("I", value.toString());
    else if (typeof value === "string") text("S", value);
    else if (isNdArray(value)) {
      text("A", `${value.dtype}|${value.shape.join(",")}`);
      const view = value.data;
      parts.push(encoder.encode(`${view.byteLength}:`));
      parts.push(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
    } else if (ArrayBuffer.isView(value)) {
      text("V", `${value.constructor.name}|${value.byteLength}`);
      parts.push(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
    } else if (Array.isArray(value)) {
      text("L", String(value.length));
      value.forEach(visit);
    } else if (value instanceof Map) {
      text("D", String(value.size));
      for (const [key, item] of value) {
        visit(key);
        visit(item);
      }
    } else if (typeof value === "object") {
      const entries = Object.entries(value);
      text("D", String(entries.length));
      for (const [key, item] of entries) {
        visit(key);
        visit(item);
      }
    } else text("?", String(value));
  };
  inputs.forEach(visit);
  const length = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const all = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    all.set(part, offset);
    offset += part.byteLength;
  }
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", all));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** What a compute Worker needs to reuse the remembered mesh. */
export interface RecentMeshSnapshot {
  key: string;
  path: string;
  colorContours: unknown;
}

/** One stored slot: the last rendered mesh and its colour contours. */
export class RecentPreviewMesh {
  private slot: RecentMeshSnapshot | null = null;

  snapshot(): RecentMeshSnapshot | null {
    return this.slot === null ? null : { ...this.slot };
  }

  async clear(): Promise<void> {
    const slot = this.slot;
    this.slot = null;
    if (slot !== null) await removeFile(slot.path).catch(() => false);
  }

  /** Keep a copy of a freshly rendered file. If that fails, the session's own file is still usable. */
  async remember(key: string, path: string, colorContours: unknown): Promise<void> {
    try {
      const file = await readFile(path);
      if (file === null) throw new OSError("rendered mesh is missing");
      const copy = await writeFile(file, ".glb");
      const previous = this.slot;
      this.slot = { key, path: copy, colorContours: structuredClone(colorContours) };
      if (previous !== null) await removeFile(previous.path).catch(() => false);
    } catch (error) {
      if (!(error instanceof OSError)) throw error;
      await this.clear();
    }
  }
}

// ---------------------------------------------------------------- shared by async_glb.ts and its task

export const GLB_CACHE_UNAVAILABLE_MESSAGE =
  "3D preview cache is unavailable. Re-run preview before updating the 3D preview.";

/** Public-safe GLB failure raised when preview-cache artifacts are stale. */
export class GlbPreviewCacheUnavailableError extends RuntimeError {}
registerError("_GlbPreviewCacheUnavailableError", GlbPreviewCacheUnavailableError);

export type PreviewGlbRenderer = "vector_analytic" | "segmented";

export function requestedRenderer(cache: Record<string, any>): PreviewGlbRenderer {
  const mode = cache.modeling_mode;
  return mode === "vector" && (Object.hasOwn(cache, "enable_smooth_vector_preview")
    ? cache.enable_smooth_vector_preview : true) ? "vector_analytic" : "segmented";
}

/** `except _GLB_BUILD_ERRORS` (NON_FATAL_GLB_ERRORS + CoreError). */
export function isGlbBuildError(error: unknown): error is Error {
  return (
    error instanceof ValueError || error instanceof PyTypeError || error instanceof OSError ||
    error instanceof RuntimeError || error instanceof Cv2Error || error instanceof CoreError
  );
}

