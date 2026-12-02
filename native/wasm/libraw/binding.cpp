// SPDX-License-Identifier: AGPL-3.0-only
// C ABI for the parts of rawpy 0.28.0 that Lumina Studio uses. Follows rawpy/_rawpy.pyx and
// rawpy/data_helper.h (MIT, see licenses/rawpy-MIT.txt): the same LibRaw calls in the same order, the
// same parameters and the same black level calculation.
#include "libraw/libraw.h"

#include <emscripten/emscripten.h>

#include <climits>
#include <cstdint>
#include <cstring>
#include <new>

#define RAW_EXPORT extern "C" EMSCRIPTEN_KEEPALIVE

namespace {

struct Raw {
    LibRaw p;
    uint8_t *bytes = nullptr; // freed after unpack, like RawPy.bytes
    libraw_processed_image_t *image = nullptr;

    ~Raw() {
        if (image) LibRaw::dcraw_clear_mem(image);
        p.recycle();
        ::free(bytes);
    }
};

// A failed allocation outside LibRaw's own handling would end the Python process.
template <class F>
int guard(F &&f) {
    try {
        return f();
    } catch (const std::bad_alloc &) {
        return LIBRAW_UNSUFFICIENT_MEMORY;
    } catch (...) {
        return LIBRAW_UNSPECIFIED_ERROR;
    }
}

// rawpy/data_helper.h adjust_bl_()
void black_levels(LibRaw &libraw, unsigned out[4]) {
    unsigned cblack[LIBRAW_CBLACK_SIZE];
    memcpy(cblack, libraw.imgdata.rawdata.color.cblack, sizeof(cblack));
    unsigned black = libraw.imgdata.rawdata.color.black;
    unsigned filters = libraw.imgdata.idata.filters;

    if (filters > 1000 && (cblack[4] + 1) / 2 == 1 && (cblack[5] + 1) / 2 == 1) {
        int clrs[4];
        int lastg = -1, gcnt = 0;
        for (int c = 0; c < 4; c++) {
            clrs[c] = libraw.FC(c / 2, c % 2);
            if (clrs[c] == 1) {
                gcnt++;
                lastg = c;
            }
        }
        if (gcnt > 1 && lastg >= 0) clrs[lastg] = 3;
        for (int c = 0; c < 4; c++)
            cblack[clrs[c]] += cblack[6 + c / 2 % cblack[4] * cblack[5] + c % 2 % cblack[5]];
        cblack[4] = cblack[5] = 0;
    } else if (filters <= 1000 && cblack[4] == 1 && cblack[5] == 1) {
        for (int c = 0; c < 4; c++) cblack[c] += cblack[6];
        cblack[4] = cblack[5] = 0;
    }
    // The original compares signed and unsigned values in the same way.
    int i = cblack[3];
    int c;
    for (c = 0; c < 3; c++)
        if ((unsigned)i > cblack[c]) i = cblack[c];
    for (c = 0; c < 4; c++) cblack[c] -= i;
    black += i;

    if (cblack[4] && cblack[5]) {
        i = cblack[6];
        for (c = 1; (unsigned)c < cblack[4] * cblack[5]; c++)
            if ((unsigned)i > cblack[6 + c]) i = cblack[6 + c];
        int nonz = 0;
        for (c = 0; (unsigned)c < cblack[4] * cblack[5]; c++) {
            cblack[6 + c] -= i;
            if (cblack[6 + c]) nonz++;
        }
        black += i;
        if (!nonz) cblack[4] = cblack[5] = 0;
    }
    for (c = 0; c < 4; c++) out[c] = cblack[c] + black;
}

} // namespace

RAW_EXPORT int raw_version() { return LibRaw::versionNumber(); }

RAW_EXPORT Raw *raw_new() { return new (std::nothrow) Raw; }

RAW_EXPORT void raw_delete(Raw *raw) { delete raw; }

RAW_EXPORT const char *raw_strerror(int code) { return LibRaw::strerror(code); }

/** RawPy.handle_error() also fails when this is not 0. */
RAW_EXPORT int raw_error_count(Raw *raw) { return raw->p.error_count(); }

/** Takes ownership of `bytes`, which must come from malloc. */
RAW_EXPORT int raw_open(Raw *raw, uint8_t *bytes, size_t size) {
    raw->bytes = bytes;
    return guard([&] { return raw->p.open_buffer(bytes, size); });
}

/** Sizes known before unpacking, to estimate the memory. */
RAW_EXPORT void raw_sizes(Raw *raw, double *out) {
    const libraw_image_sizes_t &s = raw->p.imgdata.sizes;
    const libraw_iparams_t &i = raw->p.imgdata.idata;
    const double values[] = {
        double(s.raw_width), double(s.raw_height), double(s.width), double(s.height),
        double(s.top_margin), double(s.left_margin), double(i.filters), double(i.colors),
        double(raw->p.get_internal_data_pointer()->internal_output_params.fuji_width), s.pixel_aspect,
    };
    memcpy(out, values, sizeof(values));
}

RAW_EXPORT int raw_unpack(Raw *raw) {
    int code = guard([&] { return raw->p.unpack(); });
    if (code == 0 && raw->p.error_count() == 0) {
        ::free(raw->bytes);
        raw->bytes = nullptr;
    }
    return code;
}

/** raw_image.ndim and shape[2]: 1, 3 or 4 values per pixel, or 0 for RuntimeError('unsupported raw data'). */
RAW_EXPORT int raw_channels(Raw *raw) {
    const libraw_rawdata_t &r = raw->p.imgdata.rawdata;
    return r.raw_image ? 1 : r.color3_image ? 3 : r.color4_image ? 4 : 0;
}

/** black_level_per_channel (4), white_level, camera_whitebalance (4) */
RAW_EXPORT void raw_levels(Raw *raw, double *out) {
    unsigned black[4];
    black_levels(raw->p, black);
    const libraw_colordata_t &color = raw->p.imgdata.rawdata.color;
    // rawpy returns these unsigned values as Python int.
    for (int c = 0; c < 4; c++) out[c] = double(black[c]);
    out[4] = double(color.maximum);
    for (int c = 0; c < 4; c++) out[5 + c] = double(color.cam_mul[c]);
}

RAW_EXPORT const char *raw_color_desc(Raw *raw) { return raw->p.imgdata.idata.cdesc; }

/**
 * RawPy.dcraw_process(). `v` holds the rawpy.Params fields that Lumina sets: user_qual, use_camera_wb,
 * user_mul[4], output_color, output_bps, no_auto_bright, no_auto_scale, gamm[2]. All others have the
 * default values of rawpy.Params.
 */
RAW_EXPORT int raw_process(Raw *raw, const double *v) {
    libraw_output_params_t &p = raw->p.imgdata.params;
    p.user_qual = int(v[0]);
    p.half_size = 0;
    p.four_color_rgb = 0;
    p.dcb_iterations = 0;
    p.dcb_enhance_fl = 0;
    p.fbdd_noiserd = 0;
    p.threshold = 0.0f;
    p.med_passes = 0;
    p.use_camera_wb = int(v[1]);
    p.use_auto_wb = 0;
    for (int c = 0; c < 4; c++) p.user_mul[c] = float(v[2 + c]);
    p.output_color = int(v[6]);
    p.output_bps = int(v[7]);
    p.user_flip = -1;
    p.user_black = -1;
    p.user_sat = -1;
    p.no_auto_bright = int(v[8]);
    p.no_auto_scale = int(v[9]);
    p.auto_bright_thr = LIBRAW_DEFAULT_AUTO_BRIGHTNESS_THRESHOLD;
    p.adjust_maximum_thr = 0.75f;
    p.bright = 1.0f;
    p.highlight = 0;
    p.exp_correc = -1;
    p.exp_shift = 1.0f;
    p.exp_preser = 0.0f;
    p.bad_pixels = nullptr;
    p.gamm[0] = v[10];
    p.gamm[1] = v[11];
    p.aber[0] = 1;
    p.aber[2] = 1;
    return guard([&] { return raw->p.dcraw_process(); });
}

/** RawPy.dcraw_make_mem_image(). Writes width, height, colors, bits and the address of the pixels. */
RAW_EXPORT int raw_image(Raw *raw, uint32_t *out) {
    int code = 0;
    raw->image = raw->p.dcraw_make_mem_image(&code);
    if (code || !raw->image) return code ? code : LIBRAW_UNSUFFICIENT_MEMORY;
    out[0] = raw->image->width;
    out[1] = raw->image->height;
    out[2] = raw->image->colors;
    out[3] = raw->image->bits;
    out[4] = uint32_t(uintptr_t(raw->image->data));
    return 0;
}
