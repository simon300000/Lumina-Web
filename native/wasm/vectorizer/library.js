// SPDX-License-Identifier: AGPL-3.0-only
// std::thread::hardware_concurrency() reports the thread limit chosen by the caller, which is the size
// of neroued_vectorizer's thread pool.
addToLibrary({
  emscripten_num_logical_cores: () => Module['threads'],
});
