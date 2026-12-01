// SPDX-License-Identifier: AGPL-3.0-only
// PyImaging_JpegDecoderNew() in Pillow's src/decode.c. Separate from binding.c
// because jpeglib.h and Imaging.h define the same integer names.

#include "Imaging.h"

#undef HAVE_PROTOTYPES
#undef HAVE_STDDEF_H
#undef HAVE_STDLIB_H
#undef UINT8
#undef UINT16
#undef UINT32
#undef INT8
#undef INT16
#undef INT32

#include "Jpeg.h"

size_t
ic_jpeg_context_size(void) {
    return sizeof(JPEGSTATE);
}

void
ic_jpeg_configure(ImagingCodecState state, RawModeID rawmode, RawModeID jpegmode) {
    JPEGSTATE *context = (JPEGSTATE *)state->context;
    context->rawmode = rawmode;
    context->jpegmode = jpegmode;
    context->scale = 1;
}
