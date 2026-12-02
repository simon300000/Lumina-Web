// SPDX-License-Identifier: AGPL-3.0-only
/// <reference types="vite/client" />

/** True in the build used by the browser tests. */
declare const __LUMINA_E2E__: boolean;
/** Published path → URL with a version (see `site_files.ts`). Null on the development server. */
declare const __STATIC_PATHS__: Record<string, string> | null;
/**
 * The published machine registry files, relative to `upstream/machine_registry` (`web/vite-plugins.ts`). Null in
 * Node tests, which read `upstream/` directly.
 */
declare const __MACHINE_REGISTRY_FILES__: { assets: string[]; data: string[] } | null;
declare const __APP_MANIFEST__: import("./sw/manifest").AppManifest | null;

declare module "@upstream/main";

interface Window {
  /** Only set when `__LUMINA_E2E__` is true. */
  __luminaAxios: import("axios").AxiosStatic;
}
