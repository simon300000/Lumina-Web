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
| [LibRaw](https://github.com/LibRaw/LibRaw) | 0.22.2, revision `b93f6e45` (archive SHA-256 in [build.sh](native/wasm/libraw/build.sh); changed by [this patch](native/wasm/libraw/patches/0001-macos-math.patch), 2026-12-02) | RAW decoding in `libraw.wasm` | LGPL-2.1, chosen instead of CDDL-1.0 ([text](native/wasm/libraw/licenses/LibRaw-LGPL-2.1.txt), [copyright](native/wasm/libraw/licenses/LibRaw-COPYRIGHT.txt)). Change the source or patch and run `native/wasm/libraw/build.sh` to build and relink it. |
| [rawpy](https://github.com/letmaik/rawpy) | 0.28.0 | Decoding steps and black level calculation, rewritten in `native/wasm/libraw/binding.cpp` and `web/src/wasm/libraw.ts` | MIT ([text](native/wasm/libraw/licenses/rawpy-MIT.txt)) |
| [libjpeg-turbo](https://github.com/libjpeg-turbo/libjpeg-turbo) | 3.1.3 (release archive, SHA-256 in build.sh) | Lossy DNG files in `libraw.wasm`. This software is based in part on the work of the Independent JPEG Group. | IJG, BSD-3-Clause ([text](native/wasm/libraw/licenses/libjpeg-turbo.md), [IJG](native/wasm/libraw/licenses/libjpeg-turbo-README.ijg)) |
| [zlib](https://zlib.net/) | 1.3.1 (release archive, SHA-256 in build.sh) | Deflate-compressed DNG files in `libraw.wasm` | Zlib ([text](native/wasm/libraw/licenses/zlib.txt)) |
| [resvg](https://github.com/linebender/resvg) and the 57 other crates in `resvg.wasm` | 0.48.1; every version and SHA-256 is in [Cargo.lock](native/wasm/resvg/Cargo.lock), which matches resvg-py 0.5.0. Not changed. | High-fidelity SVG | resvg: Apache-2.0 or MIT. License and full texts of every crate: [crates.txt](native/wasm/resvg/licenses/crates.txt), written by [gen_licenses.py](native/wasm/resvg/gen_licenses.py) |
| [resvg-py](https://github.com/baseplate-admin/resvg-py) | 0.5.0 (PyPI source archive, SHA-256 `6d3bf8e8…abcdfd46`) | Parameters, steps and messages, rewritten in `native/wasm/resvg/src/lib.rs` and `web/src/wasm/resvg.ts` | MIT ([text](native/wasm/resvg/licenses/resvg-py-MIT.txt)) |
| [Rust standard library](https://github.com/rust-lang/rust) | 1.100.1 | Part of `resvg.wasm` | MIT or Apache-2.0, with parts under other licenses ([text](native/wasm/resvg/licenses/rust-std-COPYRIGHT.html)) |
| [SciPy](https://github.com/scipy/scipy) | 1.18.1 (PyPI source archive) | `KDTree`, `ndimage` labels and distance transform, `cdist` and `qmc.Sobol` ported to TypeScript in `web/src/lib/{kdtree,label,cdist,sobol}.ts` | BSD-3-Clause ([text](web/src/lib/licenses/scipy.txt)) |
| [Sobol' direction numbers](https://web.maths.unsw.edu.au/~fkuo/sobol/) | `new-joe-kuo-6`, dimensions 1 to 30, from the SciPy 1.18.1 source archive | `web/src/lib/sobol.ts` | BSD-3-Clause ([text](web/src/lib/licenses/joe-kuo.txt)). Copyright (c) 2008 Frances Y. Kuo and Stephen Joe |
| [LLVM libc++](https://github.com/llvm/llvm-project) | 17.0.6 behavior, ported from the copy in Emscripten 7.0.1 | `nth_element` and the helpers it uses, ported to TypeScript in `web/src/lib/kdtree.ts` | Apache-2.0 WITH LLVM-exception ([text](web/src/lib/licenses/llvm-libcxx.txt)) |
| [libheif](https://github.com/strukturag/libheif) | 1.23.7 (release archive, SHA-256 in [build.sh](native/wasm/heif/build.sh); changed by [this patch](native/wasm/heif/patches/0001-keep-hevc-filters.patch), 2026-12-02, which keeps the deblocking and SAO filters) | HEIC/HEIF decoding in `heif.wasm`. No encoder and no AV1 decoder | LGPL-3.0 for the library ([text](native/wasm/heif/licenses/libheif-COPYING.txt)). Change the source or patch and run `native/wasm/heif/build.sh` to build and relink it. |
| [libde265](https://github.com/strukturag/libde265) | 1.1.3 (release archive, SHA-256 in build.sh; not changed) | HEVC decoding in `heif.wasm` | LGPL-3.0 for the library ([text](native/wasm/heif/licenses/libde265-COPYING.txt)); rebuilt and relinked in the same way |
| [pillow-heif](https://github.com/bigcat88/pillow_heif) | 1.9.0 (PyPI source archive, SHA-256 `8a13d151…da803ea4c`) | File reading steps and metadata, rewritten in `native/wasm/heif/binding.cpp` and `web/src/wasm/heif.ts`. Its wheel also has the GPL-2.0 x265 encoder, which is not used here. | BSD-3-Clause ([text](native/wasm/heif/licenses/pillow-heif-BSD-3-Clause.txt)) |
| [NumPy](https://github.com/numpy/numpy) | 2.5.5 (PyPI source archive) | `argsort` and `argpartition` algorithms, random number generators, `median`, `percentile`, `sum`, `mean`, `std`, `average` and `norm` ported to TypeScript in `web/src/lib/np_sort.ts`, `np_random.ts`, `np_stats.ts` and `np_reduce.ts` | BSD-3-Clause and MIT ([text](#numpy-licenses)) |
| [CPython](https://github.com/python/cpython) | 3.12.16 | `math.fsum` ported to TypeScript in `web/src/lib/py_fsum.ts`. Copyright (c) 2001 Python Software Foundation | PSF-2.0 ([text](web/src/lib/licenses/cpython.txt)) |

For Potrace, Little CMS and libjpeg-turbo 3.1.4.1, the full hashes and URLs are in `native/wasm/vectorizer/build.sh`, and the license texts are in `native/wasm/vectorizer/licenses/`.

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
