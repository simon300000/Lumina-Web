# Third-party notices

Each component keeps its own license files. Notices for the original application are in
[upstream/THIRD_PARTY_NOTICES.md](upstream/THIRD_PARTY_NOTICES.md). Components added for the web port are listed here.

| Component | Version | Used for | License |
|---|---|---|---|
| [fflate](https://github.com/101arrowz/fflate) (npm) | 0.8.2 | deflate/inflate for ZIP, NPZ and PNG data | MIT |
| [OpenCV](https://github.com/opencv/opencv) `core`, `imgproc` | 4.13.0 (`third_party/opencv4`) | image to SVG | Apache-2.0 (`LICENSE`, `COPYRIGHT`) |
| [Clipper2](https://github.com/AngusJohnson/Clipper2) | 2.0.1 (`third_party/Clipper2`, unpatched) | image to SVG | BSL-1.0 |
| [Potrace](https://potrace.sourceforge.net/) (`potracelib`) | 1.16, archive SHA-256 `be8248a1…5eb7acc` | image to SVG | GPL-2.0-or-later, used under GPL-3.0-or-later (`COPYING`, `README`). Copyright (C) 2001-2019 Peter Selinger |
| [Little CMS](https://github.com/mm2/Little-CMS) | 2.19, archive SHA-256 `49e7e134…f552216` | JPEG color profiles in image to SVG | MIT (`LICENSE`). Copyright (c) 2023 Marti Maria Saguer |
| [libjpeg-turbo](https://github.com/libjpeg-turbo/libjpeg-turbo) (`libjpeg`) | 3.1.4.1, archive SHA-256 `ecae8008…571a022` | CMYK JPEG files in image to SVG | IJG and BSD-3-Clause (`LICENSE.md`, `README.ijg`). This software is based in part on the work of the Independent JPEG Group. |
| [Pillow](https://github.com/python-pillow/Pillow) | 13.0.0 (PyPI source archive, SHA-256 in [build.sh](native/wasm/imagecodec/build.sh)) | Codec C sources compiled into `imagecodec.wasm`; image operations and file formats ported to TypeScript in `web/src/lib/pillow_*.ts` | MIT-CMU ([text](native/wasm/imagecodec/licenses/pillow.txt)) |
| [libjpeg-turbo](https://github.com/libjpeg-turbo/libjpeg-turbo) | 3.2.0 (release archive, SHA-256 in build.sh; changed by [this patch](native/wasm/imagecodec/patches/libjpeg-turbo-64-bit-huffman-buffer.patch)) | JPEG decoding in `imagecodec.wasm`. This software is based in part on the work of the Independent JPEG Group. | IJG, BSD-3-Clause and zlib ([text](native/wasm/imagecodec/licenses/libjpeg-turbo.md), [IJG](native/wasm/imagecodec/licenses/libjpeg-turbo-README.ijg)) |
| [zlib-ng](https://github.com/zlib-ng/zlib-ng) | 2.3.3 (release archive, SHA-256 in build.sh) | PNG and TIFF compression in `imagecodec.wasm` | Zlib ([text](native/wasm/imagecodec/licenses/zlib-ng.md)) |
| [XZ Utils](https://github.com/tukaani-project/xz) (liblzma) | 5.8.4 (release archive, SHA-256 in build.sh) | TIFF LZMA decoding in `imagecodec.wasm` | 0BSD ([text](native/wasm/imagecodec/licenses/xz-0BSD.txt)) |
| [libtiff](https://libtiff.gitlab.io/libtiff/) | 4.7.2, from `third_party/opencv5/3rdparty/libtiff` | TIFF decoding in `imagecodec.wasm` | libtiff (`third_party/opencv5/3rdparty/libtiff/LICENSE.md`) |
| [libwebp](https://chromium.googlesource.com/webm/libwebp) | 1.6.0, from `third_party/opencv5/3rdparty/libwebp` | WebP decoding in `imagecodec.wasm` | BSD-3-Clause (`third_party/opencv5/3rdparty/libwebp/COPYING`) |
| [LibRaw](https://github.com/LibRaw/LibRaw) | 0.22.2, revision `b93f6e45` (archive SHA-256 in [build.sh](native/wasm/libraw/build.sh); changed by [this patch](native/wasm/libraw/patches/0001-ahd-table.patch), 2026-12-02) | RAW decoding in `libraw.wasm` | LGPL-2.1, chosen instead of CDDL-1.0 ([text](native/wasm/libraw/licenses/LibRaw-LGPL-2.1.txt), [copyright](native/wasm/libraw/licenses/LibRaw-COPYRIGHT.txt)). Change the source or patch and run `native/wasm/libraw/build.sh` to build and relink it. |
| [rawpy](https://github.com/letmaik/rawpy) | 0.28.0 | Decoding steps and black level calculation, rewritten in `native/wasm/libraw/binding.cpp` and `web/src/wasm/libraw.ts` | MIT ([text](native/wasm/libraw/licenses/rawpy-MIT.txt)) |
| [libjpeg-turbo](https://github.com/libjpeg-turbo/libjpeg-turbo) | 3.1.3 (release archive, SHA-256 in build.sh) | Lossy DNG files in `libraw.wasm`. This software is based in part on the work of the Independent JPEG Group. | IJG, BSD-3-Clause ([text](native/wasm/libraw/licenses/libjpeg-turbo.md), [IJG](native/wasm/libraw/licenses/libjpeg-turbo-README.ijg)) |
| [zlib](https://zlib.net/) | 1.3.1 (release archive, SHA-256 in build.sh) | Deflate-compressed DNG files in `libraw.wasm` | Zlib ([text](native/wasm/libraw/licenses/zlib.txt)) |

For Potrace, Little CMS and libjpeg-turbo 3.1.4.1, the full hashes and URLs are in `native/wasm/vectorizer/build.sh`, and the license texts are in `native/wasm/vectorizer/licenses/`.

## Development and testing only

These packages are not part of the published site.

| Package | Version | License | Source |
|---|---|---|---|
| `@playwright/test` | 1.65.1 | Apache-2.0 | https://github.com/microsoft/playwright |
| `@resvg/resvg-wasm` | 2.6.2 | MPL-2.0 | https://github.com/yisibl/resvg-js |
| `fake-indexeddb` | 6.2.5 | Apache-2.0 | https://github.com/dumbmatter/fakeIndexedDB |

The interface uses the packages in `upstream/frontend/pnpm-lock.yaml`.

The Python oracle environment is only used to generate reference data.

| Component | Source and version | License |
|---|---|---|
| Python oracle packages | PyPI; exact files and SHA-256 in [tools/oracle/pylock.toml](tools/oracle/pylock.toml) and [tools/oracle/build-constraints.txt](tools/oracle/build-constraints.txt) | Each package's own license, as stated in its metadata. Copyleft: fatcat-metadata and lumina-svg-core (AGPL-3.0-only), neroued-3mf (AGPL-3.0-or-later), neroued-vectorizer (GPL-3.0-or-later), certifi and hypothesis (MPL-2.0). The resvg_py metadata states no license. |
