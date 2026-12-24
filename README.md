# Lumina-Web

A static, backend-free web port of [Lumina-Layers (Lumina Studio)](https://github.com/lumina-layer-studio/Lumina-Layers).
All computation runs in the browser. The port targets upstream commit `e31d78c8deeef9f653ac6110115b9e731701f9ad`.
The header of a source file names the upstream commit that the file was ported from. Files that still name `ec3df716`
were not compared as a whole with the current commit; the upstream source of most of them did not change.

Original project: **Lumina-Layers (Lumina Studio)** — https://github.com/lumina-layer-studio/Lumina-Layers

## Layout

- `upstream/` — Lumina-Layers (full-history git subtree); the UI is used from here and the Python code is the reference.
- `native/` — C++ subtrees (`lumina-svg-core`, `neroued_vectorizer`) and our WebAssembly bindings (`native/wasm`).
- `third_party/` — unmodified dependencies as submodules.
- `web/` — web entry point, service worker, engine and TypeScript port.
- `tests/` — reference data and end-to-end tests.
- `tools/` — toolchain setup and the Python reference environment.

## Set up

```bash
git submodule update --init
tools/setup-toolchain.sh   # pinned Node, pnpm, uv, CMake, Ninja, Emscripten → .toolchain/
. tools/env.sh
pnpm install --frozen-lockfile
```

## Build, run and test

```bash
pnpm build:wasm       # C++ modules → build/wasm/; run this before building, testing or serving the site
pnpm build            # static site in dist/ (also installs the upstream frontend's locked dependencies)
pnpm dev              # development server on http://127.0.0.1:4174, without a backend
pnpm typecheck        # run `pnpm install:frontend` once before this
pnpm test             # unit and reference tests
pnpm exec playwright install chromium firefox webkit   # into .toolchain/playwright
pnpm test:e2e         # browser tests
pnpm test:frontend    # tests of the upstream interface
```

Serve `dist/` over HTTPS (or from `localhost`) at the root of its own origin. The host does not need to set special
headers: the service worker enables cross-origin isolation, so the first visit reloads the page once. The host must
not change the files, because the service worker checks their hashes.
`.github/workflows/pages.yml` builds the site and deploys it to GitHub Pages on every push to `main`; the Pages site
uses a custom domain so that the site is at the root of its origin.

See [LICENSING.md](LICENSING.md) for licenses.
