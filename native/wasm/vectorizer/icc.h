// SPDX-License-Identifier: AGPL-3.0-only
#pragma once

#include <opencv2/core.hpp>

#include <cstdint>
#include <vector>

namespace lumina {

/// What LoadImageIcc does with the ICC profile of a JPEG file.
enum class IccAction : int { kNone = 0, kCmyk = 1, kRgb = 2 };

std::vector<uint8_t> ReadJpegIcc(const uint8_t* data, size_t size, IccAction& action);

/// CMYK JPEG -> sRGB (BGR order), or an empty image when that fails.
cv::Mat ConvertCmykJpeg(const uint8_t* data, size_t size, const std::vector<uint8_t>& icc);

/// BGR pixels -> sRGB, or an empty image when that fails.
cv::Mat ConvertRgb(const cv::Mat& bgr, const std::vector<uint8_t>& icc);

} // namespace lumina
