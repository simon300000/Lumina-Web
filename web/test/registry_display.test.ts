// SPDX-License-Identifier: AGPL-3.0-only
// Reference tests for core/filament_display.ts and core/lut_board_preview.ts against the
// original functions (tools/oracle/gen_registry_seed.py, tests/fixtures/registry_seed/).
//
// Judgement, written before the results of the Web code were seen, and not to be loosened:
// - Every result is compared exactly: the JSON text of the value (key order, `1` against `1.0`, big integers,
//   strings, and the base64 PNG pages of lut_board_preview, which must be the same bytes as Pillow's), the
//   exact class of an error (a JavaScript TypeError is never a Python TypeError) and its message.
// - NaN and infinity cannot be saved in JSON; both sides map them to {"float": "nan" | "inf" | "-inf"}.
import { readFileSync } from "node:fs";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PyFloat, pyJsonDumps, pyJsonLoads } from "../src/lib/python_json";
import {
  catalogThumbnailMetadata, filamentDisplay, filamentPreview, previewStepIndices,
} from "../src/core/filament_display";
import { lutBoardPreview, publishedLutBoard } from "../src/core/lut_board_preview";
import type { Dict } from "../src/core/single_stage/python_support";
import * as errors from "../src/engine/errors";
import { RecursionError } from "../src/engine/errors";
import type { NpyArray } from "../src/lib/npy";
import { initImageCodec } from "../src/lib/pillow_open";

const FIXTURES = new URL("../../tests/fixtures/registry_seed/", import.meta.url);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const fixture = (name: string): any => pyJsonLoads(readFileSync(new URL(name, FIXTURES), "utf8"));

const CLASSES: Record<string, abstract new (...args: never[]) => Error> = {
  ValueError: errors.ValueError, RuntimeError: errors.RuntimeError, OSError: errors.OSError,
  KeyError: errors.KeyError, FileNotFoundError: errors.FileNotFoundError,
  ZeroDivisionError: errors.ZeroDivisionError, PermissionError: errors.PermissionError,
  TypeError: errors.PyTypeError, AttributeError: errors.AttributeError, RecursionError,
  JSONDecodeError: errors.JSONDecodeError, UnicodeDecodeError: errors.UnicodeDecodeError, UnicodeEncodeError: errors.UnicodeEncodeError,
  IndexError: errors.IndexError,
};

/** `{"float": …}` for NaN and infinity, like the generator. */
function sanitize(value: unknown): unknown {
  if (typeof value === "number" && !Number.isFinite(value)) {
    return { float: Number.isNaN(value) ? "nan" : value > 0 ? "inf" : "-inf" };
  }
  if (value instanceof PyFloat && !Number.isFinite(value.value)) return sanitize(value.value);
  if (Array.isArray(value)) return value.map(sanitize);
  if (value !== null && typeof value === "object" && !(value instanceof PyFloat)) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, sanitize(item)]));
  }
  return value;
}

const dumps = (value: unknown): string => pyJsonDumps(value, { ensureAscii: false });

async function outcome(fn: () => unknown): Promise<Dict> {
  try {
    return { value: sanitize(await fn()) };
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    const name = Object.entries(CLASSES).find(([, errorClass]) => Object.getPrototypeOf(error) === errorClass.prototype)?.[0];
    return { error: name ?? `${error.constructor.name} (not a Python error: ${error.message})`, message: error.message };
  }
}

function expectSame(actual: Dict, reference: Dict): void {
  expect(dumps(actual)).toBe(dumps(reference));
}

// --- core/lut_board_preview.py ---

function bytesOf(base64: string): Uint8Array<ArrayBuffer> {
  const bytes = Buffer.from(base64, "base64");
  return new Uint8Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length));
}

function halfToFloat(bits: number): number {
  const sign = bits & 0x8000 ? -1 : 1;
  const exponent = (bits >> 10) & 0x1f;
  const fraction = bits & 0x3ff;
  if (exponent === 0) return sign * 2 ** -14 * (fraction / 1024);
  if (exponent === 31) return fraction ? Number.NaN : sign * Infinity;
  return sign * 2 ** (exponent - 15) * (1 + fraction / 1024);
}

function arrayOf({ dtype, shape, b64 }: { dtype: string; shape: number[]; b64: string }): NpyArray {
  const buffer = bytesOf(b64).buffer;
  switch (dtype) {
    case "bool": case "uint8": return { dtype, shape, data: new Uint8Array(buffer) } as NpyArray;
    case "int8": return { dtype, shape, data: new Int8Array(buffer) };
    case "uint16": return { dtype, shape, data: new Uint16Array(buffer) };
    case "int16": return { dtype, shape, data: new Int16Array(buffer) };
    case "uint32": return { dtype, shape, data: new Uint32Array(buffer) };
    case "int32": return { dtype, shape, data: new Int32Array(buffer) };
    case "uint64": return { dtype, shape, data: new BigUint64Array(buffer) };
    case "int64": return { dtype, shape, data: new BigInt64Array(buffer) };
    case "float16": return { dtype, shape, data: Float32Array.from(new Uint16Array(buffer), halfToFloat) };
    case "float32": return { dtype, shape, data: new Float32Array(buffer) };
    case "float64": return { dtype, shape, data: new Float64Array(buffer) };
    default: throw new Error(`dtype ${dtype}`);
  }
}

describe("lut_board_preview", () => {
  beforeAll(() => initImageCodec());

  const cases = fixture("board.json").cases as Dict[];
  it.each(cases)("lut_board_preview: $name", async (row) => {
    const actual = await outcome(() => lutBoardPreview(arrayOf(row.array), row.mode, row.metadata));
    expectSame(actual, row.result);
  });

  it("the cases include every family and several errors", () => {
    const families = new Set(cases.map((row) => (row.result.value?.lut_board_preview as Dict | undefined)?.family));
    expect([...families].sort()).toEqual(["board", "eight", "five", "full", "index", undefined]);
  });

  it.each(fixture("published.json").cases as Dict[])("published_lut_board: $name", async (row) => {
    expectSame(await outcome(() => publishedLutBoard(row.input)), row.result);
  });
});

// --- core/filament_display.py ---

describe("filament_display", () => {
  const { cases, steps } = fixture("filament.json") as { cases: Dict[]; steps: Dict[] };
  const functions: Record<string, (value: never) => unknown> = {
    filament_display: filamentDisplay,
    filament_preview: filamentPreview,
    catalog_thumbnail_metadata: catalogThumbnailMetadata,
  };
  const fixtureCases = cases.flatMap((row) =>
    Object.keys(functions).filter((name) => name in row)
      .map((name): Dict => ({ ...row, name: `${name}: ${row.name}`, function: name })));

  it.each(fixtureCases)("$name", async (row) => {
    // Parse again: the function must not depend on the object that was passed before.
    const input = pyJsonLoads(dumps(row.input));
    expectSame(await outcome(() => functions[row.function](input as never)), row[row.function]);
  });

  it.each(steps.map((row, index): Dict => ({ ...row, index })))("preview_step_indices(count=$count, limit=$limit) #$index", (row) => {
    expect(row.limit === undefined ? previewStepIndices(row.count) : previewStepIndices(row.count, row.limit)).toEqual(row.result);
  });

  it("does not change its input", () => {
    const input = pyJsonLoads(dumps(cases.find((row) => row.name === "catalog: blocks")!.input)) as Dict;
    const before = dumps(input);
    catalogThumbnailMetadata(input);
    filamentDisplay(input);
    expect(dumps(input)).toBe(before);
  });
});

