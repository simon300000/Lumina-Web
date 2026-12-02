// SPDX-License-Identifier: AGPL-3.0-only
/// <reference types="vite/client" />

/** True in the build used by the browser tests. */
declare const __LUMINA_E2E__: boolean;
/** Published path → URL with a version (see `site_files.ts`). Null on the development server. */
declare const __STATIC_PATHS__: Record<string, string> | null;
declare const __APP_MANIFEST__: import("./sw/manifest").AppManifest | null;

declare module "@upstream/main";

interface Window {
  /** Only set when `__LUMINA_E2E__` is true. */
  __luminaAxios: import("axios").AxiosStatic;
}
