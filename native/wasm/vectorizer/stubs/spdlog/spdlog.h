// SPDX-License-Identifier: AGPL-3.0-only
// Replacement for the spdlog calls in neroued_vectorizer. The messages only go to the process log in
// the desktop build, so they cannot change a result. They do nothing here, except in the profiling
// build (build.sh wasm-profile): that prints the time and the format string of each message.
#pragma once

#ifdef NV_STAGE_LOG
#    include <emscripten/emscripten.h>
#    define NV_LOG_STAGE(text) EM_ASM({ console.log("NVSTAGE", performance.now(), UTF8ToString($0)); }, text)
#else
#    define NV_LOG_STAGE(text) (void)text
#endif

namespace spdlog {

template <class... Args>
inline void debug(const char* text, const Args&...) { NV_LOG_STAGE(text); }
template <class... Args>
inline void info(const char* text, const Args&...) { NV_LOG_STAGE(text); }
template <class... Args>
inline void warn(const char* text, const Args&...) { NV_LOG_STAGE(text); }
template <class... Args>
inline void error(const char* text, const Args&...) { NV_LOG_STAGE(text); }

} // namespace spdlog
