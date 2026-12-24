# Third-party notices

Each component keeps its own license files. Notices for the original application are in
[upstream/THIRD_PARTY_NOTICES.md](upstream/THIRD_PARTY_NOTICES.md). Components added for the web port are listed here.

| Component | Version | Used for | License |
|---|---|---|---|
| [fflate](https://github.com/101arrowz/fflate) (npm) | 0.8.2 | deflate/inflate for ZIP, NPZ and PNG data | MIT |
| [fatcat-metadata](https://github.com/MOVIBALE/fatcat-metadata) | 0.1.13 (`third_party/fatcat-metadata`, changed by [this patch](native/wasm/fatcat/patches/0001-32-bit-extruder-index.patch)); `wasm/fatcat_neroued.ts` is ported from its Python adapter | `fatcat.wasm` and `fatcat-data.bin` | AGPL-3.0-only (`LICENSE`, `NOTICE.md`, `COPYRIGHT.md`). The data pack contains slicer presets; their sources and licenses are in `third_party/fatcat-metadata/licenses/third-party/` (see `manifest.json` there) |
| [neroued_3mf](https://github.com/neroued/neroued_3mf) | 0.4.2 (`third_party/neroued_3mf`, changed by [this patch](native/wasm/n3mf/patches/0001-64-bit-sizes-and-4gib-limit.patch)) | `n3mf.wasm` | AGPL-3.0-or-later (`LICENSE`) |
| [JSON for Modern C++](https://github.com/nlohmann/json) | 3.12.0 (archive SHA-256 in [build.sh](native/wasm/fatcat/build.sh)) | `fatcat.wasm` | MIT ([text](native/wasm/fatcat/licenses/nlohmann-json.txt)) |
| [TinyXML-2](https://github.com/leethomason/tinyxml2) | 10.0.0 (archive SHA-256 in build.sh) | `fatcat.wasm` | Zlib ([text](native/wasm/fatcat/licenses/tinyxml2.txt)) |
| [zlib](https://zlib.net/) | 1.3.1 (release archive, SHA-256 in [build.sh](native/wasm/n3mf/build.sh)) | `n3mf.wasm` | Zlib ([text](native/wasm/n3mf/licenses/zlib.txt)) |
| [bzip2](https://sourceware.org/bzip2/) (libbzip2) | 1.0.8 | Decoder, changed and rewritten in TypeScript in `web/src/lib/bz2.ts`, for bzip2 data in ZIP files. The random table is also in `tools/oracle/zip_streams.py`. | bzip2 ([text](web/licenses/bzip2.txt)). Copyright (c) 1996-2019 Julian R Seward |
| [XZ Utils](https://github.com/tukaani-project/xz) (liblzma) | 5.8.4, archive SHA-256 `0014c788…f55b2591d9` | LZMA decoder, rewritten in TypeScript in `web/src/lib/lzma.ts`, for LZMA data in ZIP files. This software includes code from XZ Utils. | 0BSD ([text](web/licenses/xz-0BSD.txt)). Copyright (C) The XZ Utils authors and contributors |
| [zlib](https://zlib.net/) | 1.3.2 license text | Checks and error texts of `inflate()`, followed in `web/src/lib/inflate.ts` | Zlib (`third_party/opencv5/3rdparty/zlib/LICENSE`). (C) 1995-2026 Jean-loup Gailly and Mark Adler |
| [CPython](https://github.com/python/cpython/tree/v3.12.16) | 3.12.16 | Ported to TypeScript: `urllib.parse` and parts of `ipaddress` in `web/src/lib/python_url.ts`, and `math.fsum` in `py_fsum.ts`. The behavior and error texts of `json`, `zipfile`, `bz2`, `lzma`, `random` and built-in types are followed in `python_json.ts`, `zip.ts`, `bz2.ts`, `lzma.ts`, `python_random.ts` and `py_builtins.ts` | PSF-2.0 ([text](web/src/lib/licenses/cpython.txt)). Copyright (c) 2001 Python Software Foundation. All Rights Reserved |
| [Unicode Character Database](https://www.unicode.org/Public/15.0.0/) | 15.0.0, read through CPython 3.12.16 by `tools/oracle/gen_lib_text.py` | Lower case, case folding and decimal digits in `web/src/lib/unicode15.json` | Unicode-3.0 ([text](web/licenses/unicode-3.0.txt)). Copyright © 1991-2026 Unicode, Inc. |
| [Lumina Workshop SDK](https://github.com/lumina-layer-studio/Lumina-Workshop-SDK) (npm `@lumina/workshop-sdk`) | 1.0.1, see [below](#lumina-workshop-sdk) | Workshop host in the original interface, unchanged | GPL-3.0-or-later ([text](upstream/third_party/interface-assets/GPL-3.0.txt)). Copyright (C) Lumina Layer Studio contributors |
| [OpenCV](https://github.com/opencv/opencv) `core`, `imgproc` | 4.14.0 (`third_party/opencv4`; the build copy is changed by [this patch](native/wasm/vectorizer/patches/0001-round-to-even.patch)) | image to SVG (`vectorizer.wasm`) | Apache-2.0 (`LICENSE`, `COPYRIGHT`) |
| [Manifold](https://github.com/elalish/manifold) | 3.5.5 (`third_party/manifold`, `32271a1a`, not changed) | Mesh booleans and 2D sections for model surface patterns, cloisonné parts and keychain loops in `manifold.wasm`, built by [build.sh](native/wasm/manifold/build.sh) | Apache-2.0 ([text](native/wasm/manifold/licenses/manifold-LICENSE.txt)); `src/svd.h` MIT ([text](native/wasm/manifold/licenses/manifold-svd-MIT.txt), Copyright (c) 2019 wi-re), `src/disjoint_sets.h` Zlib ([text](native/wasm/manifold/licenses/manifold-disjoint_sets-Zlib.txt), Copyright (c) 2015 Wenzel Jakob) |
| [Clipper2](https://github.com/AngusJohnson/Clipper2) | 2.0.1 + 12 commits, `46f63917` (`third_party/Clipper2-manifold`), the commit Manifold 3.5.5 pins; the build copy gets Manifold's `cmake/patches/0001-clipper2-no-iostream.patch`, which only adds unused `CLIPPER2_NO_IOSTREAM` guards | CrossSection in `manifold.wasm` | BSL-1.0 ([text](native/wasm/manifold/licenses/Clipper2-LICENSE.txt)) |
| [neroued_vectorizer](https://github.com/neroued/neroued_vectorizer) | 0.3.0 (`native/neroued_vectorizer`, see [LICENSING.md](LICENSING.md)) | image to SVG (`vectorizer.wasm`) | Apache-2.0 (`native/neroued_vectorizer/LICENSE`) |
| [zlib](https://zlib.net/) | 1.3.1 (release archive, SHA-256 in [build.sh](native/wasm/vectorizer/build.sh)) | PNG color profiles in image to SVG | Zlib ([text](native/wasm/vectorizer/licenses/zlib.txt)) |
| [Little CMS](https://github.com/mm2/Little-CMS) | 2.19, archive SHA-256 `49e7e134…f552216` | JPEG and PNG color profiles in image to SVG | MIT (`LICENSE`). Copyright (c) 2023 Marti Maria Saguer |
| [libjpeg-turbo](https://github.com/libjpeg-turbo/libjpeg-turbo) (`libjpeg`) | 3.1.4.1, archive SHA-256 `ecae8008…571a022` | CMYK JPEG files in image to SVG | IJG and BSD-3-Clause (`LICENSE.md`, `README.ijg`). This software is based in part on the work of the Independent JPEG Group. |
| [Pillow](https://github.com/python-pillow/Pillow) | 13.0.0 (PyPI source archive, SHA-256 in [build.sh](native/wasm/imagecodec/build.sh)) | Codec C sources compiled into `imagecodec.wasm`; image operations and file formats ported to TypeScript in `web/src/lib/pillow_*.ts` | MIT-CMU ([text](native/wasm/imagecodec/licenses/pillow.txt)) |
| [libjpeg-turbo](https://github.com/libjpeg-turbo/libjpeg-turbo) | 3.2.0 (release archive, SHA-256 in build.sh; changed by [this patch](native/wasm/imagecodec/patches/libjpeg-turbo-64-bit-huffman-buffer.patch)) | JPEG decoding in `imagecodec.wasm`. This software is based in part on the work of the Independent JPEG Group. | IJG, BSD-3-Clause and zlib ([text](native/wasm/imagecodec/licenses/libjpeg-turbo.md), [IJG](native/wasm/imagecodec/licenses/libjpeg-turbo-README.ijg)) |
| [zlib-ng](https://github.com/zlib-ng/zlib-ng) | 2.3.3 (release archive, SHA-256 in build.sh) | PNG and TIFF compression in `imagecodec.wasm` | Zlib ([text](native/wasm/imagecodec/licenses/zlib-ng.md)) |
| [XZ Utils](https://github.com/tukaani-project/xz) (liblzma) | 5.8.4 (release archive, SHA-256 in build.sh) | TIFF LZMA decoding in `imagecodec.wasm` | 0BSD ([text](native/wasm/imagecodec/licenses/xz-0BSD.txt)) |
| [libtiff](https://libtiff.gitlab.io/libtiff/) | 4.7.2, from `third_party/opencv5/3rdparty/libtiff` | TIFF decoding in `imagecodec.wasm` | libtiff (`third_party/opencv5/3rdparty/libtiff/LICENSE.md`) |
| [libwebp](https://chromium.googlesource.com/webm/libwebp) | 1.6.0, from `third_party/opencv5/3rdparty/libwebp` | WebP decoding in `imagecodec.wasm` | BSD-3-Clause (`third_party/opencv5/3rdparty/libwebp/COPYING`) |
| [LibRaw](https://github.com/LibRaw/LibRaw) | 0.22.2, revision `b93f6e45` (archive SHA-256 in [build.sh](native/wasm/libraw/build.sh); changed by [this patch](native/wasm/libraw/patches/0001-macos-math.patch), 2026-12-02) | RAW decoding in `libraw.wasm` | LGPL-2.1, chosen instead of CDDL-1.0 ([text](native/wasm/libraw/licenses/LibRaw-LGPL-2.1.txt), [copyright](native/wasm/libraw/licenses/LibRaw-COPYRIGHT.txt)). Change the source or patch and run `native/wasm/libraw/build.sh` to build and relink it. |
| [rawpy](https://github.com/letmaik/rawpy) | 0.28.0 | Decoding steps and black level calculation, rewritten in `native/wasm/libraw/binding.cpp` and `web/src/wasm/libraw.ts` | MIT ([text](native/wasm/libraw/licenses/rawpy-MIT.txt)) |
| [libjpeg-turbo](https://github.com/libjpeg-turbo/libjpeg-turbo) | 3.1.3 (release archive, SHA-256 in build.sh) | Lossy DNG files in `libraw.wasm`. This software is based in part on the work of the Independent JPEG Group. | IJG, BSD-3-Clause ([text](native/wasm/libraw/licenses/libjpeg-turbo.md), [IJG](native/wasm/libraw/licenses/libjpeg-turbo-README.ijg)) |
| [zlib](https://zlib.net/) | 1.3.1 (release archive, SHA-256 in build.sh) | Deflate-compressed DNG files in `libraw.wasm` | Zlib ([text](native/wasm/libraw/licenses/zlib.txt)) |
| [resvg](https://github.com/linebender/resvg) and the 57 other crates in `resvg.wasm` | 0.48.1; every version and SHA-256 is in [Cargo.lock](native/wasm/resvg/Cargo.lock), which matches resvg-py 0.5.0. Not changed. | High-fidelity SVG | resvg: Apache-2.0 or MIT. License and full texts of every crate: [crates.txt](native/wasm/resvg/licenses/crates.txt), written by [gen_licenses.py](native/wasm/resvg/gen_licenses.py) |
| [resvg-py](https://github.com/baseplate-admin/resvg-py) | 0.5.0 (PyPI source archive, SHA-256 `6d3bf8e8…abcdfd46`) | Parameters, steps and messages, rewritten in `native/wasm/resvg/src/lib.rs` and `web/src/wasm/resvg.ts` | MIT ([text](native/wasm/resvg/licenses/resvg-py-MIT.txt)) |
| [Rust standard library](https://github.com/rust-lang/rust) | 1.100.1 | Part of `resvg.wasm` | MIT or Apache-2.0, with parts under other licenses ([text](native/wasm/resvg/licenses/rust-std-COPYRIGHT.html)) |
| [SciPy](https://github.com/scipy/scipy) | 1.18.1 (PyPI source archive) | `KDTree`, `ndimage` labels and distance transform, `cdist`, `qmc.Sobol` and part of `least_squares` ported to TypeScript in `web/src/lib/{kdtree,label,cdist,sobol,least_squares}.ts`; `gaussian_filter1d` in `web/src/core/cloisonne_structure.ts` follows its order of additions | BSD-3-Clause ([text](web/src/lib/licenses/scipy.txt)) |
| [LAPACK and reference BLAS](https://www.netlib.org/lapack/) | 3.2 and 3.2.2, the copy in the NumPy 2.5.5 source archive (`numpy/linalg/lapack_lite`) | the part of `dgesdd` for 2 columns and `dgetrf` (as `dgetf2`) for 3x3 matrices, ported to TypeScript in `web/src/lib/svd2.ts` and `det3.ts` | BSD-3-Clause ([text](web/src/lib/licenses/lapack.txt)) |
| [Sobol' direction numbers](https://web.maths.unsw.edu.au/~fkuo/sobol/) | `new-joe-kuo-6`, dimensions 1 to 30, from the SciPy 1.18.1 source archive | `web/src/lib/sobol.ts` | BSD-3-Clause ([text](web/src/lib/licenses/joe-kuo.txt)). Copyright (c) 2008 Frances Y. Kuo and Stephen Joe |
| [LLVM libc++](https://github.com/llvm/llvm-project) | 17.0.6 behavior, ported from the copy in Emscripten 7.0.1 | `nth_element` and the helpers it uses, ported to TypeScript in `web/src/lib/kdtree.ts` | Apache-2.0 WITH LLVM-exception ([text](web/src/lib/licenses/llvm-libcxx.txt)) |
| [libheif](https://github.com/strukturag/libheif) | 1.23.7 (release archive, SHA-256 in [build.sh](native/wasm/heif/build.sh); changed by [this patch](native/wasm/heif/patches/0001-keep-hevc-filters.patch), 2026-12-02, which keeps the deblocking and SAO filters) | HEIC/HEIF decoding in `heif.wasm`. No encoder and no AV1 decoder | LGPL-3.0 for the library ([text](native/wasm/heif/licenses/libheif-COPYING.txt)). Change the source or patch and run `native/wasm/heif/build.sh` to build and relink it. |
| [libde265](https://github.com/strukturag/libde265) | 1.1.3 (release archive, SHA-256 in build.sh; not changed) | HEVC decoding in `heif.wasm` | LGPL-3.0 for the library ([text](native/wasm/heif/licenses/libde265-COPYING.txt)); rebuilt and relinked in the same way |
| [pillow-heif](https://github.com/bigcat88/pillow_heif) | 1.9.0 (PyPI source archive, SHA-256 `8a13d151…da803ea4c`) | File reading steps and metadata, rewritten in `native/wasm/heif/binding.cpp` and `web/src/wasm/heif.ts`. Its wheel also has the GPL-2.0 x265 encoder, which is not used here. | BSD-3-Clause ([text](native/wasm/heif/licenses/pillow-heif-BSD-3-Clause.txt)) |
| [colormath](https://github.com/gtaylor/python-colormath) | 3.0.0 (reference wheel hash in [pylock.toml](tools/oracle/pylock.toml)) | sRGB/Lab conversion and CIEDE2000 ported to TypeScript in `web/src/lib/color_diff.ts` | BSD-3-Clause ([text](web/src/lib/licenses/colormath.txt), copied from `colormath-3.0.0.dist-info/licenses/LICENSE.txt` of that wheel) |
| [GDAL](https://github.com/OSGeo/gdal) | 3.12.2 (source files read from the release tag; they are listed in the header of `web/src/lib/rasterio_features.ts`) | `GDALRasterizeGeometries` with ALL_TOUCHED (`llrasterize`), the affine part of `GDALGenImgProjTransform` and `OGRLineString::isClockwise`, ported to TypeScript in `web/src/lib/rasterio_features.ts` | MIT ([text](web/src/lib/licenses/gdal.txt), the project's own LICENSE.TXT, byte for byte the same as `rasterio/gdal_data/LICENSE.TXT` of the rasterio 1.5.2 wheel, SHA-256 `1dae3468e81d00da56e2936f74d33b8b3ad09d726437f19ce209a5dabea41f77`). Copyright (c) 2000-2020 Frank Warmerdam and others, 2009-2020 Even Rouault |
| [rasterio](https://github.com/rasterio/rasterio) | 1.5.2 (the behaviour of `rasterio.features.rasterize`; upstream no longer uses it, so the reference wheel hash is only in `tools/oracle/pylock.toml` of commit `768a468b`) | the function as `vector_glb_preview.py` called it, ported to TypeScript in `web/src/lib/rasterio_features.ts` | BSD-3-Clause ([text](web/src/lib/licenses/rasterio.txt), copied from `rasterio-1.5.2.dist-info/licenses/LICENSE.txt` of that wheel, SHA-256 `7666d012678c262c12e4e1ac77c0d1a2080bf020dd19c6745a2e4e874d8208d4`). Copyright (c) 2013-2021 Mapbox |
| [lumina-kernels](https://github.com/MOVIBALE/lumina-kernels) | 0.1.1 (wheel hash in [pylock.toml](tools/oracle/pylock.toml); source read from the release tag). The wheel is not part of the site, only a reference | `trace_mask` ported to TypeScript in `web/src/lib/trace_mask.ts`. Behaviour followed in TypeScript: `rasterize_touched` in `web/src/lib/rasterio_features.ts` and `project_plate` in `web/src/utils/bambu_3mf_cover.ts` | AGPL-3.0-only (its `LICENSE` is the same text as [LICENSE](LICENSE)) |
| [LLVM libc++](https://github.com/llvm/llvm-project) | 23.1.3, the copy in Emscripten 7.0.1 | Insertion and rehashing of `__hash_table`, adapted in [this patch](native/wasm/geos/patches/0001-64-bit-node-order.patch) to `geos.wasm` | Apache-2.0 WITH LLVM-exception ([text](web/src/lib/licenses/llvm-libcxx.txt)) |
| [FreeType](https://freetype.org) | 2.14.3 (release archive, SHA-256 in build.sh; module list reduced by [this patch](native/wasm/imagecodec/patches/freetype-modules.patch)) | Text drawing in `imagecodec.wasm`. Portions of this software are copyright © 2026 The FreeType Project (www.freetype.org). All rights reserved. | FTL ([text](native/wasm/imagecodec/licenses/freetype-FTL.txt)) |
| [Little CMS](https://github.com/mm2/Little-CMS) | 2.19.1 (release archive, SHA-256 in build.sh) | LAB to sRGB conversion in `imagecodec.wasm` | MIT ([text](native/wasm/imagecodec/licenses/lcms2.txt)) |
| [Aileron Regular](https://dotcolon.net/fonts/aileron/) | 1.102, the subset embedded in Pillow 13.0.0 ([file](native/wasm/imagecodec/fonts/Aileron-Regular-Pillow.ttf), SHA-256 `69853909b940023570964e29cffe30da95aea8de3627736b5cd15ab30143169f`) | Default text font, as in `ImageFont.load_default()` | CC0 1.0 ("No Rights Reserved" in the font and on its page) |
| [OpenCV](https://github.com/opencv/opencv) (submodule `third_party/opencv5`, e4f78fb) | 5.1.0 | image processing in `opencv.wasm`; `native/wasm/opencv/patches/` is applied to a build copy | Apache-2.0, `third_party/opencv5/LICENSE` and `COPYRIGHT` |
| Berkeley SoftFloat (in OpenCV core) | bundled with OpenCV 5.1.0 | `opencv.wasm` | BSD-3-Clause, `third_party/opencv5/modules/core/3rdparty/SoftFloat/COPYING.txt` |
| [libjpeg-turbo](https://github.com/libjpeg-turbo/libjpeg-turbo) (in OpenCV) | 3.1.2 | JPEG in `opencv.wasm`. This software is based in part on the work of the Independent JPEG Group | IJG and BSD-3-Clause, `third_party/opencv5/3rdparty/libjpeg-turbo/LICENSE.md` and `README.ijg` |
| [libpng](http://www.libpng.org/) (in OpenCV) | 1.6.57 | PNG in `opencv.wasm` | libpng-2.0, `third_party/opencv5/3rdparty/libpng/LICENSE` |
| [zlib](https://zlib.net/) (in OpenCV) | 1.3.2 | PNG, TIFF and the built-in font in `opencv.wasm` | Zlib, `third_party/opencv5/3rdparty/zlib/LICENSE` |
| [LibTIFF](https://libtiff.gitlab.io/libtiff/) (in OpenCV) | 4.7.2 | TIFF in `opencv.wasm` | libtiff, `third_party/opencv5/3rdparty/libtiff/LICENSE.md` |
| [libwebp](https://chromium.googlesource.com/webm/libwebp) (in OpenCV) | 1.6.0 | WebP in `opencv.wasm` | BSD-3-Clause, `third_party/opencv5/3rdparty/libwebp/COPYING` |
| [OpenJPEG](https://www.openjpeg.org/) (in OpenCV) | 2.5.4 | JPEG 2000 in `opencv.wasm` | BSD-2-Clause, `third_party/opencv5/3rdparty/openjpeg/LICENSE` |
| [HarfBuzz](https://harfbuzz.github.io/) (in OpenCV) | 14.2.1 | `putText` in `opencv.wasm` | Old MIT, `third_party/opencv5/3rdparty/harfbuzz/COPYING` |
| Rubik font (in OpenCV) | bundled with OpenCV 5.1.0 | `putText` in `opencv.wasm` | OFL-1.1, `third_party/opencv5/modules/imgproc/fonts/Rubik_OFL.txt` |
| [KleidiCV](https://gitlab.arm.com/kleidi/kleidicv) (Arm), adapted in `native/wasm/opencv/hal/kleidicv.hpp` | 26.09 | one-channel linear resize in `opencv.wasm` | Apache-2.0, `native/wasm/opencv/hal/LICENSE.KleidiCV.txt` |
| Carotene (NVIDIA, in OpenCV), adapted in `native/wasm/opencv/hal/carotene.hpp` | 0.0.1 | one-channel linear resize and HSV conversion in `opencv.wasm` | BSD-3-Clause, in that file and `third_party/opencv5/hal/carotene/` |
| [NumPy](https://github.com/numpy/numpy) | 2.5.5 (PyPI source archive) | `argsort` and `argpartition` algorithms, random number generators, `median`, `percentile`, `sum`, `mean`, `std`, `average`, `cross`, `norm`, `det` (3x3), `add.reduceat` and row `einsum` ported to TypeScript in `web/src/lib/np_sort.ts`, `np_random.ts`, `np_stats.ts`, `np_reduce.ts` and `det3.ts`; `linspace`, `interp`, `isclose` and `allclose` in `web/src/lib/np_math.ts` | BSD-3-Clause and MIT ([text](#numpy-licenses)) |
| LunaSVG (Neroued fork) with PlutoVG, Clipper2, and code derived from FreeType, stb and ChromaPrint3D | see [native/lumina-svg-core/THIRD_PARTY_NOTICES.md](native/lumina-svg-core/THIRD_PARTY_NOTICES.md) | `svg-core.wasm` (without `build_layer_meshes` and its copy of earcut.hpp); LunaSVG and Clipper2 are built with the patches in `native/lumina-svg-core/patches/` and `native/wasm/svg-core/patches/` | MIT, BSL-1.0, FTL, MIT/public domain and Apache-2.0; texts in `native/lumina-svg-core/THIRD_PARTY_LICENSES/` |
| [msgpack-python](https://github.com/msgpack/msgpack-python) | 1.2.4 (PyPI source archive; reference wheel hash in [pylock.toml](tools/oracle/pylock.toml)) | `unpackb` and `packb` ported to TypeScript in `web/src/lib/msgpack.ts` | Apache-2.0 ([notice](web/src/lib/licenses/msgpack-python.txt), the package's own COPYING; [full text](web/src/lib/licenses/apache-2.0.txt)). Copyright (C) 2008-2011 INADA Naoki |

For Little CMS and libjpeg-turbo 3.1.4.1, the full hashes and URLs are in `native/wasm/vectorizer/build.sh`, and the license texts are in `native/wasm/vectorizer/licenses/`.

## Lumina Workshop SDK

`@lumina/workshop-sdk` 1.0.1 is a dependency of `upstream/frontend`. It is not changed.

- Package: https://github.com/lumina-layer-studio/Lumina-Workshop-SDK/releases/download/v1.0.1/lumina-workshop-sdk-1.0.1.tgz,
  `sha512-liqxZUwMMrKcUjlvhz7P2jkQprP25J+tAmUWmutyNA3hh111gI6GeCEsMIInm6PExhidWzn2413S80qy0hvjCw==`
- Source: tag `v1.0.1`, commit `584aaff39b09dc3945992e04771a8dcea76cf7e9` of
  https://github.com/lumina-layer-studio/Lumina-Workshop-SDK
- License: GPL-3.0-or-later. Copyright (C) Lumina Layer Studio contributors. The package only has a short notice
  with a link, so the full text is in [GPL-3.0.txt](upstream/third_party/interface-assets/GPL-3.0.txt).
- Use in the site (built at `ff3f1fa4`): its list of permissions is in the main JavaScript file. Its
  `WorkshopClientError` class and license text were not found. The text `lumina.workshop.connect` was found, but
  the host code also has it. It was not checked whether other parts of the SDK are in the site. The notice
  applies in any case.
- Workshop modules are separate packages and can contain another version of the SDK. They are not part of this
  repository or the site.

### Vector geometry

- **GEOS 3.14.1** (`third_party/geos`, commit `c389f532d25fe6228861d9b19339f9cb57ca4bdb`,
  https://libgeos.org) — LGPL-2.1, see `third_party/geos/COPYING`. Built as the separate WebAssembly module
  `geos.wasm` by `native/wasm/geos/build.sh`. Our changes are in `native/wasm/geos/patches/` and are applied
  only to the build copy. To use a modified GEOS, change the sources or patches, run the script again, and
  replace `geos.js` and `geos.wasm`. GEOS also contains Ryu and nlohmann/json; their notices are copied to `web/licenses/third_party/geos/`.
- **Shapely 2.2.0** (https://github.com/shapely/shapely) — BSD-3-Clause, Copyright (c) 2007 Sean C. Gillies,
  2019 Casper van der Wel, 2007-2022 Shapely Contributors. Parts of `native/wasm/geos/binding.cpp` and
  `web/src/wasm/geos.ts` follow its code. License text: `native/wasm/geos/LICENSE.shapely`.
- **earcut.hpp 3.2.3** (`third_party/earcut.hpp`, commit `c68c8835ccff2b7532d31d8fa8dfcf398f629498`,
  https://github.com/mapbox/earcut.hpp) — ISC, see `third_party/earcut.hpp/LICENSE` (copy in
  `web/licenses/third_party/earcut.hpp/LICENSE`).
- **trimesh 5.2.2** (https://github.com/mikedh/trimesh) — MIT. Parts of `web/src/lib/trimesh_ops.ts` follow its
  code. License text: `web/src/lib/LICENSE.trimesh`.
- **svgelements 1.9.6** (https://github.com/meerk40t/svgelements) — MIT, Copyright (c) 2019 meerk40t. The files in
  `web/src/lib/svgelements/`, except `scipy.ts`, are a TypeScript port of the parts that Lumina uses. License text:
  `web/src/lib/svgelements/LICENSE.svgelements`.
- **SciPy 1.18.1** (https://github.com/scipy/scipy) and **xsf** (commit `f7b85f505a94fd398024478d2e747b01dd2d7a6d`,
  https://github.com/scipy/xsf) — BSD-3-Clause. `web/src/lib/svgelements/scipy.ts` is a TypeScript port of
  `quad` (the C translation of QUADPACK) and `ellipeinc` (from the Cephes Math Library). License texts:
  `web/src/lib/svgelements/LICENSE.scipy`.

### XML

- **libexpat 2.9.0** (`third_party/expat`, tag `R_2_9_0`, commit `a76b1174c1ea52abb639a4c69d52b630a8a106a2`,
  https://github.com/libexpat/libexpat) — MIT, see `third_party/expat/COPYING` (copied unchanged to
  `native/wasm/expat/licenses/expat-COPYING.txt`). Built without changes into `expat.wasm` by
  `native/wasm/expat/build.sh`.
- **CPython 3.12.16** (https://github.com/python/cpython, tag `v3.12.16`) — PSF-2.0, Copyright (c) 2001 Python
  Software Foundation; All Rights Reserved. `_elementtree.c`: Copyright (c) 1999-2009 by Secret Labs AB and
  Fredrik Lundh. `ElementTree.py` and `ElementPath.py`: Copyright (c) 1999-2009 by Fredrik Lundh. License text:
  `native/wasm/expat/LICENSE.cpython`, with the notices of the two Python files. `native/wasm/expat/binding.c` and
  `web/src/lib/element_tree.ts` are ported from `Modules/_elementtree.c`, `Modules/pyexpat.c`,
  `Lib/xml/etree/ElementTree.py` and `Lib/xml/etree/ElementPath.py`. Changes: the handlers write operations for
  JavaScript instead of creating Python objects, and the tree code is rewritten in TypeScript without recursion,
  only for the functions that upstream uses. `native/wasm/expat/python_codecs.h` is a table generated from
  Python's codecs.

## Other license texts

Texts from submodules, Emscripten and downloads are copied into `web/licenses/` by `tools/licenses/extract.mjs`;
their sources and SHA-256 are in [web/licenses/SOURCES.json](web/licenses/SOURCES.json).

- **@react-three/fiber 9.6.1** (npm, MIT): the package has no license file. The text is taken from tag `v9.6.1`
  (`2a528745e9aa7c9e6cca41e404b59d45cf0d0cc7`) of https://github.com/pmndrs/react-three-fiber, whose
  `packages/fiber/package.json` has version 9.6.1: [LICENSE](web/licenses/npm/@react-three__fiber@9.6.1/LICENSE).
- **Emscripten 7.0.1 runtime**: the JavaScript glue and the libraries linked into every WASM module (musl,
  dlmalloc, compiler-rt, and libc++ and libc++abi for C++). Texts in `web/licenses/toolchain/emscripten-7.0.1/`.
  Which libraries each module links is taken from the default build settings and still has to be confirmed by
  its owner.
- **ChromaPrint3D data**: the license is published unchanged from
  `upstream/assets/native_sources/ChromaPrint3D/LICENSE`; the data is described in
  [upstream/THIRD_PARTY_NOTICES.md](upstream/THIRD_PARTY_NOTICES.md).

The About window shows the address of the corresponding source (`web/src/overrides/credits/AboutDialog.tsx`) and a short
description of the changes. The published site must be built from a commit that is available at that address.

## NumPy licenses

NumPy:

```text
Copyright (c) 2005-2025, NumPy Developers.
All rights reserved.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are
met:

    * Redistributions of source code must retain the above copyright
       notice, this list of conditions and the following disclaimer.

    * Redistributions in binary form must reproduce the above
       copyright notice, this list of conditions and the following
       disclaimer in the documentation and/or other materials provided
       with the distribution.

    * Neither the name of the NumPy Developers nor the names of any
       contributors may be used to endorse or promote products derived
       from this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS
"AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT
LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR
A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT
OWNER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT
LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE,
DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY
THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
(INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

`numpy.random` (3-Clause BSD option):

```text
Copyright (c) 2019 Kevin Sheppard. All rights reserved.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are met:

1. Redistributions of source code must retain the above copyright notice,
   this list of conditions and the following disclaimer.

2. Redistributions in binary form must reproduce the above copyright notice,
   this list of conditions and the following disclaimer in the documentation
   and/or other materials provided with the distribution.

3. Neither the name of the copyright holder nor the names of its contributors
   may be used to endorse or promote products derived from this software
   without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE
ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE
LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR
CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF
SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS
INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN
CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE)
ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF
THE POSSIBILITY OF SUCH DAMAGE.
```

MT19937 (`numpy/random/src/mt19937`):

```text
Copyright (c) 2003-2005, Jean-Sebastien Roy (js@jeannot.org)

The rk_random and rk_seed functions algorithms and the original design of
the Mersenne Twister RNG:

  Copyright (C) 1997 - 2002, Makoto Matsumoto and Takuji Nishimura,
  All rights reserved.

  Redistribution and use in source and binary forms, with or without
  modification, are permitted provided that the following conditions
  are met:

  1. Redistributions of source code must retain the above copyright
  notice, this list of conditions and the following disclaimer.

  2. Redistributions in binary form must reproduce the above copyright
  notice, this list of conditions and the following disclaimer in the
  documentation and/or other materials provided with the distribution.

  3. The names of its contributors may not be used to endorse or promote
  products derived from this software without specific prior written
  permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS
"AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT
LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR
A PARTICULAR PURPOSE ARE DISCLAIMED.  IN NO EVENT SHALL THE COPYRIGHT OWNER
OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL,
EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO,
PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR
PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF
LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING
NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS
SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.

Original algorithm for the implementation of rk_interval function from
Richard J. Wagner's implementation of the Mersenne Twister RNG, optimised by
Magnus Jonsson.

Constants used in the rk_double implementation by Isaku Wada.

Permission is hereby granted, free of charge, to any person obtaining a
copy of this software and associated documentation files (the
"Software"), to deal in the Software without restriction, including
without limitation the rights to use, copy, modify, merge, publish,
distribute, sublicense, and/or sell copies of the Software, and to
permit persons to whom the Software is furnished to do so, subject to
the following conditions:

The above copyright notice and this permission notice shall be included
in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS
OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT.
IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY
CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT,
TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE
SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```

PCG64 (`numpy/random/src/pcg64`):

```text
The MIT License

PCG Random Number Generation for C.

Copyright 2014 Melissa O'Neill <oneill@pcg-random.org>

Permission is hereby granted, free of charge, to any person obtaining
a copy of this software and associated documentation files (the "Software"),
to deal in the Software without restriction, including without limitation
the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS
FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR
COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER
IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN
CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```

SeedSequence (`numpy/random/bit_generator.pyx`):

```text
The MIT License (MIT)

Copyright (c) 2015 Melissa E. O'Neill
Copyright (c) 2019 NumPy Developers

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

To confirm before a public release: HEVC, the format that `heif.wasm` decodes, is covered by patent pools, and
the copyright licenses above do not include patent licenses. Also confirm the LGPL source, notice and relinking
terms for LibRaw, libheif and libde265. This file only records facts; it is not a legal opinion.

## Development and testing only

These packages are not part of the published site.

| Package | Version | License | Source |
|---|---|---|---|
| `@playwright/test` | 1.65.1 | Apache-2.0 | https://github.com/microsoft/playwright |
| `@resvg/resvg-wasm` | 2.6.2 | MPL-2.0 | https://github.com/yisibl/resvg-js |
| `fake-indexeddb` | 6.2.5 | Apache-2.0 | https://github.com/dumbmatter/fakeIndexedDB |

Rust (MIT or Apache-2.0) builds `resvg.wasm`. `tools/setup-rust.sh` installs it only into `.toolchain/`, with
`--no-modify-path` and without changing any profile. It downloads rustup 1.29.3 from
https://static.rust-lang.org/rustup/archive/ and checks its official SHA-256 (macOS arm64 `63752a19…4de20f9f`,
Linux x86_64 `b1c8cb14…680e6c55`; full values in the script). rustup then installs Rust 1.100.1 with the
`wasm32-unknown-unknown` target and checks the downloads itself.

The test font `tests/fixtures/heicraw/svg/aileron.ttf` is a subset of [Aileron](https://dotcolon.net/fonts/aileron)
by dotcolon (CC0-1.0), as embedded in Pillow 13.0.0.

The interface uses the packages in `upstream/frontend/pnpm-lock.yaml`.

The Python oracle environment is only used to generate reference data.

| Component | Source and version | License |
|---|---|---|
| Python oracle packages | PyPI; exact files and SHA-256 in [tools/oracle/pylock.toml](tools/oracle/pylock.toml) and [tools/oracle/build-constraints.txt](tools/oracle/build-constraints.txt) | Each package's own license, as stated in its metadata. Copyleft: fatcat-metadata and lumina-svg-core (AGPL-3.0-only), neroued-3mf (AGPL-3.0-or-later), neroued-vectorizer (GPL-3.0-or-later), certifi and hypothesis (MPL-2.0). The resvg_py metadata states no license. |
