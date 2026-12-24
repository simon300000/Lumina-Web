// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/cloisonne_wire_map.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

/** Read a user-supplied wire guide without changing the artwork or its recipes. */

import {
  DecompressionBombError, OSError, OverflowError, ParseError, RuntimeError, ValueError,
} from "../engine/errors.ts";
import { readFileBytes } from "../engine/storage.ts";
import { initElementTree, parse } from "../lib/element_tree.ts";
import { Image } from "../lib/pillow_image.ts";
import { initImageCodec, openImageAsync } from "../lib/pillow_open.ts";
import { pyFloatFromString, pyRoundInt, pyStrip } from "../lib/py_builtins.ts";
import type { ImageArray } from "../lib/types.ts";
import { initSvgCore, recordPaintCommands } from "../wasm/svg_core.ts";
import { checkImageBudget } from "./cloisonne.ts";
import { MAX_SEGMENTS, checkRecordedCurves, checkSvgSource, localName } from "./cloisonne_svg_budget.ts";
import { CloisonneBudgetError, InvalidWireMapError, WireMapRequiredError } from "./errors.ts";
import {
  SvgRasterBudgetError, parseSvgLengthToPx, rasterizeSvg,
} from "./pipeline/processing_ops/svg_rasterizer.ts";

/** The file name extensions of raster wire maps, with the format that the content must have. SVG is also allowed. */
export const FORMATS: ReadonlyMap<string, string> = new Map([
  [".png", "PNG"], [".jpg", "JPEG"], [".jpeg", "JPEG"], [".webp", "WEBP"], [".bmp", "BMP"],
]);

// The limits of `checkImageBudget()`.
const MAX_GUIDE_EDGE = 8192;
const MAX_GUIDE_PIXELS = 8_000_000;

type Size = [width: number, height: number];

export interface WireMapOptions {
  /** For svg-core. Pass the number that the task gives its other users: another one loads the module again. */
  threads?: number;
  /** A limit for the segments of an SVG. For tests. */
  limit?: number;
}

/** `_svg_size`: the canvas in whole CSS pixels. */
function svgSize(svg: Uint8Array): Size {
  const root = parse(svg);
  if (localName(root.tag) !== "svg") throw new InvalidWireMapError();
  for (const node of root.iter()) {
    // Wire guides are self-contained vectors. External images can allocate an independent raster outside the validated
    // canvas.
    if (["image", "feImage", "foreignObject"].includes(localName(node.tag))) throw new InvalidWireMapError();
    for (const [name, value] of node.attrib) {
      if (localName(name) === "href" && !pyStrip(value).startsWith("#")) throw new InvalidWireMapError();
    }
  }
  let width = parseSvgLengthToPx(root.get("width"));
  let height = parseSvgLengthToPx(root.get("height"));
  const view = pyStrip(root.get("viewBox", "")).split(/[\s,]+/);
  if (view.length === 4) {
    const [viewWidth, viewHeight] = view.slice(2).map(pyFloatFromString) as Size;
    if (![viewWidth, viewHeight].every((value) => Number.isFinite(value) && value > 0)) {
      throw new InvalidWireMapError();
    }
    width ||= height ? (height * viewWidth) / viewHeight : viewWidth;
    height ||= (width * viewHeight) / viewWidth;
  }
  if (!width || !height || !Number.isFinite(width) || !Number.isFinite(height)) throw new InvalidWireMapError();
  return [Math.max(1, Math.ceil(width)), Math.max(1, Math.ceil(height))];
}

async function readSvg(svg: Uint8Array, renderWidth: number | null, options: WireMapOptions): Promise<[Image, Size]> {
  const { threads = 1, limit = MAX_SEGMENTS } = options;
  await initElementTree();
  const size = svgSize(svg);
  checkImageBudget(size[1], size[0]);
  checkSvgSource(svg, { limit });
  const width = renderWidth ?? size[0];
  checkImageBudget(Math.max(1, Math.ceil((width * size[1]) / size[0])), width);
  await initSvgCore({ threads });
  checkRecordedCurves(recordPaintCommands(svg), width, 0.25, { limit });
  const rgba = await rasterizeSvg("wire_map.svg", width, 1, {
    svgBytes: svg, cropToContent: false, _minQualityPx: 1, _maxLongestPx: MAX_GUIDE_EDGE,
    _maxTotalPixels: MAX_GUIDE_PIXELS, _strictTargetBudget: true, _cacheResult: false,
  });
  return [Image.fromArray(rgba), size];
}

async function readRaster(bytes: Uint8Array, suffix: string): Promise<[Image, Size]> {
  await initImageCodec();
  const source = await openImageAsync(bytes, { extension: suffix });
  if (source.format !== FORMATS.get(suffix)) throw new InvalidWireMapError();
  checkImageBudget(source.height, source.width);
  const image = source.exifTranspose().convert("RGBA");
  return [image, image.size];
}

/** `_read`: the wire map as RGBA, and its own size. `suffix` is the extension of its file name, with the dot. */
async function readWireMap(
  bytes: Uint8Array, suffix: string, renderWidth: number | null, options: WireMapOptions,
): Promise<[Image, Size]> {
  try {
    const extension = suffix.toLowerCase();
    const [image, size] = extension === ".svg"
      ? await readSvg(bytes, renderWidth, options) : await readRaster(bytes, extension);
    if (!image.getChannel("A").toUint8Array().data.some((alpha) => alpha > 0)) throw new InvalidWireMapError();
    return [image, size];
  } catch (error) {
    if (error instanceof DecompressionBombError || error instanceof SvgRasterBudgetError) {
      throw new CloisonneBudgetError("Reduce the wire map dimensions before uploading.");
    }
    if ([OSError, ValueError, OverflowError, RuntimeError, ParseError].some((type) => error instanceof type)) {
      throw new InvalidWireMapError();
    }
    throw error;
  }
}

/** `wire_map_thumbnail`: check an uploaded wire map. Gives an RGBA image of at most 512 pixels, and the original size. */
export async function wireMapThumbnail(
  bytes: Uint8Array, suffix: string, options: WireMapOptions = {},
): Promise<{ thumbnail: Image; size: Size }> {
  const [image, size] = await readWireMap(bytes, suffix, null, options);
  return { thumbnail: image.thumbnail(512, 512), size };
}

/** The keys of the pipeline context that `customWireGuide()` reads. */
export interface WireMapContext {
  cloisonne_wire_map_path?: string | null;
  /** The part of the wire map for this tile: left, top, right and bottom from 0 to 1. */
  cloisonne_wire_map_box?: readonly [number, number, number, number] | null;
  cloisonne_wire_map_invert?: boolean | null;
}

/** `custom_wire_guide`: the wire map in shades of gray (RGB) on the grid of the artwork, with a light background. */
export async function customWireGuide(
  ctx: WireMapContext, height: number, width: number, options: WireMapOptions = {},
): Promise<ImageArray> {
  const path = ctx.cloisonne_wire_map_path;
  if (!path) throw new WireMapRequiredError();
  checkImageBudget(height, width);
  const [left, top, right, bottom] = ctx.cloisonne_wire_map_box ?? [0, 0, 1, 1];
  let bytes: Uint8Array;
  try {
    bytes = await readFileBytes(path);
  } catch (error) {
    if (error instanceof OSError) throw new InvalidWireMapError();
    throw error;
  }
  const suffix = /[^/.](\.[^/.]+)$/.exec(path)?.[1] ?? "";
  const [image] = await readWireMap(bytes, suffix, Math.max(1, pyRoundInt(width / (right - left))), options);
  const invert = Boolean(ctx.cloisonne_wire_map_invert);
  let gray = Image.new("L", image.width, image.height, invert ? 0 : 255);
  gray.paste(image.convert("L"), 0, 0, image.getChannel("A"));
  if (invert) {
    const { data, ...rest } = gray.toUint8Array();
    gray = Image.fromArray({ ...rest, data: data.map((value) => 255 - value) });
  }
  return gray.resize(width, height, "LANCZOS", [
    left * gray.width, top * gray.height, right * gray.width, bottom * gray.height,
  ]).convert("RGB").toUint8Array();
}
