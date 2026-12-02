// SPDX-License-Identifier: AGPL-3.0-only
// A tiny stand-in for an Emscripten module. e2e_other.wasm is
// (module (func (export "v") (result i32) i32.const 1)). The versions of both files must be equal.
const VERSION = 1;

export default async function load({ locateFile }) {
  const response = await fetch(locateFile("e2e_other.wasm"));
  if (!response.ok) throw new Error("Aborted(both async and sync fetching of the wasm failed)");
  const { instance } = await WebAssembly.instantiate(await response.arrayBuffer());
  return { HEAPU8: new Uint8Array(0), versions: [VERSION, instance.exports.v()] };
}
