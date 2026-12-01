// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/color_replay_scope.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// Which pixels belong to an edit of a whole colour, in a form that survives a change of material or size.
import { zlibSync } from "fflate";
import { NotImplementedError } from "../engine/errors";
import type { NdArray } from "./ndarray";

export interface ColorScope {
  shape: number[];
  /** The packed mask: zlib, then base64. */
  bits: string;
}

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

/** Restore saved pixels on the current grid. This needs the zlib reader requested from lib/inflate.ts. */
export function decodeColorScope(_scope: Record<string, unknown>, _solid: NdArray<"bool">): NdArray<"bool"> {
  throw new NotImplementedError("decode_color_scope needs a zlib reader that reports where the data ends");
}
