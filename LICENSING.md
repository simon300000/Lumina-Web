# Licensing

Code written for Lumina-Web (including code ported from Lumina-Layers) is licensed under
**AGPL-3.0-only** (see [LICENSE](LICENSE)). The root license does not replace the licenses of other components.

Under AGPL section 7(b), keep this attribution in source notices and in the software interface:
**Lumina-Layers (Lumina Studio)** — https://github.com/lumina-layer-studio/Lumina-Layers

## Components

| Path | Source revision | License |
|---|---|---|
| `upstream/` | Lumina-Layers `e31d78c8deeef9f653ac6110115b9e731701f9ad` | AGPL-3.0-only, with exceptions listed in `upstream/LICENSING.md`; earlier commits keep their own license records |
| `native/lumina-svg-core/` | 0.3.6 `7f4a6ef80355c603eecba7683e05d30ffb7334e9` | AGPL-3.0-only |
| `native/neroued_vectorizer/` | 0.3.0 `5c3b7529c68d9817d85a0548c09e15108fc5c038` | Apache-2.0 (0.2.0 and earlier commits: GPL-3.0-or-later) |
| `third_party/fatcat-metadata/` | 0.1.13 `e00faee5d5813b5a50d5f905d5f27a11f56d66e8` | AGPL-3.0-only; bundled presets have their own notices |
| `third_party/neroued_3mf/` | 0.4.2 `656f87c55caf742cef2e958a7fc5199cdba2c6f0` | AGPL-3.0-or-later (a commercial license is also offered; not used here) |
| `third_party/lunasvg/`, `Clipper2/`, `spdlog/`, `geos/`, `earcut.hpp/`, `expat/`, `opencv*/`, `emsdk/` | submodule commits | See each component's license files |
| `third_party/manifold/` | v3.5.5 `32271a1a999ce721ffaf5ab10e9746ceeb696547` | Apache-2.0 (parts MIT and Zlib; texts in `native/wasm/manifold/licenses/`) |
| `third_party/Clipper2-manifold/` | Clipper2 `46f639177fe418f9689e8ddb74f08a870c71f5b4`, the commit Manifold v3.5.5 pins | BSL-1.0 |
| `native/wasm/expat/binding.c`, `native/wasm/expat/python_codecs.h`, `web/src/lib/element_tree.ts` | partly from CPython `v3.12.16` | AGPL-3.0-only AND PSF-2.0 (`native/wasm/expat/LICENSE.cpython`) |
| npm `@lumina/workshop-sdk` (used by `upstream/frontend`, not changed) | 1.0.1, tag `v1.0.1`, `584aaff39b09dc3945992e04771a8dcea76cf7e9` | GPL-3.0-or-later; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md#lumina-workshop-sdk) |

Archives (not in Git) are pinned by URL and SHA-256 in the build scripts; npm packages are pinned in the lockfiles.
See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Modifications

Changes to subtree code are recorded in Git after each import commit:

- 2026-12-02: `native/neroued_vectorizer` — removed the nested `3rdparty/spdlog` gitlink (and
  `3rdparty/clipper2`, which 0.3.0 no longer has). Nothing else is changed: the memory and SIMD changes that
  we made to 0.2.0 were in files that 0.3.0 removed or replaced, so they were dropped with the update on
  2026-12-24. The WebAssembly build uses its own small `spdlog/logger.h` and `imgcodecs.hpp`
  (`native/wasm/vectorizer/stubs/`).
- 2026-12-02: `native/lumina-svg-core` — moved the projection and hole-compensation algorithms out of the
  pybind11 bindings (`src/coordinate_projection*`, `src/hole_compensation*`, `CMakeLists.txt`) so that the
  WebAssembly binding can share them. The algorithms are unchanged.
- 2026-12-02: `native/lumina-svg-core` — added `src/reference_real.h`, which lets the WebAssembly build use
  double for three rounding and threshold steps and in `src/recorder/{path_precision,source_area}.cpp`
  (native builds still use long double). Replaced recursion over
  paint groups and nested rings with heap stacks in `src/geometry_kernel.cpp`, `src/coordinate_projection.cpp`
  and `src/canonical_boundary.h`, with the same order of work, because browser call stacks are small.
Submodules are not changed. Build scripts apply patches only to copies in `build/`:

- `vectorizer`: `native/wasm/vectorizer/patches/0001-round-to-even.patch` for OpenCV 4.14.0 (Apache-2.0, like OpenCV).
- `svg-core`: the two patches in `native/lumina-svg-core/patches/`, then
  `lunasvg-iterative-tree.patch` and `clipper2-iterative-tree.patch` in `native/wasm/svg-core/patches/`
  (2026-12-02). The LunaSVG patch (MIT, like LunaSVG) replaces recursion over elements, `use`, clip, mask and
  marker references, text and CSS selectors with heap stacks, and shares the ancestor lists of the `use` check.
  The Clipper2 patch (BSL-1.0, like Clipper2) does the same for the ring-owner checks and for freeing
  `PolyPath64` trees. These two are not used by native builds.
