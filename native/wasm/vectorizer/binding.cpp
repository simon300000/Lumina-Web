// SPDX-License-Identifier: AGPL-3.0-only
// C ABI for neroued_vectorizer 0.3.0: pixels (or an encoded GIF) in, SVG out. It replaces
// src/vectorizer.cpp and src/logging.cpp.
#include "detail/icc_utils.h"
#include "detail/log.h"
#include "pipeline.h"

#include <neroued/vectorizer/error.h>

#include <opencv2/core.hpp>
#include <opencv2/core/utility.hpp>
#include <opencv2/imgcodecs.hpp>

#include <cstdint>
#include <memory>
#include <new>
#include <stdexcept>
#include <string>
#include <utility>
#include <vector>

#include <emscripten/emscripten.h>
#define NV_EXPORT extern "C" EMSCRIPTEN_KEEPALIVE

namespace nv = neroued::vectorizer;

namespace {

// The Python exception each failure becomes in the desktop binding. cv::Mat reports a failed
// allocation as cv::Exception (RuntimeError), but pybind11 turns std::bad_alloc into MemoryError.
enum Status : int { kOk = 0, kValueError = 1, kOSError = 2, kRuntimeError = 3, kMemoryError = 4 };

struct Job {
    cv::Mat image;
    nv::VectorizerResult result;
    std::vector<uint8_t> palette;
};

std::string g_error;
cv::Mat g_decoded;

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

// Same order as VectorizerConfig (config.h) and VECTORIZER_FIELDS in web/src/wasm/vectorizer.ts.
nv::VectorizerConfig ReadConfig(const double* p) {
    nv::VectorizerConfig c;
    c.mode                 = static_cast<nv::TraceMode>(static_cast<int>(*p++));
    c.method               = static_cast<nv::TraceMethod>(static_cast<int>(*p++));
    c.seam_strategy        = static_cast<nv::SeamStrategy>(static_cast<int>(*p++));
    c.palette              = static_cast<nv::PaletteMode>(static_cast<int>(*p++));
    c.max_colors           = static_cast<int>(*p++);
    c.color_detail         = *p++;
    c.threshold            = static_cast<int>(*p++);
    c.path_fidelity        = *p++;
    c.corners              = *p++;
    c.noise_min_area       = static_cast<int>(*p++);
    c.detect_gradients     = *p++ != 0.0;
    c.detect_shapes        = *p++ != 0.0;
    c.snap_curves_to_lines = *p++ != 0.0;
    c.create_fills         = *p++ != 0.0;
    c.create_strokes       = *p++ != 0.0;
    c.max_stroke_width     = *p++;
    c.preserve_alpha       = *p++ != 0.0;
    c.ignore_background    = *p++ != 0.0;
    c.auto_grouping        = *p++ != 0.0;
    c.analytic_polish      = *p++ != 0.0;
    c.refine_face_colors   = *p++ != 0.0;
    c.max_working_dim      = static_cast<int>(*p++);
    c.max_threads          = static_cast<int>(*p++);
    c.compute_quality      = *p++ != 0.0;
    c.max_anchors          = static_cast<int>(*p++);
    return c;
}

} // namespace

cv::Mat lumina::TakeDecodedImage() { return std::exchange(g_decoded, cv::Mat()); }

spdlog::logger& nv::detail::Logger() {
    static spdlog::logger logger;
    return logger;
}

NV_EXPORT const char* nv_error() { return g_error.c_str(); }

// channels: 1 = gray, 3 = BGR, 4 = BGRA (not premultiplied), as returned by IMREAD_UNCHANGED.
// depth: an OpenCV depth (CV_8U, CV_16U, ...). A size of 0 makes a job without an image.
NV_EXPORT int nv_create(int width, int height, int channels, int depth, Job** out) {
    *out = nullptr;
    return Guard([&] {
        auto job = std::make_unique<Job>();
        if (width > 0 && height > 0) job->image.create(height, width, CV_MAKETYPE(depth, channels));
        *out = job.release();
    });
}

NV_EXPORT void nv_destroy(Job* job) { delete job; }

// Copies the pixels in blocks of rows, so that no second full-size buffer is needed.
NV_EXPORT int nv_put_rows(Job* job, const uint8_t* data, int first_row, int rows) {
    return Guard([&] {
        if (first_row < 0 || rows < 0 || first_row > job->image.rows - rows)
            throw nv::InputError("Row range is outside the image");
        cv::Mat(rows, job->image.cols, job->image.type(), const_cast<uint8_t*>(data))
            .copyTo(job->image.rowRange(first_row, first_row + rows));
    });
}

// LoadImageIcc() with the job's pixels as the result of cv::imdecode: applies the ICC profile and
// the EXIF orientation of the file. GIF files are decoded here and need no pixels.
NV_EXPORT int nv_load(Job* job, const uint8_t* data, size_t size) {
    return Guard([&] {
        g_decoded  = std::exchange(job->image, cv::Mat());
        job->image = nv::detail::LoadImageIcc(data, size);
    });
}

NV_EXPORT int nv_run(Job* job, const double* params) {
    return Guard([&] {
        cv::setNumThreads(1);
        const cv::Mat image = std::exchange(job->image, cv::Mat());
        job->result         = nv::detail::RunPipeline(image, ReadConfig(params));
        job->palette.clear();
        for (const nv::Rgb& c : job->result.palette)
            job->palette.insert(job->palette.end(), {c.r, c.g, c.b});
    });
}

// Order shared with vectorizer.ts.
NV_EXPORT void nv_result(const Job* job, double* out) {
    const auto& r = job->result;
    for (double v :
         {static_cast<double>(r.width), static_cast<double>(r.height),
          static_cast<double>(r.resolved_mode), static_cast<double>(r.resolved_method),
          static_cast<double>(r.num_shapes), static_cast<double>(r.num_strokes),
          static_cast<double>(r.num_anchors), static_cast<double>(r.num_regions),
          static_cast<double>(r.num_gradients), static_cast<double>(r.num_primitives),
          static_cast<double>(r.resolved_num_colors), r.uses_alpha_mask ? 1.0 : 0.0, r.elapsed_ms})
        *out++ = v;
}

NV_EXPORT const char* nv_svg(const Job* job) { return job->result.svg.data(); }
NV_EXPORT size_t nv_svg_size(const Job* job) { return job->result.svg.size(); }
NV_EXPORT const uint8_t* nv_palette(const Job* job) { return job->palette.data(); }
NV_EXPORT size_t nv_palette_size(const Job* job) { return job->palette.size() / 3; }
