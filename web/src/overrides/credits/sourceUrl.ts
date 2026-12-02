// SPDX-License-Identifier: AGPL-3.0-only
// https://github.com/lumina-layer-studio/Lumina-Layers
// Reads the build-time source address shown in the About window. No React here, so it can be unit tested.

/** The address when it is a plain http(s) URL, otherwise null. Nothing is invented or defaulted. */
export function parseSourceUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!text) return null;
  try {
    const url = new URL(text);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}
