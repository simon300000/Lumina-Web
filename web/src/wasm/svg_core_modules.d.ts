// SPDX-License-Identifier: AGPL-3.0-only

/** Emscripten output of native/wasm/svg-core, which may not be built yet when type checking. */
declare module "*/svg_core.mjs" {
  const create: (options: object) => Promise<unknown>;
  export default create;
}
