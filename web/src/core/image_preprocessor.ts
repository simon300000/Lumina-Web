// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/image_preprocessor.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// The parts the API uses (/crop and /auto-detect-colors): CropRegion, get_image_dimensions, crop_image,
// validate_crop_region and analyze_recommended_colors. detect_format, convert_to_png and process_upload have no
// caller in the API and are not ported. Paths are engine storage paths; a cropped image is always a new temporary
// file (the API never passes output_path).
import { OSError, PyTypeError, ValueError } from "../engine/errors";
import { fileExists, readFileBytes, writeFile } from "../engine/storage";
import { Image } from "../lib/pillow_image";
import { initImageCodec, openImageAsync } from "../lib/pillow_open";
import { encodePng } from "../lib/pillow_png";
import { loadLibRaw, withRaw } from "../wasm/libraw";
import { loadOpenCV } from "../wasm/opencv";
import { type RecommendedColors, analyzeRecommendedColors } from "./color_analyzer";

export const RAW_EXTENSIONS: ReadonlySet<string> = new Set([
  ".dng", ".cr2", ".cr3", ".nef", ".arw", ".orf", ".rw2", ".raf", ".pef", ".srw", ".raw",
]);

/** `os.path.splitext(path)[1]`: from the last dot of the file name, unless only dots come before it. */
function splitext(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot > 0 && !/^\.+$/.test(name.slice(0, dot)) ? name.slice(dot) : "";
}

/** `str(exception)` of Python. */
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Crop region data model. */
export class CropRegion {
  constructor(readonly x = 0, readonly y = 0, readonly width = 100, readonly height = 100) {}

  toTuple(): [number, number, number, number] {
    return [this.x, this.y, this.width, this.height];
  }

  /** Clamp crop region to image boundaries. */
  clamp(imgWidth: number, imgHeight: number): CropRegion {
    const x = Math.max(0, Math.min(this.x, imgWidth - 1));
    const y = Math.max(0, Math.min(this.y, imgHeight - 1));
    const w = Math.max(1, Math.min(this.width, imgWidth - x));
    const h = Math.max(1, Math.min(this.height, imgHeight - y));
    return new CropRegion(x, y, w, h);
  }
}

/** `rawpy.imread(path).postprocess(use_camera_wb=True, output_bps=8)` as a Pillow image (`Image.fromarray`). */
async function readRaw(path: string): Promise<Image> {
  const libraw = await loadLibRaw();
  const rgb = withRaw(libraw, await readFileBytes(path), (raw) => raw.postprocess({ useCameraWb: true, outputBps: 8 }));
  return Image.fromArray(rgb);
}

const isOpenError = (error: unknown) =>
  error instanceof OSError || error instanceof ValueError || error instanceof PyTypeError;

async function requireImage(imagePath: string): Promise<void> {
  if (!imagePath || !(await fileExists(imagePath))) throw new ValueError(`Image file not found: ${imagePath}`);
}

/** Image preprocessor: cropping before the main conversion. */
export class ImagePreprocessor {
  /** Get image dimensions as (width, height). Raises ValueError if the file cannot be read. */
  static async getImageDimensions(imagePath: string): Promise<[number, number]> {
    await requireImage(imagePath);
    if (RAW_EXTENSIONS.has(splitext(imagePath).toLowerCase())) {
      const image = await readRaw(imagePath);
      return [image.width, image.height];
    }
    try {
      await initImageCodec();
      return (await openImageAsync(await readFileBytes(imagePath), { filename: imagePath })).size;
    } catch (error) {
      if (isOpenError(error)) throw new ValueError(`Cannot read image dimensions: ${message(error)}`);
      throw error;
    }
  }

  /** Crop the image to the region (clamped to the image) and save it as a new PNG; returns its path. */
  static async cropImage(imagePath: string, x: number, y: number, width: number, height: number): Promise<string> {
    await requireImage(imagePath);
    if (RAW_EXTENSIONS.has(splitext(imagePath).toLowerCase())) {
      const image = await readRaw(imagePath);
      const region = new CropRegion(x, y, width, height).clamp(image.width, image.height);
      const cropped = image.crop([region.x, region.y, region.x + region.width, region.y + region.height]).convert("RGB");
      return save(cropped);
    }
    try {
      await initImageCodec();
      const image = await openImageAsync(await readFileBytes(imagePath), { filename: imagePath });
      const [imgW, imgH] = image.size;
      const region = new CropRegion(x, y, width, height).clamp(imgW, imgH);
      let cropped = image.crop([region.x, region.y, region.x + region.width, region.y + region.height]);
      cropped = cropped.mode === "RGBA" || cropped.mode === "LA" || (cropped.mode === "P" && image.info.has("transparency"))
        ? cropped.convert("RGBA")
        : cropped.convert("RGB");
      return await save(cropped);
    } catch (error) {
      if (isOpenError(error)) throw new ValueError(`Cannot crop image: ${message(error)}`);
      throw error;
    }
  }

  /** Validate and correct a crop region to fit the image: (x, y, width, height). */
  static validateCropRegion(
    imgWidth: number, imgHeight: number, x: number, y: number, cropW: number, cropH: number,
  ): [number, number, number, number] {
    return new CropRegion(x, y, cropW, cropH).clamp(imgWidth, imgHeight).toTuple();
  }

  /** Recommend the number of quantisation colours (core/color_analyzer). */
  static async analyzeRecommendedColors(imagePath: string, targetWidthMm = 60.0): Promise<RecommendedColors> {
    const file = (await fileExists(imagePath)) ? await readFileBytes(imagePath) : null;
    await initImageCodec();
    return analyzeRecommendedColors(await loadOpenCV(), file, targetWidthMm, splitext(imagePath));
  }
}

/** `image.save(output_path, "PNG")` to a new temporary file (upstream's `output_path=None`). */
function save(image: Image): Promise<string> {
  return writeFile(encodePng(image), ".png");
}
