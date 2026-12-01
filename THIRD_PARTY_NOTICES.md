# Third-party notices

Each component keeps its own license files. Notices for the original application are in
[upstream/THIRD_PARTY_NOTICES.md](upstream/THIRD_PARTY_NOTICES.md). Components added for the web port are listed here.

| Component | Version | Used for | License |
|---|---|---|---|
| [fflate](https://github.com/101arrowz/fflate) (npm) | 0.8.2 | deflate/inflate for ZIP, NPZ and PNG data | MIT |
| [Pillow](https://github.com/python-pillow/Pillow) | 13.0.0 (PyPI source archive, SHA-256 in [build.sh](native/wasm/imagecodec/build.sh)) | Codec C sources compiled into `imagecodec.wasm`; image operations and file formats ported to TypeScript in `web/src/lib/pillow_*.ts` | MIT-CMU ([text](native/wasm/imagecodec/licenses/pillow.txt)) |
| [libjpeg-turbo](https://github.com/libjpeg-turbo/libjpeg-turbo) | 3.2.0 (release archive, SHA-256 in build.sh; changed by [this patch](native/wasm/imagecodec/patches/libjpeg-turbo-64-bit-huffman-buffer.patch)) | JPEG decoding in `imagecodec.wasm`. This software is based in part on the work of the Independent JPEG Group. | IJG, BSD-3-Clause and zlib ([text](native/wasm/imagecodec/licenses/libjpeg-turbo.md), [IJG](native/wasm/imagecodec/licenses/libjpeg-turbo-README.ijg)) |
| [zlib-ng](https://github.com/zlib-ng/zlib-ng) | 2.3.3 (release archive, SHA-256 in build.sh) | PNG and TIFF compression in `imagecodec.wasm` | Zlib ([text](native/wasm/imagecodec/licenses/zlib-ng.md)) |
| [XZ Utils](https://github.com/tukaani-project/xz) (liblzma) | 5.8.4 (release archive, SHA-256 in build.sh) | TIFF LZMA decoding in `imagecodec.wasm` | 0BSD ([text](native/wasm/imagecodec/licenses/xz-0BSD.txt)) |
| [libtiff](https://libtiff.gitlab.io/libtiff/) | 4.7.2, from `third_party/opencv5/3rdparty/libtiff` | TIFF decoding in `imagecodec.wasm` | libtiff (`third_party/opencv5/3rdparty/libtiff/LICENSE.md`) |
| [libwebp](https://chromium.googlesource.com/webm/libwebp) | 1.6.0, from `third_party/opencv5/3rdparty/libwebp` | WebP decoding in `imagecodec.wasm` | BSD-3-Clause (`third_party/opencv5/3rdparty/libwebp/COPYING`) |
| [FreeType](https://freetype.org) | 2.14.3 (release archive, SHA-256 in build.sh; module list reduced by [this patch](native/wasm/imagecodec/patches/freetype-modules.patch)) | Text drawing in `imagecodec.wasm`. Portions of this software are copyright © 2026 The FreeType Project (www.freetype.org). All rights reserved. | FTL ([text](native/wasm/imagecodec/licenses/freetype-FTL.txt)) |
| [Little CMS](https://github.com/mm2/Little-CMS) | 2.19.1 (release archive, SHA-256 in build.sh) | LAB to sRGB conversion in `imagecodec.wasm` | MIT ([text](native/wasm/imagecodec/licenses/lcms2.txt)) |
| [Aileron Regular](https://dotcolon.net/fonts/aileron/) | 1.102, the subset embedded in Pillow 13.0.0 ([file](native/wasm/imagecodec/fonts/Aileron-Regular-Pillow.ttf), SHA-256 `69853909b940023570964e29cffe30da95aea8de3627736b5cd15ab30143169f`) | Default text font, as in `ImageFont.load_default()` | CC0 1.0 ("No Rights Reserved" in the font and on its page) |

## Development only (not distributed)

| Component | Source and version | License |
|---|---|---|
| Python oracle packages | PyPI; exact files and SHA-256 in [tools/oracle/pylock.toml](tools/oracle/pylock.toml) and [tools/oracle/build-constraints.txt](tools/oracle/build-constraints.txt) | Each package's own license, as stated in its metadata. Copyleft: fatcat-metadata and lumina-svg-core (AGPL-3.0-only), neroued-3mf (AGPL-3.0-or-later), neroued-vectorizer (GPL-3.0-or-later), certifi and hypothesis (MPL-2.0). The resvg_py metadata states no license. |
