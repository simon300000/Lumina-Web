# Lumina-Web

A static, backend-free web port of [Lumina-Layers (Lumina Studio)](https://github.com/lumina-layer-studio/Lumina-Layers).
All computation runs in the browser. The port targets upstream commit `ec3df716`.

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

See [LICENSING.md](LICENSING.md) for licenses.
