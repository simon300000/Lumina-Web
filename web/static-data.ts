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
];
