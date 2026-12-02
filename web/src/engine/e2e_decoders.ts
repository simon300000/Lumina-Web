// SPDX-License-Identifier: AGPL-3.0-only

/** Decodes files in a compute Worker for the browser tests. Only loaded by `e2e.decode`. */
import { decodeStrictRawBytes } from "../core/colorchecker/raw_strict";
import { loadHeif, openHeif } from "../wasm/heif";
import { svgToRgba } from "../wasm/resvg";

export interface DecodePayload {
  kind: "heif" | "svg" | "strict_raw";
  base64: string;
}

/** `array_digest` in tools/oracle/oracle_common.py */
async function digest(data: Uint8Array | Uint16Array | Float32Array, shape: number[]): Promise<string> {
  const code = data instanceof Uint8Array ? "|u1" : data instanceof Uint16Array ? "<u2" : "<f4";
  const header = new TextEncoder().encode(`${code}|${shape.join(",")}|`);
  const bytes = new Uint8Array(header.length + data.byteLength);
  bytes.set(header);
  bytes.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength), header.length);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function decodeForTest({ kind, base64 }: DecodePayload): Promise<string> {
  const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
  if (kind === "heif") {
    const { width, height, data } = openHeif(await loadHeif(), bytes).load();
    return digest(data, [height, width, data.length / (width * height)]);
  }
  if (kind === "svg") {
    const { data, width, height } = await svgToRgba(bytes, 400);
    return digest(data, [height, width, 4]);
  }
  const { data, width, height, channels } = (await decodeStrictRawBytes(bytes)).linear_rgb;
  return digest(data, [height, width, channels]);
}
