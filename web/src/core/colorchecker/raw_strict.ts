// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/colorchecker/raw_strict.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// gaussian_blur_linear_rgb is not here: it is not part of decoding, and belongs to the calibration code
// that uses it. linear_to_srgb is copied from color_metrics.py until that module is ported.
import { OSError, RuntimeError, ValueError } from "../../engine/errors";
import type { ImageArray } from "../../lib/types";
import {
  ColorSpace, DemosaicAlgorithm, LibRawError, type LibRawModule, RAWPY_VERSION, type RawPy, loadLibRaw, withRaw,
} from "../../wasm/libraw";

export interface StrictRawMetadata {
  file_name: string;
  decoder: string;
  rawpy_version: string;
  parameters: Record<string, unknown>;
  visible_size: number[];
  raw_shape: number[];
  black_level_per_channel: number[];
  white_level: number;
  color_desc: string;
  camera_whitebalance: number[];
  strict_notes: string[];
  normalization_black_level_rgb?: number[];
  normalization_denominator_rgb?: number[];
  normalization_black_subtracted_by_decoder?: boolean;
  normalization_denominator?: number;
  clipping?: { black_ratio: number; white_ratio: number; pixel_count: number };
}

export interface StrictRawDecode {
  linear_rgb: ImageArray<Float32Array>;
  preview_bgr: ImageArray;
  metadata: StrictRawMetadata;
}

const PARAMETERS = {
  use_camera_wb: false,
  use_auto_wb: false,
  user_wb: [1.0, 1.0, 1.0, 1.0],
  no_auto_bright: true,
  bright: 1.0,
  gamma: [1.0, 1.0],
  output_bps: 16,
  no_auto_scale: true,
};

/**
 * Decode a RAW file for colour measurement: linear camera RGB. Call this in a compute Worker. It never
 * uses the preview embedded in the file. A decoder that cannot be loaded is a real error, not a decode error.
 */
export async function decodeStrictRawBytes(raw: Uint8Array, fileName = ""): Promise<StrictRawDecode> {
  return decodeStrictRaw(await loadLibRaw(), raw, fileName);
}

/** `decodeStrictRawBytes` with a loaded decoder. */
export function decodeStrictRaw(module: LibRawModule, raw: Uint8Array, fileName = ""): StrictRawDecode {
  let metadata: StrictRawMetadata;
  let rgb16: ImageArray<Uint16Array>;
  try {
    [metadata, rgb16] = withRaw(module, raw, (image) => [
      readMetadata(image, fileName),
      image.postprocess({
        useCameraWb: false, userWb: [1, 1, 1, 1], noAutoBright: true, gamma: [1, 1], outputBps: 16,
        outputColor: ColorSpace.raw, demosaicAlgorithm: DemosaicAlgorithm.AHD, noAutoScale: true,
      }),
    ]);
  } catch (error) {
    if (
      error instanceof OSError || error instanceof ValueError || error instanceof RuntimeError
      || error instanceof LibRawError
    ) {
      throw new ValueError(`RAW strict 解码失败：${error.message}`, { cause: error });
    }
    throw error;
  }
  if (rgb16.data.length === 0) throw new ValueError("RAW strict 解码失败：没有输出图像。");
  const linear = normalizePostprocessRgb(rgb16, metadata);
  if (linear.channels < 3) throw new ValueError("RAW strict 解码失败：输出不是 RGB 图像。");

  const { data, width, height } = linear;
  const preview = new Uint8Array(data.length);
  let black = 0;
  let white = 0;
  for (let i = 0; i < data.length; i += 3) {
    for (let c = 0; c < 3; c++) {
      const value = data[i + c];
      if (value <= 0) black++;
      if (value >= WHITE) white++;
      const srgb = Math.min(Math.max(linearToSrgb(value), 0), 1);
      preview[i + 2 - c] = Math.trunc(srgb * 255 + 0.5);
    }
  }
  metadata.clipping = {
    black_ratio: round8(black / data.length),
    white_ratio: round8(white / data.length),
    pixel_count: width * height,
  };
  return { linear_rgb: linear, preview_bgr: { data: preview, width, height, channels: 3 }, metadata };
}

/** NumPy compares float32 arrays with Python floats as float32. */
const WHITE = Math.fround(0.999);

function linearToSrgb(value: number): number {
  return value <= 0.0031308 ? value * 12.92 : 1.055 * Math.max(value, 0) ** (1 / 2.4) - 0.055;
}

/**
 * Python's round(x, 8) for 0 <= x <= 1. toFixed() also rounds the exact value, but rounds ties up instead of
 * to even. A binary fraction is a tie at 8 digits only if it is an odd multiple of 1/512.
 */
export function round8(value: number): number {
  if ((value * 512) % 2 === 1) {
    const lower = Math.floor(value * 1e8);
    return (lower % 2 === 0 ? lower : lower + 1) / 1e8;
  }
  return Number(value.toFixed(8));
}

function normalizationBlackRgb({ black_level_per_channel: levels, color_desc }: StrictRawMetadata): number[] {
  if (!levels.length) return [0, 0, 0];
  const mean = (values: number[]) => Math.fround(values.reduce((a, b) => a + b, 0) / values.length);
  const desc = color_desc.toUpperCase();
  const mapped = ["R", "G", "B"].map((channel) => levels.filter((_, index) => desc[index] === channel));
  if (mapped.every((values) => values.length)) return mapped.map(mean);
  const fallback = mean(levels);
  return [fallback, fallback, fallback];
}

/** `_normalize_postprocess_rgb` with no_auto_scale. One-channel images become RGB by broadcasting. */
function normalizePostprocessRgb(
  rgb16: ImageArray<Uint16Array>,
  metadata: StrictRawMetadata,
): ImageArray<Float32Array> {
  const { data, width, height, channels } = rgb16;
  const white = metadata.white_level;
  const black = normalizationBlackRgb(metadata);
  const denominators = black.map((level) => Math.fround(white - level));
  const valid = denominators.filter((value) => value > 0);
  const denominator = white > 0 && valid.length ? Math.max(...valid) : 65535;
  const perChannel = white > 0 && valid.length === 3;
  if (perChannel) {
    metadata.normalization_black_level_rgb = black;
    metadata.normalization_denominator_rgb = denominators;
    metadata.normalization_black_subtracted_by_decoder = true;
  }
  metadata.normalization_denominator = denominator;
  if (perChannel && channels === 2) {
    throw new ValueError(
      `operands could not be broadcast together with shapes (${height},${width},2) (1,1,3) `,
    );
  }
  const outChannels = perChannel || channels >= 3 ? 3 : channels;
  const divisors = perChannel ? denominators : [denominator, denominator, denominator];
  const out = new Float32Array(width * height * outChannels);
  for (let i = 0, o = 0; i < data.length; i += channels) {
    for (let c = 0; c < outChannels; c++) {
      out[o++] = Math.min(data[channels === 1 ? i : i + c] / divisors[c], 1);
    }
  }
  return { data: out, width, height, channels: outChannels };
}

function readMetadata(image: RawPy, fileName: string): StrictRawMetadata {
  return {
    file_name: fileName,
    decoder: "rawpy/libraw",
    rawpy_version: RAWPY_VERSION,
    parameters: structuredClone(PARAMETERS),
    black_level_per_channel: image.blackLevelPerChannel, // unpacks, as in Python
    visible_size: [image.sizes.width, image.sizes.height],
    raw_shape: image.rawImageVisibleShape,
    white_level: image.whiteLevel,
    color_desc: image.colorDesc,
    camera_whitebalance: image.cameraWhitebalance,
    strict_notes: [
      "linear camera RGB postprocess",
      "auto bright disabled",
      "gamma set to linear",
      "no sharpening or aesthetic enhancement",
    ],
  };
}
