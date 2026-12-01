#!/usr/bin/env bash
# Builds native/wasm/imagecodec into build/wasm/imagecodec (imagecodec.mjs + imagecodec.wasm).
# Needs the third_party/opencv5 submodule, whose 3rdparty/ holds libtiff 4.7.2 and libwebp 1.6.0
# (the versions in the Pillow 13.0.0 wheel). Its libjpeg-turbo and zlib-ng differ from the wheel,
# so those, xz, FreeType, Little CMS and Pillow itself come from the official archives pinned below.
set -euo pipefail
cd "$(dirname "$0")/../../.."
. tools/env.sh
root="$PWD"
out="$root/build/wasm/imagecodec"
src="$out/src"
prefix="$out/prefix"
dl="$LUMINA_TOOLCHAIN_DIR/dl/imagecodec"
jobs="${LUMINA_BUILD_JOBS:-6}"

test -f third_party/opencv5/3rdparty/libtiff/tif_open.c || {
  echo "Run: git submodule update --init --depth 1 third_party/opencv5" >&2
  exit 1
}
mkdir -p "$dl" "$src" "$prefix"

fetch() { # name url sha256
  local name="$1" url="$2" sha="$3" file="$dl/${2##*/}"
  [ "$name" = zlib-ng ] && file="$dl/zlib-ng-${2##*/}"
  if ! echo "$sha  $file" | shasum -a 256 -c - >/dev/null 2>&1; then
    local tmp; tmp="$(mktemp "$dl/.download.XXXXXX")"
    curl -fsSL --retry 3 -o "$tmp" "$url"
    echo "$sha  $tmp" | shasum -a 256 -c - >/dev/null || { rm -f "$tmp"; echo "checksum mismatch: $url" >&2; exit 1; }
    mv "$tmp" "$file"
  fi
  # Unpack again when the archive or one of its patches changes.
  local patches="$root/native/wasm/imagecodec/patches" stamp p
  stamp="$sha $({ cat "$patches/$name"-*.patch 2>/dev/null || true; } | shasum -a 256)"
  if [ "$(cat "$src/$name/.stamp" 2>/dev/null)" != "$stamp" ]; then
    rm -rf "${src:?}/$name" "${out:?}/$name"; mkdir -p "$src/$name"
    tar xf "$file" -C "$src/$name" --strip-components 1
    for p in "$patches/$name"-*.patch; do
      if [ -f "$p" ]; then patch -d "$src/$name" -p1 --fuzz=0 < "$p"; fi
    done
    echo "$stamp" > "$src/$name/.stamp"
  fi
}

fetch libjpeg-turbo https://github.com/libjpeg-turbo/libjpeg-turbo/releases/download/3.2.0/libjpeg-turbo-3.2.0.tar.gz \
  6f30092cef9fb839779646608f4ee14ae3cbac989c47fa05e841b0841f09878e
fetch zlib-ng https://github.com/zlib-ng/zlib-ng/archive/refs/tags/2.3.3.tar.gz \
  f9c65aa9c852eb8255b636fd9f07ce1c406f061ec19a2e7d508b318ca0c907d1
fetch xz https://github.com/tukaani-project/xz/releases/download/v5.8.4/xz-5.8.4.tar.gz \
  0014c7886930454fe8bd4228665b51af55eeae560ea135c9c4cd33f55b2591d9
fetch freetype https://downloads.sourceforge.net/project/freetype/freetype2/2.14.3/freetype-2.14.3.tar.xz \
  36bc4f1cc413335368ee656c42afca65c5a3987e8768cc28cf11ba775e785a5f
fetch lcms2 https://github.com/mm2/Little-CMS/releases/download/lcms2.19.1/lcms2-2.19.1.tar.gz \
  bfc54f7bab59fbc921012014a8032e4cba4abd46db47d46b76416a8c0b2815c8
fetch pillow https://files.pythonhosted.org/packages/ce/a4/9cc30690a394a8305e8be4c9036aa16d0dfddadd09079860b582f562496d/pillow-13.0.0.tar.gz \
  cdcd1ba258178f7356d74170c9a81ba4eab6a5d55748bc402a5a2a6fe6be3510

# Keep absolute build paths out of the binary so that rebuilds are identical.
flags="-O3 -msimd128 -fwasm-exceptions -sSUPPORT_LONGJMP=wasm -ffile-prefix-map=$root=."

dep() { # name cmake-args...
  local name="$1"; shift
  emcmake cmake -G Ninja -S "$src/$name" -B "$out/$name" -DCMAKE_BUILD_TYPE=Release \
    -DCMAKE_C_FLAGS="$flags ${extra_flags:-}" -DCMAKE_C_FLAGS_RELEASE=-DNDEBUG -DCMAKE_INSTALL_PREFIX="$prefix" \
    -DCMAKE_FIND_ROOT_PATH="$prefix" -DBUILD_SHARED_LIBS=OFF "$@"
  cmake --build "$out/$name" --parallel "$jobs"
  cmake --install "$out/$name" >/dev/null
}

dep zlib-ng -DZLIB_COMPAT=ON -DBUILD_TESTING=OFF -DWITH_GTEST=OFF -DWITH_OPTIM=OFF
# WITH_SIMDE compiles the Neon sources that the arm64 wheel uses, so even the overflows of damaged
# files match; -mfpu=neon also makes the library select them at run time. BUILD is the release date, so that the build does not depend on the current date.
extra_flags=-mfpu=neon dep libjpeg-turbo -DENABLE_SHARED=OFF -DWITH_SIMD=ON -DWITH_SIMDE=ON -DREQUIRE_SIMD=ON -DWITH_TURBOJPEG=OFF \
  -DWITH_TOOLS=OFF -DWITH_TESTS=OFF -DBUILD=20261016
dep xz -DXZ_THREADS=no -DXZ_NLS=OFF -DXZ_DOC=OFF -DXZ_TOOL_XZ=OFF -DXZ_TOOL_XZDEC=OFF -DXZ_TOOL_LZMADEC=OFF \
  -DXZ_TOOL_LZMAINFO=OFF -DXZ_TOOL_SCRIPTS=OFF -DBUILD_TESTING=OFF
dep freetype -DFT_DISABLE_ZLIB=ON -DFT_DISABLE_BZIP2=ON -DFT_DISABLE_PNG=ON -DFT_DISABLE_HARFBUZZ=ON \
  -DFT_DISABLE_BROTLI=ON

emcmake cmake -G Ninja -S native/wasm/imagecodec -B "$out" -DCMAKE_BUILD_TYPE=Release \
  -DCMAKE_C_FLAGS="$flags" -DCMAKE_C_FLAGS_RELEASE=-DNDEBUG
cmake --build "$out" --parallel "$jobs"
