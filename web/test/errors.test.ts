// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";
import * as errors from "../src/core/errors";
import { DynamicMaterialCandidateError } from "../src/core/material_dynamic_errors";
import { toHttpException } from "../src/api/errors";
import { BrokenProcessPool } from "../src/engine/compute_client";
import {
  OSError, PyTypeError, RuntimeError, ValueError, registerError, deserializeError, isMemoryError, serializeError,
} from "../src/engine/errors";
import { HTTPException } from "../src/engine/http";

/** What a caller receives after the error crossed a Worker boundary. */
function transfer(error: Error): Error {
  return deserializeError(structuredClone(serializeError(error)));
}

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
