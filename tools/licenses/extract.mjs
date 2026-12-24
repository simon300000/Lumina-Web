// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Copy license texts that are not in this repository into `web/licenses/`, and record where each one came from
 * with its SHA-256 in `web/licenses/SOURCES.json`.
 *
 * - Submodules: read from the commit that this repository pins (`git ls-tree HEAD third_party/<name>`), from the
 *   Git objects of this worktree's submodule or of the main checkout. The submodules do not have to be checked out.
 * - The Emscripten toolchain: read from `.toolchain/emsdk` of the main checkout, version 7.0.1.
 * - Downloads: files that are neither in Git objects nor in the toolchain. They must be in `build/shell/dl/`,
 *   or already in `web/licenses/`, and match the hash below; this script does not download anything.
 *
 * For files without their own license file, the license comment of a source file is copied unchanged.
 *
 *   node tools/licenses/extract.mjs          write the files
 *   node tools/licenses/extract.mjs --check  only check that the written files still match
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const OUT = join(REPO, "web/licenses");
const git = (...args) => execFileSync("git", ["-C", REPO, ...args], { maxBuffer: 1 << 26 });
const COMMON = resolve(REPO, git("rev-parse", "--git-common-dir").toString().trim());
const MAIN_CHECKOUT = dirname(COMMON);
const EMSCRIPTEN = join(MAIN_CHECKOUT, ".toolchain/emsdk/upstream/emscripten");

/** The first comment that contains `text`, unchanged. */
const commentWith = (needle) => (text) => {
  const match = [...text.matchAll(/\/\*[\s\S]*?\*\//g)].find(([comment]) => comment.includes(needle));
  if (!match) throw new Error(`no comment with ${needle}`);
  return `${match[0]}\n`;
};

/** The first `count` lines, unchanged. */
const firstLines = (count) => (text) => `${text.split("\n").slice(0, count).join("\n")}\n`;

/** [submodule, path in it, target, transform?] */
const SUBMODULE_FILES = [
  ["opencv5", "LICENSE", "opencv5/LICENSE"],
  ["opencv5", "COPYRIGHT", "opencv5/COPYRIGHT"],
  ["opencv5", "modules/core/3rdparty/SoftFloat/COPYING.txt", "opencv5/SoftFloat-COPYING.txt"],
  ["opencv5", "3rdparty/libjpeg-turbo/LICENSE.md", "opencv5/libjpeg-turbo-LICENSE.md"],
  ["opencv5", "3rdparty/libjpeg-turbo/README.ijg", "opencv5/libjpeg-turbo-README.ijg"],
  ["opencv5", "3rdparty/libpng/LICENSE", "opencv5/libpng-LICENSE"],
  ["opencv5", "3rdparty/zlib/LICENSE", "opencv5/zlib-LICENSE"],
  ["opencv5", "3rdparty/libtiff/LICENSE.md", "opencv5/libtiff-LICENSE.md"],
  ["opencv5", "3rdparty/libwebp/COPYING", "opencv5/libwebp-COPYING"],
  ["opencv5", "3rdparty/openjpeg/LICENSE", "opencv5/openjpeg-LICENSE"],
  ["opencv5", "3rdparty/harfbuzz/COPYING", "opencv5/harfbuzz-COPYING"],
  ["opencv5", "modules/imgproc/fonts/Rubik_OFL.txt", "opencv5/Rubik_OFL.txt"],
  // Carotene has no license file. Its sources start with the BSD-3-Clause license.
  ["opencv5", "hal/carotene/include/carotene/functions.hpp", "opencv5/carotene-header.txt", commentWith("License Agreement")],
  ["opencv4", "LICENSE", "opencv4/LICENSE"],
  ["opencv4", "COPYRIGHT", "opencv4/COPYRIGHT"],
  ["Clipper2", "LICENSE", "Clipper2/LICENSE"],
  ["geos", "COPYING", "geos/COPYING"],
  ["geos", "src/deps/ryu/LICENSE", "geos/ryu/LICENSE"],
  ["geos", "src/deps/ryu/LICENSE-Apache2", "geos/ryu/LICENSE-Apache2"],
  ["geos", "src/deps/ryu/LICENSE-Boost", "geos/ryu/LICENSE-Boost"],
  ["geos", "include/geos/vend/json.hpp", "geos/nlohmann-json-header.txt", firstLines(7)],
  ["neroued_3mf", "LICENSE", "neroued_3mf/LICENSE"],
  ["fatcat-metadata", "LICENSE", "fatcat-metadata/LICENSE"],
  ["fatcat-metadata", "NOTICE.md", "fatcat-metadata/NOTICE.md"],
  ["fatcat-metadata", "COPYRIGHT.md", "fatcat-metadata/COPYRIGHT.md"],
  ["fatcat-metadata", "licenses/", "fatcat-metadata/licenses/"],
];

const TOOLCHAIN_FILES = [
  ["LICENSE", "emscripten-7.0.1/LICENSE"],
  ["system/lib/libc/musl/COPYRIGHT", "emscripten-7.0.1/musl-COPYRIGHT"],
  ["system/lib/libcxx/LICENSE.TXT", "emscripten-7.0.1/libcxx-LICENSE.TXT"],
  ["system/lib/libcxxabi/LICENSE.TXT", "emscripten-7.0.1/libcxxabi-LICENSE.TXT"],
  ["system/lib/compiler-rt/LICENSE.TXT", "emscripten-7.0.1/compiler-rt-LICENSE.TXT"],
  ["system/lib/dlmalloc.c", "emscripten-7.0.1/dlmalloc-header.txt", commentWith("Doug Lea")],
];

/** [file in build/shell/dl, target, SHA-256, source] */
const DOWNLOADS = [
  ["earcut/LICENSE", "third_party/earcut.hpp/LICENSE",
    "828f2aed51b6526881a236758ec9b08cd69928fbfc70346d9d44a0b3a3444fe1",
    "https://github.com/mapbox/earcut.hpp at c68c8835ccff2b7532d31d8fa8dfcf398f629498 (the pinned submodule)"],
  ["r3f/LICENSE", "npm/@react-three__fiber@9.6.1/LICENSE",
    "9c35b5de7b7493a707fffe4eb23bd2f7f449153c1911f7c6eefb4e591fd5349a",
    "https://github.com/pmndrs/react-three-fiber tag v9.6.1 (2a528745e9aa7c9e6cca41e404b59d45cf0d0cc7); " +
      "packages/fiber/package.json there has version 9.6.1. The npm package has no license file."],
];

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const files = {};

function pinnedCommit(name) {
  const line = git("ls-tree", "HEAD", `third_party/${name}`).toString().trim();
  const [, type, commit] = line.split(/\s+/);
  if (type !== "commit") throw new Error(`third_party/${name} is not a submodule`);
  return commit;
}

for (const [name, path, target, transform] of SUBMODULE_FILES) {
  const commit = pinnedCommit(name);
  const own = resolve(REPO, git("rev-parse", "--git-path", `modules/third_party/${name}`).toString().trim());
  const gitDir = existsSync(own) ? own : join(COMMON, "modules/third_party", name);
  const read = (file) => execFileSync("git", ["--git-dir", gitDir, "cat-file", "blob", `${commit}:${file}`]);
  const paths = path.endsWith("/")
    ? execFileSync("git", ["--git-dir", gitDir, "ls-tree", "-r", "--name-only", commit, path]).toString().trim().split("\n")
    : [path];
  for (const file of paths) {
    const bytes = read(file);
    const out = path.endsWith("/") ? target + file.slice(path.length) : target;
    files[`third_party/${out}`] = {
      bytes: transform ? Buffer.from(transform(bytes.toString("utf8"))) : bytes,
      source: `third_party/${name} at ${commit}: ${file}${transform ? " (license comment)" : ""}`,
      original: sha256(bytes),
    };
  }
}
const version = readFileSync(join(EMSCRIPTEN, "emscripten-version.txt"), "utf8").trim();
if (version !== '"7.0.1"') throw new Error(`Emscripten ${version}, expected 7.0.1`);
for (const [path, target, transform] of TOOLCHAIN_FILES) {
  const bytes = readFileSync(join(EMSCRIPTEN, path));
  files[`toolchain/${target}`] = {
    bytes: transform ? Buffer.from(transform(bytes.toString("utf8"))) : bytes,
    source: `Emscripten 7.0.1 (emsdk): upstream/emscripten/${path}${transform ? " (license comment)" : ""}`,
    original: sha256(bytes),
  };
}
for (const [path, target, hash, source] of DOWNLOADS) {
  const download = join(REPO, "build/shell/dl", path);
  const bytes = readFileSync(existsSync(download) ? download : join(OUT, target));
  if (sha256(bytes) !== hash) throw new Error(`${path}: unexpected SHA-256 ${sha256(bytes)}`);
  files[target] = { bytes, source, original: hash };
}

const check = process.argv.includes("--check");
const sources = {};
for (const [target, { bytes, source, original }] of Object.entries(files).sort()) {
  sources[target] = { source, sha256: sha256(bytes), ...(original !== sha256(bytes) ? { source_sha256: original } : {}) };
  const path = join(OUT, target);
  if (check) {
    if (sha256(readFileSync(path)) !== sha256(bytes)) throw new Error(`${target} differs from its source`);
  } else {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, bytes);
  }
}
if (!check) writeFileSync(join(OUT, "SOURCES.json"), `${JSON.stringify(sources, null, 2)}\n`);
console.log(`${Object.keys(files).length} files ${check ? "match" : "written"}`);
