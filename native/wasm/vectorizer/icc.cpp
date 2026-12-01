// SPDX-License-Identifier: AGPL-3.0-only
// JPEG color profiles, as in the macOS wheel (built with lcms2 2.19 and libjpeg-turbo 3.1.4.1).
// The profile and CMYK code is upstream's own. Only LoadImageIcc, which needs imgcodecs, is split
// into steps so that the caller can decode the file.
#include "icc.h"

#include "detail/icc_utils.cpp" // for its internal functions

namespace lumina {

namespace icc = neroued::vectorizer::detail;

std::vector<uint8_t> ReadJpegIcc(const uint8_t* data, size_t size, IccAction& action) {
    action = IccAction::kNone;
    if (!(size >= 2 && data[0] == 0xFF && data[1] == 0xD8)) return {};
    std::vector<uint8_t> profile =
        icc::ExtractIccFromJpegBytes(std::vector<uint8_t>(data, data + size));
    if (profile.empty()) return profile;

    icc::ProfilePtr handle(
        cmsOpenProfileFromMem(profile.data(), static_cast<cmsUInt32Number>(profile.size())));
    if (!handle) return profile;
    const cmsColorSpaceSignature space = cmsGetColorSpace(handle.get());
    handle.reset();
    if (space == cmsSigCmykData) action = IccAction::kCmyk;
    if (space == cmsSigRgbData && !icc::IsSrgbProfile(profile)) action = IccAction::kRgb;
    return profile;
}

cv::Mat ConvertCmykJpeg(const uint8_t* data, size_t size, const std::vector<uint8_t>& profile) {
    const cv::Mat cmyk = icc::ReadJpegCmykFromMem(data, size);
    return cmyk.empty() ? cv::Mat() : icc::ConvertCmykToSrgb(cmyk, profile);
}

cv::Mat ConvertRgb(const cv::Mat& bgr, const std::vector<uint8_t>& profile) {
    return icc::ConvertRgbProfileToSrgb(bgr, profile);
}

} // namespace lumina
