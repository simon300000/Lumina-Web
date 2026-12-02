// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/lut_details/parser.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// Parses one LUT file for the details view. Paths are library paths ("lut-preset/...") or the other paths that
// `readNativeFile` accepts; upstream's `Path.resolve()` is not needed for them. Arrays are flat C-order data:
// `rgb` is uint8 (N, 3) and `lab` is float32 (N, 3) standard L*a*b*.
import type { LUTMetadata } from "../../config/lut_metadata";
import { NotImplementedError, PyTypeError, ValueError } from "../../engine/errors";
import type { NpyArray } from "../../lib/npy";
import { pyBool, pyInt, pyLower, pyStr, pyStrip } from "../../lib/py_builtins";
import { pyFloat } from "../../lib/python_json";
import { type LoadedLut, LUTManager, extensionOf } from "../../utils/lut_manager";
import { COLOR_BGR2LAB, COLOR_RGB2BGR } from "../../wasm/opencv";
import { type LutDict, dictGet, isDict, lutJsonLoads, lutMsgpackLoads, toPyFloat, toPyInt } from "../lut_payload";
import {
  nativeOpenCV, opencvLabToRgbUint8, readNativeFile, rethrowSiteErrors, standardLabToRgbUint8,
} from "../native_reference";
import { asUint8Image } from "../pipeline/pipeline_context";
import { loadPredictiveModes } from "../predictive_lut";

/** Parsed LUT detail payload. */
export interface ParsedLut {
  name: string;
  path: string;
  /** `metadata.color_mode or infer_color_mode(...)`: any value the file has, or the inferred text. */
  color_mode: unknown;
  color_count: number;
  source_kind: string;
  compatibility_key: string;
  /** uint8 (N, 3). */
  rgb: Uint8Array;
  /** float32 (N, 3). */
  lab: Float32Array;
  metadata: LUTMetadata;
  raw_metadata: LutDict;
}

const HEAVY_PAYLOAD_KEYS = new Set(["entries", "runtime_package", "stage_model", "measured_db", "modes"]);
const PATH_KEY_TOKENS = ["path", "file", "dir", "folder", "url", "uri"];

const image = <T extends Uint8Array>(data: T) => ({ data, height: 1, width: data.length / 3, channels: 3 });

/** `np.asarray(array, dtype=np.uint8).reshape(-1, 3)`, flat. */
function rgbRows(array: NpyArray): Uint8Array {
  if (array.dtype === "str" || array.dtype === "bytes") {
    // Not reached with the LUT loaders: they only return numeric arrays.
    throw new NotImplementedError(`np.asarray(<${array.dtype} array>, dtype=np.uint8)`);
  }
  const size = array.data.length;
  const { data } = asUint8Image({ dtype: array.dtype, shape: [size, 1], data: array.data });
  if (size % 3 !== 0) throw new ValueError(`cannot reshape array of size ${size} into shape (3)`);
  return data;
}

/** Catches only the errors that upstream's `except (TypeError, ValueError)` catches. */
function isTypeOrValueError(error: unknown): boolean {
  return error instanceof PyTypeError || error instanceof ValueError;
}

export class LutParser {
  /** Parse one LUT file into a detail payload. */
  async parse({ name, path }: { name: string; path: string }): Promise<ParsedLut> {
    const resolvedPath = path;
    const rawPayload = await this.loadRawPayload(resolvedPath);
    const suffix = extensionOf(resolvedPath).toLowerCase();
    let loadedModelPackage = false;
    let loaded: LoadedLut;
    const keyed = () => LUTManager.loadKeyedPayload(rawPayload, name, resolvedPath, { skipMalformedRecipes: true });
    if (suffix === ".json" && rawPayload !== null) {
      loaded = await keyed();
    } else if (suffix === ".msgpack" && isDict(rawPayload)) {
      if (LUTManager.isModelPackagePayload(rawPayload)) {
        try {
          loaded = await LUTManager.loadModelPackageFromPayload(resolvedPath, name, rawPayload);
          loadedModelPackage = true;
        } catch (error) {
          rethrowSiteErrors(error);
          if (!Array.isArray(rawPayload.get("entries") ?? null)) throw error;
          loaded = await keyed();
        }
      } else {
        loaded = await keyed();
      }
    } else {
      loaded = await LUTManager.loadLutWithMetadata(resolvedPath);
    }
    let rgb = rgbRows(loaded.rgb);
    let { metadata } = loaded;
    if (loadedModelPackage) [rgb, metadata] = await this.hydrateModelPackageDisplayPayload(rgb, metadata);
    const colorMode = pyBool(metadata.color_mode) ? metadata.color_mode : await LUTManager.inferColorMode(name, resolvedPath);
    const detectedCount = rgb.length / 3;
    const lab = await this.extractLabPoints(rawPayload, rgb);
    if (rgb.length === 0 && lab.length > 0) rgb = standardLabToRgbUint8(await nativeOpenCV(), lab);
    const colorCount = detectedCount || rgb.length / 3 || lab.length / 3;
    const rawMetadata = this.sanitizeRawMetadata(rawPayload, metadata);
    return {
      name,
      path: resolvedPath,
      color_mode: colorMode,
      color_count: colorCount,
      source_kind: metadata.getSourceKind(),
      compatibility_key: LUTManager.legacyMultiCompatibilityKey(metadata),
      rgb,
      lab,
      metadata,
      raw_metadata: rawMetadata,
    };
  }

  /** Whether a metadata text is a local path (or a file: URL under a path-like key) that must not be shown. */
  isSensitiveLocalPath(value: string, key: string | null = null): boolean {
    const text = pyStrip(value);
    if (!text) return false;
    if (this.looksLikeLocalPath(text)) return true;
    return this.isPathLikeMetadataKey(key) && pyLower(text).startsWith("file:");
  }

  private async loadRawPayload(path: string): Promise<unknown> {
    const suffix = extensionOf(path).toLowerCase();
    if (suffix === ".json") {
      // Not yet Python's UnicodeDecodeError for invalid UTF-8: the shared decoder is not in main.
      return lutJsonLoads(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await readNativeFile(path)));
    }
    if (suffix === ".msgpack") return lutMsgpackLoads(await readNativeFile(path));
    return null;
  }

  private async extractLabPoints(rawPayload: unknown, rgb: Uint8Array): Promise<Float32Array> {
    if (isDict(rawPayload)) {
      const entries = rawPayload.get("entries") ?? null;
      if (Array.isArray(entries)) {
        if (rgb.length > 0) {
          const labImg = await this.labFromRgb(rgb);
          let rgbIndex = 0;
          for (const entry of entries as unknown[]) {
            if (!isDict(entry)) continue;
            if (!this.entryContributesRgb(entry)) continue;
            if (rgbIndex >= labImg.length / 3) break;
            const labTriplet = this.coerceLabTriplet(dictGet(entry, "lab"));
            if (labTriplet !== null) labImg.set(labTriplet, rgbIndex * 3);
            rgbIndex += 1;
          }
          return labImg;
        }

        const labPoints: Float32Array[] = [];
        for (const entry of entries as unknown[]) {
          if (!isDict(entry) || !this.entryHasValidRecipe(entry)) continue;
          const labTriplet = this.coerceLabTriplet(dictGet(entry, "lab"));
          if (labTriplet !== null) labPoints.push(labTriplet);
        }
        if (labPoints.length > 0) {
          const result = new Float32Array(labPoints.length * 3);
          labPoints.forEach((point, index) => result.set(point, index * 3));
          return result;
        }
      }
    }
    if (rgb.length === 0) return new Float32Array(0);
    return this.labFromRgb(rgb);
  }

  /** Display points from the first usable predictive runtime mode (5 layers if there is one). */
  private async hydrateModelPackageDisplayPayload(
    rgb: Uint8Array, metadata: LUTMetadata,
  ): Promise<[Uint8Array, LUTMetadata]> {
    const runtimeModes = [...loadPredictiveModes(metadata).values()];
    if (runtimeModes.length === 0) return [rgb, metadata];

    metadata.extensions.set("supported_modes", runtimeModes.map((mode) => new Map<string, unknown>([
      ["mode_key", mode.mode_key],
      ["color_layers", toPyInt(mode.color_layers)],
      ["layer_height_mm", pyFloat(toPyFloat(mode.layer_height_mm))],
      ["layer_order", pyStr(mode.layer_order)],
    ])));
    const preferredMode = runtimeModes.find((mode) => Number(toPyInt(mode.color_layers)) === 5) ?? runtimeModes[0]!;
    metadata.max_color_layers = toPyInt(preferredMode.color_layers);
    metadata.layer_height_mm = toPyFloat(preferredMode.layer_height_mm);
    metadata.layer_order = pyStr(preferredMode.layer_order);
    if (rgb.length === 0) rgb = opencvLabToRgbUint8(await nativeOpenCV(), preferredMode.pred_lab.data);
    return [rgb, metadata];
  }

  /** OpenCV uint8 Lab of RGB, scaled to L 0–100 and a, b around 0, in float32. */
  private async labFromRgb(rgb: Uint8Array): Promise<Float32Array> {
    const cv = await nativeOpenCV();
    const bgr = cv.cvtColor(image(rgb), COLOR_RGB2BGR);
    const lab = cv.cvtColor(bgr, COLOR_BGR2LAB).data;
    return Float32Array.from(lab, (value, index) =>
      index % 3 === 0 ? Math.fround(Math.fround(value * 100) / 255) : value - 128);
  }

  private coerceLabTriplet(value: unknown): Float32Array | null {
    if (!Array.isArray(value) || value.length < 3) return null;
    let labTriplet: Float32Array;
    try {
      // float() raises OverflowError for huge integers, which is not caught here.
      labTriplet = Float32Array.from((value as unknown[]).slice(0, 3), (component) => toPyFloat(component));
    } catch (error) {
      if (isTypeOrValueError(error)) return null;
      throw error;
    }
    if (!labTriplet.every(Number.isFinite)) return null;
    return labTriplet;
  }

  private entryContributesRgb(entry: LutDict): boolean {
    if (!Array.isArray(entry.get("recipe") ?? null)) return false;
    const rgbVal = entry.get("rgb") ?? null;
    if (Array.isArray(rgbVal) && rgbVal.length === 3) {
      try {
        for (const component of rgbVal as unknown[]) pyInt(component);
        return this.entryHasValidRecipe(entry);
      } catch (error) {
        if (isTypeOrValueError(error)) return false;
        throw error;
      }
    }
    return this.coerceLabTriplet(entry.get("lab") ?? null) !== null && this.entryHasValidRecipe(entry);
  }

  private entryHasValidRecipe(entry: LutDict): boolean {
    const recipe = entry.get("recipe") ?? null;
    if (!Array.isArray(recipe)) return false;
    for (const value of recipe as unknown[]) {
      if (typeof value === "string") continue;
      try {
        pyInt(value);
      } catch (error) {
        if (isTypeOrValueError(error)) return false;
        throw error;
      }
    }
    return true;
  }

  private sanitizeRawMetadata(rawPayload: unknown, metadata: LUTMetadata): LutDict {
    if (isDict(rawPayload)) {
      const sanitized: LutDict = new Map();
      for (const [key, value] of rawPayload) {
        if (typeof key === "string" && HEAVY_PAYLOAD_KEYS.has(key)) continue;
        const keyText = pyStr(key);
        sanitized.set(keyText, this.jsonSafeValue(value, keyText));
      }
      return sanitized;
    }
    const metadataDict = metadata.toDict();
    for (const heavyKey of ["runtime_package", "stage_model", "measured_db"]) metadataDict.delete(heavyKey);
    return new Map([...metadataDict].map(([key, value]) => [pyStr(key), this.jsonSafeValue(value, pyStr(key))]));
  }

  private jsonSafeValue(value: unknown, key: string | null = null): unknown {
    if (value instanceof Uint8Array) return `<${value.length} bytes>`;
    if (isDict(value)) {
      return new Map([...value].map(([itemKey, item]) => [pyStr(itemKey), this.jsonSafeValue(item, pyStr(itemKey))]));
    }
    if (Array.isArray(value)) return (value as unknown[]).map((item) => this.jsonSafeValue(item, key));
    if (typeof value === "string" && this.isSensitiveLocalPath(value, key)) return "<local path>";
    return value;
  }

  private isPathLikeMetadataKey(key: string | null): boolean {
    if (!key) return false;
    const normalized = pyLower(key.replaceAll("-", "_"));
    return PATH_KEY_TOKENS.some((token) => normalized.includes(token));
  }

  private looksLikeLocalPath(value: string): boolean {
    const normalized = value.replaceAll("\\", "/");
    const lower = pyLower(normalized);
    if (lower.startsWith("file://")) return true;
    if (normalized.startsWith("~/") || normalized === "~") return true;
    if (value.startsWith("\\\\") || value.startsWith("//")) return true;
    // PureWindowsPath(value).drive: a UNC prefix (which starts with a slash, see below) or "X:" for any first
    // character X.
    if (Array.from(value)[1] === ":") return true;
    return normalized.startsWith("/");
  }
}

