# Third-party notices

Each component keeps its own license files. Notices for the original application are in
[upstream/THIRD_PARTY_NOTICES.md](upstream/THIRD_PARTY_NOTICES.md). Components added for the web port are listed here.

## Published with the site

| Component | Version | Used for | License |
|---|---|---|---|
| [fflate](https://github.com/101arrowz/fflate) (npm) | 0.8.2 | deflate/inflate for ZIP, NPZ and PNG data | MIT |
| LunaSVG (Neroued fork) with PlutoVG, Clipper2, and code derived from FreeType, stb and ChromaPrint3D | see [native/lumina-svg-core/THIRD_PARTY_NOTICES.md](native/lumina-svg-core/THIRD_PARTY_NOTICES.md) | `svg-core.wasm`; LunaSVG and Clipper2 are built with the patches in `native/lumina-svg-core/patches/` | MIT, BSL-1.0, FTL, MIT/public domain and Apache-2.0; texts in `native/lumina-svg-core/THIRD_PARTY_LICENSES/` |

### Vector geometry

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

## Development and testing only

These packages are not part of the published site.

| Package | Version | License | Source |
|---|---|---|---|
| `@playwright/test` | 1.65.1 | Apache-2.0 | https://github.com/microsoft/playwright |
| `fake-indexeddb` | 6.2.5 | Apache-2.0 | https://github.com/dumbmatter/fakeIndexedDB |

The interface uses the packages in `upstream/frontend/pnpm-lock.yaml`.

The Python oracle environment is only used to generate reference data.

| Component | Source and version | License |
|---|---|---|
| Python oracle packages | PyPI; exact files and SHA-256 in [tools/oracle/pylock.toml](tools/oracle/pylock.toml) and [tools/oracle/build-constraints.txt](tools/oracle/build-constraints.txt) | Each package's own license, as stated in its metadata. Copyleft: fatcat-metadata and lumina-svg-core (AGPL-3.0-only), neroued-3mf (AGPL-3.0-or-later), neroued-vectorizer (GPL-3.0-or-later), certifi and hypothesis (MPL-2.0). The resvg_py metadata states no license. |
