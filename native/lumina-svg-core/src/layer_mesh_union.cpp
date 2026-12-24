#include "layer_mesh_internal.h"
#include "canonical_boundary.h"

#include <algorithm>
#include <cmath>
#include <limits>
#include <stdexcept>
#include <tuple>
#include <unordered_map>

namespace lumina_svg_core::detail {
namespace {

using Clipper2Lib::Path64;
using Clipper2Lib::Paths64;
using Clipper2Lib::Point64;

struct PointHash {
    size_t operator()(const Point64& p) const noexcept {
        uint64_t h1 = static_cast<uint64_t>(p.x) * 0x9e3779b97f4a7c15ULL;
        uint64_t h2 = static_cast<uint64_t>(p.y) * 0xbf58476d1ce4e5b9ULL;
        return static_cast<size_t>(h1 ^ (h2 >> 1) ^ (h2 << 13));
    }
};

struct DirEdge {
    Point64 u;
    Point64 v;
    Point64 min_pt;
    Point64 max_pt;
    bool forward;
};

bool pointLess(const Point64& a, const Point64& b) {
    return a.x < b.x || (a.x == b.x && a.y < b.y);
}

struct BBox {
    int64_t minx, miny, maxx, maxy;
};

BBox computeBBox(const Path64& p) {
    BBox b{std::numeric_limits<int64_t>::max(), std::numeric_limits<int64_t>::max(),
           std::numeric_limits<int64_t>::min(), std::numeric_limits<int64_t>::min()};
    for (const auto& pt : p) {
        if (pt.x < b.minx) b.minx = pt.x;
        if (pt.y < b.miny) b.miny = pt.y;
        if (pt.x > b.maxx) b.maxx = pt.x;
        if (pt.y > b.maxy) b.maxy = pt.y;
    }
    return b;
}

void extractPolygonsFromNode(
    const lumina::canonical::CanonicalNode<int64_t>& node,
    std::vector<IntPolygon>& out) {
    for (const auto& child : node.children) {
        if (!child->is_hole && !child->path.empty()) {
            IntPolygon poly;
            poly.exterior = child->path;
            for (const auto& hole : child->children) {
                if (hole->is_hole && !hole->path.empty())
                    poly.holes.push_back(hole->path);
            }
            out.push_back(std::move(poly));
        }
        extractPolygonsFromNode(*child, out);
    }
}

bool tryFastEdgeCancel(
    const std::vector<const IntPolygon*>& inputs,
    std::vector<IntPolygon>& out) {
    std::vector<DirEdge> edges;
    int64_t expected_area = 0;

    for (const IntPolygon* poly : inputs) {
        auto addRing = [&](const Path64& raw, bool is_ext) {
            Path64 r = cleanRing(raw, false);
            if (r.size() < 3) return true;
            int64_t a = signedTwiceArea(r);
            if (a == 0) return false;
            if ((a > 0) != is_ext) {
                std::reverse(r.begin(), r.end());
                a = -a;
            }
            expected_area += a;
            for (size_t i = 0; i < r.size(); ++i) {
                const Point64& u = r[i];
                const Point64& v = r[(i + 1) % r.size()];
                bool fwd = pointLess(u, v);
                edges.push_back({u, v, fwd ? u : v, fwd ? v : u, fwd});
            }
            return true;
        };
        if (!addRing(poly->exterior, true)) return false;
        for (const auto& h : poly->holes) {
            if (!addRing(h, false)) return false;
        }
    }
    if (edges.empty()) {
        out.clear();
        return true;
    }

    std::sort(edges.begin(), edges.end(), [](const DirEdge& a, const DirEdge& b) {
        if (a.min_pt != b.min_pt) return pointLess(a.min_pt, b.min_pt);
        if (a.max_pt != b.max_pt) return pointLess(a.max_pt, b.max_pt);
        return a.forward < b.forward;
    });

    std::vector<std::pair<Point64, Point64>> remaining;
    remaining.reserve(edges.size());
    size_t i = 0;
    while (i < edges.size()) {
        size_t j = i + 1;
        while (j < edges.size() &&
               edges[j].min_pt == edges[i].min_pt &&
               edges[j].max_pt == edges[i].max_pt) {
            ++j;
        }
        size_t fwd_cnt = 0, bwd_cnt = 0;
        for (size_t k = i; k < j; ++k) {
            if (edges[k].forward) ++fwd_cnt;
            else ++bwd_cnt;
        }
        if (fwd_cnt > bwd_cnt) {
            if (fwd_cnt - bwd_cnt > 1) return false;
            remaining.emplace_back(edges[i].min_pt, edges[i].max_pt);
        } else if (bwd_cnt > fwd_cnt) {
            if (bwd_cnt - fwd_cnt > 1) return false;
            remaining.emplace_back(edges[i].max_pt, edges[i].min_pt);
        }
        i = j;
    }

    if (remaining.empty()) return false;

    std::unordered_map<Point64, size_t, PointHash> next_edge;
    std::unordered_map<Point64, int, PointHash> in_deg;
    next_edge.reserve(remaining.size());
    in_deg.reserve(remaining.size());
    for (size_t idx = 0; idx < remaining.size(); ++idx) {
        if (!next_edge.emplace(remaining[idx].first, idx).second) return false;
        in_deg[remaining[idx].second] += 1;
    }
    for (const auto& [pt, idx] : next_edge) {
        auto it = in_deg.find(pt);
        if (it == in_deg.end() || it->second != 1) return false;
    }

    std::vector<bool> used(remaining.size(), false);
    std::vector<Path64> exteriors;
    std::vector<Path64> holes;
    int64_t actual_area = 0;

    for (size_t start = 0; start < remaining.size(); ++start) {
        if (used[start]) continue;
        Path64 cycle;
        size_t cur = start;
        while (!used[cur]) {
            used[cur] = true;
            cycle.push_back(remaining[cur].first);
            auto it = next_edge.find(remaining[cur].second);
            if (it == next_edge.end()) return false;
            cur = it->second;
        }
        if (cur != start || cycle.size() < 3) return false;
        cycle = cleanRing(cycle, true);
        if (cycle.size() < 3) return false;
        int64_t a = signedTwiceArea(cycle);
        if (a == 0) return false;
        actual_area += a;
        if (a > 0) exteriors.push_back(std::move(cycle));
        else holes.push_back(std::move(cycle));
    }

    if (actual_area != expected_area || exteriors.empty()) return false;

    std::vector<IntPolygon> result(exteriors.size());
    std::vector<BBox> ext_boxes(exteriors.size());
    std::vector<int64_t> ext_areas(exteriors.size());
    for (size_t e = 0; e < exteriors.size(); ++e) {
        result[e].exterior = std::move(exteriors[e]);
        ext_boxes[e] = computeBBox(result[e].exterior);
        ext_areas[e] = signedTwiceArea(result[e].exterior);
    }
    for (size_t a = 0; a < ext_boxes.size(); ++a) {
        for (size_t b = a + 1; b < ext_boxes.size(); ++b) {
            if (ext_boxes[a].minx < ext_boxes[b].maxx && ext_boxes[b].minx < ext_boxes[a].maxx &&
                ext_boxes[a].miny < ext_boxes[b].maxy && ext_boxes[b].miny < ext_boxes[a].maxy) {
                return false;
            }
        }
    }

    for (auto& h : holes) {
        if (result.size() == 1) {
            result[0].holes.push_back(std::move(h));
            continue;
        }
        BBox hb = computeBBox(h);
        size_t best_ext = std::numeric_limits<size_t>::max();
        int64_t best_area = std::numeric_limits<int64_t>::max();
        for (size_t e = 0; e < result.size(); ++e) {
            if (hb.minx < ext_boxes[e].minx || hb.maxx > ext_boxes[e].maxx ||
                hb.miny < ext_boxes[e].miny || hb.maxy > ext_boxes[e].maxy) {
                continue;
            }
            if (ext_areas[e] < best_area &&
                Clipper2Lib::PointInPolygon(h[0], result[e].exterior) !=
                    Clipper2Lib::PointInPolygonResult::IsOutside) {
                best_area = ext_areas[e];
                best_ext = e;
            }
        }
        if (best_ext == std::numeric_limits<size_t>::max()) return false;
        result[best_ext].holes.push_back(std::move(h));
    }

    out = std::move(result);
    return true;
}

} // namespace

int64_t signedTwiceArea(const Path64& ring) {
    int64_t sum = 0;
    const size_t n = ring.size();
    for (size_t i = 0; i < n; ++i) {
        const auto& a = ring[i];
        const auto& b = ring[(i + 1) % n];
        sum += a.x * b.y - a.y * b.x;
    }
    return sum;
}

Path64 cleanRing(const Path64& raw, bool remove_collinear) {
    Path64 out;
    out.reserve(raw.size());
    for (const auto& pt : raw) {
        if (out.empty() || out.back() != pt) out.push_back(pt);
    }
    if (out.size() > 1 && out.front() == out.back()) out.pop_back();
    if (!remove_collinear || out.size() <= 3) return out;

    bool changed = true;
    while (changed && out.size() > 3) {
        changed = false;
        Path64 next;
        next.reserve(out.size());
        const size_t n = out.size();
        for (size_t i = 0; i < n; ++i) {
            const auto& prev = out[(i + n - 1) % n];
            const auto& cur = out[i];
            const auto& fol = out[(i + 1) % n];
            const Point64 in_v{cur.x - prev.x, cur.y - prev.y};
            const Point64 out_v{fol.x - cur.x, fol.y - cur.y};
            const int64_t dot = (cur.x - prev.x) * (cur.x - fol.x) +
                                (cur.y - prev.y) * (cur.y - fol.y);
            if (lumina::canonical::Domain<int64_t>::CrossIsZero(in_v, out_v) &&
                dot <= 0 && (n - (i - next.size()) > 3)) {
                changed = true;
                continue;
            }
            next.push_back(cur);
        }
        if (next.size() >= 3) out = std::move(next);
        else break;
    }
    return out;
}

Path64 canonicalizeRingStart(const Path64& ring) {
    if (ring.empty()) return ring;
    size_t best = 0;
    for (size_t i = 1; i < ring.size(); ++i) {
        if (ring[i].y < ring[best].y ||
            (ring[i].y == ring[best].y && ring[i].x < ring[best].x)) {
            best = i;
        }
    }
    if (best == 0) return ring;
    Path64 out;
    out.reserve(ring.size());
    out.insert(out.end(), ring.begin() + best, ring.end());
    out.insert(out.end(), ring.begin(), ring.begin() + best);
    return out;
}

void orientAndCanonicalizePolygon(IntPolygon& poly, bool remove_collinear) {
    poly.exterior = cleanRing(poly.exterior, remove_collinear);
    if (poly.exterior.size() < 3)
        throw std::runtime_error("Vector canonical ring collapsed below three points");
    int64_t area = signedTwiceArea(poly.exterior);
    if (area == 0) throw std::runtime_error("Vector canonical ring has zero signed area");
    if (area < 0) std::reverse(poly.exterior.begin(), poly.exterior.end());
    poly.exterior = canonicalizeRingStart(poly.exterior);

    for (auto& hole : poly.holes) {
        hole = cleanRing(hole, remove_collinear);
        if (hole.size() < 3)
            throw std::runtime_error("Vector canonical hole collapsed below three points");
        int64_t h_area = signedTwiceArea(hole);
        if (h_area == 0) throw std::runtime_error("Vector canonical hole has zero signed area");
        if (h_area > 0) std::reverse(hole.begin(), hole.end());
        hole = canonicalizeRingStart(hole);
    }
}

MergeResult mergeGroupPolygons(
    const std::vector<const IntPolygon*>& inputs,
    bool allow_overlap) {
    MergeResult res;
    if (inputs.empty()) return res;

    if (!allow_overlap && inputs.size() == 1) {
        IntPolygon copy = *inputs[0];
        orientAndCanonicalizePolygon(copy, true);
        res.polygons.push_back(std::move(copy));
        res.used_fast_path = true;
        return res;
    }

    if (!allow_overlap) {
        std::vector<IntPolygon> fast_out;
        if (tryFastEdgeCancel(inputs, fast_out)) {
            for (auto& p : fast_out) orientAndCanonicalizePolygon(p, true);
            res.polygons = std::move(fast_out);
            res.used_fast_path = true;
            return res;
        }
    }

    Paths64 subject;
    for (const IntPolygon* poly : inputs) {
        Path64 ext = cleanRing(poly->exterior, false);
        if (ext.size() >= 3) {
            if (signedTwiceArea(ext) < 0) std::reverse(ext.begin(), ext.end());
            subject.push_back(std::move(ext));
        }
        for (const auto& h : poly->holes) {
            Path64 hole = cleanRing(h, false);
            if (hole.size() >= 3) {
                if (signedTwiceArea(hole) > 0) std::reverse(hole.begin(), hole.end());
                subject.push_back(std::move(hole));
            }
        }
    }

    Clipper2Lib::Clipper64 clipper;
    clipper.PreserveCollinear(true);
    clipper.AddSubject(subject);
    Clipper2Lib::PolyTree64 tree;
    if (!clipper.Execute(Clipper2Lib::ClipType::Union,
                         Clipper2Lib::FillRule::NonZero, tree)) {
        throw std::runtime_error("Clipper2 NonZero group union failed");
    }

    const auto paths = lumina::canonical::PolyTreePaths<int64_t>(tree);
    lumina::canonical::CanonicalNode<int64_t> root;
    lumina::canonical::BuildFacesFromNoded<int64_t>(
        lumina::canonical::NodeToGrid<int64_t>(paths), root);
    extractPolygonsFromNode(root, res.polygons);
    for (auto& p : res.polygons) orientAndCanonicalizePolygon(p, true);
    res.used_fast_path = false;
    return res;
}

} // namespace lumina_svg_core::detail
