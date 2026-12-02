#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Installs the pinned Rust toolchain into .toolchain/{rustup,cargo}. Does not touch ~/.cargo, ~/.rustup
# or any shell profile. Called by setup-toolchain.sh.
set -euo pipefail
cd "$(dirname "$0")/.."
. tools/env.sh
T="$LUMINA_TOOLCHAIN_DIR"
RUSTUP=1.29.3 RUST=1.100.1 TARGET=wasm32-unknown-unknown
case "$(uname -s)-$(uname -m)" in
  Darwin-arm64) HOST=aarch64-apple-darwin SHA=63752a1919a3a4793173ec70f8f212621a7ce38ba6a246095984482f4de20f9f ;;
  Linux-x86_64) HOST=x86_64-unknown-linux-gnu SHA=b1c8cb14e30889e7e2999e6b69e62d9e9b9ffc0f4df8180564d306d9680e6c55 ;;
  *) echo "Unsupported build host: $(uname -sm)" >&2; exit 1 ;;
esac
# env.sh must have set both, or rustup would install into the home directory.
mkdir -p "$T/dl/rustup-tmp"; export TMPDIR="$T/dl/rustup-tmp"
[ "$RUSTUP_HOME" = "$T/rustup" ] && [ "$CARGO_HOME" = "$T/cargo" ]

if [ "$("$CARGO_HOME/bin/rustup" --version 2>/dev/null | cut -d' ' -f2)" != "$RUSTUP" ]; then
  # rustup-init decides what to do from its file name, so it has its own fixed directory.
  dir="$T/dl/rustup-$RUSTUP-$HOST"
  mkdir -p "$dir"
  [ -f "$dir/rustup-init" ] || curl -fL --retry 3 -o "$dir/rustup-init" \
    "https://static.rust-lang.org/rustup/archive/$RUSTUP/$HOST/rustup-init"
  echo "$SHA  $dir/rustup-init" | shasum -a 256 -c - >/dev/null || { echo "checksum mismatch: $dir/rustup-init" >&2; exit 1; }
  chmod +x "$dir/rustup-init"
  RUSTUP_INIT_SKIP_PATH_CHECK=yes "$dir/rustup-init" -y --no-modify-path --profile minimal --default-toolchain none
fi
"$CARGO_HOME/bin/rustup" set auto-self-update disable
"$CARGO_HOME/bin/rustup" toolchain install "$RUST" --profile minimal --target "$TARGET" --no-self-update
"$CARGO_HOME/bin/rustc" "+$RUST" -vV
