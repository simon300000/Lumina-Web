// SPDX-License-Identifier: AGPL-3.0-only
/**
 * License texts that the license page (`/licenses/index.html`) publishes, besides the npm packages that the
 * build finds by itself. Paths are relative to the repository. A directory (ending in `/`) includes all of its
 * files. The build fails if a file is missing.
 *
 * Module owners add the files of new WASM modules and data here, and describe them in THIRD_PARTY_NOTICES.md.
 * Texts from submodules, the toolchain or downloads are copied by `tools/licenses/extract.mjs`, which records
 * their sources and hashes in `web/licenses/SOURCES.json`.
 */
export interface LicenseGroup {
  title: string;
  /** Which published files this applies to. */
  appliesTo: string;
  files: string[];
  /** Not confirmed yet. Shown as an open item for a public release. */
  unconfirmed?: string;
}

export const LICENSE_GROUPS: LicenseGroup[] = [
  {
    title: "Lumina Web",
    appliesTo: "The whole site: the page, its Workers, the service worker and the WASM modules built for it.",
    files: ["LICENSE", "LICENSING.md", "THIRD_PARTY_NOTICES.md", "web/licenses/SOURCES.json"],
  },
  {
    title: "Lumina Studio (the original application)",
    appliesTo: "The interface, the ported code and the data from Lumina-Layers.",
    files: [
      "upstream/LICENSE",
      "upstream/LICENSING.md",
      "upstream/THIRD_PARTY_NOTICES.md",
      "upstream/DATA-LICENSE.md",
      "upstream/third_party/interface-assets/",
      "upstream/frontend/public/fonts/misans/LICENSE.pdf",
      "upstream/frontend/public/fonts/misans/NOTICE.txt",
    ],
  },
  {
    title: "Code ported to TypeScript",
    appliesTo: "The JavaScript of the page and Workers (see THIRD_PARTY_NOTICES.md for each file).",
    files: ["web/src/lib/licenses/", "web/src/lib/LICENSE.trimesh", "web/src/lib/svgelements/LICENSE.svgelements",
      "web/src/lib/svgelements/LICENSE.scipy", "web/licenses/bzip2.txt", "web/licenses/unicode-3.0.txt",
      "web/licenses/xz-0BSD.txt"],
  },
  {
    title: "WASM modules and the libraries in them",
    appliesTo: "The files in /wasm/ and the bundled opencv and imagecodec modules in /assets/.",
    files: [
      "native/neroued_vectorizer/LICENSE",
      "native/wasm/vectorizer/licenses/",
      "native/wasm/imagecodec/licenses/",
      "native/wasm/fatcat/licenses/",
      "native/wasm/n3mf/licenses/",
      "native/wasm/heif/licenses/",
      "native/wasm/libraw/licenses/",
      "native/wasm/resvg/licenses/",
      "native/wasm/geos/LICENSE.shapely",
      "native/wasm/manifold/licenses/",
      "native/wasm/expat/LICENSE.cpython",
      "native/wasm/expat/licenses/",
      "native/wasm/opencv/hal/LICENSE.KleidiCV.txt",
      "web/licenses/third_party/",
    ],
  },
  {
    title: "Emscripten runtime",
    appliesTo: "The JavaScript and WASM of every module built with Emscripten 7.0.1.",
    files: ["web/licenses/toolchain/"],
    unconfirmed: "Which runtime libraries each module links (musl, dlmalloc, libc++, libc++abi, compiler-rt) is " +
      "taken from the default build settings. The owner of each WASM module must confirm it from the link.",
  },
  {
    title: "ChromaPrint3D data",
    appliesTo: "The ChromaPrint3D data files, downloaded on first use.",
    // Unchanged from upstream; the source of the data is in upstream/THIRD_PARTY_NOTICES.md.
    files: ["upstream/native/lumina-svg-core/THIRD_PARTY_LICENSES/ChromaPrint3D.txt"],
  },
];

/** Required for a public release, but not available yet. Never invent them. */
export const RELEASE_ITEMS = [
  "The address of the corresponding source code of this exact version.",
  "A description of the changes made to the original application and to the libraries.",
  "A legal review of source archives, corresponding source and third-party data. A successful build only shows " +
    "that no license file is missing.",
];
