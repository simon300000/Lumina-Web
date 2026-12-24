// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/routers/system.py @ e31d78c8 (_trimmed_registry_png)
// https://github.com/lumina-layer-studio/Lumina-Layers

// `GET /api/system/machine-registry/assets/{path}?trim=true`. Difference: a canvas can round the colours of
// semi-transparent pixels, which Pillow keeps.

/** `getbbox()` of the alpha channel: left, top, right and bottom, or null if every pixel is transparent. */
export function alphaBounds(rgba: Uint8ClampedArray, width: number, height: number): [number, number, number, number] | null {
  let [left, top, right, bottom] = [width, height, 0, 0];
  for (let y = 0, i = 3; y < height; y++) {
    for (let x = 0; x < width; x++, i += 4) {
      if (rgba[i] === 0) continue;
      if (x < left) left = x;
      if (x >= right) right = x + 1;
      if (y < top) top = y;
      bottom = y + 1;
    }
  }
  return right === 0 ? null : [left, top, right, bottom];
}

const CACHE_SIZE = 96;
/** By content hash. Null: use the original file. */
const cache = new Map<string, Promise<Blob | null>>();

async function trim(image: Blob): Promise<Blob | null> {
  const bitmap = await createImageBitmap(image, { premultiplyAlpha: "none", colorSpaceConversion: "none" });
  try {
    const { width, height } = bitmap;
    const source = new OffscreenCanvas(width, height).getContext("2d", { willReadFrequently: true })!;
    source.drawImage(bitmap, 0, 0);
    const bounds = alphaBounds(source.getImageData(0, 0, width, height).data, width, height);
    if (bounds === null) return null;
    const [left, top, right, bottom] = bounds;
    if (right - left === width && bottom - top === height) return null;
    const target = new OffscreenCanvas(right - left, bottom - top);
    target.getContext("2d")!.drawImage(source.canvas, -left, -top);
    return await target.convertToBlob({ type: "image/png" });
  } finally {
    bitmap.close();
  }
}

/** Remove fully transparent margins from a PNG or WebP. Other responses and full images stay as they are. */
export async function trimmedImage(response: Response, key: string): Promise<Response> {
  const type = (response.headers.get("Content-Type") ?? "").split(";", 1)[0]!.trim();
  if (!response.ok || (type !== "image/png" && type !== "image/webp")) return response;
  let result = cache.get(key);
  if (!result) {
    result = response.clone().blob().then(trim);
    cache.set(key, result);
    if (cache.size > CACHE_SIZE) cache.delete(cache.keys().next().value!);
  }
  try {
    const trimmed = await result;
    return trimmed === null ? response : new Response(trimmed, { headers: { "Content-Type": "image/png" } });
  } catch (error) {
    // The margin only changes the size at which the image is shown.
    cache.delete(key);
    console.warn("Could not trim a machine image", error);
    return response;
  }
}
