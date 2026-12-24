// SPDX-License-Identifier: AGPL-3.0-only
// Replacement for spdlog in neroued_vectorizer. Its only messages say that a damaged color profile or
// orientation tag is ignored; the desktop build writes them to the process log.
#pragma once

namespace spdlog {

class logger {
public:
    template <class... Args>
    void warn(const char*, const Args&...) {}
};

} // namespace spdlog
