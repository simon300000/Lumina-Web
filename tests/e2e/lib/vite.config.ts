// SPDX-License-Identifier: AGPL-3.0-only
// Builds the page and the module Worker of the library tests, separately from the site. A plain object, so
// that this file needs no import of "vite". library.ts runs it and sets the output folder.
export default {
  root: import.meta.dirname,
  base: "./",
  logLevel: "warn",
  publicDir: false,
  build: { target: "es2022" },
  worker: { format: "es" },
  // Do not look for a PostCSS configuration in the parent directories.
  css: { postcss: {} },
};
