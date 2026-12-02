// SPDX-License-Identifier: AGPL-3.0-only
// Tolerance: exact (including key order and int/float typing of the copied template).
// Reference: tests/fixtures/machine_registry/template_material_mapping_cases.json.
import { describe, expect, it } from "vitest";
import { expectOutcome, fixtureLoads } from "./support/threemf.ts";
import { pyJsonDumps } from "../src/lib/python_json.ts";
import { TemplateMaterialMappingError } from "../src/core/errors.ts";
import { prepareTemplateForExport } from "../src/core/template_material_mapping.ts";

const cases = fixtureLoads("machine_registry/template_material_mapping_cases.json");

describe("prepareTemplateForExport", () => {
  it("matches Python for every template, mode and slicer", () => {
    expect(cases.length).toBeGreaterThan(50);
    for (const item of cases) {
      const run = () => {
        try {
          return prepareTemplateForExport(item.template, { target: { slicerId: item.slicer } as any });
        } catch (error) {
          if (!(error instanceof TemplateMaterialMappingError)) throw error;
          return {
            __error__: {
              type: error.name, message: error.message, errorType: error.error_type, field: error.field,
              materialCount: error.material_count, valueCount: error.value_count, mappingMode: error.mapping_mode,
            },
          };
        }
      };
      expectOutcome(run, item, `${item.slicer} ${pyJsonDumps(item.template)}`);
    }
  });

  it("works on a copy", () => {
    const template = fixtureLoads("machine_registry/template_material_mapping_cases.json")[0].template;
    const before = pyJsonDumps(template);
    const prepared = prepareTemplateForExport(template, { target: { slicerId: "BambuStudio" } as any });
    expect(pyJsonDumps(template)).toBe(before);
    expect(prepared).not.toBe(template);
    expect(prepared["nested"]).not.toBe(template["nested"]);
  });
});
