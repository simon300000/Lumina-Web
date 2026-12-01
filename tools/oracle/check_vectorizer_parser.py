"""Shows which SVG parser the original converter uses for vectorizer output (plan section 4.4).

The default output must go to the legacy parser because of paint-order, for the reason code
unsupported_paint_order. Without strokes, the native parser (svg-core) accepts it.

Usage: run.sh python check_vectorizer_parser.py [more SVG files with the default settings]
"""
import re
import sys
from pathlib import Path

from core.native_svg_adapter import NativeSvgFallback, analyze_native_svg
from oracle_common import DATA, FIXTURES

default = FIXTURES / "vectorizer" / "default-output.svg"
for path in (default, *map(Path, sys.argv[1:])):
    for expand_stroke in (False, True):
        result = analyze_native_svg(str(path), 100.0, 0.05, expand_stroke_to_fill=expand_stroke)
        assert isinstance(result, NativeSvgFallback), result
        print(path.name, "expand_stroke =", expand_stroke, "->", result)
        assert result.reason_code == "unsupported_paint_order"

plain = DATA / "no-stroke.svg"
text = default.read_text(encoding="utf-8")
plain.write_text(re.sub(r' stroke="[^"]*" stroke-width="0\.5" stroke-linejoin="round" paint-order="stroke fill"', "", text))
result = analyze_native_svg(str(plain), 100.0, 0.05)
print("without the 0.5 stroke ->", type(result).__name__)
assert not isinstance(result, NativeSvgFallback)
