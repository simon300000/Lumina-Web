// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a port of Lumina-Layers (Lumina Studio)
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// C ABI for the parts of neroued_3mf used by Lumina. Meshes are views into this module's
// memory; the caller allocates them and keeps them until the writer is destroyed. The archive
// is written with WriteToStream through one synchronous JavaScript callback.

#include <array>
#include <iterator>
#include <map>
#include <new>
#include <optional>
#include <ostream>
#include <span>
#include <stdexcept>
#include <streambuf>
#include <string>
#include <vector>

#include <emscripten/emscripten.h>
#include <neroued/3mf/neroued_3mf.h>

#include "args.h"

namespace n3mf = neroued_3mf;
using lumina::Args;

// Returns 0 after the JavaScript sink failed (it keeps the original error) or cancelled.
EM_JS(int, n3_sink_write, (const void *data, uint32_t size), {
    return Module["n3SinkWrite"](data >>> 0, size >>> 0) ? 1 : 0;
});

namespace {

enum Output { kValue, kErrorKind, kErrorMessage, kOutputCount };
std::string outputs[kOutputCount];

// Combines small writes. A failure is permanent: XmlStreamBuffer flushes again while the
// stack unwinds, and that data must not reach the file.
class SinkBuffer : public std::streambuf {
  public:
    SinkBuffer() : buffer_(1024 * 1024) { setp(buffer_.data(), buffer_.data() + buffer_.size()); }

  protected:
    int_type overflow(int_type value) override {
        if (!drain()) return traits_type::eof();
        if (!traits_type::eq_int_type(value, traits_type::eof())) {
            *pptr() = traits_type::to_char_type(value);
            pbump(1);
        }
        return traits_type::not_eof(value);
    }

    int sync() override { return drain() ? 0 : -1; }

  private:
    bool drain() {
        if (failed_) return false;
        const auto size = static_cast<uint32_t>(pptr() - pbase());
        setp(buffer_.data(), buffer_.data() + buffer_.size());
        if (size > 0 && n3_sink_write(buffer_.data(), size) == 0) failed_ = true;
        return !failed_;
    }

    std::vector<char> buffer_;
    bool failed_ = false;
};

n3mf::Transform read_transform(Args &args) {
    n3mf::Transform transform;
    for (float &value : transform.m) value = args.f32();
    return transform;
}

std::optional<uint32_t> read_optional_id(Args &args) {
    return args.flag() ? std::optional<uint32_t>(args.u32()) : std::nullopt;
}

std::vector<uint32_t> read_ids(Args &args) {
    std::vector<uint32_t> ids(args.u32());
    for (auto &id : ids) id = args.u32();
    return ids;
}

std::vector<uint8_t> read_blob(Args &args) {
    const auto bytes = args.bytes();
    return {bytes.begin(), bytes.end()};
}

template <typename T> std::span<const T> read_span(Args &args) {
    const uint32_t address = args.u32();
    const uint32_t count = args.u32();
    if (count > UINT32_MAX / sizeof(T) || address > UINT32_MAX - count * sizeof(T)) {
        throw n3mf::InputError("mesh array exceeds the WebAssembly address space");
    }
    if (address % alignof(T) != 0) {
        throw n3mf::InputError("data pointer is not suitably aligned for zero-copy access");
    }
    return {reinterpret_cast<const T *>(address), count};
}

void put_u32(std::string &out, uint32_t value) {
    out.append(reinterpret_cast<const char *>(&value), sizeof(value));
}

using Builder = n3mf::DocumentBuilder;
using Function = uint32_t (*)(Builder &, Args &);

// The order must match FUNCTIONS in web/src/wasm/n3mf.ts.
const Function kFunctions[] = {
    // set_language
    [](Builder &b, Args &a) -> uint32_t { b.SetLanguage(a.str()); return 0; },
    // add_namespace
    [](Builder &b, Args &a) -> uint32_t {
        auto prefix = a.str();
        b.AddNamespace(std::move(prefix), a.str());
        return 0;
    },
    // add_metadata
    [](Builder &b, Args &a) -> uint32_t {
        auto name = a.str();
        b.AddMetadata(std::move(name), a.str());
        return 0;
    },
    // add_external_model_metadata
    [](Builder &b, Args &a) -> uint32_t {
        auto name = a.str();
        b.AddExternalModelMetadata(std::move(name), a.str());
        return 0;
    },
    // add_base_material_group
    [](Builder &b, Args &a) -> uint32_t {
        std::vector<n3mf::BaseMaterial> materials(a.u32());
        for (auto &material : materials) {
            material.name = a.str();
            const uint32_t rgba = a.u32();
            material.display_color = {static_cast<uint8_t>(rgba >> 24),
                                      static_cast<uint8_t>(rgba >> 16),
                                      static_cast<uint8_t>(rgba >> 8), static_cast<uint8_t>(rgba)};
        }
        return b.AddBaseMaterialGroup(std::move(materials));
    },
    // add_mesh_object
    [](Builder &b, Args &a) -> uint32_t {
        auto name = a.str();
        n3mf::MeshView view;
        view.vertices = read_span<n3mf::Vec3f>(a);
        view.triangles = read_span<n3mf::IndexTriangle>(a);
        view.triangle_properties = read_span<n3mf::TriangleProperty>(a);
        const auto pid = read_optional_id(a);
        const auto pindex = read_optional_id(a);
        return b.AddMeshObject(std::move(name), view, pid, pindex);
    },
    // add_component_object
    [](Builder &b, Args &a) -> uint32_t {
        auto name = a.str();
        std::vector<n3mf::Component> components(a.u32());
        for (auto &component : components) {
            component.object_id = a.u32();
            component.transform = read_transform(a);
        }
        return b.AddComponentObject(std::move(name), std::move(components));
    },
    // set_part_number
    [](Builder &b, Args &a) -> uint32_t {
        const auto id = a.u32();
        b.SetPartNumber(id, a.str());
        return 0;
    },
    // add_object_metadata
    [](Builder &b, Args &a) -> uint32_t {
        const auto id = a.u32();
        auto name = a.str();
        auto value = a.str();
        b.AddObjectMetadata(id, std::move(name), std::move(value), a.str());
        return 0;
    },
    // set_object_uuid
    [](Builder &b, Args &a) -> uint32_t {
        const auto id = a.u32();
        b.SetObjectUUID(id, a.str());
        return 0;
    },
    // set_component_uuid
    [](Builder &b, Args &a) -> uint32_t {
        const auto id = a.u32();
        b.SetComponentUUID(id, a.str());
        return 0;
    },
    // set_component_transform
    [](Builder &b, Args &a) -> uint32_t {
        const auto id = a.u32();
        b.SetComponentTransform(id, read_transform(a));
        return 0;
    },
    // enable_production
    [](Builder &b, Args &a) -> uint32_t { b.EnableProduction(read_transform(a)); return 0; },
    // set_production_merge_objects
    [](Builder &b, Args &a) -> uint32_t { b.SetProductionMergeObjects(a.flag()); return 0; },
    // set_production_build_uuid
    [](Builder &b, Args &a) -> uint32_t { b.SetProductionBuildUUID(a.str()); return 0; },
    // set_production_assembly_uuid
    [](Builder &b, Args &a) -> uint32_t { b.SetProductionAssemblyUUID(a.str()); return 0; },
    // add_production_group
    [](Builder &b, Args &a) -> uint32_t {
        auto name = a.str();
        auto ids = read_ids(a);
        return b.AddProductionGroup(std::move(name), std::move(ids), a.str());
    },
    // add_build_item
    [](Builder &b, Args &a) -> uint32_t {
        const auto id = a.u32();
        const auto transform = read_transform(a);
        auto uuid = a.str();
        std::map<std::string, std::string> attributes;
        for (uint32_t count = a.u32(); count > 0; --count) {
            auto key = a.str();
            attributes[std::move(key)] = a.str();
        }
        b.AddBuildItem(id, transform, "", std::move(uuid), std::move(attributes));
        return 0;
    },
    // add_custom_part
    [](Builder &b, Args &a) -> uint32_t {
        n3mf::CustomPart part;
        part.path_in_zip = a.str();
        part.content_type = a.str();
        part.data = read_blob(a);
        b.AddCustomPart(std::move(part));
        return 0;
    },
    // add_custom_relationship
    [](Builder &b, Args &a) -> uint32_t {
        n3mf::CustomRelationship relationship;
        relationship.source_part = a.str();
        relationship.id = a.str();
        relationship.type = a.str();
        relationship.target = a.str();
        b.AddCustomRelationship(std::move(relationship));
        return 0;
    },
    // add_custom_content_type
    [](Builder &b, Args &a) -> uint32_t {
        n3mf::CustomContentType type;
        type.extension = a.str();
        type.content_type = a.str();
        b.AddCustomContentType(std::move(type));
        return 0;
    },
    // plan_production_layout: the value is [assembly_id, external object ids...]
    [](Builder &b, Args &) -> uint32_t {
        const auto layout = b.PlanProductionLayout();
        put_u32(outputs[kValue], layout.assembly_id);
        for (const auto &object : layout.external_objects) {
            put_u32(outputs[kValue], object.object_id);
        }
        return 0;
    },
    // write: builds the document and writes it to the sink
    [](Builder &b, Args &a) -> uint32_t {
        n3mf::WriteOptions options;
        options.compact_xml = a.flag();
        options.vertex_precision = static_cast<int>(a.u32());
        options.triangle_write_mode = a.flag() ? n3mf::TriangleWriteMode::FilterDegenerate
                                               : n3mf::TriangleWriteMode::Keep;
        options.watermark.payload = read_blob(a);
        a.end();
        const auto document = b.Build();
        SinkBuffer buffer;
        std::ostream stream(&buffer);
        n3mf::WriteToStream(stream, document, options);
        // WriteToStream does not flush.
        stream.flush();
        if (!stream.good()) throw n3mf::IOError("Failed to write to 3MF output stream");
        return 0;
    },
};

// nanobind maps InputError to a ValueError subclass, IOError to an OSError subclass, and
// other exceptions as listed here.
int fail() {
    const auto set = [](const char *kind, const char *message) {
        outputs[kErrorKind] = kind;
        outputs[kErrorMessage] = message;
        return 1;
    };
    try {
        throw;
    } catch (const n3mf::InputError &error) {
        return set("InputError", error.what());
    } catch (const n3mf::IOError &error) {
        return set("IOError", error.what());
    } catch (const std::bad_alloc &error) {
        return set("MemoryError", error.what());
    } catch (const std::length_error &error) {
        return set("MemoryError", error.what()); // a size that does not fit in 32 bits
    } catch (const std::invalid_argument &error) {
        return set("ValueError", error.what());
    } catch (const std::out_of_range &error) {
        return set("IndexError", error.what());
    } catch (const std::exception &error) {
        return set("RuntimeError", error.what());
    } catch (...) {
        return set("RuntimeError", "unknown C++ exception");
    }
}

} // namespace

extern "C" {

EMSCRIPTEN_KEEPALIVE Builder *n3_create() {
    try {
        return new Builder();
    } catch (...) {
        return nullptr;
    }
}

EMSCRIPTEN_KEEPALIVE void n3_destroy(Builder *builder) { delete builder; }

// The numeric result (an object or group ID) is written to *result.
EMSCRIPTEN_KEEPALIVE int n3_call(Builder *builder, uint32_t function, const uint8_t *data,
                                 uint32_t size, uint32_t *result) {
    for (auto &output : outputs) output.clear();
    try {
        if (function >= std::size(kFunctions)) throw std::logic_error("unknown function");
        Args args(data, size);
        *result = kFunctions[function](*builder, args);
        args.end();
        return 0;
    } catch (...) {
        return fail();
    }
}

// The value is [has_l2, payload...]. For tests and tools; it needs the whole file in memory.
EMSCRIPTEN_KEEPALIVE int n3_detect_watermark(const uint8_t *data, uint32_t size) {
    for (auto &output : outputs) output.clear();
    try {
        const auto found = n3mf::DetectWatermark({data, size});
        outputs[kValue].push_back(n3mf::HasL2Signature({data, size}) ? 1 : 0);
        outputs[kValue].append(found.payload.begin(), found.payload.end());
        return 0;
    } catch (...) {
        return fail();
    }
}

EMSCRIPTEN_KEEPALIVE const char *n3_output(uint32_t index) { return outputs[index].data(); }
EMSCRIPTEN_KEEPALIVE uint32_t n3_output_size(uint32_t index) { return outputs[index].size(); }
}
