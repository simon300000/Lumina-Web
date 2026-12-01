// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/file_bridge.py (file_to_response) and api/app.py (serve_file) @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// Range handling follows Starlette's FileResponse. The engine and the service worker both use this module, so
// it must stay small. GLB files are not compressed here: nothing is sent over a network, and browsers do not
// decode `Content-Encoding` in service worker responses.
import { HTTPException, HttpResponse } from "../engine/http";
import { readFile } from "../engine/storage";
import type { FileRegistry } from "./file_registry";

const MEDIA_TYPES: Record<string, string> = {
  ".3mf": "application/vnd.ms-package.3dmanufacturing-3dmodel+xml",
  ".glb": "model/gltf-binary",
  ".zip": "application/zip",
  ".npy": "application/octet-stream",
  ".npz": "application/octet-stream",
  ".json": "application/json",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jfif": "image/jpeg",
  ".heic": "image/heic",
  ".heif": "image/heif",
  ".svg": "image/svg+xml",
  ".dng": "image/x-adobe-dng",
  ".cr2": "image/x-canon-cr2",
  ".cr3": "image/x-canon-cr3",
  ".nef": "image/x-nikon-nef",
  ".arw": "image/x-sony-arw",
  ".orf": "image/x-olympus-orf",
  ".rw2": "image/x-panasonic-rw2",
  ".raf": "image/x-fuji-raf",
  ".pef": "image/x-pentax-pef",
  ".srw": "image/x-samsung-srw",
  ".raw": "image/x-raw",
};

/** Infer the MIME type from the file extension. */
export function guessMediaType(path: string): string {
  const extension = /\.[^./]+$/.exec(path)?.[0].toLowerCase() ?? "";
  return MEDIA_TYPES[extension] ?? "application/octet-stream";
}

/** Python `urllib.parse.quote`. */
function quote(value: string): string {
  return encodeURIComponent(value)
    .replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
    .replaceAll("%2F", "/");
}

export function contentDisposition(filename: string): string {
  const quoted = quote(filename);
  return quoted !== filename ? `attachment; filename*=utf-8''${quoted}` : `attachment; filename="${filename}"`;
}

type ByteRange = [start: number, end: number];

class RangeError400 extends Error {}
class RangeError416 extends Error {}

const MAX_RANGES = 100;

function parsePythonInt(value: string): number | null {
  return /^[+-]?\d+(_\d+)*$/.test(value) ? Number(value.replaceAll("_", "")) : null;
}

/** An empty result means that the whole file is returned. */
function parseRanges(header: string, size: number): ByteRange[] {
  const separator = header.indexOf("=");
  if (separator < 0) throw new RangeError400("Malformed range header.");
  if (header.slice(0, separator).trim().toLowerCase() !== "bytes") {
    throw new RangeError400("Only support bytes range");
  }
  const parts = header.slice(separator + 1).split(",");
  if (parts.length > MAX_RANGES) return [];

  const ranges: ByteRange[] = [];
  for (const rawPart of parts) {
    const part = rawPart.trim();
    const dash = part.indexOf("-");
    if (dash < 0 || part === "-") continue;
    const startText = part.slice(0, dash).trim();
    const endText = part.slice(dash + 1).trim();
    const first = parsePythonInt(startText);
    const last = parsePythonInt(endText);
    if ((startText !== "" && first === null) || (endText !== "" && last === null)) continue;
    const start = first ?? Math.max(size - last!, 0);
    const end = first !== null && last !== null && last < size ? last + 1 : size;
    ranges.push([start, end]);
  }
  if (ranges.length === 0) throw new RangeError400("Range header: range must be requested");
  if (ranges.some(([start]) => start < 0 || start >= size)) throw new RangeError416();
  if (ranges.some(([start, end]) => start >= end)) {
    throw new RangeError400("Range header: start must be less than end");
  }
  if (ranges.length === 1) return ranges;

  ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: ByteRange[] = [ranges[0]];
  for (const [start, end] of ranges.slice(1)) {
    const previous = merged[merged.length - 1];
    if (start <= previous[1]) previous[1] = Math.max(previous[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

/** Return a stored file with upstream's headers, including support for `Range` and `If-Range`. */
export function fileToResponse(file: File, path: string, filename: string, request: Headers): HttpResponse {
  const mediaType = guessMediaType(path);
  const size = file.size;
  const etag = `"${file.lastModified.toString(16)}-${size.toString(16)}"`;
  const lastModified = new Date(file.lastModified).toUTCString();
  const headers = new Headers({
    "cache-control": "no-cache, no-store, must-revalidate",
    "content-type": mediaType,
    "accept-ranges": "bytes",
    "content-disposition": contentDisposition(filename),
    "content-length": String(size),
    "last-modified": lastModified,
    etag,
  });

  const rangeHeader = request.get("range");
  const ifRange = request.get("if-range");
  let ranges: ByteRange[] = [];
  if (rangeHeader !== null && (ifRange === null || ifRange === etag || ifRange === lastModified)) {
    try {
      ranges = parseRanges(rangeHeader, size);
    } catch (error) {
      if (error instanceof RangeError416) {
        return new HttpResponse("", {
          status: 416, headers: { "content-range": `bytes */${size}` }, mediaType: "text/plain",
        });
      }
      return new HttpResponse((error as Error).message, { status: 400, mediaType: "text/plain" });
    }
  }
  if (ranges.length === 0) return new HttpResponse(file, { headers });
  if (ranges.length === 1) {
    const [start, end] = ranges[0];
    headers.set("content-range", `bytes ${start}-${end - 1}/${size}`);
    headers.set("content-length", String(end - start));
    return new HttpResponse(file.slice(start, end), { status: 206, headers });
  }
  const boundary = crypto.randomUUID().replaceAll("-", "").slice(0, 26);
  const parts: BlobPart[] = [];
  for (const [start, end] of ranges) {
    parts.push(
      `--${boundary}\r\nContent-Type: ${mediaType}\r\nContent-Range: bytes ${start}-${end - 1}/${size}\r\n\r\n`,
      file.slice(start, end),
      "\r\n",
    );
  }
  const body = new Blob([...parts, `--${boundary}--`]);
  headers.set("content-type", `multipart/byteranges; boundary=${boundary}`);
  headers.set("content-length", String(body.size));
  return new HttpResponse(body, { status: 206, headers });
}

/**
 * Serve a registered file by its ID. `touch` renews the lease of the session that owns the file and returns
 * null if the session no longer exists.
 */
export async function serveFile(
  registry: FileRegistry,
  touch: (sessionId: string, engineId: string) => number | null | Promise<number | null>,
  fileId: string,
  request: Headers,
): Promise<{ response: HttpResponse; path: string }> {
  const notFound = () => new HTTPException(404, "File not found or expired");
  const entry = await registry.getEntry(fileId);
  if (!entry?.is_public) throw notFound();
  let resolved = await registry.resolve(fileId);
  if (resolved === null) throw notFound();
  const current = await registry.getEntry(fileId);
  if (!current?.is_public || current.path !== resolved.path) throw notFound();

  if (current.lifecycle === "session_bound") {
    const active = current.session_id && (await touch(current.session_id, current.engine_id)) !== null;
    if (!active) {
      // The session may have just closed and kept this file for download.
      const { path } = resolved;
      const isKept = async () => {
        const recovered = await registry.getEntry(fileId);
        return recovered?.is_public === true && recovered.lifecycle === "ephemeral" && recovered.path === path;
      };
      if (!(await isKept())) throw notFound();
      resolved = await registry.resolve(fileId);
      if (resolved === null || !(await isKept())) throw notFound();
    }
  }
  const file = await readFile(resolved.path);
  if (file === null) throw notFound();
  return { response: fileToResponse(file, resolved.path, resolved.filename, request), path: resolved.path };
}
