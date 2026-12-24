// SPDX-License-Identifier: AGPL-3.0-only
// Lets icc_utils.cpp work without imgcodecs: the web image library decodes the file first, and
// "imdecode" returns that image (see nv_load in binding.cpp).
#pragma once

#include <opencv2/core.hpp>

namespace lumina {
cv::Mat TakeDecodedImage();
}

namespace cv {

enum { IMREAD_UNCHANGED = -1 };

inline Mat imdecode(const Mat&, int) { return lumina::TakeDecodedImage(); }

} // namespace cv
