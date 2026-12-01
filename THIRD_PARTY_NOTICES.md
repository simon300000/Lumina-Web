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
- **svgelements 1.9.6** (https://github.com/meerk40t/svgelements) — MIT, Copyright (c) 2019 meerk40t. The files in
  `web/src/lib/svgelements/`, except `scipy.ts`, are a TypeScript port of the parts that Lumina uses. License text:
  `web/src/lib/svgelements/LICENSE.svgelements`.
- **SciPy 1.18.1** (https://github.com/scipy/scipy) and **xsf** (commit `f7b85f505a94fd398024478d2e747b01dd2d7a6d`,
  https://github.com/scipy/xsf) — BSD-3-Clause. `web/src/lib/svgelements/scipy.ts` is a TypeScript port of
  `quad` (the C translation of QUADPACK) and `ellipeinc` (from the Cephes Math Library). License texts:
  `web/src/lib/svgelements/LICENSE.scipy`.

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
