// SPDX-License-Identifier: AGPL-3.0-only
// The unchanged pipeline.cpp, but every step prints a hash of its output. Used instead of pipeline.cpp.
//
//   pipeline_stages <pixels> <width> <height> <channels> <threads or default> <svg file> <23 parameters>
//
// This can be linked to the wheel's OpenCV (only run that in the oracle's sandbox) or to ours. Its steps only stand
// for the wheel's if the final SVG is also the same as the wheel's with that thread count.
#include "boundary/aa_detector.h"
#include "boundary/boundary_graph.h"
#include "boundary/subpixel_refine.h"
#include "contour/assembly.h"
#include "contour/thin_line.h"
#include "curve/bezier.h"
#include "detail/cv_utils.h"
#include "output/shape_merge.h"
#include "output/svg_writer.h"
#include "pipeline.h"
#include "preprocess/preprocess.h"
#include "segment/color_segment.h"
#include "segment/morphology.h"
#include "stages.h"
#include "trace/coverage.h"
#include "trace/potrace.h"

#include <opencv2/core/utility.hpp>
#include <opencv2/imgproc.hpp>

#include <cstdlib>
#include <string>

#define PreprocessForVectorize(...) stages::show("preprocess", PreprocessForVectorize(__VA_ARGS__))
#define ComputeEdgeMap(...) stages::show("edge_map", ComputeEdgeMap(__VA_ARGS__))
#define BgrToLab(...) stages::show("lab", BgrToLab(__VA_ARGS__))
#define SegmentMultiColor(...) stages::show("segment", SegmentMultiColor(__VA_ARGS__))
#define SegmentBinary(...) stages::show("segment_binary", SegmentBinary(__VA_ARGS__))
#define ComputePalette(...) stages::show("palette", ComputePalette(__VA_ARGS__))
#define RefineLabelsBoundary(labels, ...) \
    (RefineLabelsBoundary(labels, __VA_ARGS__), (void)stages::show("refine", labels))
#define MergeSmallComponents(labels, lab, centers, ...) \
    (MergeSmallComponents(labels, lab, centers, __VA_ARGS__), stages::show("merge_small", labels, centers))
#define MorphologicalCleanup(labels, ...) \
    (MorphologicalCleanup(labels, __VA_ARGS__), (void)stages::show("morphology", labels))
#define AssembleContoursFromGraph(graph, ...) \
    (stages::show("boundary_graph", graph), AssembleContoursFromGraph(graph, __VA_ARGS__))
#define MergeAdjacentSameColorShapes(shapes) \
    (stages::show("shapes", shapes), MergeAdjacentSameColorShapes(shapes), stages::show("shapes_merged", shapes))
#define ApplyCoverageGuard(shapes, ...) \
    (ApplyCoverageGuard(shapes, __VA_ARGS__), stages::show("shapes_coverage", shapes))
#define WriteSvg(shapes, ...) (stages::show("shapes_final", shapes), WriteSvg(shapes, __VA_ARGS__))
#include "pipeline.cpp"
#undef PreprocessForVectorize
#undef BgrToLab

#include "binding.cpp"

static int fail() {
    std::fprintf(stderr, "failed: %s\n", nv_error());
    return 1;
}

int main(int argc, char** argv) {
    if (argc != 7 + 23) return 2;
    const int width = std::atoi(argv[2]), height = std::atoi(argv[3]), channels = std::atoi(argv[4]);
    const std::string threads = argv[5];
    std::vector<uint8_t> pixels(static_cast<size_t>(width) * height * channels);
    FILE* input = std::fopen(argv[1], "rb");
    if (!input || std::fread(pixels.data(), 1, pixels.size(), input) != pixels.size()) return 2;
    std::fclose(input);
    double params[23];
    for (int i = 0; i < 23; ++i) params[i] = std::atof(argv[7 + i]);
    Job* job = nullptr;
    if (nv_create(width, height, channels, CV_8U, &job)) return fail();
    cv::setNumThreads(threads == "default" ? -1 : std::atoi(threads.c_str())); // nv_create sets 1
    std::printf("threads=%d\n", cv::getNumThreads());
    if (nv_put_rows(job, pixels.data(), 0, height) || nv_run(job, params)) return fail();
    FILE* output = std::fopen(argv[6], "wb");
    if (!output || std::fwrite(nv_svg(job), 1, nv_svg_size(job), output) != nv_svg_size(job) || std::fclose(output)) return 2;
    std::printf("STAGE svg size=%zu\n", nv_svg_size(job));
    nv_destroy(job);
    return 0;
}
