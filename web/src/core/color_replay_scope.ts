// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/color_replay_scope.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// Which pixels belong to an edit of a whole colour, in a form that survives a change of material or size.
import { zlibSync } from "fflate";
import { ValueError, ZlibError } from "../engine/errors";
import { zlibDecompress } from "../lib/zlib";
import { EditProjectionGrid } from "./edit_projection";
import type { NdArray } from "./ndarray";

export type ColorScope = {
  shape: number[];
  /** The packed mask: zlib, then base64. */
  bits: string;
};

// A multiple of 3, so that the parts can be joined.
const BASE64_CHUNK = 3 * 8192;

function toBase64(bytes: Uint8Array): string {
  const parts: string[] = [];
  for (let start = 0; start < bytes.length; start += BASE64_CHUNK) {
    parts.push(btoa(String.fromCharCode(...bytes.subarray(start, start + BASE64_CHUNK))));
  }
  return parts.join("");
}

/** Save the pixels that have a colour. `rgb` is (height, width, 3). */
export function captureColorScope(
  rgb: NdArray<"uint8">,
  color: readonly [number, number, number],
  solid: NdArray<"bool"> | null,
): ColorScope {
  const pixels = rgb.data;
  const packed = new Uint8Array(Math.ceil(pixels.length / 24));
  for (let pixel = 0, at = 0; at < pixels.length; pixel++, at += 3) {
    if (
      pixels[at] === color[0] && pixels[at + 1] === color[1] && pixels[at + 2] === color[2] &&
      (solid === null || solid.data[pixel])
    ) {
      packed[Math.floor(pixel / 8)] |= 128 >> (pixel % 8);
    }
  }
  return { shape: rgb.shape.slice(0, 2), bits: toBase64(zlibSync(packed)) };
}

const BASE64 = /[A-Za-z0-9+/]/;

/** Whether `base64.b64decode(text, validate=True)` accepts `text` (binascii strict mode). */
function isStrictBase64(text: string): boolean {
  let quad = 0;
  let pads = 0;
  let padding = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char === "=") {
      padding = true;
      if (quad === 0) return false;
      if (quad >= 2 && quad + ++pads >= 4) return i + 1 === text.length;
      continue;
    }
    if (!BASE64.test(char) || padding) return false;
    pads = 0;
    quad = (quad + 1) % 4;
  }
  return quad === 0;
}

/** Restore saved pixels on the current grid with the normal edit projection. */
export function decodeColorScope(scope: Record<string, unknown>, solid: NdArray<"bool">): NdArray<"bool"> {
  const shape = scope.shape;
  if (!Array.isArray(shape) || shape.length !== 2 || shape.some((n) => !Number.isInteger(n) || n <= 0)) {
    throw new ValueError("Color edit scope has invalid dimensions");
  }
  const [height, width] = shape as [number, number];
  const count = height * width;
  const bits = scope.bits;
  const damaged = () => new ValueError("Color edit scope is damaged");
  if (!Object.hasOwn(scope, "bits") || typeof bits !== "string") throw damaged();
  // Python raises this ValueError of b64decode before it validates, and does not turn it into "damaged".
  if (/[^\x00-\x7f]/.test(bits)) throw new ValueError("string argument should contain only ASCII characters");
  if (!isStrictBase64(bits)) throw damaged();
  const packed = Uint8Array.from(atob(bits), (char) => char.charCodeAt(0));
  let result;
  try {
    result = zlibDecompress(packed, Math.ceil(count / 8) + 1);
  } catch (error) {
    if (error instanceof ZlibError) throw damaged();
    throw error;
  }
  if (result.data.length !== Math.ceil(count / 8) || !result.eof || result.unusedData.length) {
    throw new ValueError("Color edit scope size does not match its dimensions");
  }
  const mask: NdArray<"bool"> = { dtype: "bool", shape: [height, width], data: new Uint8Array(count) };
  for (let i = 0; i < count; i++) mask.data[i] = (result.data[i >> 3] >> (7 - (i & 7))) & 1;
  if (solid.shape.length === 2 && solid.shape[0] === height && solid.shape[1] === width) {
    for (let i = 0; i < count; i++) mask.data[i] &= solid.data[i] ? 1 : 0;
    return mask;
  }
  const [targetHeight, targetWidth] = solid.shape;
  return new EditProjectionGrid([height, width], [targetHeight, targetWidth], targetHeight * targetWidth)
    .projectMask(mask, solid);
}
