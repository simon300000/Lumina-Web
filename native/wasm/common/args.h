// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a port of Lumina-Layers (Lumina Studio)
// https://github.com/lumina-layer-studio/Lumina-Layers
#pragma once

#include <cstdint>
#include <cstring>
#include <optional>
#include <stdexcept>
#include <string>
#include <string_view>

namespace lumina {

// Reads the little-endian arguments written by web/src/wasm/call.ts.
class Args {
  public:
    Args(const uint8_t *data, uint32_t size) : data_(data), size_(size) {}

    uint32_t u32() { return scalar<uint32_t>(); }
    float f32() { return scalar<float>(); }
    double f64() { return scalar<double>(); }
    bool flag() { return u32() != 0; }

    std::string_view bytes() {
        const uint32_t length = u32();
        return {reinterpret_cast<const char *>(take(length)), length};
    }
    std::string str() { return std::string(bytes()); }

    std::optional<std::string_view> optional() {
        return flag() ? std::optional<std::string_view>(bytes()) : std::nullopt;
    }

    void end() const {
        if (position_ != size_) throw std::logic_error("unexpected extra arguments");
    }

  private:
    const uint8_t *take(uint32_t length) {
        if (length > size_ - position_) throw std::logic_error("missing arguments");
        const uint8_t *result = data_ + position_;
        position_ += length;
        return result;
    }

    template <typename T> T scalar() {
        T value;
        std::memcpy(&value, take(sizeof(T)), sizeof(T));
        return value;
    }

    const uint8_t *data_;
    uint32_t size_;
    uint32_t position_ = 0;
};

} // namespace lumina
