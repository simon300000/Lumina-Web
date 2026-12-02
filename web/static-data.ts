// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Static upstream data published with the site.
 *
 * `from` is relative to `upstream/`. `to` is the URL it is served from: `/data/<upstream path>` for data read
 * by the engine (see `readStaticData`), or the original API path for files that the UI loads by URL.
 */
export interface StaticDataEntry {
  from: string;
  to: string;
  /** Only publish files with one of these extensions. */
  extensions?: string[];
  /**
   * Only download and cache the files when they are first used, not with the site. They still have a version in
   * their URL and are checked against their hash.
   */
  onDemand?: boolean;
}

export const STATIC_DATA: StaticDataEntry[] = [
  // GET /api/system/machine-registry/assets/{asset_path} (MACHINE_REGISTRY_ASSET_MEDIA_TYPES).
  {
    from: "machine_registry",
    to: "/api/system/machine-registry/assets",
    extensions: [".png", ".jpg", ".jpeg", ".webp", ".svg"],
  },
  { from: "machine_registry/registry.json", to: "/data/machine_registry/registry.json" },
  // The picker asset indexes (slicers/PrusaSlicer/<version>/picker-assets.json) that load_machine_registry reads.
  { from: "machine_registry/slicers", to: "/data/machine_registry/slicers", extensions: [".json"] },
  // LUTs: the selected 6-colour stacks (core/calibration.py) and the old preset names (utils/lut_manager.py).
  { from: "assets/smart_6color_stacks.npy", to: "/data/assets/smart_6color_stacks.npy" },
  { from: "assets/legacy-lut-migration.json", to: "/data/assets/legacy-lut-migration.json" },
  { from: "assets/smart_8color_stacks.npy", to: "/data/assets/smart_8color_stacks.npy" },
  // ColorChecker references (core/colorchecker/reference.py): the files of data/references/ and the desc.txt fallback.
  { from: "core/colorchecker/data/references/dafan.json", to: "/data/core/colorchecker/data/references/dafan.json" },
  { from: "core/colorchecker/data/desc.txt", to: "/data/core/colorchecker/data/desc.txt" },
  // Manufacturer and material aliases of the LUT details catalog (core/lut_details).
  { from: "assets/lut_details_aliases.json", to: "/data/assets/lut_details_aliases.json" },
  // The bundled ChromaPrint3D data (Apache-2.0, unchanged), used without reference/ChromaPrint3D
  // (core/native_reference.py). 8.5 MB, so it is only downloaded when a native source needs it.
  ...[
    "dbs/PLA/BambuLab/CMYW_008_5L.json",
    "dbs/PLA/BambuLab/RYBWCMKG_004_10L_001.json",
    "dbs/PLA/BambuLab/RYBWCMKG_008_5L_001.json",
    "dbs/PLA/BambuLab/RYBW_008_5L.json",
    "model_packs/bambulab_pla.msgpack",
    "models/forward/bambulab_pla_stage_B.json",
  ].map((file) => ({
    from: `assets/native_sources/ChromaPrint3D/data/${file}`,
    to: `/data/assets/native_sources/ChromaPrint3D/data/${file}`,
    onDemand: true,
  })),
];
