#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Builds build/wasm/manifold/manifold.{js,wasm} from copies of the pinned submodules; the
# submodules stay unmodified.
#
# Choices (compare manifold v3.5.5 pyproject.toml, which builds the PyPI manifold3d wheels):
# - Manifold v3.5.5 (32271a1a), Release: Manifold's own CMakeLists.txt then adds -O3,
#   -ffp-contract=off and -fexcess-precision=standard, the same as for the wheel.
# - Clipper2 46f63917, the commit manifold v3.5.5 fetches (cmake/manifoldDeps.cmake), with
#   the carry patch it applies (cmake/patches/0001-clipper2-no-iostream.patch; it only adds
#   CLIPPER2_NO_IOSTREAM guards, which stay off). CLIPPER2_USINGZ=OFF as manifoldDeps sets.
#   Built with Clipper2's own Release flags (-O3), like the wheel. The repository's
#   third_party/Clipper2 (21ebba05) is older and is not used here.
# - MANIFOLD_PAR=OFF: no TBB and no threads, so results do not depend on scheduling. The
#   wheel uses MANIFOLD_PAR=ON with TBB; Manifold's algorithms are meant to give the same
#   result either way, and the tests compare with the wheel.
# - Only the C ABI in binding.cpp; no Python, C or JS bindings of Manifold itself.
# WebAssembly has no fused multiply-add, so no contraction can happen in any of the code.
set -euo pipefail
cd "$(dirname "$0")/../../.."
root="$(pwd -P)"
# Everything below is deleted or written inside build/, so it must not lead anywhere else.
for dir in build build/wasm build/wasm/manifold build/cmake build/cmake/manifold; do
  if [ -L "$root/$dir" ]; then echo "refusing to use a symbolic link: $root/$dir" >&2; exit 1; fi
done
. tools/env.sh
out="$root/build/wasm/manifold" # only the files to publish
work="$root/build/cmake/manifold"
manifold_revision=32271a1a999ce721ffaf5ab10e9746ceeb696547 # v3.5.5
clipper_revision=46f639177fe418f9689e8ddb74f08a870c71f5b4 # pinned by manifold v3.5.5
[ "$(git -C third_party/manifold rev-parse HEAD)" = "$manifold_revision" ] || { echo "third_party/manifold is not at $manifold_revision" >&2; exit 1; }
[ "$(git -C third_party/Clipper2-manifold rev-parse HEAD)" = "$clipper_revision" ] || { echo "third_party/Clipper2-manifold is not at $clipper_revision" >&2; exit 1; }

rm -rf -- "${out:?}" "${work:?}"; mkdir -p "$out" "$work/manifold" "$work/clipper2"
git -C third_party/manifold archive "$manifold_revision" | tar -x -C "$work/manifold"
git -C third_party/Clipper2-manifold archive "$clipper_revision" | tar -x -C "$work/clipper2"
patch --forward --batch -d "$work/clipper2" -p1 < "$work/manifold/cmake/patches/0001-clipper2-no-iostream.patch"
flags="-ffile-prefix-map=$root=."
emcmake cmake -G Ninja -S native/wasm/manifold -B "$work/build" -DCMAKE_BUILD_TYPE=Release \
  -DMANIFOLD_SOURCE="$work/manifold" -DCLIPPER2_SOURCE="$work/clipper2" "-DCMAKE_CXX_FLAGS=$flags"
cmake --build "$work/build" --parallel "${LUMINA_BUILD_JOBS:-6}"
cp "$work"/build/manifold.{js,wasm} "$out/"
(cd "$out" && shasum -a 256 manifold.js manifold.wasm)
