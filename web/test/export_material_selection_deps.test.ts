// SPDX-License-Identifier: AGPL-3.0-only
// The real dependencies of export_material_selection against the calls recorded from Python
// (tests/fixtures/material_selection/cases.json.gz): every getColorSystem call, and every
// buildLutMaterialTypes call without metadata, must return what Python returned. The parts that are
// not ported must fail with NotPortedError.
import { gunzipSync } from "fflate";
import { expect, it } from "vitest";
import { materialSelectionDependencies } from "../src/core/export_material_selection_deps.ts";
import { MaterialArchiveUnavailableError } from "../src/core/errors.ts";
import { NotPortedError } from "../src/core/pipeline/coordinator.ts";
import { ValueError } from "../src/engine/errors.ts";
import { fixtureBytes } from "./support/threemf.ts";

const reference = JSON.parse(new TextDecoder().decode(gunzipSync(fixtureBytes("material_selection/cases.json.gz"))));
const calls = (["sources", "selections"] as const).flatMap((group) =>
  (reference[group] as any[]).flatMap((item) => (item.calls ?? []) as any[]));

it("gives Python's colour systems and default material types", () => {
  const dependencies = materialSelectionDependencies();
  let checked = 0;
  for (const call of calls) {
    // Some cases remove "White" from the map on purpose, to test the fallback; those are not ColorSystem's.
    if (call.name === "getColorSystem" && Object.keys(call.result.map).length === call.result.slots.length) {
      const { slots, preview, map } = dependencies.getColorSystem(call.arguments[0]);
      expect({ mode: call.arguments[0], slots, preview: [...preview], map })
        .toEqual({ mode: call.arguments[0], ...call.result });
      checked += 1;
    } else if (call.name === "buildLutMaterialTypes" && call.arguments[0] === null) {
      expect(Object.fromEntries(dependencies.buildLutMaterialTypes(null, call.arguments[1]))).toEqual(call.result);
      checked += 1;
    }
  }
  expect(checked).toBe(403);
});

it("connects the material library and the LUT sources, and reports the part that is not ported", async () => {
  const dependencies = materialSelectionDependencies();
  await expect(dependencies.loadMaterials(["a"], {})).rejects.toThrow(MaterialArchiveUnavailableError);
  await expect(dependencies.resolveSourceSelection({
    sourceKind: "legacy_single", lutName: null, lutNames: null, materialType: null, vendor: null, dbNames: null,
  })).rejects.toThrow(new ValueError("legacy_single requires lut_name"));
  expect(() => dependencies.resolveMaterialArchiveBackingColorId([], null)).toThrow(NotPortedError);
});
