// SPDX-License-Identifier: AGPL-3.0-only
// Prints one hash for each output of the pipeline (pipeline_stages.cpp and color_segment_stages.cpp).
#pragma once
#include "boundary/boundary_graph.h"
#include "detail/vectorized_shape.h"
#include "preprocess/preprocess.h"
#include "segment/color_segment.h"
#include "segment/slic.h"

#include <cstdint>
#include <cstdio>
#include <vector>

namespace stages {
namespace d = neroued::vectorizer::detail;

struct Hash {
    uint64_t value = 1469598103934665603ull;
    void bytes(const void* data, size_t size) {
        const auto* p = static_cast<const uint8_t*>(data);
        for (size_t i = 0; i < size; ++i) value = (value ^ p[i]) * 1099511628211ull;
    }
    template <class T>
    void add(const T& v) { bytes(&v, sizeof(v)); }
    void mat(const cv::Mat& m) {
        for (const int v : {m.rows, m.cols, m.type()}) add(v);
        for (int r = 0; r < m.rows; ++r) bytes(m.ptr(r), m.cols * m.elemSize());
    }
    template <class T>
    void list(const std::vector<T>& v) {
        add(v.size());
        bytes(v.data(), v.size() * sizeof(T));
    }
};

inline void print(const char* name, const Hash& h, size_t size) {
    std::printf("STAGE %s size=%zu %016llx\n", name, size, static_cast<unsigned long long>(h.value));
}
inline cv::Mat show(const char* name, cv::Mat m) {
    Hash h;
    h.mat(m);
    print(name, h, m.total());
    return m;
}
inline d::PreprocessResult show(const char*, d::PreprocessResult r) {
    show("preprocess", r.bgr);
    show("preprocess-unsmoothed", r.unsmoothed_bgr);
    return r;
}
inline void show(const char* name, const cv::Mat& labels, const std::vector<cv::Vec3f>& centers) {
    Hash h;
    h.mat(labels);
    print(name, h, labels.total());
    h = Hash();
    h.list(centers);
    std::printf("CENTERS %s count=%zu %016llx\n", name, centers.size(), static_cast<unsigned long long>(h.value));
}
inline d::SegmentationResult show(const char* name, d::SegmentationResult r) {
    show(name, r.labels, r.centers_lab);
    return r;
}
inline d::SlicResult show(const char* name, d::SlicResult r) {
    show(name, r.labels, r.centers);
    return r;
}
inline std::vector<neroued::vectorizer::Rgb> show(const char* name, std::vector<neroued::vectorizer::Rgb> palette) {
    Hash h;
    for (const auto& color : palette) {
        uint8_t rgb[3];
        color.ToRgb255(rgb[0], rgb[1], rgb[2]);
        h.bytes(rgb, 3);
    }
    print(name, h, palette.size());
    return palette;
}
inline void show(const char* name, const d::BoundaryGraph& graph) {
    Hash h;
    for (const auto& node : graph.nodes) {
        h.add(node.position.x), h.add(node.position.y);
        h.list(node.edge_ids);
    }
    for (const auto& edge : graph.edges) {
        for (const int v : {edge.node_start, edge.node_end, edge.label_left, edge.label_right}) h.add(v);
        for (const auto& p : edge.points) h.add(p.x), h.add(p.y);
    }
    print(name, h, graph.edges.size());
}
inline void show(const char* name, const std::vector<d::VectorizedShape>& shapes) {
    Hash h;
    for (const auto& shape : shapes) {
        uint8_t rgb[3];
        shape.color.ToRgb255(rgb[0], rgb[1], rgb[2]);
        h.bytes(rgb, 3);
        h.add(shape.area), h.add(shape.is_stroke), h.add(shape.stroke_width);
        for (const auto& contour : shape.contours) {
            h.add(contour.segments.size());
            for (const auto& s : contour.segments) {
                for (const auto& p : {s.p0, s.p1, s.p2, s.p3}) h.add(p.x), h.add(p.y);
            }
        }
    }
    print(name, h, shapes.size());
}
} // namespace stages
