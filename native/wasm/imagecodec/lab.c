// SPDX-License-Identifier: AGPL-3.0-only
// LAB to sRGB conversion, as Image.convert() does through ImageCms. Follows
// _buildTransform() and pyCMSdoTransform() in Pillow 13.0.0 src/_imagingcms.c (MIT-CMU).

#include <emscripten.h>

#include "Imaging.h"
#include <lcms2.h>

#define TYPE_LABX_8 \
    (COLORSPACE_SH(PT_LabV2) | CHANNELS_SH(3) | BYTES_SH(1) | EXTRA_SH(1))

/* Returns the converted image. Fills out with the malloc()ed sRGB profile and its size. */
EMSCRIPTEN_KEEPALIVE Imaging
ic_lab_to_rgb(Imaging im, const char *mode, UINT32 *out) {
    Imaging result = ImagingNew(findModeID(mode), im->xsize, im->ysize);
    cmsHPROFILE lab = cmsCreateLab2Profile(NULL);
    cmsHPROFILE srgb = cmsCreate_sRGBProfile();
    cmsHTRANSFORM transform = lab && srgb
                                  ? cmsCreateTransform(
                                        lab,
                                        TYPE_LABX_8,
                                        srgb,
                                        TYPE_RGBA_8,
                                        INTENT_PERCEPTUAL,
                                        0
                                    )
                                  : NULL;
    cmsUInt32Number size = 0;
    void *profile = NULL;
    if (result && transform && cmsSaveProfileToMem(srgb, NULL, &size)) {
        profile = malloc(size);
        if (profile && !cmsSaveProfileToMem(srgb, profile, &size)) {
            free(profile);
            profile = NULL;
        }
    }
    if (profile) {
        for (int y = 0; y < im->ysize; y++) {
            cmsDoTransform(transform, im->image[y], result->image[y], im->xsize);
            /* pyCMScopyAux() */
            for (int x = 3; x < im->linesize; x += 4) {
                result->image[y][x] = im->image[y][x];
            }
        }
    } else {
        ImagingDelete(result);
        result = NULL;
    }
    out[0] = (UINT32)(uintptr_t)profile;
    out[1] = size;
    if (transform) {
        cmsDeleteTransform(transform);
    }
    if (srgb) {
        cmsCloseProfile(srgb);
    }
    if (lab) {
        cmsCloseProfile(lab);
    }
    return result;
}
