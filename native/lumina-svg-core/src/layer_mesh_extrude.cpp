#include "layer_mesh_internal.h"
#include "canonical_boundary.h"
#include "lumina_svg_core/third_party/earcut.hpp"

#include <clipper2/clipper.triangulation.h>

#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <limits>
#include <map>
#include <set>
#include <stdexcept>
#include <tuple>
#include <unordered_map>
#include <vector>

namespace lumina_svg_core::detail {
namespace {

using Clipper2Lib::Path64;
using Clipper2Lib::Paths64;
using Clipper2Lib::Point64;

struct PtKey {
    int64_t x, y;
    bool operator==(const PtKey& o) const noexcept { return x == o.x && y == o.y; }
    bool operator<(const PtKey& o) const noexcept {
        return x < o.x || (x == o.x && y < o.y);
    }
};

struct EdgeKey {
    PtKey a, b;
    bool operator==(const EdgeKey& o) const noexcept { return a == o.a && b == o.b; }
    bool operator<(const EdgeKey& o) const noexcept {
        if (!(a == o.a)) return a < o.a;
        return b < o.b;
    }
};

EdgeKey makeCoordEdge(const Point64& p, const Point64& q) {
    PtKey pk{p.x, p.y}, qk{q.x, q.y};
    return (pk < qk) ? EdgeKey{pk, qk} : EdgeKey{qk, pk};
}

int64_t triSignedTwiceArea(const Point64& a, const Point64& b, const Point64& c) {
    return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
}

double f32TriSignedTwiceArea(
    const Point64& a, const Point64& b, const Point64& c, double grid_mm) {
    const double ax = static_cast<double>(static_cast<float>(static_cast<double>(a.x) * grid_mm));
    const double ay = static_cast<double>(static_cast<float>(static_cast<double>(a.y) * grid_mm));
    const double bx = static_cast<double>(static_cast<float>(static_cast<double>(b.x) * grid_mm));
    const double by = static_cast<double>(static_cast<float>(static_cast<double>(b.y) * grid_mm));
    const double cx = static_cast<double>(static_cast<float>(static_cast<double>(c.x) * grid_mm));
    const double cy = static_cast<double>(static_cast<float>(static_cast<double>(c.y) * grid_mm));
    return (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
}

bool pointOnOpenSegment(const Point64& p, const Point64& a, const Point64& b, int64_t& proj) {
    const int64_t dx = b.x - a.x;
    const int64_t dy = b.y - a.y;
    const int64_t rx = p.x - a.x;
    const int64_t ry = p.y - a.y;
    if (!lumina::canonical::Domain<int64_t>::CrossIsZero({rx, ry}, {dx, dy}))
        return false;
    proj = rx * dx + ry * dy;
    const int64_t len2 = dx * dx + dy * dy;
    return proj > 0 && proj < len2;
}

bool segmentsProperlyCrossOrOverlap(
    const Point64& a1, const Point64& a2,
    const Point64& b1, const Point64& b2) {
    if (lumina::canonical::Domain<int64_t>::CrossIsZero(
            {a2.x - a1.x, a2.y - a1.y}, {b2.x - b1.x, b2.y - b1.y})) {
        if (!lumina::canonical::Domain<int64_t>::CrossIsZero(
                {b1.x - a1.x, b1.y - a1.y}, {a2.x - a1.x, a2.y - a1.y}))
            return false;
        const int64_t dx = a2.x - a1.x;
        const int64_t dy = a2.y - a1.y;
        const int64_t len2 = dx * dx + dy * dy;
        const int64_t p1 = (b1.x - a1.x) * dx + (b1.y - a1.y) * dy;
        const int64_t p2 = (b2.x - a1.x) * dx + (b2.y - a1.y) * dy;
        const int64_t lo = std::min(p1, p2);
        const int64_t hi = std::max(p1, p2);
        return std::min(hi, len2) > std::max<int64_t>(lo, 0);
    }
    const int s1 = Clipper2Lib::CrossProductSign(a1, a2, b1);
    const int s2 = Clipper2Lib::CrossProductSign(a1, a2, b2);
    const int s3 = Clipper2Lib::CrossProductSign(b1, b2, a1);
    const int s4 = Clipper2Lib::CrossProductSign(b1, b2, a2);
    return (s1 * s2 < 0) && (s3 * s4 < 0);
}

IntPolygon nodeRingContacts(const IntPolygon& input) {
    if (input.holes.empty()) return input;
    std::vector<Path64> rings;
    rings.reserve(1 + input.holes.size());
    rings.push_back(input.exterior);
    for (const auto& h : input.holes) rings.push_back(h);

    struct Box { int64_t x0, y0, x1, y1; };
    std::vector<Box> boxes(rings.size());
    for (size_t r = 0; r < rings.size(); ++r) {
        Box b{std::numeric_limits<int64_t>::max(), std::numeric_limits<int64_t>::max(),
              std::numeric_limits<int64_t>::min(), std::numeric_limits<int64_t>::min()};
        for (const auto& p : rings[r]) {
            b.x0 = std::min(b.x0, p.x); b.y0 = std::min(b.y0, p.y);
            b.x1 = std::max(b.x1, p.x); b.y1 = std::max(b.y1, p.y);
        }
        boxes[r] = b;
    }

    std::vector<std::set<PtKey>> contacts(rings.size());
    for (size_t i = 0; i < rings.size(); ++i) {
        for (size_t j = i + 1; j < rings.size(); ++j) {
            if (boxes[i].x1 < boxes[j].x0 || boxes[j].x1 < boxes[i].x0 ||
                boxes[i].y1 < boxes[j].y0 || boxes[j].y1 < boxes[i].y0)
                continue;
            const auto& ri = rings[i];
            const auto& rj = rings[j];
            for (size_t a = 0; a < ri.size(); ++a) {
                const Point64& a0 = ri[a];
                const Point64& a1 = ri[(a + 1) % ri.size()];
                const int64_t ax0 = std::min(a0.x, a1.x);
                const int64_t ax1 = std::max(a0.x, a1.x);
                const int64_t ay0 = std::min(a0.y, a1.y);
                const int64_t ay1 = std::max(a0.y, a1.y);
                for (size_t b = 0; b < rj.size(); ++b) {
                    const Point64& b0 = rj[b];
                    const Point64& b1 = rj[(b + 1) % rj.size()];
                    if (ax1 < std::min(b0.x, b1.x) || std::max(b0.x, b1.x) < ax0 ||
                        ay1 < std::min(b0.y, b1.y) || std::max(b0.y, b1.y) < ay0)
                        continue;
                    if (segmentsProperlyCrossOrOverlap(a0, a1, b0, b1))
                        throw std::runtime_error("Vector polygon rings overlap on the writer grid");
                    int64_t proj = 0;
                    if (a0 == b0 || a0 == b1) {
                        contacts[i].insert({a0.x, a0.y});
                        contacts[j].insert({a0.x, a0.y});
                    }
                    if (pointOnOpenSegment(b0, a0, a1, proj)) {
                        contacts[i].insert({b0.x, b0.y});
                        contacts[j].insert({b0.x, b0.y});
                    }
                    if (pointOnOpenSegment(a0, b0, b1, proj)) {
                        contacts[i].insert({a0.x, a0.y});
                        contacts[j].insert({a0.x, a0.y});
                    }
                }
            }
        }
    }

    size_t occ = 0;
    std::set<PtKey> unique_pts;
    for (const auto& c : contacts) {
        occ += c.size();
        unique_pts.insert(c.begin(), c.end());
    }
    const int64_t alias_count = static_cast<int64_t>(occ - unique_pts.size());
    if (alias_count == 0) return input;

    IntPolygon out;
    out.coordinate_alias_count = alias_count;
    for (size_t r = 0; r < rings.size(); ++r) {
        Path64 nr;
        if (contacts[r].empty()) {
            nr = rings[r];
        } else {
            const auto& ring = rings[r];
            for (size_t idx = 0; idx < ring.size(); ++idx) {
                const Point64& s = ring[idx];
                const Point64& e = ring[(idx + 1) % ring.size()];
                nr.push_back(s);
                std::vector<std::pair<int64_t, Point64>> interior;
                for (const auto& ck : contacts[r]) {
                    const Point64 cp{ck.x, ck.y};
                    int64_t proj = 0;
                    if (pointOnOpenSegment(cp, s, e, proj))
                        interior.emplace_back(proj, cp);
                }
                std::sort(interior.begin(), interior.end(),
                          [](const auto& a, const auto& b) { return a.first < b.first; });
                for (const auto& item : interior) nr.push_back(item.second);
            }
        }
        if (r == 0) out.exterior = std::move(nr);
        else out.holes.push_back(std::move(nr));
    }
    orientAndCanonicalizePolygon(out, false);
    return out;
}

using Tri = std::array<uint32_t, 3>;

void expandDegenerateFaces(
    const std::vector<Point64>& pts,
    std::vector<Tri>& faces,
    double grid_mm) {
    const size_t max_repairs = std::max<size_t>(1, faces.size());
    for (size_t rep = 0; rep < max_repairs; ++rep) {
        std::vector<int64_t> iareas(faces.size());
        std::vector<bool> degen(faces.size(), false);
        std::vector<size_t> degen_indices;
        for (size_t f = 0; f < faces.size(); ++f) {
            const auto& t = faces[f];
            iareas[f] = triSignedTwiceArea(pts[t[0]], pts[t[1]], pts[t[2]]);
            double fa = f32TriSignedTwiceArea(pts[t[0]], pts[t[1]], pts[t[2]], grid_mm);
            if (iareas[f] == 0 || fa == 0.0) {
                degen[f] = true;
                degen_indices.push_back(f);
            }
        }
        if (degen_indices.empty()) return;

        bool repaired = false;
        for (auto it = degen_indices.rbegin(); it != degen_indices.rend(); ++it) {
            const size_t zidx = *it;
            const Tri zf = faces[zidx];
            if (zf[0] == zf[1] || zf[1] == zf[2] || zf[2] == zf[0])
                throw std::runtime_error("Vector canonical cap has an index-degenerate ear");

            for (int mp = 0; mp < 3 && !repaired; ++mp) {
                const uint32_t mid = zf[mp];
                const uint32_t first = zf[(mp + 1) % 3];
                const uint32_t second = zf[(mp + 2) % 3];
                const int64_t dot = (pts[mid].x - pts[first].x) * (pts[mid].x - pts[second].x) +
                                    (pts[mid].y - pts[first].y) * (pts[mid].y - pts[second].y);
                if (dot > 0) continue;

                for (size_t adj = 0; adj < faces.size(); ++adj) {
                    if (adj == zidx || degen[adj]) continue;
                    const Tri& af = faces[adj];
                    int match = 0;
                    uint32_t opp = 0;
                    for (uint32_t v : af) {
                        if (v == first || v == second) ++match;
                        else opp = v;
                    }
                    if (match != 2) continue;

                    Tri r0{first, mid, opp};
                    Tri r1{mid, second, opp};
                    int64_t a0 = triSignedTwiceArea(pts[r0[0]], pts[r0[1]], pts[r0[2]]);
                    int64_t a1 = triSignedTwiceArea(pts[r1[0]], pts[r1[1]], pts[r1[2]]);
                    double fa0 = f32TriSignedTwiceArea(pts[r0[0]], pts[r0[1]], pts[r0[2]], grid_mm);
                    double fa1 = f32TriSignedTwiceArea(pts[r1[0]], pts[r1[1]], pts[r1[2]], grid_mm);
                    int64_t exp_a = std::abs(iareas[adj]) + std::abs(iareas[zidx]);
                    if (a0 != 0 && a1 != 0 && fa0 != 0.0 && fa1 != 0.0 &&
                        std::abs(a0) + std::abs(a1) == exp_a) {
                        faces[zidx] = r0;
                        faces[adj] = r1;
                        repaired = true;
                        break;
                    }
                }
            }
            if (repaired) break;
        }
        if (!repaired) {
            const size_t zidx = degen_indices.front();
            if (iareas[zidx] != 0)
                throw std::runtime_error("Vector cap contains an unrepresentable float32 ear");
            faces.erase(faces.begin() + static_cast<ptrdiff_t>(zidx));
            if (faces.empty())
                throw std::runtime_error("Vector canonical cap contains no positive-area triangles");
        }
    }
    throw std::runtime_error("Vector canonical cap has too many degenerate ears");
}

std::vector<uint32_t> straightRingChain(
    const std::vector<Point64>& pts,
    const std::vector<size_t>& ring_starts,
    const std::vector<size_t>& ring_ends,
    uint32_t start_idx,
    uint32_t end_idx) {
    const Point64& s_pt = pts[start_idx];
    const Point64& e_pt = pts[end_idx];
    const Point64 delta{e_pt.x - s_pt.x, e_pt.y - s_pt.y};
    const int64_t len2 = delta.x * delta.x + delta.y * delta.y;

    for (size_t r = 0; r < ring_starts.size(); ++r) {
        const size_t rs = ring_starts[r];
        const size_t re = ring_ends[r];
        const size_t rlen = re - rs;
        std::vector<size_t> s_pos, e_pos;
        for (size_t i = 0; i < rlen; ++i) {
            if (pts[rs + i] == s_pt) s_pos.push_back(i);
            if (pts[rs + i] == e_pt) e_pos.push_back(i);
        }
        for (size_t sp : s_pos) {
            for (size_t ep : e_pos) {
                if (sp == ep) continue;
                for (int dir : {1, -1}) {
                    const size_t clen = ((dir > 0 ? (ep + rlen - sp) : (sp + rlen - ep)) % rlen) + 1;
                    if (clen <= 2) continue;
                    std::vector<uint32_t> cand;
                    cand.reserve(clen);
                    bool ok = true;
                    int64_t prev_proj = -1;
                    for (size_t k = 0; k < clen; ++k) {
                        const size_t off = (dir > 0) ? (sp + k) % rlen : (sp + rlen - (k % rlen)) % rlen;
                        const size_t idx = rs + off;
                        const Point64 rel{pts[idx].x - s_pt.x, pts[idx].y - s_pt.y};
                        if (!lumina::canonical::Domain<int64_t>::CrossIsZero(rel, delta)) {
                            ok = false; break;
                        }
                        const int64_t proj = rel.x * delta.x + rel.y * delta.y;
                        if (proj < 0 || proj > len2 || (k > 0 && proj <= prev_proj)) {
                            ok = false; break;
                        }
                        prev_proj = proj;
                        cand.push_back(static_cast<uint32_t>(idx));
                    }
                    if (ok) return cand;
                }
            }
        }
    }
    return {};
}

void restoreNodedCapBoundary(
    const std::vector<Point64>& pts,
    std::vector<Tri>& faces,
    const std::vector<size_t>& ring_starts,
    const std::vector<size_t>& ring_ends,
    double grid_mm) {
    expandDegenerateFaces(pts, faces, grid_mm);
    std::set<EdgeKey> expected_keys;
    for (size_t r = 0; r < ring_starts.size(); ++r) {
        const size_t rs = ring_starts[r];
        const size_t re = ring_ends[r];
        for (size_t i = rs; i < re; ++i) {
            size_t nxt = (i + 1 < re) ? (i + 1) : rs;
            expected_keys.insert(makeCoordEdge(pts[i], pts[nxt]));
        }
    }

    for (size_t iter = 0; iter <= pts.size(); ++iter) {
        std::map<std::pair<uint32_t, uint32_t>, int> edge_counts;
        for (const auto& t : faces) {
            for (int k = 0; k < 3; ++k) {
                uint32_t u = t[k], v = t[(k + 1) % 3];
                if (u > v) std::swap(u, v);
                edge_counts[{u, v}] += 1;
            }
        }
        std::pair<uint32_t, uint32_t> bad{0, 0};
        bool found_bad = false;
        for (const auto& [ek, cnt] : edge_counts) {
            if (cnt == 1 &&
                expected_keys.find(makeCoordEdge(pts[ek.first], pts[ek.second])) == expected_keys.end()) {
                bad = ek;
                found_bad = true;
                break;
            }
        }
        if (!found_bad) return;

        auto chain = straightRingChain(pts, ring_starts, ring_ends, bad.first, bad.second);
        if (chain.empty())
            throw std::runtime_error(
                "Vector canonical cap introduced a non-ring boundary edge: (" +
                std::to_string(bad.first) + "," + std::to_string(bad.second) + ") (" +
                std::to_string(pts[bad.first].x) + "," + std::to_string(pts[bad.first].y) + ")->(" +
                std::to_string(pts[bad.second].x) + "," + std::to_string(pts[bad.second].y) + ")");

        size_t owner = std::numeric_limits<size_t>::max();
        for (size_t f = 0; f < faces.size(); ++f) {
            int m = 0;
            for (uint32_t v : faces[f]) {
                if (v == bad.first || v == bad.second) ++m;
            }
            if (m == 2) {
                if (owner != std::numeric_limits<size_t>::max())
                    throw std::runtime_error("Vector canonical cap boundary edge has ambiguous ownership");
                owner = f;
            }
        }
        if (owner == std::numeric_limits<size_t>::max())
            throw std::runtime_error("Vector canonical cap boundary edge missing owner");

        uint32_t opp = 0;
        for (uint32_t v : faces[owner]) {
            if (v != bad.first && v != bad.second) { opp = v; break; }
        }
        std::vector<Tri> repl;
        repl.reserve(chain.size() - 1);
        for (size_t k = 0; k + 1 < chain.size(); ++k)
            repl.push_back({chain[k], chain[k + 1], opp});
        faces.erase(faces.begin() + static_cast<ptrdiff_t>(owner));
        faces.insert(faces.begin() + static_cast<ptrdiff_t>(owner), repl.begin(), repl.end());
    }
    throw std::runtime_error("Vector canonical cap could not restore all ring nodes");
}

void splitCoincidentCapFans(
    const std::vector<Point64>& pts,
    std::vector<Tri>& faces,
    int64_t expected_alias_count) {
    std::map<PtKey, std::vector<uint32_t>> groups;
    for (uint32_t i = 0; i < pts.size(); ++i)
        groups[{pts[i].x, pts[i].y}].push_back(i);

    int64_t actual_aliases = 0;
    for (const auto& [k, aliases] : groups)
        actual_aliases += static_cast<int64_t>(aliases.size() - 1);
    if (actual_aliases != expected_alias_count)
        throw std::runtime_error("Vector cap coordinate aliases differ from its rings");

    for (const auto& [k, aliases] : groups) {
        if (aliases.size() <= 1) continue;
        const uint32_t rep = aliases[0];
        for (auto& t : faces) {
            for (uint32_t& v : t) {
                for (size_t a = 1; a < aliases.size(); ++a) {
                    if (v == aliases[a]) { v = rep; break; }
                }
            }
        }
        std::vector<size_t> incident;
        for (size_t f = 0; f < faces.size(); ++f) {
            if (faces[f][0] == rep || faces[f][1] == rep || faces[f][2] == rep)
                incident.push_back(f);
        }
        if (incident.empty())
            throw std::runtime_error("Vector cap omitted a coincident boundary vertex");

        std::unordered_map<uint32_t, std::vector<size_t>> nbr_faces;
        std::unordered_map<size_t, std::array<uint32_t, 2>> face_nbrs;
        for (size_t f : incident) {
            std::array<uint32_t, 2> nb{};
            int c = 0;
            for (uint32_t v : faces[f]) {
                if (v != rep) {
                    if (c >= 2) throw std::runtime_error("Vector cap has a degenerate contact fan");
                    nb[c++] = v;
                }
            }
            if (c != 2) throw std::runtime_error("Vector cap has a degenerate contact fan");
            face_nbrs[f] = nb;
            nbr_faces[nb[0]].push_back(f);
            nbr_faces[nb[1]].push_back(f);
        }

        std::set<size_t> rem(incident.begin(), incident.end());
        std::vector<std::vector<size_t>> comps;
        while (!rem.empty()) {
            std::vector<size_t> stack{*rem.begin()};
            rem.erase(rem.begin());
            std::vector<size_t> comp;
            while (!stack.empty()) {
                size_t cur = stack.back();
                stack.pop_back();
                comp.push_back(cur);
                for (uint32_t nv : face_nbrs[cur]) {
                    for (size_t adj : nbr_faces[nv]) {
                        if (rem.erase(adj)) stack.push_back(adj);
                    }
                }
            }
            std::sort(comp.begin(), comp.end());
            comps.push_back(std::move(comp));
        }
        std::sort(comps.begin(), comps.end(),
                  [](const auto& a, const auto& b) { return a[0] < b[0]; });
        if (comps.size() != aliases.size())
            throw std::runtime_error("Vector cap contact fans do not match boundary occurrences");
        for (size_t a = 0; a < aliases.size(); ++a) {
            for (size_t f : comps[a]) {
                for (uint32_t& v : faces[f]) {
                    if (v == rep) v = aliases[a];
                }
            }
        }
    }
}

void triangulateAndValidateCap(
    const std::vector<Point64>& pts,
    const std::vector<Path64>& rings,
    const std::vector<size_t>& ring_starts,
    const std::vector<size_t>& ring_ends,
    double grid_mm,
    int64_t expected_twice_area,
    int64_t alias_count,
    int64_t expected_cap_count,
    bool use_earcut,
    std::vector<Tri>& cap_faces,
    std::vector<std::pair<uint32_t, uint32_t>>& boundary_edges) {
    const size_t v2d = pts.size();
    cap_faces.clear();
    boundary_edges.clear();

    if (use_earcut) {
        const Point64 origin = pts[0];
        std::vector<std::vector<std::array<double, 2>>> ec_poly(rings.size());
        for (size_t r = 0; r < rings.size(); ++r) {
            ec_poly[r].reserve(rings[r].size());
            for (const auto& p : rings[r]) {
                ec_poly[r].push_back({static_cast<double>(p.x - origin.x),
                                      static_cast<double>(p.y - origin.y)});
            }
        }
        auto indices = mapbox::earcut<uint32_t>(ec_poly);
        if (indices.empty() || indices.size() % 3 != 0)
            throw std::runtime_error("Vector canonical cap triangulation failed");
        cap_faces.reserve(indices.size() / 3);
        for (size_t i = 0; i < indices.size(); i += 3)
            cap_faces.push_back({indices[i], indices[i + 1], indices[i + 2]});
    } else {
        Paths64 c_paths = rings;
        Paths64 tri_sol;
        auto tres = Clipper2Lib::Triangulate(c_paths, tri_sol, true);
        if (tres != Clipper2Lib::TriangulateResult::success || tri_sol.empty())
            throw std::runtime_error("Vector holed cap triangulation failed");
        std::map<PtKey, uint32_t> pt_map;
        for (uint32_t i = 0; i < v2d; ++i) pt_map[{pts[i].x, pts[i].y}] = i;
        cap_faces.reserve(tri_sol.size());
        for (const auto& tp : tri_sol) {
            if (tp.size() != 3)
                throw std::runtime_error("Vector holed cap triangulation did not produce triangles");
            Tri tri{};
            for (int k = 0; k < 3; ++k) {
                auto it = pt_map.find({tp[k].x, tp[k].y});
                if (it == pt_map.end())
                    throw std::runtime_error("Vector holed cap introduced a non-ring vertex");
                tri[k] = it->second;
            }
            cap_faces.push_back(tri);
        }
    }

    if (alias_count > 0) {
        std::map<PtKey, uint32_t> rep_map;
        for (uint32_t i = 0; i < v2d; ++i)
            rep_map.try_emplace({pts[i].x, pts[i].y}, i);
        for (auto& t : cap_faces) {
            for (uint32_t& v : t)
                v = rep_map[{pts[v].x, pts[v].y}];
        }
    }

    restoreNodedCapBoundary(pts, cap_faces, ring_starts, ring_ends, grid_mm);

    int64_t cap_twice_area = 0;
    for (auto& t : cap_faces) {
        if (t[0] >= v2d || t[1] >= v2d || t[2] >= v2d ||
            t[0] == t[1] || t[1] == t[2] || t[2] == t[0])
            throw std::runtime_error("Vector canonical cap triangulation is degenerate");
        int64_t ta = triSignedTwiceArea(pts[t[0]], pts[t[1]], pts[t[2]]);
        if (ta == 0)
            throw std::runtime_error("Vector canonical cap triangulation is coordinate-degenerate");
        if (ta < 0) { std::swap(t[1], t[2]); ta = -ta; }
        double fa = f32TriSignedTwiceArea(pts[t[0]], pts[t[1]], pts[t[2]], grid_mm);
        if (!(fa > 0.0))
            throw std::runtime_error("Vector cap collapses or inverts in float32 writer space");
        cap_twice_area += ta;
    }
    if (cap_twice_area != expected_twice_area)
        throw std::runtime_error("Vector canonical cap triangulation changed coverage");

    if (alias_count > 0)
        splitCoincidentCapFans(pts, cap_faces, alias_count);

    std::map<std::pair<uint32_t, uint32_t>, std::pair<int, std::pair<uint32_t, uint32_t>>> uedges;
    for (const auto& t : cap_faces) {
        for (int k = 0; k < 3; ++k) {
            uint32_t u = t[k], v = t[(k + 1) % 3];
            auto key = (u < v) ? std::make_pair(u, v) : std::make_pair(v, u);
            auto& entry = uedges[key];
            entry.first += 1;
            entry.second = {u, v};
        }
    }
    std::vector<int> bdeg(v2d, 0);
    std::vector<EdgeKey> cap_bkeys, exp_bkeys;
    for (const auto& [uk, info] : uedges) {
        if (info.first != 1 && info.first != 2)
            throw std::runtime_error("Vector canonical cap has non-manifold edge incidence");
        if (info.first == 1) {
            boundary_edges.push_back(info.second);
            bdeg[info.second.first] += 1;
            bdeg[info.second.second] += 1;
            cap_bkeys.push_back(makeCoordEdge(pts[info.second.first], pts[info.second.second]));
        }
    }
    for (size_t i = 0; i < v2d; ++i) {
        if (bdeg[i] != 0 && bdeg[i] != 2)
            throw std::runtime_error("Vector canonical cap retains a pinched boundary vertex");
    }
    for (size_t r = 0; r < ring_starts.size(); ++r) {
        for (size_t i = ring_starts[r]; i < ring_ends[r]; ++i) {
            size_t nxt = (i + 1 < ring_ends[r]) ? (i + 1) : ring_starts[r];
            exp_bkeys.push_back(makeCoordEdge(pts[i], pts[nxt]));
        }
    }
    std::sort(cap_bkeys.begin(), cap_bkeys.end());
    std::sort(exp_bkeys.begin(), exp_bkeys.end());
    if (cap_bkeys != exp_bkeys)
        throw std::runtime_error("Vector canonical cap boundary differs from its rings");
    if (static_cast<int64_t>(cap_faces.size()) != expected_cap_count ||
        boundary_edges.size() != v2d)
        throw std::runtime_error("Vector canonical cap triangle count is inconsistent");
}

} // namespace

ExtrudedPolygon extrudeCanonicalPolygon(
    const IntPolygon& raw_poly,
    double grid_mm,
    double z0_mm,
    double z1_mm) {
    if (static_cast<float>(z0_mm) == static_cast<float>(z1_mm))
        throw std::runtime_error("Vector prism height collapses in float32 writer space");

    IntPolygon poly = nodeRingContacts(raw_poly);
    std::vector<Path64> rings;
    rings.push_back(poly.exterior);
    for (const auto& h : poly.holes) rings.push_back(h);

    std::vector<Point64> pts;
    std::vector<size_t> ring_starts, ring_ends;
    for (const auto& r : rings) {
        ring_starts.push_back(pts.size());
        pts.insert(pts.end(), r.begin(), r.end());
        ring_ends.push_back(pts.size());
    }
    const size_t v2d = pts.size();
    const int64_t expected_cap_count =
        static_cast<int64_t>(v2d) + 2 * static_cast<int64_t>(rings.size() - 1) -
        2 - 2 * poly.coordinate_alias_count;
    if (expected_cap_count <= 0)
        throw std::runtime_error("Vector canonical cap has no printable faces");

    int64_t expected_twice_area = std::abs(signedTwiceArea(poly.exterior));
    for (const auto& h : poly.holes) expected_twice_area -= std::abs(signedTwiceArea(h));
    if (expected_twice_area <= 0)
        throw std::runtime_error("Vector canonical polygon has non-positive area");

    std::vector<Tri> cap_faces;
    std::vector<std::pair<uint32_t, uint32_t>> boundary_edges;
    const bool primary_earcut = poly.holes.empty();
    try {
        triangulateAndValidateCap(
            pts, rings, ring_starts, ring_ends, grid_mm,
            expected_twice_area, poly.coordinate_alias_count, expected_cap_count,
            primary_earcut, cap_faces, boundary_edges);
    } catch (const std::exception&) {
        triangulateAndValidateCap(
            pts, rings, ring_starts, ring_ends, grid_mm,
            expected_twice_area, poly.coordinate_alias_count, expected_cap_count,
            !primary_earcut, cap_faces, boundary_edges);
    }

    ExtrudedPolygon out;
    out.hole_count = static_cast<uint64_t>(poly.holes.size());
    out.area_mm2 = static_cast<double>(expected_twice_area) * grid_mm * grid_mm * 0.5;
    out.vertices.resize(2 * v2d * 3);
    const float fz0 = static_cast<float>(z0_mm);
    const float fz1 = static_cast<float>(z1_mm);
    for (size_t i = 0; i < v2d; ++i) {
        const float fx = static_cast<float>(static_cast<double>(pts[i].x) * grid_mm);
        const float fy = static_cast<float>(static_cast<double>(pts[i].y) * grid_mm);
        out.vertices[i * 3 + 0] = fx;
        out.vertices[i * 3 + 1] = fy;
        out.vertices[i * 3 + 2] = fz0;
        out.vertices[(v2d + i) * 3 + 0] = fx;
        out.vertices[(v2d + i) * 3 + 1] = fy;
        out.vertices[(v2d + i) * 3 + 2] = fz1;
    }

    const size_t ncap = cap_faces.size();
    const size_t nside = boundary_edges.size() * 2;
    out.faces.reserve((2 * ncap + nside) * 3);
    const uint32_t top_off = static_cast<uint32_t>(v2d);
    for (const auto& t : cap_faces) {
        out.faces.push_back(t[0]);
        out.faces.push_back(t[2]);
        out.faces.push_back(t[1]);
    }
    for (const auto& t : cap_faces) {
        out.faces.push_back(t[0] + top_off);
        out.faces.push_back(t[1] + top_off);
        out.faces.push_back(t[2] + top_off);
    }
    for (const auto& be : boundary_edges) {
        const uint32_t u = be.first;
        const uint32_t v = be.second;
        out.faces.push_back(u);
        out.faces.push_back(v);
        out.faces.push_back(top_off + v);
        out.faces.push_back(u);
        out.faces.push_back(top_off + v);
        out.faces.push_back(top_off + u);
    }
    return out;
}

} // namespace lumina_svg_core::detail
