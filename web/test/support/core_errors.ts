// SPDX-License-Identifier: AGPL-3.0-only
import * as errors from "../../src/core/errors";

/** One case of `core` in tests/fixtures/engine/api_errors.json. */
export interface CoreErrorCase {
  class: string;
  args: unknown[];
  kwargs: Record<string, unknown>;
  name: string;
  message: string;
  error_type: string;
  fields: Record<string, unknown>;
  bases: string[];
  http: { context: string; status: number; detail: unknown };
}

/** Create the error of a case. Keyword arguments are one object, or `reason_code` as the last argument. */
export function createCoreError(item: CoreErrorCase): errors.CoreError {
  const [name, method] = item.class.split(".");
  const errorClass = (errors as unknown as Record<string, unknown>)[name] as
    (new (...args: unknown[]) => errors.CoreError) & Record<string, (...args: unknown[]) => errors.CoreError>;
  if (method) return errorClass[method](...item.args);
  const { reason_code: reasonCode, ...others } = item.kwargs;
  const args = [...item.args];
  if (reasonCode !== undefined) args.push(reasonCode);
  if (Object.keys(others).length > 0) args.push(others);
  return new errorClass(...args);
}
