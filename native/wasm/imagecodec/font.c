// SPDX-License-Identifier: AGPL-3.0-only
// Basic text layout and rendering, ported from Pillow 13.0.0 src/_imagingft.c (MIT-CMU):
// text_layout_fallback(), bounding_box_and_anchors() and font_render_impl() for horizontal
// text with the "la" anchor, gray masks and no stroke. The only font is the one returned by
// ImageFont.load_default(), at its default size of 10.

#include <emscripten.h>
#include <math.h>
#include <stdint.h>
#include <string.h>

#include <ft2build.h>
#include FT_FREETYPE_H
#include FT_GLYPH_H

#define EXPORT EMSCRIPTEN_KEEPALIVE
#define PIXEL(x) ((((x) + 32) & -64) >> 6)

static const unsigned char font_data[] = {
#embed "fonts/Aileron-Regular-Pillow.ttf"
};

static FT_Library library;
static FT_Face face;

static int
load_font(void) {
    if (face) {
        return 0;
    }
    int error = library ? 0 : FT_Init_FreeType(&library);
    if (!error) {
        error = FT_New_Memory_Face(library, font_data, sizeof(font_data), 0, &face);
    }
    if (!error) {
        FT_Size_RequestRec request = {FT_SIZE_REQUEST_TYPE_NOMINAL, 640, 640, 0, 0};
        error = FT_Request_Size(face, &request);
    }
    return error;
}

/* font.getsize(): writes width, height, x offset and y offset. Returns a FreeType error. */
EXPORT int
ic_text_size(const uint32_t *text, int count, int *out) {
    int error = load_font();
    if (error) {
        return error;
    }
    long position = 0;
    int x_min = 0, x_max = 0, y_min = 0, y_max = 0;
    for (int i = 0; i < count; i++) {
        FT_UInt index = FT_Get_Char_Index(face, text[i]);
        error = FT_Load_Glyph(face, index, FT_LOAD_DEFAULT);
        if (error) {
            return error;
        }
        int px = PIXEL(position);
        position += face->glyph->metrics.horiAdvance;
        int advanced = PIXEL(position);
        if (advanced > x_max) {
            x_max = advanced;
        }
        FT_Glyph glyph;
        error = FT_Get_Glyph(face->glyph, &glyph);
        if (error) {
            return error;
        }
        FT_BBox box;
        FT_Glyph_Get_CBox(glyph, FT_GLYPH_BBOX_PIXELS, &box);
        FT_Done_Glyph(glyph);
        if (box.xMax + px > x_max) {
            x_max = box.xMax + px;
        }
        if (box.xMin + px < x_min) {
            x_min = box.xMin + px;
        }
        if (box.yMax > y_max) {
            y_max = box.yMax;
        }
        if (box.yMin < y_min) {
            y_min = box.yMin;
        }
    }
    out[0] = x_max - x_min;
    out[1] = y_max - y_min;
    out[2] = x_min;
    out[3] = (count ? PIXEL(face->size->metrics.ascender) : 0) - y_max;
    return 0;
}

/* font.render() with start=(0, 0) into a cleared width * height mask. */
EXPORT int
ic_text_render(const uint32_t *text, int count, uint8_t *mask, int width, int height) {
    int error = load_font();
    long x = 0;
    int x_min = 0, y_max = 0;
    for (int i = 0; !error && i < count; i++) {
        error = FT_Load_Glyph(face, FT_Get_Char_Index(face, text[i]), FT_LOAD_RENDER);
        FT_GlyphSlot slot = face->glyph;
        if (slot->bitmap_top > y_max) {
            y_max = slot->bitmap_top;
        }
        if (slot->bitmap_left + PIXEL(x) < x_min) {
            x_min = slot->bitmap_left + PIXEL(x);
        }
        x += slot->metrics.horiAdvance;
    }
    x = -x_min * 64;
    for (int i = 0; !error && i < count; i++) {
        error = FT_Load_Glyph(face, FT_Get_Char_Index(face, text[i]), FT_LOAD_RENDER);
        if (error) {
            break;
        }
        FT_GlyphSlot slot = face->glyph;
        FT_Bitmap *bitmap = &slot->bitmap;
        int xx = PIXEL(x) + slot->bitmap_left;
        int yy = y_max - slot->bitmap_top;
        const uint8_t *source = bitmap->buffer;
        for (unsigned row = 0; source && row < bitmap->rows; row++, yy++) {
            for (int k = 0; yy >= 0 && yy < height && k < (int)bitmap->width; k++) {
                unsigned alpha = source[k];
                if (alpha == 0 || xx + k < 0 || xx + k >= width) {
                    continue;
                }
                uint8_t *target = mask + (size_t)yy * width + xx + k;
                unsigned blend = *target * (255 - alpha) + 128;
                unsigned sum = alpha + (((blend >> 8) + blend) >> 8);
                *target = *target == 0 ? alpha : sum > 255 ? 255 : sum;
            }
            source += bitmap->pitch;
        }
        x += slot->metrics.horiAdvance;
    }
    return error;
}
