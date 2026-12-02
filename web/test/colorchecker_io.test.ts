// SPDX-License-Identifier: AGPL-3.0-only
// core/colorchecker_adapter.decode_colorchecker_file and core/colorchecker/image_io against upstream
// (tests/fixtures/colorchecker_io: rules 963d6f29, references 611c717c, both committed before this code).
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, test } from "vitest";
import {
  ColorCheckerCalibrationError, ColorCheckerUnavailableError, colorCheckerPorts, decodeColorcheckerFile,
} from "../src/core/colorchecker_adapter";
import {
  RAW_EXTENSIONS, STANDARD_IMAGE_EXTENSIONS, encodeJpegBytes, imageToUint8Display, looksLikeRawInput,
} from "../src/core/colorchecker/image_io";
import type { NdArray } from "../src/core/ndarray";
import { RuntimeError } from "../src/engine/errors";
import { writeFile } from "../src/engine/storage";
import { initImageCodec } from "../src/lib/pillow_open";
import { loadNpz } from "../src/lib/npy";
import { describeArray } from "./heicraw/helpers";

const FIXTURES = new URL("../../tests/fixtures/", import.meta.url);
const reference = JSON.parse(readFileSync(new URL("colorchecker_io/cases.json", FIXTURES), "utf8"));
const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");

beforeAll(() => initImageCodec());

test("extensions, error classes and the ports", () => {
  expect([...RAW_EXTENSIONS].sort()).toEqual(reference.raw_extensions);
  expect([...STANDARD_IMAGE_EXTENSIONS].sort()).toEqual(reference.standard_extensions);
  for (const cls of [ColorCheckerUnavailableError, ColorCheckerCalibrationError]) {
    expect(new cls("x")).toBeInstanceOf(RuntimeError);
  }
  expect(Object.keys(reference.errors)).toEqual(["ColorCheckerUnavailableError", "ColorCheckerCalibrationError"]);
  expect(colorCheckerPorts.RAW_EXTENSIONS).toBe(RAW_EXTENSIONS);
  expect(colorCheckerPorts.previewDimensions(3200, 1600, { maxEdge: 1600 })).toEqual([1600, 800]);
});

test("looks_like_raw_input", () => {
  for (const [mime, name, expected] of reference.looks_like_raw_input) {
    expect(looksLikeRawInput(mime, name), `${mime} ${name}`).toBe(expected);
  }
});

describe("decode_colorchecker_file", () => {
  for (const item of reference.decode) {
    test(`${item.file_name} (${item.mime_type}) from ${item.file}`, async () => {
      const bytes = new Uint8Array(readFileSync(new URL(item.file, FIXTURES)));
      // Upstream reads the file at its own path, so the suffix of that path decides the Pillow plugin order.
      const suffix = /\.[^./]*$/.exec(item.file)?.[0] ?? "";
      const path = await writeFile(bytes, suffix);
      let result;
      try {
        const decoded = await decodeColorcheckerFile(path, { file_name: item.file_name, mime_type: item.mime_type });
        const image = decoded.image_bgr;
        result = { ...describeArray(image.data, image.shape), source_type: decoded.source_type };
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        result = { error: error.constructor.name, message: error.message };
      }
      expect(result).toEqual(item.result);
    });
  }
});

const DTYPES: Record<string, (values: number[]) => NdArray> = {
  uint8: (v) => ({ dtype: "uint8", shape: [], data: Uint8Array.from(v) }),
  uint16: (v) => ({ dtype: "uint16", shape: [], data: Uint16Array.from(v) }),
  int16: (v) => ({ dtype: "int16", shape: [], data: Int16Array.from(v) }),
  int32: (v) => ({ dtype: "int32", shape: [], data: Int32Array.from(v) }),
  float32: (v) => ({ dtype: "float32", shape: [], data: Float32Array.from(v) }),
  float64: (v) => ({ dtype: "float64", shape: [], data: Float64Array.from(v) }),
};
const NONFINITE: Record<string, number> = { nan: NaN, inf: Infinity, "-inf": -Infinity };

test("image_to_uint8_display", () => {
  for (const [name, { input, output }] of Object.entries<Record<string, any>>(reference.display)) {
    const values = input.values.map((value: number | null, i: number) =>
      value ?? NONFINITE[input.nonfinite[i]]!);
    const array = { ...DTYPES[input.dtype]!(values), shape: input.shape } as NdArray;
    const result = imageToUint8Display(array);
    expect({
      dtype: result.dtype, shape: result.shape, values: [...result.data], same_object: result === array,
    }, name).toEqual(output);
  }
});

describe("encode_jpeg_bytes", () => {
  const inputs = loadNpz(readFileSync(new URL("colorchecker_io/jpeg_inputs.npz", FIXTURES)));
  for (const [key, expected] of Object.entries<Record<string, any>>(reference.jpeg)) {
    test(key, async () => {
      const [name, q] = key.split(".q");
      const array = inputs.get(name!) as NdArray;
      const result: Record<string, unknown> = await encodeJpegBytes(array, { quality: Number(q) }).then(
        (data) => ({ size: data.length, sha256: sha256(data) }),
        (error: Error) => ({ error: error.constructor.name, message: error.message }),
      );
      if ("error" in expected) {
        // The message has the source path of the OpenCV build; the rest must be equal.
        expect(result.error).toBe("Cv2Error");
        expect((result as { message: string }).message.replace(/^OpenCV\(5\.1\.0\) \S+:\d+:/, ""))
          .toBe(expected.message.replace(/^OpenCV\(5\.1\.0\) \S+:\d+:/, ""));
      } else {
        expect(result).toEqual(expected);
      }
    });
  }
});

