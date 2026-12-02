// SPDX-License-Identifier: AGPL-3.0-only
// Compares strtod(), which the linker replaces with the fast path, with musl: every bit of the
// value, and the end position.

#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

double __real_strtod(const char* text, char** end);

static int failures;

static void check(const char* text) {
    char *a, *b;
    const double x = __real_strtod(text, &a);
    const double y = strtod(text, &b);
    if (memcmp(&x, &y, sizeof x) != 0 || a != b) {
        printf("different: \"%s\" %.17g %.17g %d %d\n", text, x, y, (int)(a - text), (int)(b - text));
        ++failures;
    }
}

static uint32_t state = 12345;
static uint32_t random_below(uint32_t n) {
    state ^= state << 13;
    state ^= state >> 17;
    state ^= state << 5;
    return state % n;
}

int main(void) {
    static const char* const fixed[] = {
        "", "-", "+", ".", "-.", "1.", "-1.", ".5", "+.5", "0", "-0", "-0.0", "00", "007", "0x1p3",
        "0x", "-0X1F", "00x1", "0.x", "1e5", "1e", "1e+", "1E-3", "1.5e400", "1e-400", "1..2", "1.2.3",
        " 1", "\t-2.5", "nan", "NAN(1)", "inf", "-infinity", "infinit", "1,2", "1-2", "--1", "+-1",
        "9007199254740992", "9007199254740993", "9007199254740991.5", "900719925474099.2",
        "9007199254740.993", "0.9007199254740993", "90071992547409920", "900719925474099",
        "0.0000000000000000000001", "0.00000000000000000000001", "12345678901234567890",
        "0.1", "0.2", "0.3", "1.7976931348623157", "123456.789", "0.30000000000000004", "5f", "5_", "5z"};
    for (unsigned i = 0; i < sizeof fixed / sizeof *fixed; ++i) check(fixed[i]);
    static const char odd[] = "0123456789.eE+-xX ,n";
    char text[48];
    for (int i = 0; i < 3000000; ++i) {
        int n = 0;
        if (i % 4 == 0) {
            const int length = (int)random_below(12);
            while (n < length) text[n++] = odd[random_below(sizeof odd - 1)];
        } else {
            if (random_below(3) == 0) text[n++] = random_below(4) ? '-' : '+';
            for (int k = (int)random_below(i % 3 == 0 ? 18 : 6); k > 0; --k) text[n++] = (char)('0' + random_below(10));
            if (random_below(4)) {
                text[n++] = '.';
                for (int k = (int)random_below(i % 5 == 0 ? 25 : 9); k > 0; --k) text[n++] = (char)('0' + random_below(10));
            }
            text[n++] = " ,LZ-"[random_below(5)];
        }
        text[n] = 0;
        check(text);
    }
    printf("strtod_test %s\n", failures ? "FAIL" : "PASS");
    return failures != 0;
}
