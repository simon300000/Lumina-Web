// SPDX-License-Identifier: AGPL-3.0-only

/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Remove `workshop_form_plan: null` from the worker arguments ([image, LUT, parameters]) in a reference. The Web has no workshop forms and does
 * not pass the parameter (api/routers/converter/generation_params.ts). Any other value stays, so that a test fails.
 */
export function withoutWorkshopForm<T>(reference: T): T {
  const walk = (value: any): void => {
    if (value === null || typeof value !== "object") return;
    if (Array.isArray(value.args) && value.args[2]?.workshop_form_plan === null) delete value.args[2].workshop_form_plan;
    for (const item of Object.values(value)) walk(item);
  };
  walk(reference);
  return reference;
}
