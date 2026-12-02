# Licensing

Code written for Lumina-Web (including code ported from Lumina-Layers) is licensed under
**AGPL-3.0-only** (see [LICENSE](LICENSE)). The root license does not replace the licenses of other components.

Under AGPL section 7(b), keep this attribution in source notices and in the software interface:
**Lumina-Layers (Lumina Studio)** — https://github.com/lumina-layer-studio/Lumina-Layers

## Components

| Path | Source revision | License |
|---|---|---|
| `upstream/` | Lumina-Layers `ec3df7165375732f968dbab79165ea6fe76992be` | AGPL-3.0-only, with exceptions listed in `upstream/LICENSING.md`; earlier commits keep their own license records |
| `native/lumina-svg-core/` | 0.3.5 `660a4658232e85ab50d5ee85ebefcf03ea881bda` | AGPL-3.0-only |
| `native/neroued_vectorizer/` | 0.2.0 `6ff007337d61fa757fce60a584125307687b78ba` | GPL-3.0-or-later |
| `third_party/fatcat-metadata/` | 0.1.11 `08cf5302a73326df0748c15ae265127a4d295798` | AGPL-3.0-only; bundled presets have their own notices |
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

- 2026-12-02: `native/neroued_vectorizer` — removed the nested `3rdparty/clipper2` and `3rdparty/spdlog`
  gitlinks; the top-level submodules are used instead.
- 2026-12-02: `native/lumina-svg-core` — moved the projection and hole-compensation algorithms out of the
  pybind11 bindings (`src/coordinate_projection*`, `src/hole_compensation*`, `CMakeLists.txt`) so that the
  WebAssembly binding can share them. The algorithms are unchanged.
- 2026-12-02: `native/lumina-svg-core` — added `src/reference_real.h`, which lets the WebAssembly build use
  double for three rounding and threshold steps and in `src/recorder/{path_precision,source_area}.cpp`
  (native builds still use long double). Replaced recursion over
  paint groups and nested rings with heap stacks in `src/geometry_kernel.cpp`, `src/coordinate_projection.cpp`
  and `src/canonical_boundary.h`, with the same order of work, because browser call stacks are small.
- 2026-12-02: `native/neroued_vectorizer/src` — lower memory use of the V1 pipeline, with unchanged output
  (checked by `web/test/vectorizer/vectorizer.test.ts`):
  - `pipeline.cpp`, `pipeline.h`: take the images by value and free them early; make label masks one at a time;
    recreate Lab images instead of keeping them.
  - `detail/cv_utils.h`, `preprocess/preprocess.cpp`: convert to Lab in blocks of rows; share the unsmoothed image.
  - `segment/color_segment.cpp`, `segment/slic.cpp`: free or reuse intermediate images; do not store the pixels
    of components that are too large to be merged.
  - `trace/coverage.cpp`: use the bounding boxes that OpenCV already calculates; keep fewer masks.
- 2026-12-02: `native/neroued_vectorizer/src/segment/slic.cpp` — in WebAssembly builds, assign four pixels at a
  time with the same fused steps, and stop the build if OpenCV would use its slow replacements for SIMD. This
  should not change the output (checked by the same tests).

Submodules are not changed. Build scripts apply patches only to copies in `build/`:

- `svg-core`: the two patches in `native/lumina-svg-core/patches/`, then
  `lunasvg-iterative-tree.patch` and `clipper2-iterative-tree.patch` in `native/wasm/svg-core/patches/`
  (2026-12-02). The LunaSVG patch (MIT, like LunaSVG) replaces recursion over elements, `use`, clip, mask and
  marker references, text and CSS selectors with heap stacks, and shares the ancestor lists of the `use` check.
  The Clipper2 patch (BSL-1.0, like Clipper2) does the same for the ring-owner checks and for freeing
  `PolyPath64` trees. These two are not used by native builds.
