// Added for Lumina-Web. AGPL-3.0-only.
#ifndef LUMINA_SVG_CORE_ROUNDING_REAL_H
#define LUMINA_SVG_CORE_ROUNDING_REAL_H

// Type of a few results that are rounded to a grid or compared with a limit right away. There,
// extra precision changes decisions: 0.5 / 3 * 3 is a tie in double, but not with more bits.
// Native builds keep long double. The WebAssembly build uses double, which has the same precision
// as long double on macOS arm64, its reference platform. Other long double code is unchanged.
#ifndef LUMINA_SVG_ROUNDING_REAL
#define LUMINA_SVG_ROUNDING_REAL long double
#endif

namespace lumina_svg_core {
using RoundingReal = LUMINA_SVG_ROUNDING_REAL;
}

#endif
