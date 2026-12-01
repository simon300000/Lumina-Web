// SPDX-License-Identifier: AGPL-3.0-only

/** Emscripten module factories in `build/wasm`, which may not be built yet when type checking. */
declare module "*/geos.mjs" {
  const create: (options?: object) => Promise<unknown>;
  export default create;
}

declare module "*/earcut.mjs" {
  const create: (options?: object) => Promise<unknown>;
  export default create;
}
