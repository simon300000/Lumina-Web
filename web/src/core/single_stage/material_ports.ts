// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio)
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Functions from upstream modules that other parts of the port own. Each module calls its `set…`
 * function once, for example when it is loaded. Calling a function that is not connected is an error.
 */
import type { MaterialTree } from "./material_tree";
import type { Dict } from "./python_support";

function port<T extends object>(module: string): [get: () => T, set: (implementation: T) => void] {
  let current: T | null = null;
  return [
    () => {
      if (current === null) throw new Error(`${module} is not connected`);
      return current;
    },
    (implementation) => {
      current = implementation;
    },
  ];
}

/** `core/filament_display.py` */
export interface FilamentDisplayPort {
  /** `filament_display(value)` */
  filamentDisplay(value: unknown): Dict;
  /** `catalog_thumbnail_metadata(item)` */
  catalogThumbnailMetadata(item: Dict): Dict;
}
export const [filamentDisplayPort, setFilamentDisplay] = port<FilamentDisplayPort>("core/filament_display");

/** `core/material_lut_synthesis.py`. Invalid data throws `ValueError`, missing files `FileNotFoundError`. */
export interface MaterialLutSynthesisPort {
  /** `load_material_params(directory_name, materials_dir=…)`, reading from a directory of `tree`. */
  loadMaterialParams(
    directoryName: string,
    options: { tree: MaterialTree; materialsDir: string },
  ): Promise<unknown>;
  /** `validate_stage_a_solver_parameters(stage_a, material_label=…)` */
  validateStageASolverParameters(stageA: unknown, options: { materialLabel: string }): unknown;
}
export const [materialLutSynthesisPort, setMaterialLutSynthesis] =
  port<MaterialLutSynthesisPort>("core/material_lut_synthesis");

/** `core/single_stage/material_runs.py`. JSON numbers must follow `lib/python_json.ts`. */
export interface MaterialRunsPort {
  /** `_load_existing_verification_runs(material_dir, archive_payload)` */
  loadExistingVerificationRuns(tree: MaterialTree, materialDir: string, archivePayload: Dict): Promise<Dict[]>;
  /** `_summarize_verification_runs(verification_runs)` */
  summarizeVerificationRuns(verificationRuns: Dict[]): Dict[];
  /** `measured_gradient_preview(archive)` */
  measuredGradientPreview(archive: Dict): Dict;
  /** `_coerce_image_source(value)` */
  coerceImageSource(value: unknown): string | null;
  /** `_collect_run_image_sources(verification_runs)` */
  collectRunImageSources(verificationRuns: Dict[]): Set<string>;
  /** `_build_verification_run(…)`; `captured_at` is the current time. */
  buildVerificationRun(input: {
    paramsPayload: Dict;
    fitSummary: Dict;
    materialSummary: Dict;
    sourceSummary: Dict;
  }): Dict;
  /** `_compute_session_white_c0_reference(materials_root, …)` */
  computeSessionWhiteC0Reference(
    tree: MaterialTree,
    materialsRoot: string,
    options: { imageSource: string | null; capturedAtIso: string | null; excludeDirectory: string },
  ): Promise<Dict | null>;
  /** `_aggregate_stage_a_runs(…)`: the parameters, fit summary and material summary. */
  aggregateStageARuns(input: {
    materialName: string;
    paramsPayload: Dict;
    fitSummary: Dict;
    materialSummary: Dict;
    verificationRuns: Dict[];
    sessionWhiteC0Reference: Dict | null;
  }): [params: Dict, fitSummary: Dict, materialSummary: Dict];
  /** `_update_stage_a_payload_material_name(stage_a_payload, material_name)` */
  updateStageAPayloadMaterialName(stageAPayload: Dict, materialName: string): Dict;
}
export const [materialRunsPort, setMaterialRuns] = port<MaterialRunsPort>("core/single_stage/material_runs");

/** `api/services/resource_contribution.py` */
export interface ResourceContributionPort {
  /** `connection.record_download(kind, entry, account_id)`. It never throws for a failed request. */
  recordDownload(kind: "materials" | "luts", entry: Dict, accountId: string): Promise<boolean | null>;
}
export const [resourceContributionPort, setResourceContribution] =
  port<ResourceContributionPort>("api/services/resource_contribution");
