// SPDX-License-Identifier: AGPL-3.0-only
// Lets icc.cpp include icc_utils.cpp without imgcodecs. The functions that decode image files are
// never called here: the web image library decodes them.
#pragma once

#include <opencv2/core.hpp>

namespace cv {

enum { IMREAD_UNCHANGED = -1, IMREAD_COLOR = 1 };

inline Mat imdecode(const Mat&, int) {
    CV_Error(Error::StsNotImplemented, "imgcodecs is not linked");
}

} // namespace cv
