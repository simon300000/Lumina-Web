// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio)
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Functions of other modules that the LUT router (`api/routers/lut.ts`) needs. Each module calls its `set…`
 * function once, for example when it is loaded. Using a function that is not connected is an error.
 *
 * Paths are relative to the user's library (`lut-preset/...`), bundled data paths or engine temporary paths,
 * as everywhere in the LUT code. Errors are the same Python errors as upstream.
 */
import type { Dict } from "../core/python_dict";

function port<T extends object>(module: string): [get: () => T, set: (implementation: T | null) => void] {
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

/** `api/services/lut_registry_sync.py` */
export interface LutRegistrySyncPort {
  /** `installed_lut_displays()`: library path → display fields of the installed registry package. */
  installedLutDisplays(): Promise<Map<string, Dict>>;
  /** `installed_lut_versions()`: library path → `{current, installed_at}`. */
  installedLutVersions(): Promise<Map<string, { current: boolean; installed_at: unknown }>>;
}
export const [lutRegistrySync, setLutRegistrySync] = port<LutRegistrySyncPort>("api/services/lut_registry_sync");

/** `api/preview_cache_artifacts.py` */
export interface PreviewCacheArtifactsPort {
  /** `is_preview_cache_artifact_ref(value)` */
  isPreviewCacheArtifactRef(value: unknown): boolean;
}
export const [previewCacheArtifacts, setPreviewCacheArtifacts] =
  port<PreviewCacheArtifactsPort>("api/preview_cache_artifacts");

/** `core/material_lut_synthesis.py` */
export interface MaterialLutSynthesisPort {
  /** `infer_material_archive_base_channel_idx(selected_materials, slot_names, preview_colors)` */
  inferMaterialArchiveBaseChannelIdx(selectedMaterials: unknown[], slotNames: unknown[], previewColors: unknown): number;
}
export const [materialLutSynthesis, setMaterialLutSynthesis] =
  port<MaterialLutSynthesisPort>("core/material_lut_synthesis");

/** `core/pipeline/pipeline_utils.py` (imported by the router from `core.converter`) */
export interface PipelineUtilsPort {
  /** `extract_lut_available_colors(lut_path)`: unique colours sorted by r+g+b; `[]` when the LUT cannot be read. */
  extractLutAvailableColors(lutPath: string): Promise<{ color: [number, number, number]; hex: string }[]>;
}
export const [pipelineUtils, setPipelineUtils] = port<PipelineUtilsPort>("core/pipeline/pipeline_utils");

/** `core/projects/dependencies.py` */
export interface ProjectDependenciesPort {
  /** `pack_lut_source(path)`: the zip of a portable project's LUT source. */
  packLutSource(path: string): Promise<Uint8Array>;
}
export const [projectDependencies, setProjectDependencies] =
  port<ProjectDependenciesPort>("core/projects/dependencies");
