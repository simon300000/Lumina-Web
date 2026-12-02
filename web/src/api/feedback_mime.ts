// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/feedback_mime.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// Upstream uses Python's `mimetypes`, which also reads type files of the computer. Browsers have none. This table
// has only the extensions that the product gives to attachments, with the results of upstream in the reference
// environment (macOS). Windows, Linux and a macOS without its type file are not confirmed.
import { pathSuffix } from "./feedback_python";

const FEEDBACK_EXTENSION_MIME = new Map([
  [".3mf", "model/3mf"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".npy", "application/x-numpy"],
  [".msgpack", "application/x-msgpack"],
  [".npz", "application/zip"],
  [".zip", "application/zip"],
]);

/**
 * `mimetypes.guess_type(name)[0]`. The camera RAW formats, .jfif, .pjp, .pjpeg, .glb and .lumina-workshop have no
 * type in Python or in the file of macOS. A name without an extension is saved as .bin.
 */
const GUESSED_TYPES = new Map([
  // Built into Python 3.12
  [".bmp", "image/bmp"],
  [".gif", "image/gif"],
  [".heic", "image/heic"],
  [".heif", "image/heif"],
  [".jpe", "image/jpeg"],
  [".png", "image/png"],
  [".svg", "image/svg+xml"],
  [".svgz", "image/svg+xml"], // Python reads this as .svg.gz
  [".tif", "image/tiff"],
  [".tiff", "image/tiff"],
  [".json", "application/json"],
  [".md", "text/markdown"],
  [".txt", "text/plain"],
  // Only in /etc/apache2/mime.types of macOS
  [".webp", "image/webp"],
]);

/** The MIME type for a file name. The contents are not read. */
export function guessMime(name: string): string {
  const suffix = pathSuffix(name).toLowerCase();
  return FEEDBACK_EXTENSION_MIME.get(suffix) ?? GUESSED_TYPES.get(suffix) ?? "application/octet-stream";
}
