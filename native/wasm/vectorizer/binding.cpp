// SPDX-License-Identifier: AGPL-3.0-only
// C ABI for the neroued_vectorizer 0.2.0 V1 pipeline: pixels in, SVG out.
// It replaces src/vectorizer.cpp, so imgcodecs, the V2 pipeline and logging are not linked.
#include "detail/cv_utils.h"
#include "icc.h"
#include "pipeline.h"

#include <neroued/vectorizer/error.h>

#include <opencv2/core.hpp>
#include <opencv2/core/utility.hpp>

#include <cstdint>
#include <new>
#include <stdexcept>
#include <string>
#include <vector>

#ifdef __EMSCRIPTEN__
#    include <emscripten/emscripten.h>
#    include <emscripten/heap.h>
#    define NV_EXPORT extern "C" EMSCRIPTEN_KEEPALIVE
#else
#    define NV_EXPORT extern "C" __attribute__((visibility("default")))
#endif

namespace nv = neroued::vectorizer;

namespace {

// The Python exception each failure becomes in the desktop binding. cv::Mat reports a failed
// allocation as cv::Exception (RuntimeError), but pybind11 turns std::bad_alloc into MemoryError.
enum Status : int { kOk = 0, kValueError = 1, kOSError = 2, kRuntimeError = 3, kMemoryError = 4 };

struct Job {
    int width    = 0;
    int height   = 0;
    int channels = 0;
    int depth    = CV_8U;
    cv::Mat bgr;
    cv::Mat opaque_mask;
    nv::VectorizerResult result;
    std::vector<uint8_t> palette;
};

std::string g_error;

template <class F>
int Guard(F&& f) {
    g_error.clear();
    try {
        f();
        return kOk;
    } catch (const nv::InputError& e) {
        g_error = e.what();
        return kValueError;
    } catch (const nv::IOError& e) {
        g_error = e.what();
        return kOSError;
    } catch (const std::bad_alloc& e) {
        g_error = e.what();
        return kMemoryError;
    } catch (const std::exception& e) {
        g_error = e.what();
        return kRuntimeError;
    } catch (...) {
        g_error = "Unknown C++ exception";
        return kRuntimeError;
    }
}

// Same order as VectorizeParams (upstream/api/schemas/vectorizer.py).
nv::VectorizerConfig ReadConfig(const double* p) {
    nv::VectorizerConfig c;
    c.num_colors              = static_cast<int>(p[0]);
    c.smoothness              = static_cast<float>(p[1]);
    c.detail_level            = static_cast<float>(p[2]);
    c.svg_enable_stroke       = p[3] != 0.0;
    c.svg_stroke_width        = static_cast<float>(p[4]);
    c.thin_line_max_radius    = static_cast<float>(p[5]);
    c.enable_coverage_fix     = p[6] != 0.0;
    c.min_coverage_ratio      = static_cast<float>(p[7]);
    c.smoothing_spatial       = static_cast<float>(p[8]);
    c.smoothing_color         = static_cast<float>(p[9]);
    c.max_working_pixels      = static_cast<int>(p[10]);
    c.slic_region_size        = static_cast<int>(p[11]);
    c.edge_sensitivity        = static_cast<float>(p[12]);
    c.refine_passes           = static_cast<int>(p[13]);
    c.enable_antialias_detect = p[14] != 0.0;
    c.aa_tolerance            = static_cast<float>(p[15]);
    c.curve_fit_error         = static_cast<float>(p[16]);
    c.contour_simplify        = static_cast<float>(p[17]);
    c.merge_segment_tolerance = static_cast<float>(p[18]);
    c.min_region_area         = static_cast<int>(p[19]);
    c.max_merge_color_dist    = static_cast<float>(p[20]);
    c.min_contour_area        = static_cast<float>(p[21]);
    c.min_hole_area           = static_cast<float>(p[22]);
    return c;
}

// OpenCV keeps its Lab tables after the first conversion. Make them before any image, or they
// split the heap and later images need more memory.
void InitOpenCv() {
    static const bool done = [] {
        cv::setNumThreads(1);
        cv::Mat lab;
        cv::cvtColor(cv::Mat(1, 1, CV_32FC3, cv::Scalar::all(0.5)), lab, cv::COLOR_BGR2Lab);
        cv::cvtColor(cv::Mat(1, 1, CV_8UC3, cv::Scalar::all(128)), lab, cv::COLOR_BGR2Lab);
        return true;
    }();
    (void)done;
}

} // namespace

NV_EXPORT const char* nv_error() { return g_error.c_str(); }

// channels: 1 = gray, 3 = BGR, 4 = BGRA (not premultiplied), as returned by IMREAD_UNCHANGED.
// depth: an OpenCV depth (CV_8U, CV_16U, ...).
NV_EXPORT int nv_create(int width, int height, int channels, int depth, Job** out) {
    Job* job         = nullptr;
    const int status = Guard([&] {
        InitOpenCv();
        job           = new Job();
        job->width    = width;
        job->height   = height;
        job->channels = channels;
        job->depth    = depth;
        if (width <= 0 || height <= 0) throw std::runtime_error("Vectorize(mat): empty input");
        job->bgr.create(height, width, CV_8UC3);
        if (channels == 4) job->opaque_mask.create(height, width, CV_8UC1);
    });
    if (status != kOk) {
        delete job;
        job = nullptr;
    }
    *out = job;
    return status;
}

NV_EXPORT void nv_destroy(Job* job) { delete job; }

// Same conversion as PrepareVectorizeInput. Every step is per pixel, so running it on a few
// rows at a time gives the same image without a second full-size copy.
NV_EXPORT int nv_put_rows(Job* job, const void* data, int first_row, int rows) {
    return Guard([&] {
        if (first_row < 0 || rows < 0 || first_row > job->height - rows)
            throw nv::InputError("Row range is outside the image");
        const int type = CV_MAKETYPE(job->depth, job->channels);
        const cv::Mat src(rows, job->width, type, const_cast<void*>(data));
        const cv::Range range(first_row, first_row + rows);
        if (job->channels == 4)
            nv::detail::ExtractOpaqueMask(src, 0).copyTo(job->opaque_mask.rowRange(range));
        nv::detail::EnsureBgr(src, nv::detail::BgraPolicy::DropAlpha)
            .copyTo(job->bgr.rowRange(range));
    });
}

// Color profiles of JPEG files (LoadImageIcc). The result is an IccAction:
//   0  decode the file with IMREAD_UNCHANGED as usual
//   1  try nv_create_from_cmyk_jpeg
//   2  decode with IMREAD_COLOR, fill the job, then call nv_apply_rgb_profile
// When step 1 or 2 fails, decode with IMREAD_UNCHANGED.
NV_EXPORT int nv_jpeg_icc_action(const uint8_t* data, size_t size) {
    lumina::IccAction action = lumina::IccAction::kNone;
    const int status         = Guard([&] { lumina::ReadJpegIcc(data, size, action); });
    return status == kOk ? static_cast<int>(action) : -status;
}

// Sets *out to null when the file cannot be converted. Errors are returned, as LoadImageIcc throws them.
NV_EXPORT int nv_create_from_cmyk_jpeg(const uint8_t* data, size_t size, Job** out) {
    *out = nullptr;
    return Guard([&] {
        InitOpenCv();
        lumina::IccAction action;
        const std::vector<uint8_t> icc = lumina::ReadJpegIcc(data, size, action);
        cv::Mat bgr                    = lumina::ConvertCmykJpeg(data, size, icc);
        if (bgr.empty()) return;
        Job* job      = new Job();
        job->width    = bgr.cols;
        job->height   = bgr.rows;
        job->channels = 3;
        job->bgr      = std::move(bgr);
        *out          = job;
    });
}

NV_EXPORT int nv_apply_rgb_profile(Job* job, const uint8_t* data, size_t size, int* applied) {
    return Guard([&] {
        lumina::IccAction action;
        const std::vector<uint8_t> icc = lumina::ReadJpegIcc(data, size, action);
        cv::Mat bgr                    = lumina::ConvertRgb(job->bgr, icc);
        *applied                       = bgr.empty() ? 0 : 1;
        if (!bgr.empty()) job->bgr = std::move(bgr);
    });
}

NV_EXPORT int nv_width(const Job* job) { return job->width; }
NV_EXPORT int nv_height(const Job* job) { return job->height; }

// Consumes the image. On macOS the desktop app runs each job in a new process (see
// _DARWIN_DEFAULT_MAX_TASKS_PER_CHILD), so k-means starts from OpenCV's initial RNG state.
NV_EXPORT int nv_run(Job* job, const double* params) {
    return Guard([&] {
        cv::theRNG() = cv::RNG();
        job->result  = nv::detail::RunPipeline(std::move(job->bgr), ReadConfig(params),
                                               std::move(job->opaque_mask));
        job->bgr.release();
        job->opaque_mask.release();
        job->palette.clear();
        for (const nv::Rgb& color : job->result.palette) {
            uint8_t r, g, b;
            color.ToRgb255(r, g, b);
            job->palette.insert(job->palette.end(), {r, g, b});
        }
    });
}

NV_EXPORT const char* nv_svg(const Job* job) { return job->result.svg_content.data(); }
NV_EXPORT size_t nv_svg_size(const Job* job) { return job->result.svg_content.size(); }
NV_EXPORT int nv_num_shapes(const Job* job) { return job->result.num_shapes; }
NV_EXPORT int nv_num_colors(const Job* job) { return job->result.resolved_num_colors; }
NV_EXPORT const uint8_t* nv_palette(const Job* job) { return job->palette.data(); }
NV_EXPORT size_t nv_palette_size(const Job* job) { return job->palette.size() / 3; }

#ifdef __EMSCRIPTEN__
NV_EXPORT size_t nv_heap_size() { return emscripten_get_heap_size(); }
#endif
