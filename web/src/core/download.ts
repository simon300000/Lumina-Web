// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a port of Lumina-Layers (Lumina Studio) @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

/** Bounded package downloads and SHA-256, shared by the public LUT and material code. */
import { type GetOptions, publicGet } from "./http_client";

export type DownloadOptions = Omit<GetOptions, "maxBytes"> & { maxBytes: number };

/**
 * Read one public package into memory. The read stops, and the request is cancelled, at the first chunk that
 * crosses `maxBytes`, as the upstream `client.stream(...)` loops do. `onResponse` and `onProgress` let callers
 * raise their own size errors (and error texts) before or while the body is read.
 */
export async function downloadLimited(url: string, options: DownloadOptions): Promise<Uint8Array<ArrayBuffer>> {
  return (await publicGet(url, options)).body;
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
