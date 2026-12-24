// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/pipeline/pipeline_utils.py (load_piece_boundary) @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Its own file, because pipeline_utils.ts is also used on the page, which does not need GEOS.

import { ValueError } from "../../engine/errors.ts";
import { readFileBytes } from "../../engine/storage.ts";
import { pyJsonLoads, toNumber } from "../../lib/python_json.ts";
import { decodeUtf8 } from "../../lib/utf8.ts";
import { type Geometry, Polygon, initGeos } from "../../wasm/geos.ts";

/** Load the optional puzzle boundary, in pixels with y down, from a JSON file. */
export async function loadPieceBoundary(path: string | null | undefined): Promise<Geometry | null> {
  if (!path) return null;
  // open(..., encoding="utf-8"): a BOM is kept, so json.load() rejects it, and invalid bytes raise UnicodeDecodeError.
  const text = decodeUtf8(await readFileBytes(path));
  // Python also translates line ends, which changes the positions in errors. The numbers become plain numbers.
  const payload = pyJsonLoads(text.replace(/\r\n?/g, "\n")) as Record<"polygon_px" | "holes_px", unknown>;
  const toRing = (ring: unknown): [number, number][] =>
    (ring as unknown[][]).map(([x, y]) => [toNumber(x), toNumber(y)]);
  const polygon = (payload.polygon_px || []) as unknown[];
  const holes = (payload.holes_px || []) as unknown[];
  if (polygon.length < 3) {
    throw new ValueError("piece_boundary_geometry_path is missing a valid polygon_px ring.");
  }
  await initGeos();
  let geometry: Geometry = new Polygon(toRing(polygon), holes.map(toRing));
  if (!geometry.isValid) geometry = geometry.buffer(0);
  if (geometry.isEmpty) throw new ValueError("Loaded piece boundary geometry is empty after normalization.");
  return geometry;
}
