// SPDX-License-Identifier: AGPL-3.0-only
// Reference: tools/oracle/gen_api_errors.py. Level E: names, inheritance, messages and fields must match Python.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as errors from "../src/core/errors";
import {
  MemoryError, OSError, RuntimeError, ValueError, deserializeError, serializeError,
} from "../src/engine/errors";
import { Cv2Error } from "../src/wasm/opencv";
import { type CoreErrorCase, createCoreError } from "./support/core_errors";

const reference = JSON.parse(
  readFileSync(new URL("../../tests/fixtures/engine/api_errors.json", import.meta.url), "utf8"),
) as { core: CoreErrorCase[] };

const classes = { ...errors, ValueError, RuntimeError } as unknown as Record<string, new (...args: never[]) => Error>;
const classNames = [
  ...Object.keys(errors).filter((name) => /^[A-Z].*Error$/.test(name)), "ValueError", "RuntimeError",
];

describe("core errors", () => {
  it("covers every class of core/errors.ts", () => {
    const covered = new Set(reference.core.map((item) => item.class.split(".")[0]));
    expect(Object.keys(errors).filter((name) => /^[A-Z].*Error$/.test(name) && !covered.has(name))).toEqual([]);
  });

  it.each(reference.core)("$class $args is the same as in Python, also after a Worker boundary", (item) => {
    const original = createCoreError(item);
    for (const error of [original, deserializeError(structuredClone(serializeError(original)))]) {
      expect(error.name).toBe(item.name);
      expect(error.message).toBe(item.message);
      expect(error).toMatchObject({ ...item.fields, error_type: item.error_type });
      expect(classNames.filter((name) => error instanceof classes[name]).sort())
        .toEqual([item.name, ...item.bases].filter((name) => classNames.includes(name)).sort());
    }
  });

  it("recognises failed allocations", () => {
    const allocation = [
      new MemoryError(), new OSError(12, "Cannot allocate memory"), new RangeError("Array buffer allocation failed"),
      new Cv2Error("OpenCV(5.0.0) alloc.cpp:73: error: (-4:Insufficient memory) Failed to allocate 9 bytes in function 'x'"),
    ];
    for (const error of allocation) expect(errors.isAllocationError(error)).toBe(true);
    const other = [
      new OSError(28, "No space left on device"), new Cv2Error("error: (-215:Assertion failed) (-4 > 0) in function 'x'"),
      new RuntimeError("x"), null,
    ];
    for (const error of other) expect(errors.isAllocationError(error)).toBe(false);
  });
});
