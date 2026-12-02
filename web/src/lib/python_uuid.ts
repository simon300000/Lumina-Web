// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a port of Lumina-Layers (Lumina Studio)
// https://github.com/lumina-layer-studio/Lumina-Layers

/** `uuid.NAMESPACE_URL` as 32 hexadecimal digits. */
export const NAMESPACE_URL = "6ba7b8119dad11d180b400c04fd430c8";

/** `uuid.uuid5(namespace, name).hex`. */
export async function uuid5Hex(namespaceHex: string, name: string): Promise<string> {
  const namespace = Uint8Array.from(namespaceHex.match(/../g)!, (byte) => parseInt(byte, 16));
  const nameBytes = new TextEncoder().encode(name);
  const input = new Uint8Array(namespace.length + nameBytes.length);
  input.set(namespace);
  input.set(nameBytes, namespace.length);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-1", input)).subarray(0, 16);
  digest[6] = (digest[6]! & 0x0f) | 0x50;
  digest[8] = (digest[8]! & 0x3f) | 0x80;
  return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
