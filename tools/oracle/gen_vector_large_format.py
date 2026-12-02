# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for inspect_svg_large_format_support (core/vector_large_format.py), used by /preview for SVGs.

    tools/oracle/run.sh python tools/oracle/gen_vector_large_format.py

Writes tests/fixtures/vector_large_format/{cases.json,manifest.json}. Generated once. Every SVG of
tests/fixtures/common/svg (sorted by name), each with its result or its error.
"""
from __future__ import annotations

from oracle_common import FIXTURES, deterministic, save_json, write_manifest

from core.vector_large_format import inspect_svg_large_format_support  # noqa: E402

OUT = FIXTURES / "vector_large_format"
SVG = FIXTURES / "common" / "svg"


def main() -> None:
    deterministic()
    OUT.mkdir(parents=True, exist_ok=False)
    cases = []
    for path in sorted(SVG.glob("*.svg")):
        try:
            cases.append({"name": path.name, "result": inspect_svg_large_format_support(str(path))})
        except Exception as exc:  # an error is also a result
            cases.append({"name": path.name, "error": [type(exc).__name__, str(exc)]})
        print(cases[-1], flush=True)
    save_json(OUT / "cases.json", {"cases": cases})
    write_manifest(OUT, source="SVG files of tests/fixtures/common (synthetic)", license="AGPL-3.0-only")


if __name__ == "__main__":
    main()
