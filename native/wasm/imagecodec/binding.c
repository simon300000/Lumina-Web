// SPDX-License-Identifier: AGPL-3.0-only
// C ABI around Pillow 13.0.0's codecs. The decoder/encoder setup follows
// src/decode.c, src/encode.c and src/_webp.c (MIT-CMU); the Python-side load
// loop and the format plugins are ported in web/src/lib/pillow_*.ts.

#include <emscripten.h>
#include <limits.h>

#include "Imaging.h"
#include "Bit.h"
#include "Gif.h"
#include "Raw.h"
#include "TiffDecode.h"
#include "ZipCodecs.h"

#include <webp/decode.h>
#include <webp/demux.h>

#define EXPORT EMSCRIPTEN_KEEPALIVE

/* ---- errors raised by libImaging ---- */

static int last_error; /* 1 MemoryError, 2 ValueError */

void *
ImagingError_MemoryError(void) {
    last_error = 1;
    return NULL;
}
void *
ImagingError_ModeError(void) {
    last_error = 2;
    return NULL;
}
void *
ImagingError_Mismatch(void) {
    last_error = 2;
    return NULL;
}
void *
ImagingError_ValueError(const char *message) {
    (void)message;
    last_error = 2;
    return NULL;
}
void
ImagingSectionEnter(ImagingSectionCookie *cookie) {
    (void)cookie;
}
void
ImagingSectionLeave(ImagingSectionCookie *cookie) {
    (void)cookie;
}

/* ---- images ---- */

EXPORT Imaging
ic_image_new(const char *mode, int width, int height) {
    last_error = 0;
    return ImagingNew(findModeID(mode), width, height);
}

EXPORT void
ic_image_delete(Imaging im) {
    ImagingDelete(im);
}

/* For modes with one byte per pixel. */
EXPORT void
ic_image_fill(Imaging im, int value) {
    for (int y = 0; y < im->ysize; y++) {
        memset(im->image[y], value, im->linesize);
    }
}

/* Packs (or unpacks) rows [y0, y1) without padding. Returns the row size, or 0
   when the raw mode is not available. */
EXPORT int
ic_image_export(Imaging im, const char *rawmode, int y0, int y1, UINT8 *out) {
    int bits;
    ImagingShuffler pack = ImagingFindPacker(im->mode, findRawModeID(rawmode), &bits);
    if (!pack) {
        return 0;
    }
    int stride = (int)(((int64_t)im->xsize * bits + 7) / 8);
    for (int y = y0; y < y1; y++) {
        pack(out + (size_t)(y - y0) * stride, (UINT8 *)im->image[y], im->xsize);
    }
    return stride;
}

EXPORT int
ic_image_import(Imaging im, const char *rawmode, int y0, int y1, const UINT8 *in) {
    int bits;
    ImagingShuffler unpack =
        ImagingFindUnpacker(im->mode, findRawModeID(rawmode), &bits);
    if (!unpack) {
        return 0;
    }
    int stride = (int)(((int64_t)im->xsize * bits + 7) / 8);
    for (int y = y0; y < y1; y++) {
        unpack((UINT8 *)im->image[y], in + (size_t)(y - y0) * stride, im->xsize);
    }
    return stride;
}

/* ---- decoders and encoders ---- */

typedef struct {
    int (*decode)(Imaging, ImagingCodecState, UINT8 *, Py_ssize_t);
    int (*encode)(Imaging, ImagingCodecState, UINT8 *, int);
    void (*cleanup)(ImagingCodecState);
    struct ImagingCodecStateInstance state;
    Imaging im;
} Codec;

extern void
ic_jpeg_configure(ImagingCodecState state, RawModeID rawmode, RawModeID jpegmode);
extern size_t
ic_jpeg_context_size(void);

static Codec *
codec_new(size_t context_size) {
    Codec *codec = calloc(1, sizeof(Codec));
    if (codec && context_size) {
        codec->state.context = calloc(1, context_size);
        if (!codec->state.context) {
            free(codec);
            codec = NULL;
        }
    }
    if (!codec) {
        last_error = 1;
    }
    return codec;
}

EXPORT void
ic_codec_delete(Codec *codec) {
    if (codec->cleanup) {
        codec->cleanup(&codec->state);
    }
    free(codec->state.buffer);
    free(codec->state.context);
    free(codec);
}

/* get_unpacker() in decode.c */
static Codec *
set_unpacker(Codec *codec, ModeID mode, RawModeID rawmode) {
    if (!codec) {
        return NULL;
    }
    int bits;
    ImagingShuffler unpack = ImagingFindUnpacker(mode, rawmode, &bits);
    if (!unpack) {
        ic_codec_delete(codec);
        last_error = 2;
        return NULL;
    }
    codec->state.shuffle = unpack;
    codec->state.bits = bits;
    codec->state.planes = rawmode == IMAGING_RAWMODE_P_2L   ? 2
                          : rawmode == IMAGING_RAWMODE_P_4L ? 4
                                                            : 0;
    return codec;
}

EXPORT Codec *
ic_raw_decoder(const char *mode, const char *rawmode, int stride, int ystep) {
    last_error = 0;
    Codec *codec = set_unpacker(
        codec_new(sizeof(RAWSTATE)), findModeID(mode), findRawModeID(rawmode)
    );
    if (codec) {
        codec->decode = ImagingRawDecode;
        codec->state.ystep = ystep;
        ((RAWSTATE *)codec->state.context)->stride = stride;
    }
    return codec;
}

EXPORT Codec *
ic_zip_decoder(const char *mode, const char *rawmode, int interlaced) {
    last_error = 0;
    Codec *codec = set_unpacker(
        codec_new(sizeof(ZIPSTATE)), findModeID(mode), findRawModeID(rawmode)
    );
    if (codec) {
        codec->decode = ImagingZipDecode;
        codec->cleanup = ImagingZipDecodeCleanup;
        ((ZIPSTATE *)codec->state.context)->interlaced = interlaced;
    }
    return codec;
}

EXPORT Codec *
ic_jpeg_decoder(const char *mode, const char *rawmode_name, const char *jpegmode) {
    last_error = 0;
    RawModeID rawmode = findRawModeID(rawmode_name);
    if (ImagingJpegUseJCSExtensions() && rawmode == IMAGING_RAWMODE_RGB) {
        rawmode = IMAGING_RAWMODE_RGBX;
    }
    Codec *codec =
        set_unpacker(codec_new(ic_jpeg_context_size()), findModeID(mode), rawmode);
    if (codec) {
        codec->decode = ImagingJpegDecode;
        codec->cleanup = ImagingJpegDecodeCleanup;
        ic_jpeg_configure(&codec->state, rawmode, findRawModeID(jpegmode));
    }
    return codec;
}

EXPORT Codec *
ic_gif_decoder(int bits, int interlace, int transparency) {
    last_error = 0;
    Codec *codec = codec_new(sizeof(GIFDECODERSTATE));
    if (codec) {
        codec->decode = ImagingGifDecode;
        GIFDECODERSTATE *context = codec->state.context;
        context->bits = bits;
        context->interlace = interlace;
        context->transparency = transparency;
    }
    return codec;
}

EXPORT Codec *
ic_packbits_decoder(const char *mode, const char *rawmode) {
    last_error = 0;
    Codec *codec =
        set_unpacker(codec_new(0), findModeID(mode), findRawModeID(rawmode));
    if (codec) {
        codec->decode = ImagingPackbitsDecode;
    }
    return codec;
}

/* Always reads the file from memory, as Pillow does for BytesIO. */
EXPORT Codec *
ic_libtiff_decoder(const char *mode, const char *rawmode, uint32_t offset) {
    last_error = 0;
    Codec *codec = set_unpacker(
        codec_new(sizeof(TIFFSTATE)), findModeID(mode), findRawModeID(rawmode)
    );
    if (codec) {
        ImagingLibTiffInit(&codec->state, 0, offset);
        codec->decode = ImagingLibTiffDecode;
    }
    return codec;
}

EXPORT Codec *
ic_zip_encoder(
    const char *mode, const char *rawmode_name, int optimize, int level, int type
) {
    last_error = 0;
    Codec *codec = codec_new(sizeof(ZIPSTATE));
    if (!codec) {
        return NULL;
    }
    RawModeID rawmode = findRawModeID(rawmode_name);
    int bits;
    codec->state.shuffle = ImagingFindPacker(findModeID(mode), rawmode, &bits);
    if (!codec->state.shuffle) {
        ic_codec_delete(codec);
        last_error = 2;
        return NULL;
    }
    codec->state.bits = bits;
    codec->encode = ImagingZipEncode;
    codec->cleanup = ImagingZipEncodeCleanup;
    ZIPSTATE *context = codec->state.context;
    if (rawmode == IMAGING_RAWMODE_P || rawmode == IMAGING_RAWMODE_PA) {
        context->mode = ZIP_PNG_PALETTE;
    }
    context->optimize = optimize;
    context->compress_level = level;
    context->compress_type = type;
    return codec;
}

/* _setimage(): 0 ok, 1 MemoryError, 2 tile outside the image. The caller has
   already rejected empty images for encoders. */
EXPORT int
ic_codec_setimage(Codec *codec, Imaging im, int x0, int y0, int x1, int y1) {
    if (x0 < 0 || y0 < 0 || x1 <= x0 || y1 <= y0 || x1 > im->xsize || y1 > im->ysize) {
        return 2;
    }
    codec->im = im;
    ImagingCodecState state = &codec->state;
    state->xoff = x0;
    state->yoff = y0;
    state->xsize = x1 - x0;
    state->ysize = y1 - y0;
    if (state->bits > 0) {
        if (!state->bytes) {
            if (state->planes) {
                if (state->xsize > INT_MAX - 7) {
                    return 1;
                }
                state->bytes = state->planes * ((state->xsize + 7) / 8);
            } else {
                if (state->xsize > ((INT_MAX / state->bits) - 7)) {
                    return 1;
                }
                state->bytes = (state->bits * state->xsize + 7) / 8;
            }
        }
        state->buffer = calloc(1, state->bytes);
        if (!state->buffer) {
            return 1;
        }
    }
    return 0;
}

EXPORT int
ic_decode(Codec *codec, UINT8 *buffer, int bytes) {
    return codec->decode(codec->im, &codec->state, buffer, bytes);
}

EXPORT int
ic_encode(Codec *codec, UINT8 *buffer, int bytes) {
    return codec->encode(codec->im, &codec->state, buffer, bytes);
}

EXPORT int
ic_codec_errcode(Codec *codec) {
    return codec->state.errcode;
}

EXPORT int
ic_last_error(void) {
    return last_error;
}

/* ---- zlib for PNG chunks ---- */

/* zlib.decompressobj().decompress(data, limit). Returns the output length, -1
   for zlib.error, or -2 when input was left over (unconsumed_tail). */
EXPORT int
ic_inflate(UINT8 *in, int in_size, UINT8 *out, int limit) {
    z_stream z = {0};
    if (inflateInit(&z) != Z_OK) {
        return -1;
    }
    z.next_in = in;
    z.avail_in = in_size;
    z.next_out = out;
    z.avail_out = limit;
    int err = inflate(&z, Z_SYNC_FLUSH);
    int size = limit - z.avail_out;
    int tail = z.avail_in;
    inflateEnd(&z);
    if (err != Z_OK && err != Z_STREAM_END && err != Z_BUF_ERROR) {
        return -1;
    }
    return err != Z_STREAM_END && tail > 0 ? -2 : size;
}

EXPORT unsigned
ic_deflate_bound(unsigned size) {
    return (unsigned)compressBound(size);
}

/* zlib.compress(data) */
EXPORT int
ic_deflate(UINT8 *in, unsigned in_size, UINT8 *out, unsigned out_size) {
    uLongf size = out_size;
    int err = compress2(out, &size, in, in_size, Z_DEFAULT_COMPRESSION);
    return err == Z_OK ? (int)size : -1;
}

/* ---- WebP (WebPAnimDecoder in _webp.c) ---- */

/* Fills info with width, height, loop, background, frames and has-alpha. */
EXPORT WebPAnimDecoder *
ic_webp_open(const UINT8 *data, unsigned size, UINT32 *info) {
    WebPData webp = {data, size};
    WebPBitstreamFeatures features;
    int alpha = 1;
    if (WebPGetFeatures(data, size, &features) == VP8_STATUS_OK) {
        alpha = features.has_alpha;
    }
    WebPAnimDecoder *decoder = WebPAnimDecoderNew(&webp, NULL);
    if (!decoder) {
        return NULL;
    }
    WebPAnimInfo anim;
    if (!WebPAnimDecoderGetInfo(decoder, &anim)) {
        WebPAnimDecoderDelete(decoder);
        return NULL;
    }
    info[0] = anim.canvas_width;
    info[1] = anim.canvas_height;
    info[2] = anim.loop_count;
    info[3] = anim.bgcolor;
    info[4] = anim.frame_count;
    info[5] = alpha;
    return decoder;
}

/* Fills out with the chunk's address and size. */
EXPORT int
ic_webp_chunk(WebPAnimDecoder *decoder, const char *name, UINT32 *out) {
    WebPChunkIterator iter;
    if (!WebPDemuxGetChunk(WebPAnimDecoderGetDemuxer(decoder), name, 1, &iter)) {
        return 0;
    }
    out[0] = (UINT32)(uintptr_t)iter.chunk.bytes;
    out[1] = (UINT32)iter.chunk.size;
    WebPDemuxReleaseChunkIterator(&iter);
    return 1;
}

/* Returns the next frame (canvas_width * 4 * canvas_height bytes) or NULL. */
EXPORT UINT8 *
ic_webp_next(WebPAnimDecoder *decoder, int *timestamp) {
    uint8_t *frame;
    return WebPAnimDecoderGetNext(decoder, &frame, timestamp) ? frame : NULL;
}

EXPORT void
ic_webp_delete(WebPAnimDecoder *decoder) {
    WebPAnimDecoderDelete(decoder);
}
