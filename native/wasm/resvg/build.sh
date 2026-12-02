#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Builds resvg 0.48.1, the version in resvg-py 0.5.0, into build/wasm/resvg/resvg.wasm.
# Cargo checks every crate against the checksum in Cargo.lock. Needs tools/setup-rust.sh.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"; root="$(cd "$here/../../.." && pwd)"
cd "$root"; . tools/env.sh
out="$root/build/wasm/resvg"; deps="$root/build/deps/resvg"
for dir in "$root/build" "$root/build/deps" "$root/build/wasm" "$deps" "$out"; do
  [ ! -L "$dir" ] || { echo "must not be a link: $dir" >&2; exit 1; }
done
mkdir -p "$out" "$deps/tmp"
export TMPDIR="$deps/tmp" CARGO_TARGET_DIR="$deps/target" CARGO_INCREMENTAL=0
[ -x "$CARGO_HOME/bin/cargo" ] || { echo "run tools/setup-rust.sh first" >&2; exit 1; }
# tiny-skia has the same SIMD steps for WebAssembly as for arm64. Paths are kept out of the module.
export RUSTFLAGS="-C target-feature=+simd128 --remap-path-prefix=$root=. --remap-path-prefix=$CARGO_HOME=cargo --remap-path-prefix=$RUSTUP_HOME=rustup"
cargo +1.100.1 build --release --locked --target wasm32-unknown-unknown -j "${JOBS:-6}" \
  --manifest-path "$here/Cargo.toml"
cp "$deps/target/wasm32-unknown-unknown/release/lumina_resvg.wasm" "$out/resvg.wasm"
(cd "$out" && ls -l resvg.wasm && shasum -a 256 resvg.wasm)
