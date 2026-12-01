// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/vector_engine.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

/** Small helpers for the semantics of Python that the legacy SVG parser depends on. */

import { getLogger } from "../../api/structured_logging.ts";
import {
  AttributeError, BuiltinError, MemoryError, PyTypeError, RecursionError, ValueError,
} from "../../engine/errors.ts";
import { pyFloatFromString } from "../../lib/py_builtins.ts";
import { requireFinite } from "../../lib/py_math.ts";
import { WS } from "../../lib/svgelements/geometry.ts";
import { Length, type Num, pyFloat } from "../../lib/svgelements/index.ts";
import { ShapelyError } from "../../wasm/geos.ts";

export { WS };
export const log = getLogger("core.vector_engine");

/** `except VECTOR_FATAL_ERRORS: raise` and then `except Exception`. Errors of JavaScript itself never count. */
export function isException(error: unknown): error is Error {
  return (error instanceof BuiltinError && !(error instanceof MemoryError)) || error instanceof ShapelyError;
}

/**
 * Raises RecursionError when Python would. `frames` is the number of active Python functions, including the
 * module. The limits of each function were measured with upstream, for direct calls from a script.
 */
export function checkStack(frames: number): void {
  if (frames > 1000) throw new RecursionError("maximum recursion depth exceeded");
}

const SPACES = new RegExp(`[${WS}]+`);
const SEPARATORS = new RegExp(`[${WS},]+`);

/** `text.split()`. To be removed when lib-common has `pySplit`. */
export const splitSpaces = (text: string): string[] => text.split(SPACES).filter((part) => part !== "");

/** `[token for token in re.split(r"[\s,]+", text) if token]`. */
export const splitNumbers = (text: string): string[] => text.split(SEPARATORS).filter((part) => part !== "");

/** `min(values)`. A NaN is kept only when it is the first value. */
export function pyMin(values: readonly number[]): number {
  let result = values[0]!;
  for (const value of values) if (value < result) result = value;
  return result;
}

/** `max(values)`. */
export function pyMax(values: readonly number[]): number {
  let result = values[0]!;
  for (const value of values) if (value > result) result = value;
  return result;
}

/** `int(value)` for a float, as a number. */
export const truncate = (value: number): number => Math.trunc(requireFinite(value));

/** `_finite_float`. Null is None. */
export function finiteFloat<T>(value: string | Num, fallback: T): number | T {
  let parsed: number;
  try {
    parsed = typeof value === "string" ? pyFloatFromString(value) : pyFloat(value);
  } catch (error) {
    if (error instanceof PyTypeError || error instanceof ValueError) return fallback;
    throw error;
  }
  return Number.isFinite(parsed) ? parsed : fallback;
}

/** `_resolved_length` and `_viewport_length`, which give the same results. */
export function resolvedLength<T>(value: string | null, reference: number, fallback: T): number | T {
  if (value === null) return fallback;
  try {
    return finiteFloat(new Length(value).value({ ppi: 96, relative_length: reference }), fallback);
  } catch (error) {
    if (error instanceof PyTypeError || error instanceof ValueError || error instanceof AttributeError) return fallback;
    throw error;
  }
}

/** `np.linspace(0, 1, count)`. */
export function linspace01(count: number): number[] {
  const step = 1 / (count - 1);
  const values = Array.from({ length: count }, (_, index) => index * step);
  if (count > 1) values[count - 1] = 1;
  else if (count === 1) values[0] = 0;
  return values;
}
