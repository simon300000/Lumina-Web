# SPDX-License-Identifier: AGPL-3.0-only
"""Image.open() of Pillow 13.0.0 with bomb checks inside and after open(), and two built-in Python classes.

    tools/oracle/run.sh python tools/oracle/gen_imageformats_open_review.py

The rules are in tests/fixtures/imageformats/rules_open_review.json. As in gen_imageformats_open.py, two small
plugins replace Pillow's list. Plugin A can check another size in _open(), and plugin B opens every file.
Writes tests/fixtures/imageformats_open/review.json.
"""
from __future__ import annotations

import io
import warnings
from typing import Any

from oracle_common import FIXTURES, deterministic, save_json
from PIL import Image, ImageFile

DATA = b"LUMINA-OPEN-TEST" + bytes(16)
LIMIT = Image.MAX_IMAGE_PIXELS
events: list[str] = []


def plugin(name: str, inner: int | None, outer: int):
    class File(ImageFile.ImageFile):
        format = name

        def _open(self) -> None:
            if inner is not None:
                Image._decompression_bomb_check((inner, 1))
            self._mode, self._size = "L", (outer, 1)

    def accept(prefix: bytes) -> bool:
        events.append(f"{name}.accept")
        return True

    def factory(fp: Any, filename: Any) -> ImageFile.ImageFile:
        events.append(f"{name}.open")
        return File(fp, filename)

    return factory, accept


def set_plugins(inner: int | None, outer: int) -> None:
    Image.ID[:] = ["A", "B"]
    Image.OPEN.clear()
    Image.OPEN["A"] = plugin("A", inner, outer)
    Image.OPEN["B"] = plugin("B", None, 5)
    Image._initialized = 2
    events.clear()


def run(inner: int | None, outer: int, bomb: str) -> dict[str, Any]:
    set_plugins(inner, outer)
    case: dict[str, Any] = {"inner": inner, "outer": outer, "bomb": bomb}
    with warnings.catch_warnings(record=True) as caught:
        warnings.simplefilter("always")
        if bomb == "error":
            warnings.simplefilter("error", Image.DecompressionBombWarning)
        try:
            im = Image.open(io.BytesIO(DATA))
            case["result"] = {"format": im.format, "size": list(im.size)}
        except Exception as exc:  # noqa: BLE001 - the error itself is the reference
            case["result"] = {"error": [type(exc).__name__, str(exc)]}
        case["warnings"] = [[w.category.__name__, str(w.message)] for w in caught]
    case["events"] = list(events)
    return case


def repeated(sizes: list[int]) -> list[str]:
    """Only information: what the filter "default" shows when images with these sizes are opened."""
    with warnings.catch_warnings(record=True) as caught:
        warnings.simplefilter("default")
        for size in sizes:
            set_plugins(None, size)
            Image.open(io.BytesIO(DATA))
        return [str(w.message) for w in caught]


def describe_class(cls: type[BaseException]) -> dict[str, Any]:
    return {
        "name": f"{cls.__module__}.{cls.__qualname__}",
        "mro": [c.__name__ for c in cls.__mro__],
        "str": [str(cls()), str(cls("a text"))],
    }


def main() -> None:
    deterministic()
    cases = [
        run(inner, outer, bomb)
        for bomb in ("default", "error")
        for inner in (None, LIMIT, LIMIT + 1, 2 * LIMIT, 2 * LIMIT + 1)
        for outer in (2, LIMIT + 1, 2 * LIMIT + 1)
    ]
    save_json(FIXTURES / "imageformats_open" / "review.json", {
        "limit": LIMIT,
        "cases": cases,
        "default_filter": {
            "same_size_twice": repeated([LIMIT + 1, LIMIT + 1]),
            "two_sizes": repeated([LIMIT + 1, LIMIT + 2]),
        },
        "classes": [describe_class(cls) for cls in (SystemError, UserWarning, Image.DecompressionBombWarning)],
    })
    print(len(cases), "cases")


main()
