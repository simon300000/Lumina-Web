// SPDX-License-Identifier: AGPL-3.0-only
// No-op replacement for the spdlog calls in neroued_vectorizer. The messages only go to the
// process log in the desktop build, so they cannot change a result.
#pragma once

namespace spdlog {

template <class... Args>
inline void debug(const char*, const Args&...) {}
template <class... Args>
inline void info(const char*, const Args&...) {}
template <class... Args>
inline void warn(const char*, const Args&...) {}
template <class... Args>
inline void error(const char*, const Args&...) {}

} // namespace spdlog
