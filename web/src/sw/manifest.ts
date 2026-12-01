// SPDX-License-Identifier: AGPL-3.0-only
export interface AppManifest {
  build: string;
  /** Same-origin path → content hash. The page itself is `/`. */
  files: Record<string, { integrity: string; precache: boolean }>;
}
