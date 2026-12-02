// SPDX-License-Identifier: AGPL-3.0-only
// std::thread::hardware_concurrency() reports the thread limit chosen by the caller, so
// lumina-svg-core's own rule (at most 16 threads, only for large inputs) applies within it.
addToLibrary({
  emscripten_num_logical_cores: () => Module['threads'],
});
