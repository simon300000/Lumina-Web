// SPDX-License-Identifier: AGPL-3.0-only
// C ABI for the parts of pillow-heif 1.9.0 that its Pillow plugin uses to read files. Follows
// pillow_heif/_pillow_heif.c (BSD-3-Clause, see licenses/): the same libheif calls in the same order, with
// convert_hdr_to_8bit=1, hdr_to_16bit=1, remove_stride=0, bgr_mode=0 and no preferred decoder.
#include <libheif/heif.h>
#include <libheif/heif_aux_images.h>
#include <libheif/heif_properties.h>

#include <emscripten/emscripten.h>

#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <new>
#include <string>
#include <vector>

#define HEIF_EXPORT extern "C" EMSCRIPTEN_KEEPALIVE

namespace {

// The Python exceptions of check_error()
enum Status : int { kOk, kEOFError, kValueError, kSyntaxError, kRuntimeError, kMemoryError };

struct Image {
    heif_image_handle *handle = nullptr;
    heif_image *decoded = nullptr;
    int channels = 0;
    bool primary = false;
    bool hdr_to_8bit = true;
    heif_chroma chroma = heif_chroma_undefined;
    std::vector<heif_item_id> metadata;

    ~Image() {
        if (decoded) heif_image_release(decoded);
        if (handle) heif_image_handle_release(handle);
    }
};

struct File {
    uint8_t *bytes = nullptr;
    std::vector<Image *> images;
    // Results of the last call
    std::vector<uint8_t> buffer;
    std::string type, content_type;

    ~File() {
        for (Image *image : images) delete image;
        ::free(bytes);
    }
};

std::string g_error;

int check(heif_error error) {
    if (error.code == heif_error_Ok) return kOk;
    g_error = error.message;
    switch (error.code) {
    case heif_error_Decoder_plugin_error:
        return error.subcode == 100 ? kEOFError : kValueError;
    case heif_error_Invalid_input:
    case heif_error_Usage_error:
        return kValueError;
    case heif_error_Unsupported_filetype:
    case heif_error_Unsupported_feature:
    case heif_error_Color_profile_does_not_exist:
        return kSyntaxError;
    default:
        return kRuntimeError;
    }
}

template <class F>
int guard(F &&f) {
    try {
        return f();
    } catch (const std::bad_alloc &) {
        g_error.clear();
        return kMemoryError;
    }
}

int load(File &file, size_t size) {
    heif_context *context = heif_context_alloc();
    struct Free {
        heif_context *context;
        ~Free() { heif_context_free(context); }
    } free_context{context};

    int status = check(heif_context_read_from_memory_without_copy(context, file.bytes, size, nullptr));
    if (status) return status;
    heif_context_set_max_decoding_threads(context, 0);
    heif_item_id primary_id;
    if ((status = check(heif_context_get_primary_image_ID(context, &primary_id)))) return status;
    int count = heif_context_get_number_of_top_level_images(context);
    std::vector<heif_item_id> ids(count);
    count = heif_context_get_list_of_top_level_image_IDs(context, ids.data(), count);
    for (int i = 0; i < count; i++) {
        bool primary = ids[i] == primary_id;
        heif_image_handle *handle = nullptr;
        heif_error error = primary ? heif_context_get_primary_image_handle(context, &handle)
                                   : heif_context_get_image_handle(context, ids[i], &handle);
        if (error.code != heif_error_Ok) continue;
        heif_colorspace colorspace;
        heif_chroma chroma;
        error = heif_image_handle_get_preferred_decoding_colorspace(handle, &colorspace, &chroma);
        if (error.code != heif_error_Ok) {
            heif_image_handle_release(handle);
            continue;
        }
        Image *image = new Image;
        file.images.push_back(image);
        image->handle = handle;
        image->primary = primary;
        image->chroma = chroma;
        bool alpha = heif_image_handle_has_alpha_channel(handle);
        if (chroma == heif_chroma_monochrome && colorspace == heif_colorspace_monochrome && !alpha) {
            image->channels = 1;
            image->hdr_to_8bit = false;
        } else {
            image->channels = alpha ? 4 : 3;
        }
    }
    return kOk;
}

} // namespace

HEIF_EXPORT const char *hf_version() { return heif_get_version(); }

HEIF_EXPORT const char *hf_error() { return g_error.c_str(); }

HEIF_EXPORT File *hf_new() { return new (std::nothrow) File; }

HEIF_EXPORT void hf_delete(File *file) { delete file; }

/** Takes ownership of `bytes`, which must come from malloc. They stay in memory until hf_delete. */
HEIF_EXPORT int hf_load(File *file, uint8_t *bytes, size_t size) {
    file->bytes = bytes;
    return guard([&] { return load(*file, size); });
}

HEIF_EXPORT int hf_count(File *file) { return int(file->images.size()); }

/** width, height, channels, bits, premultiplied, primary, chroma, number of metadata blocks */
HEIF_EXPORT int hf_info(File *file, int index, int32_t *out) {
    return guard([&] {
        Image &image = *file->images[index];
        heif_image_handle *handle = image.handle;
        int count = heif_image_handle_get_number_of_metadata_blocks(handle, nullptr);
        image.metadata.resize(count);
        count = count ? heif_image_handle_get_list_of_metadata_block_IDs(handle, nullptr, image.metadata.data(), count) : 0;
        image.metadata.resize(count);
        const int32_t values[] = {
            heif_image_handle_get_width(handle),
            heif_image_handle_get_height(handle),
            image.channels,
            heif_image_handle_get_luma_bits_per_pixel(handle),
            image.channels == 4 && heif_image_handle_is_premultiplied_alpha(handle),
            image.primary,
            image.chroma,
            count,
        };
        memcpy(out, values, sizeof(values));
        return int(kOk);
    });
}

HEIF_EXPORT const uint8_t *hf_buffer(File *file) { return file->buffer.data(); }
HEIF_EXPORT size_t hf_buffer_size(File *file) { return file->buffer.size(); }
HEIF_EXPORT const char *hf_type(File *file) { return file->type.c_str(); }
HEIF_EXPORT const char *hf_content_type(File *file) { return file->content_type.c_str(); }

/** Returns -1 if this block is None in Python, which the plugin then leaves out. */
HEIF_EXPORT int hf_metadata(File *file, int index, int block) {
    return guard([&] {
        Image &image = *file->images[index];
        heif_item_id id = image.metadata[block];
        const char *type = heif_image_handle_get_metadata_type(image.handle, id);
        const char *content_type = heif_image_handle_get_metadata_content_type(image.handle, id);
        file->type = type ? type : "";
        file->content_type = content_type ? content_type : "";
        file->buffer.resize(heif_image_handle_get_metadata_size(image.handle, id));
        // libheif must get a pointer even when there is nothing to copy, as from malloc(0).
        uint8_t empty;
        heif_error error =
            heif_image_handle_get_metadata(image.handle, id, file->buffer.empty() ? &empty : file->buffer.data());
        if (error.code == heif_error_Ok) return int(kOk);
        return error.code == heif_error_Memory_allocation_error ? check(error) : -1;
    });
}

/**
 * The other calls of HeifImage.__init__ that can fail, so that the same files can be opened: the types of
 * the auxiliary images and the camera matrices. Their values are not used. pillow-heif ignores the errors of
 * thumbnails, depth images (except MemoryError) and tiling, and the HDR values have none.
 */
HEIF_EXPORT int hf_check(File *file, int index) {
    return guard([&] {
        heif_image_handle *handle = file->images[index]->handle;
        int filter = LIBHEIF_AUX_IMAGE_FILTER_OMIT_ALPHA | LIBHEIF_AUX_IMAGE_FILTER_OMIT_DEPTH;
        int count = heif_image_handle_get_number_of_auxiliary_images(handle, filter);
        std::vector<heif_item_id> ids(count);
        if (count) count = heif_image_handle_get_list_of_auxiliary_image_IDs(handle, filter, ids.data(), count);
        for (int i = 0; i < count; i++) {
            heif_image_handle *aux;
            if (int status = check(heif_image_handle_get_auxiliary_image_handle(handle, ids[i], &aux))) return status;
            const char *type = nullptr;
            int status = check(heif_image_handle_get_auxiliary_type(aux, &type));
            if (!status) heif_image_handle_release_auxiliary_type(aux, &type);
            heif_image_handle_release(aux);
            if (status) return status;
        }
        if (heif_image_handle_has_camera_intrinsic_matrix(handle)) {
            heif_camera_intrinsic_matrix matrix;
            if (int status = check(heif_image_handle_get_camera_intrinsic_matrix(handle, &matrix))) return status;
        }
        if (heif_image_handle_has_camera_extrinsic_matrix(handle)) {
            heif_camera_extrinsic_matrix *matrix;
            double rotation[9];
            if (int status = check(heif_image_handle_get_camera_extrinsic_matrix(handle, &matrix))) return status;
            heif_error error = heif_camera_extrinsic_matrix_get_rotation_matrix(matrix, rotation);
            heif_camera_extrinsic_matrix_release(matrix);
            if (int status = check(error)) return status;
        }
        return int(kOk);
    });
}

/** Writes the kind: 0 none, 1 nclx (12 numbers), 2 rICC, 3 prof (both in the buffer). */
HEIF_EXPORT int hf_color_profile(File *file, int index, double *out) {
    return guard([&] {
        heif_image_handle *handle = file->images[index]->handle;
        heif_color_profile_type type = heif_image_handle_get_color_profile_type(handle);
        out[0] = 0;
        if (type == heif_color_profile_type_not_present) return int(kOk);
        if (type == heif_color_profile_type_nclx) {
            heif_color_profile_nclx *p;
            if (int status = check(heif_image_handle_get_nclx_color_profile(handle, &p))) return status;
            const double values[] = {
                1,
                double(p->color_primaries),
                double(p->transfer_characteristics),
                double(p->matrix_coefficients),
                double(p->full_range_flag),
                p->color_primary_red_x,
                p->color_primary_red_y,
                p->color_primary_green_x,
                p->color_primary_green_y,
                p->color_primary_blue_x,
                p->color_primary_blue_y,
                p->color_primary_white_x,
                p->color_primary_white_y,
            };
            memcpy(out, values, sizeof(values));
            heif_nclx_color_profile_free(p);
            return int(kOk);
        }
        out[0] = type == heif_color_profile_type_rICC ? 2 : 3;
        file->buffer.resize(heif_image_handle_get_raw_color_profile_size(handle));
        return file->buffer.empty() ? int(kOk)
                                    : check(heif_image_handle_get_raw_color_profile(handle, file->buffer.data()));
    });
}

/** decode_image(). Writes width, height, stride, bytes per channel and the address of the pixels. */
HEIF_EXPORT int hf_decode(File *file, int index, uint32_t *out) {
    return guard([&] {
        Image &image = *file->images[index];
        int bits = heif_image_handle_get_luma_bits_per_pixel(image.handle);
        bool wide = bits != 8 && !image.hdr_to_8bit;
        heif_decoding_options *options = heif_decoding_options_alloc();
        options->convert_hdr_to_8bit = image.hdr_to_8bit;
        heif_error error = image.channels == 1
            ? heif_decode_image(image.handle, &image.decoded, heif_colorspace_monochrome, heif_chroma_monochrome, options)
            : heif_decode_image(image.handle, &image.decoded, heif_colorspace_RGB,
                                image.channels == 4 ? heif_chroma_interleaved_RGBA : heif_chroma_interleaved_RGB, options);
        heif_decoding_options_free(options);
        if (int status = check(error)) return status;

        int stride;
        uint8_t *data = heif_image_get_plane(
            image.decoded, image.channels == 1 ? heif_channel_Y : heif_channel_interleaved, &stride);
        if (!data) {
            heif_image_release(image.decoded);
            image.decoded = nullptr;
            g_error = "heif_image_get_plane failed";
            return int(kRuntimeError);
        }
        int width = heif_image_get_primary_width(image.decoded);
        int height = heif_image_get_primary_height(image.decoded);
        if (wide && bits > 8) {
            // postprocess() with hdr_to_16bit
            for (int y = 0; y < height; y++) {
                uint16_t *row = reinterpret_cast<uint16_t *>(data + size_t(y) * stride);
                for (int x = 0; x < width * image.channels; x++) row[x] = uint16_t(row[x] << (16 - bits));
            }
        }
        out[0] = width;
        out[1] = height;
        out[2] = stride;
        out[3] = wide ? 2 : 1;
        out[4] = uint32_t(uintptr_t(data));
        return int(kOk);
    });
}
