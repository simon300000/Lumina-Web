// SPDX-License-Identifier: AGPL-3.0-only
// The unchanged color_segment.cpp, but it also prints the SLIC result. Used instead of that file.
#include "segment/color_segment.h"
#include "segment/slic.h"
#include "stages.h"

#define SegmentBySlic(...) stages::show("slic", SegmentBySlic(__VA_ARGS__))
#include "segment/color_segment.cpp"
