// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a port of Lumina-Layers (Lumina Studio)
// https://github.com/lumina-layer-studio/Lumina-Layers
//
// C ABI for the fatcat-metadata functions used by Lumina. It follows cpp/bindings/module.cpp
// (data selection and error conversion), but every JSON value stays text so that `1.0` is
// never rewritten as `1`. Errors are reported with the name of the Python exception that the
// original binding raises, including the types pybind11 uses for uncaught C++ exceptions.

#include <array>
#include <filesystem>
#include <functional>
#include <iterator>
#include <new>
#include <optional>
#include <stdexcept>
#include <string>
#include <string_view>

#include <emscripten/emscripten.h>
#include <nlohmann/json.hpp>

#include "args.h"
#include "fatcat/metadata_components.h"
#include "fatcat/native_project_source.h"
#include "fatcat/project_settings.h"
#include "fatcat/source_material_slots.h"
#include "fatcat/template_import.h"
#include "fatcat/wipe_tower.h"
#include "supported_targets.h"

namespace {

using lumina::Args;

const std::filesystem::path kDataRoot("/fatcat");
const std::filesystem::path kNativeSources("/fatcat/native_project_sources");

struct PythonValueError : std::runtime_error {
    using std::runtime_error::runtime_error;
};

enum Output { kValue, kErrorKind, kErrorMessage, kErrorDetail, kOutputCount };
std::string outputs[kOutputCount];

void fail(const char *kind, const char *message, std::string detail = "") {
    outputs[kErrorKind] = kind;
    outputs[kErrorMessage] = message;
    outputs[kErrorDetail] = std::move(detail);
}

// raise_project_validation()
template <typename Error>
void fail_validation(const Error &error) {
    if (error.diagnostic_json().empty()) return fail("ValueError", error.what());
    fail("ProjectValidationError", error.what(), error.diagnostic_json());
}

std::string read_packaged_target(const std::string &slicer) {
    return fatcat::metadata_target_data(slicer, "", kDataRoot);
}

std::string read_requested_target(const std::string &request_json) {
    const auto request = nlohmann::json::parse(request_json);
    const auto slicer = request.at("slicer_id").get<std::string>();
    return fatcat::metadata_target_data(slicer, request.value("application_version", ""),
                                        kDataRoot);
}

std::string source_reader_target(const std::string &request_json) {
    try {
        return read_requested_target(request_json);
    } catch (const nlohmann::json::exception &) {
        throw PythonValueError("invalid source reader target selector");
    } catch (const fatcat::ProjectSettingsError &) {
        throw PythonValueError(
            "requested source reader target is unavailable in the installed metadata");
    } catch (const std::filesystem::filesystem_error &) {
        throw PythonValueError("installed source reader target data could not be opened");
    }
}

std::array<std::string, 6> read_import_targets(const std::string &source_slicer) {
    std::array<std::string, 6> targets;
    std::size_t index = 0;
    for (const auto &target : fatcat::detail::supported_targets()) {
        if (target.at("template_import").get<bool>() && target.value("legacy_import_slot", true)) {
            const auto slicer = target.at("slicer_id").get<std::string>();
            targets.at(index++) =
                slicer == source_slicer
                    ? read_packaged_target(slicer)
                    : nlohmann::json{{"target_contract", {{"slicer_id", slicer}}}}.dump();
        }
    }
    return targets;
}

std::array<std::string, 6> import_targets(std::optional<std::string_view> source_model_xml,
                                          std::optional<std::string_view> slice_info_xml) {
    const auto identity = nlohmann::json::parse(
        fatcat::detect_template_source(source_model_xml, slice_info_xml));
    return read_import_targets(identity.at("source_slicer").is_null()
                                   ? ""
                                   : identity.at("source_slicer").get<std::string>());
}

// How the original binding converts C++ exceptions for one function.
enum class Catch {
    None,       // uncaught: pybind11's default conversion
    Value,      // every exception becomes ValueError
    Validation, // ProjectSettingsError keeps its detail, the rest use pybind11's default
    Both,       // ProjectSettingsError keeps its detail, the rest become ValueError
    Model,      // MetadataComponentsError keeps its detail, the rest become ValueError
    WipeTower,  // only WipeTowerError becomes ValueError
};

struct Function {
    Catch rule;
    std::function<std::string(Args &)> call;
};

// The order must match FUNCTIONS in web/src/wasm/fatcat.ts.
const Function kFunctions[] = {
    // metadata_target
    {Catch::None, [](Args &args) {
         const auto target = nlohmann::json::parse(read_packaged_target(args.str()));
         return target.at("target_contract").dump();
     }},
    // metadata_resource_specs
    {Catch::None, [](Args &args) {
         const auto target = nlohmann::json::parse(read_packaged_target(args.str()));
         return target.at("package_dialect").at("metadata_components").at("resources").dump();
     }},
    // native_project_source_catalog
    {Catch::Value, [](Args &args) {
         const auto slicer = args.str();
         const auto target = nlohmann::json::parse(read_packaged_target(slicer));
         const auto version =
             target.at("target_contract").at("application_version").get<std::string>();
         return fatcat::native_project_source_catalog(slicer, version, kNativeSources);
     }},
    // native_project_source
    {Catch::Value, [](Args &args) {
         return fatcat::native_project_source(args.str(), kNativeSources);
     }},
    // list_native_fields
    {Catch::Value, [](Args &args) {
         const auto slicer = args.str();
         const auto version = args.str();
         return fatcat::native_field_inventory(slicer, version, kDataRoot);
     }},
    // compose_project_settings
    {Catch::Both, [](Args &args) {
         const auto project = args.optional();
         const auto request = args.str();
         if (!project) return fatcat::compose_builtin_project_settings(request, kDataRoot);
         if (nlohmann::json::parse(request).contains("project_source")) {
             throw fatcat::ProjectSettingsError(
                 "project_source requires project_json=None or the one-argument built-in "
                 "overload");
         }
         return fatcat::compose_project_settings_from_data(*project, request, kDataRoot);
     }},
    // resolve_project_materials
    {Catch::Both, [](Args &args) {
         return fatcat::resolve_project_materials(args.str(), kDataRoot);
     }},
    // compose_model_metadata
    {Catch::Model, [](Args &args) {
         const auto project = args.str();
         return fatcat::compose_model_metadata_from_data(project, args.str(), kDataRoot);
     }},
    // patch_wipe_tower
    {Catch::WipeTower, [](Args &args) {
         const auto project = args.str();
         const auto settings = args.str();
         return fatcat::patch_wipe_tower(project, settings, args.str());
     }},
    // read_source_metadata
    {Catch::Validation, [](Args &args) {
         const auto project = args.str();
         const auto model_settings = args.str();
         const auto request = args.str();
         const auto source_model = args.optional();
         const auto slice_info = args.optional();
         const auto placement = args.optional();
         return fatcat::read_source_metadata(project, model_settings,
                                             source_reader_target(request), source_model,
                                             slice_info, placement, request);
     }},
    // read_project_layout
    {Catch::Validation, [](Args &args) {
         const auto project = args.str();
         const auto request = args.str();
         return fatcat::read_project_layout(project, source_reader_target(request), request);
     }},
    // read_placement_warnings
    {Catch::None, [](Args &args) { return fatcat::read_placement_warnings(args.optional()); }},
    // read_model_object_metadata
    {Catch::None, [](Args &args) { return fatcat::read_model_object_metadata(args.str()); }},
    // extract_source_material_slots
    {Catch::Both, [](Args &args) {
         const auto project = args.str();
         const auto model_settings = args.str();
         const auto request = args.str();
         return fatcat::extract_source_material_slots(
             project, model_settings, source_reader_target(request), request);
     }},
    // serialize_layer_config_ranges
    {Catch::None, [](Args &args) {
         const auto data = args.str();
         return fatcat::serialize_layer_config_ranges(data, args.f64());
     }},
    // template_import_parts
    {Catch::Value, [](Args &args) {
         return fatcat::template_import_parts(read_requested_target(args.str()));
     }},
    // resolve_template_build_plate
    {Catch::Value, [](Args &args) {
         const auto request = args.str();
         const auto plate_uid = args.str();
         const auto model_plate = args.optional();
         const auto sidecar_bed = args.optional();
         const auto project_bed = args.optional();
         return fatcat::resolve_template_build_plate(read_requested_target(request), plate_uid,
                                                     model_plate, sidecar_bed, project_bed);
     }},
    // detect_template_source
    {Catch::Value, [](Args &args) {
         const auto source_model = args.optional();
         const auto slice_info = args.optional();
         const auto t = import_targets(source_model, slice_info);
         return fatcat::detect_template_source(source_model, slice_info, t[0], t[1], t[2], t[3],
                                               t[4], t[5]);
     }},
    // import_template_metadata
    {Catch::Value, [](Args &args) {
         const auto project = args.str();
         const auto source_model = args.optional();
         const auto slice_info = args.optional();
         const auto model_settings = args.optional();
         const auto sidecar = args.optional();
         const auto request = args.str();
         const bool explicit_hint = args.flag();
         const auto selected = read_requested_target(request);
         const auto t = import_targets(source_model, slice_info);
         return fatcat::import_template_metadata(project, source_model, slice_info,
                                                 model_settings, sidecar, selected, t[0], t[1],
                                                 t[2], t[3], t[4], t[5], explicit_hint);
     }},
    // validate_template_hardware
    {Catch::None, [](Args &args) {
         const auto project = args.str();
         const auto expected = args.str();
         const auto source_slicer = args.str();
         fatcat::validate_template_hardware(project, expected, source_slicer, args.str());
         return std::string();
     }},
};

// pybind11's default exception translator.
void fail_default() {
    try {
        throw;
    } catch (const PythonValueError &error) {
        fail("ValueError", error.what());
    } catch (const std::bad_alloc &error) {
        fail("MemoryError", error.what());
    } catch (const std::domain_error &error) {
        fail("ValueError", error.what());
    } catch (const std::invalid_argument &error) {
        fail("ValueError", error.what());
    } catch (const std::length_error &error) {
        fail("ValueError", error.what());
    } catch (const std::out_of_range &error) {
        fail("IndexError", error.what());
    } catch (const std::range_error &error) {
        fail("ValueError", error.what());
    } catch (const std::overflow_error &error) {
        fail("OverflowError", error.what());
    } catch (const std::exception &error) {
        fail("RuntimeError", error.what());
    } catch (...) {
        fail("RuntimeError", "Caught an unknown exception!");
    }
}

} // namespace

extern "C" {

EMSCRIPTEN_KEEPALIVE int fc_call(uint32_t function, const uint8_t *data, uint32_t size) {
    for (auto &output : outputs) output.clear();
    try {
        if (function >= std::size(kFunctions)) throw std::logic_error("unknown function");
        const auto &entry = kFunctions[function];
        const bool keeps_detail = entry.rule == Catch::Validation || entry.rule == Catch::Both;
        const bool converts_all = entry.rule == Catch::Value || entry.rule == Catch::Both ||
                                  entry.rule == Catch::Model;
        Args args(data, size);
        try {
            outputs[kValue] = entry.call(args);
            args.end();
            return 0;
        } catch (const fatcat::ProjectSettingsError &error) {
            if (keeps_detail) fail_validation(error);
            else if (converts_all) fail("ValueError", error.what());
            else fail_default();
        } catch (const fatcat::MetadataComponentsError &error) {
            if (entry.rule == Catch::Model) fail_validation(error);
            else if (converts_all) fail("ValueError", error.what());
            else fail_default();
        } catch (const fatcat::WipeTowerError &error) {
            if (entry.rule == Catch::WipeTower || converts_all) fail("ValueError", error.what());
            else fail_default();
        } catch (const std::exception &error) {
            if (converts_all) fail("ValueError", error.what());
            else fail_default();
        }
    } catch (...) {
        fail_default();
    }
    return 1;
}

EMSCRIPTEN_KEEPALIVE const char *fc_output(uint32_t index) { return outputs[index].data(); }
EMSCRIPTEN_KEEPALIVE uint32_t fc_output_size(uint32_t index) { return outputs[index].size(); }

EMSCRIPTEN_KEEPALIVE void fc_clear() {
    for (auto &output : outputs) std::string().swap(output);
}

// SHA-256 of the uncompressed data pack that this build was made with.
EMSCRIPTEN_KEEPALIVE const char *fc_data_sha256() { return FATCAT_DATA_SHA256; }
}
