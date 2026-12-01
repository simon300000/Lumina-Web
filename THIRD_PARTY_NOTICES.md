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

The full archive hashes and URLs are in `native/wasm/vectorizer/build.sh`.

## Development and testing only

These packages are not part of the published site.

| Package | Version | License | Source |
|---|---|---|---|
| `@playwright/test` | 1.65.1 | Apache-2.0 | https://github.com/microsoft/playwright |
| `@resvg/resvg-wasm` | 2.6.2 | MPL-2.0 | https://github.com/yisibl/resvg-js |
| `fake-indexeddb` | 6.2.5 | Apache-2.0 | https://github.com/dumbmatter/fakeIndexedDB |

The interface uses the packages in `upstream/frontend/pnpm-lock.yaml`.
