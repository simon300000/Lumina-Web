# SPDX-License-Identifier: AGPL-3.0-only
# Source this file after tools/env.sh. Downloads a pinned archive once into .toolchain/dl
# and extracts it (without its top directory).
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
