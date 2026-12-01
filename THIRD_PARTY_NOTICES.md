# Third-party notices

Each component keeps its own license files. Notices for the original application are in
[upstream/THIRD_PARTY_NOTICES.md](upstream/THIRD_PARTY_NOTICES.md). Components added for the web port are listed here.

| Component | Version | Used for | License |
|---|---|---|---|
| [fflate](https://github.com/101arrowz/fflate) (npm) | 0.8.2 | deflate/inflate for ZIP, NPZ and PNG data | MIT |
| LunaSVG (Neroued fork) with PlutoVG, Clipper2, and code derived from FreeType, stb and ChromaPrint3D | see [native/lumina-svg-core/THIRD_PARTY_NOTICES.md](native/lumina-svg-core/THIRD_PARTY_NOTICES.md) | `svg-core.wasm`; LunaSVG and Clipper2 are built with the patches in `native/lumina-svg-core/patches/` | MIT, BSL-1.0, FTL, MIT/public domain and Apache-2.0; texts in `native/lumina-svg-core/THIRD_PARTY_LICENSES/` |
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
| [SciPy](https://github.com/scipy/scipy) | 1.18.1 (PyPI source archive) | `KDTree`, `ndimage` labels and distance transform, `cdist` and `qmc.Sobol` ported to TypeScript in `web/src/lib/{kdtree,label,cdist,sobol}.ts` | BSD-3-Clause ([text](web/src/lib/licenses/scipy.txt)) |
| [Sobol' direction numbers](https://web.maths.unsw.edu.au/~fkuo/sobol/) | `new-joe-kuo-6`, dimensions 1 to 30, from the SciPy 1.18.1 source archive | `web/src/lib/sobol.ts` | BSD-3-Clause ([text](web/src/lib/licenses/joe-kuo.txt)). Copyright (c) 2008 Frances Y. Kuo and Stephen Joe |
| [LLVM libc++](https://github.com/llvm/llvm-project) | 17.0.6 behavior, ported from the copy in Emscripten 7.0.1 | `nth_element` and the helpers it uses, ported to TypeScript in `web/src/lib/kdtree.ts` | Apache-2.0 WITH LLVM-exception ([text](web/src/lib/licenses/llvm-libcxx.txt)) |
| [NumPy](https://github.com/numpy/numpy) | 2.5.5 (PyPI source archive) | `argsort` and `argpartition` algorithms, random number generators, `median` and `percentile` ported to TypeScript in `web/src/lib/np_sort.ts`, `np_random.ts` and `np_stats.ts` | BSD-3-Clause and MIT ([text](#numpy-licenses)) |

For Potrace, Little CMS and libjpeg-turbo 3.1.4.1, the full hashes and URLs are in `native/wasm/vectorizer/build.sh`, and the license texts are in `native/wasm/vectorizer/licenses/`.

## Vector geometry

- **GEOS 3.14.1** (`third_party/geos`, commit `c389f532d25fe6228861d9b19339f9cb57ca4bdb`,
  https://libgeos.org) — LGPL-2.1, see `third_party/geos/COPYING`. Built as the separate WebAssembly module
  `geos.wasm` by `native/wasm/geos/build.sh`. Our changes are in `native/wasm/geos/patches/` and are applied
  only to the build copy. To use a modified GEOS, change the sources or patches, run the script again, and
  replace `geos.js` and `geos.wasm`. GEOS also contains Ryu and nlohmann/json; their notices are in its source.
- **Shapely 2.2.0** (https://github.com/shapely/shapely) — BSD-3-Clause, Copyright (c) 2007 Sean C. Gillies,
  2019 Casper van der Wel, 2007-2022 Shapely Contributors. Parts of `native/wasm/geos/binding.cpp` and
  `web/src/wasm/geos.ts` follow its code. License text: `native/wasm/geos/LICENSE.shapely`.
- **earcut.hpp 3.2.3** (`third_party/earcut.hpp`, commit `c68c8835ccff2b7532d31d8fa8dfcf398f629498`,
  https://github.com/mapbox/earcut.hpp) — ISC, see `third_party/earcut.hpp/LICENSE`.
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
  https://github.com/libexpat/libexpat) — MIT, see `third_party/expat/COPYING`. Built without changes into
  `expat.wasm` by `native/wasm/expat/build.sh`.
- **CPython 3.12.16** (https://github.com/python/cpython, tag `v3.12.16`) — PSF-2.0, Copyright (c) 2001 Python
  Software Foundation; All Rights Reserved. `_elementtree.c`: Copyright (c) 1999-2009 by Secret Labs AB and
  Fredrik Lundh. `ElementTree.py` and `ElementPath.py`: Copyright (c) 1999-2009 by Fredrik Lundh. License text:
  `native/wasm/expat/LICENSE.cpython`, with the notices of the two Python files. `native/wasm/expat/binding.c` and `web/src/lib/element_tree.ts` are ported
  from `Modules/_elementtree.c`, `Modules/pyexpat.c`, `Lib/xml/etree/ElementTree.py` and
  `Lib/xml/etree/ElementPath.py`. Changes: the handlers write operations for JavaScript instead of creating
  Python objects, and the tree code is rewritten in TypeScript without recursion, only for the functions that
  upstream uses. `native/wasm/expat/python_codecs.h` is a table generated from Python's codecs.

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
