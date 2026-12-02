// Added for Lumina-Web. AGPL-3.0-only.
#ifndef LUMINA_SVG_CORE_REFERENCE_REAL_H
#define LUMINA_SVG_CORE_REFERENCE_REAL_H

// Extended-precision type for selected code. Native builds keep long double. The WebAssembly build
// uses double, which has the same precision as long double on macOS arm64, its reference platform.
// WebAssembly's own long double is 128 bits wide and emulated in software. It is replaced only:
// - where a result is rounded to a grid or compared with a limit right away, because extra
//   precision changes decisions: 0.5 / 3 * 3 is a tie in double, but not with more bits;
// - in the path scanners (recorder/path_precision.cpp, recorder/source_area.cpp), which work on
//   every character and were measured to miss the time budget.
// Other long double code is unchanged.
#ifndef LUMINA_SVG_REFERENCE_REAL
#define LUMINA_SVG_REFERENCE_REAL long double
#endif

namespace lumina_svg_core {
using ReferenceReal = LUMINA_SVG_REFERENCE_REAL;
}

#endif
