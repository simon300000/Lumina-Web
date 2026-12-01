// SPDX-License-Identifier: AGPL-3.0-only
// Helpers for cases/*.ts, run inside the Worker.
import { serializeError, type SerializedError } from "../../../web/src/engine/errors.ts";

/** The result of a call, or its error in the form in which the real Workers send errors. */
export function attempt(call: () => unknown): { value: unknown } | { error: SerializedError } {
  try {
    return { value: call() };
  } catch (error) {
    return { error: serializeError(error) };
  }
}

/** Makes a case that calls functions of a module. Each call is [function name, ...arguments]. */
export function caller(api: object) {
  return (calls: [string, ...unknown[]][]) =>
    calls.map(([name, ...args]) => attempt(() => (api as Record<string, (...a: unknown[]) => unknown>)[name](...args)));
}
