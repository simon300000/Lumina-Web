// SPDX-License-Identifier: AGPL-3.0-only
// C ABI over the GEOS C API. The per-function wrapper rules (None/NaN handling,
// empty results, prepared predicates, STRtree callbacks) follow Shapely 2.2.0
// src/shapely/lib (BSD-3-Clause, https://github.com/shapely/shapely).
//
// Geometries cross the boundary as a flat batch:
//   ints   pre-order nodes: [type, srid, n, ...]; type -1 is None (1 int only).
//          Point/LineString/LinearRing: n = coordinate count
//          Polygon: n = ring count, followed by one coordinate count per ring
//          collections: n = part count, followed by the parts
//   scales one precision-model scale per node (0 = floating)
//   coords interleaved x, y
// All objects returned as pointers are owned by the caller and must be freed.

#include <emscripten/emscripten.h>

#include <cfloat>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <limits>
#include <memory>
#include <new>
#include <sstream>
#include <stdexcept>
#include <string>
#include <utility>
#include <vector>

#include <geos/geom/CoordinateSequence.h>
#include <geos/geom/Geometry.h>
#include <geos/geom/GeometryCollection.h>
#include <geos/geom/GeometryFactory.h>
#include <geos/geom/LineString.h>
#include <geos/geom/LinearRing.h>
#include <geos/geom/MultiLineString.h>
#include <geos/geom/MultiPoint.h>
#include <geos/geom/MultiPolygon.h>
#include <geos/geom/Point.h>
#include <geos/geom/Polygon.h>
#include <geos/geom/PrecisionModel.h>
#include <geos/geom/prep/PreparedGeometry.h>
#include <geos/io/WKBWriter.h>
#include <geos/operation/buffer/BufferParameters.h>

// Like geos_ts_c.cpp: let the C API use the C++ classes directly.
#define GEOSGeometry geos::geom::Geometry
#define GEOSPreparedGeometry geos::geom::prep::PreparedGeometry
#define GEOSCoordSequence geos::geom::CoordinateSequence
#define GEOSBufferParams geos::operation::buffer::BufferParameters
typedef struct GEOSSTRtree_t GEOSSTRtree;
typedef struct GEOSCoverageCleanParams_t GEOSCoverageCleanParams;
typedef struct GEOSMakeValidParams_t GEOSMakeValidParams;
typedef struct GEOSClusterInfo_t GEOSClusterInfo;
#define GEOS_USE_ONLY_R_API
#include <geos_c.h>

using geos::geom::CoordinateSequence;
using geos::geom::Geometry;
using geos::geom::GeometryFactory;
using geos::geom::LinearRing;
using geos::geom::PrecisionModel;

#define API extern "C" EMSCRIPTEN_KEEPALIVE

namespace {

char last_error[1024];

// geos.ts turns this message into MemoryError.
bool out_of_memory() { return std::strstr(last_error, "bad_alloc") != nullptr; }

// Shapely truncates GEOS messages to its 1024-byte buffer. A later error, such as
// the one for a failed distance callback, must not hide a failed allocation.
void on_error(const char* message, void*) {
    if (!out_of_memory()) std::snprintf(last_error, sizeof(last_error), "%s", message);
}

// For GEOS functions and callbacks that cannot return an error.
void check_memory() {
    if (out_of_memory()) throw std::bad_alloc();
}

GEOSContextHandle_t context() {
    static GEOSContextHandle_t ctx = [] {
        GEOSContextHandle_t handle = GEOS_init_r();
        GEOSContext_setErrorMessageHandler_r(handle, on_error, nullptr);
        return handle;
    }();
    return ctx;
}

// Error codes shared with geos.ts.
enum Status { OK = 0, GEOS_ERROR = 1, TYPE_ERROR = 2, INTERNAL_ERROR = 3 };
int status = OK;

struct GeosFailure {};
struct TypeFailure {};

template <typename R, typename F>
R guarded(R failure, F&& body) {
    last_error[0] = '\0';
    status = OK;
    try {
        return body();
    } catch (const GeosFailure&) {
        status = GEOS_ERROR;
    } catch (const TypeFailure&) {
        status = TYPE_ERROR;
    } catch (const std::exception& error) {
        on_error(error.what(), nullptr);
        status = INTERNAL_ERROR;
    }
    return failure;
}

struct List {
    std::vector<std::unique_ptr<Geometry>> items;
    std::size_t size() const { return items.size(); }
    // Scalars broadcast against arrays.
    const Geometry* at(std::size_t i) const {
        return items[items.size() == 1 ? 0 : i].get();
    }
};

std::size_t broadcast_size(const List* a, const List* b) {
    if (a->size() == b->size()) return a->size();
    if (a->size() == 1) return b->size();
    if (b->size() == 1) return a->size();
    throw std::invalid_argument("geometry arrays could not be broadcast together");
}

struct Encoded {
    std::vector<std::int32_t> ints;
    std::vector<double> scales;
    std::vector<double> coords;
};

struct Pairs {
    std::vector<std::int32_t> source;
    std::vector<std::int32_t> tree;
    std::vector<double> distance;
};

// ---------------------------------------------------------------- batch codec

class Decoder {
public:
    Decoder(const std::int32_t* ints, const double* scales, const double* coords)
        : ints_(ints), scales_(scales), coords_(coords) {}

    std::unique_ptr<Geometry> next() {
        const int type = *ints_++;
        if (type < 0) return nullptr;
        const int srid = *ints_++;
        const std::int32_t n = *ints_++;
        const double scale = *scales_++;
        const GeometryFactory* factory = factory_for(scale);
        std::unique_ptr<Geometry> geometry;
        switch (type) {
            case GEOS_POINT:
                geometry = n == 0 ? factory->createPoint() : factory->createPoint(sequence(n));
                break;
            case GEOS_LINESTRING:
                geometry = factory->createLineString(sequence(n));
                break;
            case GEOS_LINEARRING:
                geometry = factory->createLinearRing(sequence(n));
                break;
            case GEOS_POLYGON: {
                if (n == 0) {
                    geometry = factory->createPolygon();
                    break;
                }
                const std::int32_t* counts = ints_;
                ints_ += n;
                auto shell = factory->createLinearRing(sequence(counts[0]));
                std::vector<std::unique_ptr<LinearRing>> holes;
                holes.reserve(static_cast<std::size_t>(n) - 1);
                for (std::int32_t i = 1; i < n; ++i) {
                    holes.push_back(factory->createLinearRing(sequence(counts[i])));
                }
                geometry = factory->createPolygon(std::move(shell), std::move(holes));
                break;
            }
            case GEOS_MULTIPOINT:
                geometry = factory->createMultiPoint(parts(n));
                break;
            case GEOS_MULTILINESTRING:
                geometry = factory->createMultiLineString(parts(n));
                break;
            case GEOS_MULTIPOLYGON:
                geometry = factory->createMultiPolygon(parts(n));
                break;
            case GEOS_GEOMETRYCOLLECTION:
                geometry = factory->createGeometryCollection(parts(n));
                break;
            default:
                throw std::invalid_argument("unsupported geometry type in batch");
        }
        if (srid != 0) geometry->setSRID(srid);
        return geometry;
    }

private:
    const GeometryFactory* factory_for(double scale) {
        if (scale == 0.0) return GeometryFactory::getDefaultInstance();
        if (!factory_ || factory_scale_ != scale) {
            PrecisionModel model(scale);
            // Geometries hold a reference; the factory dies with the last one.
            factory_ = GeometryFactory::create(&model, 0);
            factory_scale_ = scale;
        }
        return factory_.get();
    }

    std::unique_ptr<CoordinateSequence> sequence(std::int32_t n) {
        auto out = std::make_unique<CoordinateSequence>(static_cast<std::size_t>(n), false, false, false);
        for (std::int32_t i = 0; i < n; ++i, coords_ += 2) {
            out->setAt(geos::geom::CoordinateXY(coords_[0], coords_[1]), static_cast<std::size_t>(i));
        }
        return out;
    }

    std::vector<std::unique_ptr<Geometry>> parts(std::int32_t n) {
        std::vector<std::unique_ptr<Geometry>> out;
        out.reserve(static_cast<std::size_t>(n));
        for (std::int32_t i = 0; i < n; ++i) out.push_back(next());
        return out;
    }

    const std::int32_t* ints_;
    const double* scales_;
    const double* coords_;
    GeometryFactory::Ptr factory_;
    double factory_scale_ = 0.0;
};

void encode_sequence(Encoded& out, const CoordinateSequence* sequence) {
    const std::size_t n = sequence->size();
    out.ints.push_back(static_cast<std::int32_t>(n));
    for (std::size_t i = 0; i < n; ++i) {
        const auto& point = sequence->getAt<geos::geom::CoordinateXY>(i);
        out.coords.push_back(point.x);
        out.coords.push_back(point.y);
    }
}

void encode(Encoded& out, const Geometry* geometry) {
    if (geometry == nullptr) {
        out.ints.push_back(-1);
        return;
    }
    const int type = static_cast<int>(geometry->getGeometryTypeId());
    const PrecisionModel* model = geometry->getPrecisionModel();
    out.ints.push_back(type);
    out.ints.push_back(geometry->getSRID());
    out.scales.push_back(model->isFloating() ? 0.0 : model->getScale());
    switch (type) {
        case GEOS_POINT:
            encode_sequence(out, static_cast<const geos::geom::Point*>(geometry)->getCoordinatesRO());
            break;
        case GEOS_LINESTRING:
        case GEOS_LINEARRING:
            encode_sequence(out, static_cast<const geos::geom::LineString*>(geometry)->getCoordinatesRO());
            break;
        case GEOS_POLYGON: {
            const auto* polygon = static_cast<const geos::geom::Polygon*>(geometry);
            if (polygon->isEmpty()) {
                out.ints.push_back(0);
                break;
            }
            const std::size_t holes = polygon->getNumInteriorRing();
            out.ints.push_back(static_cast<std::int32_t>(holes + 1));
            encode_sequence(out, polygon->getExteriorRing()->getCoordinatesRO());
            for (std::size_t i = 0; i < holes; ++i) {
                encode_sequence(out, polygon->getInteriorRingN(i)->getCoordinatesRO());
            }
            break;
        }
        case GEOS_MULTIPOINT:
        case GEOS_MULTILINESTRING:
        case GEOS_MULTIPOLYGON:
        case GEOS_GEOMETRYCOLLECTION: {
            const std::size_t count = geometry->getNumGeometries();
            out.ints.push_back(static_cast<std::int32_t>(count));
            for (std::size_t i = 0; i < count; ++i) encode(out, geometry->getGeometryN(i));
            break;
        }
        default:
            throw std::invalid_argument("unsupported geometry type in result");
    }
}

std::unique_ptr<Geometry> owned(Geometry* geometry) {
    if (geometry == nullptr) throw GeosFailure{};
    return std::unique_ptr<Geometry>(geometry);
}

// Shapely: NULL without a GEOS message is a missing value.
std::unique_ptr<Geometry> owned_or_none(Geometry* geometry) {
    if (geometry == nullptr && last_error[0] != '\0') throw GeosFailure{};
    return std::unique_ptr<Geometry>(geometry);
}

bool truth(char result) {
    if (result == 2) throw GeosFailure{};
    return result == 1;
}

// ------------------------------------------------------------ operation tables

enum UnaryOp {
    BOUNDARY = 0, ENVELOPE, CONVEX_HULL, CENTROID, POINT_ON_SURFACE, NORMALIZE,
    ORIENT_POLYGONS, BUFFER, SIMPLIFY, SIMPLIFY_PRESERVE, MAKE_VALID, SET_PRECISION,
    CONSTRAINED_DELAUNAY, MINIMUM_ROTATED_RECTANGLE, CLONE,
    LINE_MERGE, NODE, CLIP_BY_RECT, MAXIMUM_INSCRIBED_CIRCLE, LINE_INTERPOLATE,
};

enum BinaryOp { INTERSECTION = 0, DIFFERENCE, UNION, SYMMETRIC_DIFFERENCE, SHORTEST_LINE };

enum ReduceOp {
    UNION_ALL = 0, DISJOINT_SUBSET_UNION_ALL, INTERSECTION_ALL,
    SYMMETRIC_DIFFERENCE_ALL, POLYGONIZE,
};

// 1-10 match shapely.strtree.BinaryPredicate / strtree.c.
enum Predicate {
    INTERSECTS = 1, WITHIN, CONTAINS, OVERLAPS, CROSSES, TOUCHES, COVERS,
    COVERED_BY, CONTAINS_PROPERLY, DISJOINT, EQUALS, EQUALS_EXACT, EQUALS_IDENTICAL, DWITHIN,
};

using PreparedPredicate = char (*)(GEOSContextHandle_t, const GEOSPreparedGeometry*, const Geometry*);

PreparedPredicate prepared_predicate(int predicate) {
    switch (predicate) {
        case INTERSECTS: return GEOSPreparedIntersects_r;
        case WITHIN: return GEOSPreparedWithin_r;
        case CONTAINS: return GEOSPreparedContains_r;
        case OVERLAPS: return GEOSPreparedOverlaps_r;
        case CROSSES: return GEOSPreparedCrosses_r;
        case TOUCHES: return GEOSPreparedTouches_r;
        case COVERS: return GEOSPreparedCovers_r;
        case COVERED_BY: return GEOSPreparedCoveredBy_r;
        case CONTAINS_PROPERLY: return GEOSPreparedContainsProperly_r;
        case DISJOINT: return GEOSPreparedDisjoint_r;
        default: throw std::invalid_argument("Invalid query predicate");
    }
}

struct PreparedDeleter {
    void operator()(const GEOSPreparedGeometry* prepared) const {
        GEOSPreparedGeom_destroy_r(context(), prepared);
    }
};
using PreparedPtr = std::unique_ptr<const GEOSPreparedGeometry, PreparedDeleter>;

PreparedPtr prepare(const Geometry* geometry) {
    PreparedPtr prepared(GEOSPrepare_r(context(), geometry));
    if (!prepared) throw GeosFailure{};
    return prepared;
}

bool evaluate(int predicate, const Geometry* a, const Geometry* b, double parameter) {
    GEOSContextHandle_t ctx = context();
    switch (predicate) {
        case INTERSECTS: return truth(GEOSIntersects_r(ctx, a, b));
        case WITHIN: return truth(GEOSWithin_r(ctx, a, b));
        case CONTAINS: return truth(GEOSContains_r(ctx, a, b));
        case OVERLAPS: return truth(GEOSOverlaps_r(ctx, a, b));
        case CROSSES: return truth(GEOSCrosses_r(ctx, a, b));
        case TOUCHES: return truth(GEOSTouches_r(ctx, a, b));
        case COVERS: return truth(GEOSCovers_r(ctx, a, b));
        case COVERED_BY: return truth(GEOSCoveredBy_r(ctx, a, b));
        case CONTAINS_PROPERLY: return truth(GEOSPreparedContainsProperly_r(ctx, prepare(a).get(), b));
        case DISJOINT: return truth(GEOSDisjoint_r(ctx, a, b));
        case EQUALS: return truth(GEOSEquals_r(ctx, a, b));
        case EQUALS_EXACT: return truth(GEOSEqualsExact_r(ctx, a, b, parameter));
        case EQUALS_IDENTICAL: return truth(GEOSEqualsIdentical_r(ctx, a, b));
        case DWITHIN: return truth(GEOSDistanceWithin_r(ctx, a, b, parameter));
        default: throw std::invalid_argument("Invalid predicate");
    }
}

// A GeometryCollection over borrowed geometries, as union_all needs. Shapely
// clones the parts; releasing them afterwards gives the same input without the copy.
class BorrowedCollection {
public:
    explicit BorrowedCollection(const List* list) {
        std::vector<Geometry*> parts;
        parts.reserve(list->size());
        for (const auto& item : list->items) {
            if (item) parts.push_back(item.get());
        }
        collection_ = GEOSGeom_createCollection_r(
            context(), GEOS_GEOMETRYCOLLECTION, parts.data(), static_cast<unsigned>(parts.size()));
        if (collection_ == nullptr) throw GeosFailure{};
    }
    ~BorrowedCollection() {
        // GEOSGeom_releaseCollection_r does not check its malloc().
        auto* collection = static_cast<geos::geom::GeometryCollection*>(collection_);
        for (auto& part : collection->releaseGeometries()) static_cast<void>(part.release());
        GEOSGeom_destroy_r(context(), collection_);
    }
    BorrowedCollection(const BorrowedCollection&) = delete;
    BorrowedCollection& operator=(const BorrowedCollection&) = delete;
    const Geometry* get() const { return collection_; }

private:
    Geometry* collection_ = nullptr;
};

struct Tree {
    std::unique_ptr<List> list;
    std::vector<Geometry*> geoms;  // null for None/empty, like strtree.c _geoms
    GEOSSTRtree* tree = nullptr;
    std::size_t count = 0;
    ~Tree() {
        if (tree != nullptr) GEOSSTRtree_destroy_r(context(), tree);
    }
    std::int32_t index(const void* item) const {
        return static_cast<std::int32_t>(static_cast<Geometry* const*>(item) - geoms.data());
    }
};

void push_item(void* item, void* userdata) {
    static_cast<std::vector<void*>*>(userdata)->push_back(item);
}

void count_item(void*, void* userdata) { ++*static_cast<std::size_t*>(userdata); }

std::unique_ptr<Geometry> bounds_box(const Geometry* geometry, double distance) {
    GEOSContextHandle_t ctx = context();
    double xmin, ymin, xmax, ymax;
    if (!GEOSGeom_getXMin_r(ctx, geometry, &xmin) || !GEOSGeom_getYMin_r(ctx, geometry, &ymin) ||
        !GEOSGeom_getXMax_r(ctx, geometry, &xmax) || !GEOSGeom_getYMax_r(ctx, geometry, &ymax)) {
        throw GeosFailure{};
    }
    return owned(GEOSGeom_createRectangle_r(
        ctx, xmin - distance, ymin - distance, xmax + distance, ymax + distance));
}

// strtree.c query_nearest_distance_callback
struct NearestState {
    GEOSContextHandle_t ctx;
    std::vector<std::pair<const void*, double>> pairs;
    double min_distance = DBL_MAX;
    bool exclusive = false;
    bool all_matches = true;
};

int nearest_distance(const void* item1, const void* item2, double* distance, void* userdata) {
    auto* state = static_cast<NearestState*>(userdata);
    const Geometry* tree_geometry = *static_cast<Geometry* const*>(item1);
    const Geometry* source = static_cast<const Geometry*>(item2);
    if (state->exclusive && GEOSEquals_r(state->ctx, source, tree_geometry)) {
        *distance = DBL_MAX;
        return 1;
    }
    double value;
    if (GEOSDistance_r(state->ctx, source, tree_geometry, &value) == 0) return 0;
    if (value <= state->min_distance) {
        state->min_distance = value;
        if (!state->pairs.empty() && value < state->pairs.back().second) state->pairs.pop_back();
        state->pairs.emplace_back(item1, value);
        if (state->all_matches) value += 1e-6;
    }
    *distance = value;
    return 1;
}

}  // namespace

// --------------------------------------------------------------------- errors

API int lg_status() { return status; }
API const char* lg_error() { return last_error; }
API const char* lg_geos_version() { return GEOSversion(); }

// ---------------------------------------------------------------------- lists

API List* lg_decode(int n, const std::int32_t* ints, const double* scales, const double* coords) {
    return guarded<List*>(nullptr, [&] {
        auto list = std::make_unique<List>();
        list->items.reserve(static_cast<std::size_t>(n));
        Decoder decoder(ints, scales, coords);
        for (int i = 0; i < n; ++i) list->items.push_back(decoder.next());
        return list.release();
    });
}

API void lg_list_free(List* list) { delete list; }
API int lg_list_size(const List* list) { return static_cast<int>(list->size()); }

API Encoded* lg_encode(const List* list) {
    return guarded<Encoded*>(nullptr, [&] {
        auto out = std::make_unique<Encoded>();
        for (const auto& item : list->items) encode(*out, item.get());
        return out.release();
    });
}

API void lg_encoded_free(Encoded* encoded) { delete encoded; }
API const std::int32_t* lg_encoded_ints(const Encoded* e) { return e->ints.data(); }
API const double* lg_encoded_scales(const Encoded* e) { return e->scales.data(); }
API const double* lg_encoded_coords(const Encoded* e) { return e->coords.data(); }
API int lg_encoded_ints_size(const Encoded* e) { return static_cast<int>(e->ints.size()); }
API int lg_encoded_scales_size(const Encoded* e) { return static_cast<int>(e->scales.size()); }
API double lg_encoded_coords_size(const Encoded* e) { return static_cast<double>(e->coords.size()); }

// ----------------------------------------------------------------- operations

// Parameters by operation:
//   ORIENT_POLYGONS exterior_cw; BUFFER quad_segs, cap, join, mitre_limit, single_sided
//   MAKE_VALID method, keep_collapsed; SET_PRECISION mode
//   CLIP_BY_RECT xmin, ymin, xmax, ymax; LINE_INTERPOLATE normalized (lines only)
// `values` holds one double per geometry (or one for all): BUFFER distance,
// SIMPLIFY tolerance, SET_PRECISION grid size, MAXIMUM_INSCRIBED_CIRCLE tolerance,
// LINE_INTERPOLATE distance.
API List* lg_unary(int op, const List* a, const double* p, const double* values, int value_count) {
    return guarded<List*>(nullptr, [&] {
        GEOSContextHandle_t ctx = context();
        auto out = std::make_unique<List>();
        const std::size_t n = value_count > 1 && a->size() == 1 ? static_cast<std::size_t>(value_count) : a->size();
        if (value_count > 1 && static_cast<std::size_t>(value_count) != n) {
            throw std::invalid_argument("geometry and parameter arrays could not be broadcast together");
        }
        out->items.reserve(n);

        std::unique_ptr<GEOSBufferParams, void (*)(GEOSBufferParams*)> buffer(
            nullptr, [](GEOSBufferParams* params) { GEOSBufferParams_destroy_r(context(), params); });
        std::unique_ptr<GEOSMakeValidParams, void (*)(GEOSMakeValidParams*)> valid(
            nullptr, [](GEOSMakeValidParams* params) { GEOSMakeValidParams_destroy_r(context(), params); });
        if (op == BUFFER) {
            buffer.reset(GEOSBufferParams_create_r(ctx));
            if (!buffer || !GEOSBufferParams_setQuadrantSegments_r(ctx, buffer.get(), static_cast<int>(p[0])) ||
                !GEOSBufferParams_setEndCapStyle_r(ctx, buffer.get(), static_cast<int>(p[1])) ||
                !GEOSBufferParams_setJoinStyle_r(ctx, buffer.get(), static_cast<int>(p[2])) ||
                !GEOSBufferParams_setMitreLimit_r(ctx, buffer.get(), p[3]) ||
                !GEOSBufferParams_setSingleSided_r(ctx, buffer.get(), static_cast<int>(p[4]))) {
                throw GeosFailure{};
            }
        } else if (op == MAKE_VALID) {
            valid.reset(GEOSMakeValidParams_create_r(ctx));
            if (!valid ||
                !GEOSMakeValidParams_setMethod_r(ctx, valid.get(), static_cast<GEOSMakeValidMethods>(static_cast<int>(p[0]))) ||
                !GEOSMakeValidParams_setKeepCollapsed_r(ctx, valid.get(), static_cast<int>(p[1]))) {
                throw GeosFailure{};
            }
        }

        for (std::size_t i = 0; i < n; ++i) {
            const Geometry* geometry = a->at(i);
            const double value = value_count == 0 ? 0.0 : values[value_count == 1 ? 0 : i];
            if (geometry == nullptr || std::isnan(value)) {
                out->items.emplace_back();
                continue;
            }
            std::unique_ptr<Geometry> result;
            switch (op) {
                case BOUNDARY:
                    if (geometry->getGeometryTypeId() != geos::geom::GEOS_GEOMETRYCOLLECTION) {
                        result = owned_or_none(GEOSBoundary_r(ctx, geometry));
                    }
                    break;
                case ENVELOPE: result = owned_or_none(GEOSEnvelope_r(ctx, geometry)); break;
                case CONVEX_HULL: result = owned_or_none(GEOSConvexHull_r(ctx, geometry)); break;
                case CENTROID: result = owned_or_none(GEOSGetCentroid_r(ctx, geometry)); break;
                case POINT_ON_SURFACE: result = owned_or_none(GEOSPointOnSurface_r(ctx, geometry)); break;
                case NORMALIZE:
                    result = owned(GEOSGeom_clone_r(ctx, geometry));
                    if (GEOSNormalize_r(ctx, result.get()) == -1) throw GeosFailure{};
                    break;
                case ORIENT_POLYGONS:
                    result = owned(GEOSGeom_clone_r(ctx, geometry));
                    if (GEOSOrientPolygons_r(ctx, result.get(), static_cast<int>(p[0])) == -1) throw GeosFailure{};
                    break;
                case BUFFER: result = owned(GEOSBufferWithParams_r(ctx, geometry, buffer.get(), value)); break;
                case SIMPLIFY: result = owned(GEOSSimplify_r(ctx, geometry, value)); break;
                case SIMPLIFY_PRESERVE: result = owned(GEOSTopologyPreserveSimplify_r(ctx, geometry, value)); break;
                case MAKE_VALID: result = owned(GEOSMakeValidWithParams_r(ctx, geometry, valid.get())); break;
                case SET_PRECISION:
                    result = owned(GEOSGeom_setPrecision_r(ctx, geometry, value, static_cast<int>(p[0])));
                    break;
                case CONSTRAINED_DELAUNAY:
                    result = owned_or_none(GEOSConstrainedDelaunayTriangulation_r(ctx, geometry));
                    break;
                case MINIMUM_ROTATED_RECTANGLE:
                    result = owned_or_none(GEOSMinimumRotatedRectangle_r(ctx, geometry));
                    break;
                case CLONE: result = owned(GEOSGeom_clone_r(ctx, geometry)); break;
                case LINE_MERGE: result = owned_or_none(GEOSLineMerge_r(ctx, geometry)); break;
                case NODE: result = owned_or_none(GEOSNode_r(ctx, geometry)); break;
                case CLIP_BY_RECT: result = owned(GEOSClipByRect_r(ctx, geometry, p[0], p[1], p[2], p[3])); break;
                case MAXIMUM_INSCRIBED_CIRCLE:
                    result = owned(GEOSMaximumInscribedCircle_r(ctx, geometry, value));
                    break;
                case LINE_INTERPOLATE:
                    if (geometry->isEmpty()) {
                        result = owned(GEOSGeom_createEmptyPoint_r(ctx));
                    } else {
                        result = owned(p[0] != 0.0 ? GEOSInterpolateNormalized_r(ctx, geometry, value)
                                                   : GEOSInterpolate_r(ctx, geometry, value));
                    }
                    break;
                default: throw std::invalid_argument("unknown unary operation");
            }
            out->items.push_back(std::move(result));
        }
        return out.release();
    });
}

// grid is NaN when no grid_size was given.
API List* lg_binary(int op, const List* a, const List* b, double grid) {
    return guarded<List*>(nullptr, [&] {
        GEOSContextHandle_t ctx = context();
        const std::size_t n = broadcast_size(a, b);
        const bool precise = !std::isnan(grid);
        auto out = std::make_unique<List>();
        out->items.reserve(n);
        for (std::size_t i = 0; i < n; ++i) {
            const Geometry* x = a->at(i);
            const Geometry* y = b->at(i);
            if (x == nullptr || y == nullptr) {
                out->items.emplace_back();
                continue;
            }
            Geometry* result = nullptr;
            switch (op) {
                case INTERSECTION:
                    result = precise ? GEOSIntersectionPrec_r(ctx, x, y, grid) : GEOSIntersection_r(ctx, x, y);
                    break;
                case DIFFERENCE:
                    result = precise ? GEOSDifferencePrec_r(ctx, x, y, grid) : GEOSDifference_r(ctx, x, y);
                    break;
                case UNION:
                    result = precise ? GEOSUnionPrec_r(ctx, x, y, grid) : GEOSUnion_r(ctx, x, y);
                    break;
                case SYMMETRIC_DIFFERENCE:
                    result = precise ? GEOSSymDifferencePrec_r(ctx, x, y, grid) : GEOSSymDifference_r(ctx, x, y);
                    break;
                case SHORTEST_LINE:
                    if (!x->isEmpty() && !y->isEmpty()) {
                        GEOSCoordSequence* points = GEOSNearestPoints_r(ctx, x, y);
                        if (points != nullptr) result = GEOSGeom_createLineString_r(ctx, points);
                    }
                    out->items.push_back(owned_or_none(result));
                    continue;
                default: throw std::invalid_argument("unknown binary operation");
            }
            out->items.push_back(owned(result));
        }
        return out.release();
    });
}

// Returns a one-element list.
API List* lg_reduce(int op, const List* a, double grid) {
    return guarded<List*>(nullptr, [&] {
        GEOSContextHandle_t ctx = context();
        std::unique_ptr<Geometry> result;
        switch (op) {
            case UNION_ALL: {
                BorrowedCollection collection(a);
                result = std::isnan(grid) ? owned_or_none(GEOSUnaryUnion_r(ctx, collection.get()))
                                          : owned(GEOSUnaryUnionPrec_r(ctx, collection.get(), grid));
                break;
            }
            case DISJOINT_SUBSET_UNION_ALL: {
                BorrowedCollection collection(a);
                result = owned_or_none(GEOSDisjointSubsetUnion_r(ctx, collection.get()));
                break;
            }
            case INTERSECTION_ALL:
            case SYMMETRIC_DIFFERENCE_ALL:
                for (const auto& item : a->items) {
                    if (!item) continue;
                    if (!result) {
                        result = owned(GEOSGeom_clone_r(ctx, item.get()));
                    } else if (op == INTERSECTION_ALL) {
                        result = owned(GEOSIntersection_r(ctx, result.get(), item.get()));
                    } else {
                        result = owned(GEOSSymDifference_r(ctx, result.get(), item.get()));
                    }
                }
                if (!result) result = owned(GEOSGeom_createEmptyCollection_r(ctx, GEOS_GEOMETRYCOLLECTION));
                break;
            case POLYGONIZE: {
                std::vector<const Geometry*> lines;
                lines.reserve(a->size());
                for (const auto& item : a->items) {
                    if (item) lines.push_back(item.get());
                }
                result = owned(GEOSPolygonize_r(ctx, lines.data(), static_cast<unsigned>(lines.size())));
                break;
            }
            default: throw std::invalid_argument("unknown reduction");
        }
        auto out = std::make_unique<List>();
        out->items.push_back(std::move(result));
        return out.release();
    });
}

// Writes one byte per broadcast pair; returns 1 on success.
API int lg_predicate(int predicate, const List* a, const List* b, double parameter, std::uint8_t* out) {
    return guarded<int>(0, [&] {
        const std::size_t n = broadcast_size(a, b);
        for (std::size_t i = 0; i < n; ++i) {
            const Geometry* x = a->at(i);
            const Geometry* y = b->at(i);
            out[i] = x != nullptr && y != nullptr && !std::isnan(parameter) && evaluate(predicate, x, y, parameter);
        }
        return 1;
    });
}

// shapely.relate_pattern: writes one byte per broadcast pair; returns 1 on success.
API int lg_relate_pattern(const List* a, const List* b, const char* pattern, std::uint8_t* out) {
    return guarded<int>(0, [&] {
        const std::size_t n = broadcast_size(a, b);
        for (std::size_t i = 0; i < n; ++i) {
            const Geometry* x = a->at(i);
            const Geometry* y = b->at(i);
            out[i] = x != nullptr && y != nullptr && truth(GEOSRelatePattern_r(context(), x, y, pattern));
        }
        return 1;
    });
}

// op: 0 is_valid, 1 is_simple, 2 is_ring, 3 is_closed
API int lg_unary_bool(int op, const List* a, std::uint8_t* out) {
    return guarded<int>(0, [&] {
        GEOSContextHandle_t ctx = context();
        for (std::size_t i = 0; i < a->size(); ++i) {
            const Geometry* geometry = a->items[i].get();
            out[i] = 0;
            if (geometry == nullptr) continue;
            const int type = static_cast<int>(geometry->getGeometryTypeId());
            switch (op) {
                case 0: out[i] = truth(GEOSisValid_r(ctx, geometry)); break;
                case 1:
                    if (type != GEOS_GEOMETRYCOLLECTION) out[i] = truth(GEOSisSimple_r(ctx, geometry));
                    break;
                case 2: out[i] = truth(GEOSisRing_r(ctx, geometry)); break;
                case 3:
                    if (type == GEOS_LINESTRING || type == GEOS_LINEARRING || type == GEOS_MULTILINESTRING) {
                        out[i] = truth(GEOSisClosed_r(ctx, geometry));
                    }
                    break;
                default: throw std::invalid_argument("unknown boolean operation");
            }
        }
        return 1;
    });
}

// Returns a malloc'd string, or null for None.
API char* lg_valid_reason(const List* a) {
    return guarded<char*>(nullptr, [&]() -> char* {
        if (a->items[0] == nullptr) return nullptr;
        char* reason = GEOSisValidReason_r(context(), a->items[0].get());
        if (reason == nullptr) {
            // gstrdup() in geos_ts_c.cpp reports its failed malloc() with this text.
            if (std::strcmp(last_error, "Failed to allocate memory for duplicate string") == 0) {
                throw std::bad_alloc();
            }
            throw GeosFailure{};
        }
        char* copy = strdup(reason);
        GEOSFree_r(context(), reason);
        if (copy == nullptr) throw std::bad_alloc();
        return copy;
    });
}

// op: 0 distance
API int lg_binary_double(int op, const List* a, const List* b, double* out) {
    return guarded<int>(0, [&] {
        const std::size_t n = broadcast_size(a, b);
        for (std::size_t i = 0; i < n; ++i) {
            const Geometry* x = a->at(i);
            const Geometry* y = b->at(i);
            out[i] = std::numeric_limits<double>::quiet_NaN();
            if (x == nullptr || y == nullptr || x->isEmpty() || y->isEmpty()) continue;
            if (op != 0) throw std::invalid_argument("unknown measurement");
            if (GEOSDistance_r(context(), x, y, &out[i]) == 0) throw GeosFailure{};
        }
        return 1;
    });
}

// ------------------------------------------------------------------- prepared

struct Prepared {
    std::unique_ptr<List> list;
    PreparedPtr prepared;
};

// Takes ownership of the one-element list, also on failure.
API Prepared* lg_prepare(List* list) {
    std::unique_ptr<List> owner(list);
    return guarded<Prepared*>(nullptr, [&] {
        auto out = std::make_unique<Prepared>();
        out->prepared = prepare(owner->items[0].get());
        out->list = std::move(owner);
        return out.release();
    });
}

API void lg_prepared_free(Prepared* prepared) {
    if (prepared == nullptr) return;
    prepared->prepared.reset();
    delete prepared;
}

API int lg_prepared_predicate(int predicate, const Prepared* a, const List* b, std::uint8_t* out) {
    return guarded<int>(0, [&] {
        PreparedPredicate function = prepared_predicate(predicate);
        for (std::size_t i = 0; i < b->size(); ++i) {
            const Geometry* other = b->items[i].get();
            out[i] = other != nullptr && truth(function(context(), a->prepared.get(), other));
        }
        return 1;
    });
}

API int lg_contains_xy(const Prepared* a, int n, const double* xs, const double* ys, std::uint8_t* out) {
    return guarded<int>(0, [&] {
        for (int i = 0; i < n; ++i) {
            out[i] = !std::isnan(xs[i]) && !std::isnan(ys[i]) &&
                     truth(GEOSPreparedContainsXY_r(context(), a->prepared.get(), xs[i], ys[i]));
        }
        return 1;
    });
}

API int lg_intersects_xy(const Prepared* a, int n, const double* xs, const double* ys, std::uint8_t* out) {
    return guarded<int>(0, [&] {
        for (int i = 0; i < n; ++i) {
            out[i] = !std::isnan(xs[i]) && !std::isnan(ys[i]) &&
                     truth(GEOSPreparedIntersectsXY_r(context(), a->prepared.get(), xs[i], ys[i]));
        }
        return 1;
    });
}

// -------------------------------------------------------------------- STRtree

// Takes ownership of the list, also on failure.
API Tree* lg_tree_create(List* list, int node_capacity) {
    std::unique_ptr<List> owner(list);
    return guarded<Tree*>(nullptr, [&] {
        GEOSContextHandle_t ctx = context();
        auto out = std::make_unique<Tree>();
        out->list = std::move(owner);
        out->tree = GEOSSTRtree_create_r(ctx, static_cast<std::size_t>(node_capacity));
        if (out->tree == nullptr) throw GeosFailure{};
        out->geoms.resize(out->list->size(), nullptr);
        for (std::size_t i = 0; i < out->geoms.size(); ++i) {
            Geometry* geometry = out->list->items[i].get();
            if (geometry == nullptr || geometry->isEmpty()) continue;
            out->geoms[i] = geometry;
            ++out->count;
            GEOSSTRtree_insert_r(ctx, out->tree, geometry, &out->geoms[i]);
        }
        if (out->count > 0) {
            auto dummy = owned(GEOSGeom_createPointFromXY_r(ctx, 0.0, 0.0));
            GEOSSTRtree_query_r(ctx, out->tree, dummy.get(), [](void*, void*) {}, nullptr);
        }
        check_memory();
        return out.release();
    });
}

API void lg_tree_free(Tree* tree) { delete tree; }
API int lg_tree_count(const Tree* tree) { return static_cast<int>(tree->count); }

// predicate 0 tests envelopes only. distance is used by DWITHIN (one per
// source geometry, or a single value).
API Pairs* lg_tree_query(const Tree* tree, const List* sources, int predicate,
                         const double* distances, int distance_count) {
    return guarded<Pairs*>(nullptr, [&] {
        GEOSContextHandle_t ctx = context();
        auto out = std::make_unique<Pairs>();
        PreparedPredicate function =
            predicate == 0 || predicate == DWITHIN ? nullptr : prepared_predicate(predicate);
        if (tree->count == 0) return out.release();
        std::vector<void*> hits;
        for (std::size_t i = 0; i < sources->size(); ++i) {
            const Geometry* source = sources->items[i].get();
            const double distance =
                predicate == DWITHIN ? distances[distance_count == 1 ? 0 : i] : 0.0;
            if (source == nullptr || source->isEmpty() || std::isnan(distance)) continue;
            hits.clear();
            if (predicate == DWITHIN) {
                auto box = bounds_box(source, distance);
                GEOSSTRtree_query_r(ctx, tree->tree, box.get(), push_item, &hits);
            } else {
                GEOSSTRtree_query_r(ctx, tree->tree, source, push_item, &hits);
            }
            check_memory();
            if (hits.empty()) continue;
            PreparedPtr prepared;
            if (predicate != 0) prepared = prepare(source);
            for (void* hit : hits) {
                const Geometry* target = *static_cast<Geometry**>(hit);
                if (predicate == DWITHIN) {
                    if (!truth(GEOSPreparedDistanceWithin_r(ctx, prepared.get(), target, distance))) continue;
                } else if (function != nullptr && !truth(function(ctx, prepared.get(), target))) {
                    continue;
                }
                out->source.push_back(static_cast<std::int32_t>(i));
                out->tree.push_back(tree->index(hit));
            }
        }
        return out.release();
    });
}

// max_distance 0 means unlimited. single_nearest reproduces STRtree.nearest
// instead of STRtree.query_nearest.
API Pairs* lg_tree_nearest(const Tree* tree, const List* sources, double max_distance,
                           int exclusive, int all_matches, int single_nearest) {
    return guarded<Pairs*>(nullptr, [&] {
        GEOSContextHandle_t ctx = context();
        auto out = std::make_unique<Pairs>();
        if (tree->count == 0) return out.release();
        for (std::size_t i = 0; i < sources->size(); ++i) {
            const Geometry* source = sources->items[i].get();
            if (source == nullptr || source->isEmpty()) continue;
            if (single_nearest) {
                const void* hit = GEOSSTRtree_nearest_generic_r(
                    ctx, tree->tree, source, source,
                    [](const void* item1, const void* item2, double* distance, void*) {
                        return GEOSDistance_r(context(), static_cast<const Geometry*>(item2),
                                              *static_cast<Geometry* const*>(item1), distance);
                    },
                    nullptr);
                if (hit == nullptr) throw GeosFailure{};
                check_memory();
                out->source.push_back(static_cast<std::int32_t>(i));
                out->tree.push_back(tree->index(hit));
                continue;
            }
            if (max_distance > 0) {
                auto box = bounds_box(source, max_distance);
                std::size_t count = 0;
                GEOSSTRtree_query_r(ctx, tree->tree, box.get(), count_item, &count);
                check_memory();
                if (count == 0) continue;
            }
            NearestState state;
            state.ctx = ctx;
            state.exclusive = exclusive != 0;
            state.all_matches = all_matches != 0;
            if (GEOSSTRtree_nearest_generic_r(ctx, tree->tree, source, source, nearest_distance, &state) == nullptr) {
                throw GeosFailure{};
            }
            check_memory();
            bool matched = false;
            for (const auto& pair : state.pairs) {
                if (pair.second <= state.min_distance && (max_distance <= 0 || pair.second <= max_distance) &&
                    (all_matches || !matched)) {
                    out->source.push_back(static_cast<std::int32_t>(i));
                    out->tree.push_back(tree->index(pair.first));
                    out->distance.push_back(pair.second);
                    matched = true;
                }
            }
        }
        return out.release();
    });
}

API void lg_pairs_free(Pairs* pairs) { delete pairs; }
API int lg_pairs_size(const Pairs* pairs) { return static_cast<int>(pairs->source.size()); }
API const std::int32_t* lg_pairs_source(const Pairs* pairs) { return pairs->source.data(); }
API const std::int32_t* lg_pairs_tree(const Pairs* pairs) { return pairs->tree.data(); }
API const double* lg_pairs_distance(const Pairs* pairs) { return pairs->distance.data(); }

// ------------------------------------------------------------------ WKB / WKT

// Returns a malloc'd buffer and its size; null for None.
API unsigned char* lg_to_wkb(const List* a, int output_dimension, int byte_order, int include_srid,
                             int flavor, std::size_t* size) {
    return guarded<unsigned char*>(nullptr, [&]() -> unsigned char* {
        GEOSContextHandle_t ctx = context();
        *size = 0;
        const Geometry* geometry = a->items[0].get();
        if (geometry == nullptr) return nullptr;
        std::unique_ptr<GEOSWKBWriter, void (*)(GEOSWKBWriter*)> writer(
            GEOSWKBWriter_create_r(ctx), [](GEOSWKBWriter* w) { GEOSWKBWriter_destroy_r(context(), w); });
        if (!writer) throw GeosFailure{};
        GEOSWKBWriter_setOutputDimension_r(ctx, writer.get(), output_dimension);
        if (byte_order != -1) GEOSWKBWriter_setByteOrder_r(ctx, writer.get(), byte_order);
        GEOSWKBWriter_setIncludeSRID_r(ctx, writer.get(), static_cast<char>(include_srid));
        GEOSWKBWriter_setFlavor_r(ctx, writer.get(), flavor);
        if (last_error[0] != '\0') throw GeosFailure{};
        // GEOSWKBWriter_write_r without its unchecked malloc(), and with a check of the
        // stream, which hides failed allocations and would give a shorter result.
        std::string wkb;
        try {
            std::ostringstream stream(std::ios_base::binary);
            // geos_ts_c.cpp defines GEOSWKBWriter as this class.
            reinterpret_cast<geos::io::WKBWriter*>(writer.get())->write(*geometry, stream);
            if (!stream) throw std::bad_alloc();
            wkb = stream.str();
        } catch (const std::bad_alloc&) {
            throw;
        } catch (const std::exception& error) {
            on_error(error.what(), nullptr);
            throw GeosFailure{};
        }
        auto* out = static_cast<unsigned char*>(std::malloc(wkb.size()));
        if (out == nullptr) throw std::bad_alloc();
        std::memcpy(out, wkb.data(), wkb.size());
        *size = wkb.size();
        return out;
    });
}

API List* lg_from_wkb(const unsigned char* bytes, std::size_t size) {
    return guarded<List*>(nullptr, [&] {
        GEOSContextHandle_t ctx = context();
        std::unique_ptr<GEOSWKBReader, void (*)(GEOSWKBReader*)> reader(
            GEOSWKBReader_create_r(ctx), [](GEOSWKBReader* r) { GEOSWKBReader_destroy_r(context(), r); });
        if (!reader) throw GeosFailure{};
        auto out = std::make_unique<List>();
        out->items.push_back(owned(GEOSWKBReader_read_r(ctx, reader.get(), bytes, size)));
        if (out->items[0]->hasZ() || out->items[0]->hasM()) throw TypeFailure{};
        return out.release();
    });
}

API List* lg_from_wkt(const char* text) {
    return guarded<List*>(nullptr, [&] {
        GEOSContextHandle_t ctx = context();
        std::unique_ptr<GEOSWKTReader, void (*)(GEOSWKTReader*)> reader(
            GEOSWKTReader_create_r(ctx), [](GEOSWKTReader* r) { GEOSWKTReader_destroy_r(context(), r); });
        if (!reader) throw GeosFailure{};
        auto out = std::make_unique<List>();
        out->items.push_back(owned(GEOSWKTReader_read_r(ctx, reader.get(), text)));
        if (out->items[0]->hasZ() || out->items[0]->hasM()) throw TypeFailure{};
        return out.release();
    });
}
