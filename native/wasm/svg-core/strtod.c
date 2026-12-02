// SPDX-License-Identifier: AGPL-3.0-only
// Fast path for strtod() (linked with --wrap=strtod). musl computes every number with software
// 128-bit long double. A plain decimal number whose digits form an integer of at most 2^53, scaled
// by at most 10^22, needs only one exact operand pair and one rounded operation (Clinger), so the
// result is the same correctly rounded value. Everything else goes to musl.

#include <stdint.h>

double __real_strtod(const char* text, char** end);

static const double powers[] = {
    1e0,  1e1,  1e2,  1e3,  1e4,  1e5,  1e6,  1e7,  1e8,  1e9,  1e10, 1e11,
    1e12, 1e13, 1e14, 1e15, 1e16, 1e17, 1e18, 1e19, 1e20, 1e21, 1e22};

double __wrap_strtod(const char* text, char** end) {
    const char* p = text;
    const int negative = *p == '-';
    if (*p == '-' || *p == '+') ++p;
    uint64_t value = 0;
    int digits = 0;
    int scale = 0;
    for (; *p >= '0' && *p <= '9'; ++p, ++digits) {
        if (value > (UINT64_C(1) << 53) / 10) return __real_strtod(text, end);
        value = 10 * value + (uint64_t)(*p - '0');
    }
    // Hexadecimal numbers start with 0x.
    if (digits == 1 && value == 0 && (*p == 'x' || *p == 'X')) return __real_strtod(text, end);
    if (*p == '.') {
        ++p; // "1." also includes the point, as in musl.
        int fraction = 0;
        for (; *p >= '0' && *p <= '9'; ++p, ++fraction) {
            if (value > (UINT64_C(1) << 53) / 10) return __real_strtod(text, end);
            value = 10 * value + (uint64_t)(*p - '0');
        }
        if (digits + fraction == 0) return __real_strtod(text, end);
        digits += fraction;
        scale = fraction;
    }
    if (digits == 0 || *p == 'e' || *p == 'E' || scale > 22 || value > UINT64_C(1) << 53)
        return __real_strtod(text, end);
    if (end) *end = (char*)p;
    const double result = (double)value / powers[scale];
    return negative ? -result : result;
}
