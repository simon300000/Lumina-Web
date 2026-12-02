// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/slicer.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// Slicer detection and launch.
//
// A browser cannot see installed programs and cannot start one, so only the code that Python runs when
// `platform.system()` is neither "Darwin" nor "Windows" is reachable: nothing is detected, a custom path is
// never recognised, and no slicer can be launched. The result is exactly what the original returns on such a
// platform. Left out because it cannot run in a browser: `KNOWN_SLICERS`, `_match_slicer_id`,
// `_extract_exe_from_icon`, `_find_exe_in_directory`, `scan_registry` (Windows registry),
// `_iter_macos_app_bundles`, `_spotlight_macos_app_bundles`, `_read_macos_app_info`,
// `_slicer_from_macos_app`, `scan_macos_app_bundles` (macOS), and the process start in `launch_slicer`
// (it is only called after a slicer was found, and none can be).
import { getLogger } from "../api/structured_logging";

const logger = getLogger("core.slicer");

/** Detected slicer software information. */
export interface DetectedSlicer {
  /** Identifier, e.g. "bambu_studio". */
  id: string;
  /** Display name, e.g. "Bambu Studio". */
  display_name: string;
  /** Absolute path to the executable. */
  exe_path: string;
  source: string;
}

/** Validate a user-provided slicer application path. Python returns None unless `platform.system()` is Darwin. */
export function validateCustomSlicerPath(_path: string): DetectedSlicer | null {
  return null;
}

/** Detect slicer software installed on the system. Nothing can be detected in a browser. */
export function detectInstalledSlicers(): DetectedSlicer[] {
  const slicers: DetectedSlicer[] = [];
  logger.info("No slicers detected", { event: "slicers_not_detected" });
  return slicers;
}
