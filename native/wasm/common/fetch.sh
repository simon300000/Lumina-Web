# SPDX-License-Identifier: AGPL-3.0-only
# Source this file after tools/env.sh. Downloads a pinned archive once into .toolchain/dl
# and extracts it (without its top directory).

# Empties build/wasm/<name> and build/cmake/<name> and sets out and work. The names are fixed in
# the build scripts; links are refused so that nothing outside this checkout can be changed.
prepare_build() { # root name
  local root="${1:?}" name="${2:?}" dir
  case "$name" in fatcat|n3mf) ;; *) echo "unknown module: $name" >&2; return 1 ;; esac
  if [ "$root" != "$(pwd -P)" ] || [ ! -f "$root/native/wasm/$name/build.sh" ]; then
    echo "not the repository root: $root" >&2; return 1
  fi
  for dir in build build/wasm build/cmake "build/wasm/$name" "build/cmake/$name"; do
    if [ -L "$root/$dir" ]; then echo "refusing to use a symbolic link: $root/$dir" >&2; return 1; fi
  done
  out="$root/build/wasm/$name" # only the files to publish
  work="$root/build/cmake/$name"
  rm -rf "${root:?}/build/wasm/${name:?}" "${root:?}/build/cmake/${name:?}"
  mkdir -p "$out" "$work/deps"
}

fetch_source() { # url sha256 file directory
  local archive="$LUMINA_TOOLCHAIN_DIR/dl/$3"
  mkdir -p "$LUMINA_TOOLCHAIN_DIR/dl" "$4"
  if [ ! -f "$archive" ]; then
    local partial="$archive.$$"
    curl -fL --retry 3 -o "$partial" "$1" && mv "$partial" "$archive"
  fi
  echo "$2  $archive" | shasum -a 256 -c - >/dev/null || { echo "checksum mismatch: $archive" >&2; return 1; }
  tar -xzf "$archive" -C "$4" --strip-components=1
}

copy_submodule() { # name revision directory
  local source="third_party/$1"
  [ "$(git -C "$source" rev-parse HEAD)" = "$2" ] || { echo "$source is not at $2" >&2; return 1; }
  mkdir -p "$3"
  git -C "$source" archive "$2" | tar -x -C "$3"
}

apply_patches() { # directory of patches, source directory
  local patch
  for patch in "$1"/*.patch; do
    patch --forward --batch --fuzz=0 -d "$2" -p1 < "$patch"
  done
}
