// SPDX-License-Identifier: AGPL-3.0-only
// Reference: tools/oracle/gen_errors.py. Level E: names, inheritance, messages and fields must match Python.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as errors from "../src/core/errors";
import { DynamicMaterialCandidateError } from "../src/core/material_dynamic_errors";
import { toHttpException } from "../src/api/errors";
import { BrokenProcessPool } from "../src/engine/compute_client";
import * as builtins from "../src/engine/errors";
import {
  OSError, PyTypeError, RuntimeError, ValueError, registerError, deserializeError, isMemoryError, serializeError,
} from "../src/engine/errors";
import { HTTPException } from "../src/engine/http";

/** What a caller receives after the error crossed a Worker boundary. */
function transfer(error: Error): Error {
  return deserializeError(structuredClone(serializeError(error)));
}

const reference = JSON.parse(
  readFileSync(new URL("../../tests/fixtures/engine/errors.json", import.meta.url), "utf8"),
) as {
  classes: Record<string, { name: string; bases: string[] }>;
  messages: { type: string; args: never[]; message: string; fields?: Record<string, unknown> }[];
};

type AnyErrorClass = new (...args: never[]) => Error;
const TYPESCRIPT_NAMES: Record<string, string> = {
  TypeError: "PyTypeError", SyntaxError: "PySyntaxError", "binascii.Error": "BinasciiError", "struct.error": "StructError",
  "zlib.error": "ZlibError", "_lzma.LZMAError": "LZMAError", "gzip.BadGzipFile": "BadGzipFile",
};

function builtin(name: string): AnyErrorClass {
  return (builtins as unknown as Record<string, AnyErrorClass>)[TYPESCRIPT_NAMES[name] ?? name];
}

/** Constructor arguments for classes that need more than a message. */
const ARGUMENTS: Record<string, unknown[]> = {
  UnicodeDecodeError: ["utf-8", new Uint8Array([255]), 0, 1, "invalid start byte"],
  UnicodeEncodeError: ["ascii", "é", 0, 1, "ordinal not in range(128)"],
  JSONDecodeError: ["Expecting value", "", 0],
};

describe("Python built-in errors", () => {
  it("covers every exported class", () => {
    const exported = Object.entries(builtins)
      .filter(([name, value]) => name !== "BuiltinError" && (value as { prototype?: unknown }).prototype instanceof Error)
      .map(([name]) => name);
    expect(exported.sort()).toEqual(Object.keys(reference.classes).map((name) => TYPESCRIPT_NAMES[name] ?? name).sort());
  });

  it.each(Object.entries(reference.classes))("%s keeps its name, inheritance and fields between Workers", (name, item) => {
    const original = new (builtin(name))(...((ARGUMENTS[name] ?? ["text"]) as never[]));
    const received = transfer(original);
    for (const error of [original, received]) {
      expect(error.name).toBe(item.name);
      const matching = Object.keys(reference.classes).filter((other) => error instanceof builtin(other));
      expect(matching.sort()).toEqual([name, ...item.bases].sort());
      for (const native of [TypeError, SyntaxError, RangeError, ReferenceError]) {
        expect(error instanceof native).toBe(false);
      }
    }
    expect(received.message).toBe(original.message);
    expect({ ...received }).toEqual({ ...original });
  });

  it.each(reference.messages)("$type($args) has Python's message and fields", ({ type, args, message, fields }) => {
    const input = type === "UnicodeDecodeError"
      ? args.map((value: unknown) => (Array.isArray(value) ? new Uint8Array(value as number[]) : value)) as never[]
      : args;
    const error = transfer(new (builtin(type))(...input));
    expect(error.message).toBe(message);
    if (fields) expect(error).toMatchObject(fields);
    if (type === "KeyError") expect(error).toMatchObject({ args });
  });

  it("keeps same-named classes of different modules apart", () => {
    class Cv2Error extends builtins.BuiltinError {}
    registerError("cv2.error", Cv2Error);
    const error = transfer(new Cv2Error("x"));
    expect([error.name, error instanceof Cv2Error, error instanceof builtins.ZlibError]).toEqual(["error", true, false]);
    expect(transfer(new builtins.BinasciiError("x")) instanceof ValueError).toBe(true);
    expect(transfer(new Error("x")) instanceof builtins.BinasciiError).toBe(false);
  });

  it("never treats native errors as Python errors", () => {
    const natives = [
      () => JSON.parse("{"),
      () => (null as unknown as { call(): void }).call(),
      () => new Uint8Array(-1),
      () => new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array([255])),
    ].map((run) => {
      try {
        run();
      } catch (error) {
        return error as Error;
      }
      throw new Error("expected an error");
    });
    for (const native of natives) {
      for (const error of [native, transfer(native)]) {
        expect(error instanceof builtins.BuiltinError).toBe(false);
        expect(Object.keys(reference.classes).filter((name) => error instanceof builtin(name))).toEqual([]);
        expect(error.name).toBe(native.name);
      }
    }
  });
});

describe("error types", () => {
  it.each([
    // [error, CoreValidationError, RuntimeError, ValueError], as in core/errors.py
    [new errors.CoreError("x"), false, false, false],
    [new errors.CoreValidationError("x"), true, false, false],
    [new errors.MaterialSyncBusyError(), false, true, false],
    [new errors.MaterialRegistryNetworkError(), false, true, false],
    [new errors.MaterialRegistryTimeoutError(), false, true, false],
    [new errors.MaterialRegistryPackageError(), true, false, true],
    [new errors.MaterialArchiveUnavailableError("x"), true, false, false],
  ])("%s is caught by the same except clauses as in Python", (error, validation, runtime, value) => {
    for (const item of [error, transfer(error)]) {
      expect(item instanceof errors.CoreError).toBe(true);
      expect(item instanceof errors.CoreValidationError).toBe(validation);
      expect(item instanceof RuntimeError).toBe(runtime);
      expect(item instanceof ValueError).toBe(value);
      expect(item instanceof OSError).toBe(false);
      // A second base class does not make it an instance of that class's other subclasses.
      expect(item instanceof BrokenProcessPool).toBe(false);
      expect(item.name).toBe(error.name);
    }
  });

  it("keeps ordinary inheritance", () => {
    expect(new BrokenProcessPool() instanceof RuntimeError).toBe(true);
    expect(new RuntimeError("x") instanceof BrokenProcessPool).toBe(false);
    for (const value of [null, undefined, 1, "x", {}, new Error("x"), RuntimeError.prototype]) {
      expect((value as unknown) instanceof ValueError).toBe(false);
    }
  });

  it("keeps Python field names, types and causes between Workers", () => {
    const storage = transfer(new errors.PreviewCacheShortWriteError("mask", 10, null));
    expect(storage).toBeInstanceOf(errors.PreviewCacheStorageError);
    expect(storage).toMatchObject({
      error_type: "preview_cache_short_write", code: "preview_cache_short_write",
      field: "mask", requested_bytes: 10, free_bytes: null,
    });
    expect(storage.message).toBe((storage as errors.CoreError).detail);

    const candidate = transfer(new DynamicMaterialCandidateError("none", {
      layer_count: 3, phase: "exact_search", target_srgb: [1, 2, 3],
    }));
    expect(candidate.message).toBe(
      "dynamic material candidate failed: layer_count=3 phase=exact_search target_srgb=(1, 2, 3): none",
    );
    const cause = transfer(new RuntimeError("outer", { cause: new HTTPException(409, { code: "x" }) })).cause;
    expect(cause).toBeInstanceOf(HTTPException);
    expect(cause).toMatchObject({ status_code: 409, detail: { code: "x" } });
  });

  it("never treats a JavaScript error as a Python error", () => {
    let native: unknown;
    try {
      (null as unknown as { call(): void }).call();
    } catch (error) {
      native = error;
    }
    for (const error of [native as Error, new TypeError("x"), transfer(native as Error)]) {
      expect(error.name).toBe("TypeError");
      expect(error instanceof PyTypeError).toBe(false);
    }
    const python = transfer(new PyTypeError("x"));
    expect(python.name).toBe("TypeError");
    expect(python instanceof PyTypeError).toBe(true);
    expect(python instanceof TypeError).toBe(false);
  });

  it("turns an unregistered class into its closest registered class", () => {
    class Unregistered extends errors.MaterialSyncBusyError {
      readonly extra = 1;
    }
    const derived = transfer(new Unregistered("busy"));
    expect(derived instanceof Unregistered).toBe(false);
    expect(derived instanceof errors.MaterialSyncBusyError).toBe(true);
    expect(derived instanceof RuntimeError).toBe(true);
    expect(derived).toMatchObject({ name: "MaterialSyncBusyError", message: "busy", extra: 1 });

    class Plain extends Error {
      override name = "ValueError";
    }
    const plain = transfer(new Plain("x"));
    expect(plain).toMatchObject({ name: "ValueError", message: "x" });
    expect(plain instanceof ValueError).toBe(false);
    expect(() => registerError("ValueError", Plain)).toThrow("Two error classes are registered as ValueError");
  });

  it.each([
    [new errors.MaterialSyncBusyError("busy"), 409, { code: "material_sync_busy", message: "busy" }],
    [new errors.MaterialRegistryTimeoutError("slow"), 504, { code: "material_registry_timeout", message: "slow" }],
    [new errors.MaterialRegistryNetworkError("net"), 502, { code: "material_registry_network", message: "net" }],
    [new errors.MaterialRegistryPackageError("bad"), 422, { code: "material_registry_package_invalid", message: "bad" }],
    [new errors.CoreValidationError("invalid"), 422, "invalid"],
    [new errors.CoreDependencyError("missing"), 502, "missing"],
    [new errors.CoreProcessingError("failed"), 500, "failed"],
    [new errors.TemplateLayoutError({ field: "f", other: 1 }), 422, expect.objectContaining({ field: "f" })],
    [new BrokenProcessPool(), 500, "preview failed. Check the server log for details."],
  ])("maps %s to the upstream HTTP error", (error, status, detail) => {
    expect(toHttpException(transfer(error), "preview")).toMatchObject({ status_code: status, detail });
  });

  it("recognises failed memory allocation but not other range errors", () => {
    expect(isMemoryError(new RangeError("Array buffer allocation failed"))).toBe(true);
    expect(isMemoryError(new Error("Aborted(OOM)"))).toBe(true);
    expect(isMemoryError(new RangeError("Maximum call stack size exceeded"))).toBe(false);
    expect(isMemoryError(new ValueError("invalid buffer"))).toBe(false);
  });
});
