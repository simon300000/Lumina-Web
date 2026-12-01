# SPDX-License-Identifier: AGPL-3.0-only
"""What Image.open() of Pillow 13.0.0 does when a plugin fails, warns or opens a very large image.

    tools/oracle/run.sh python tools/oracle/gen_imageformats_open.py

Two small plugins replace Pillow's list, so the cases only depend on Image.open() and ImageFile.__init__().
The first plugin, A, has the behaviour of the case. The second one, B, opens every file, or rejects it.
The rules are in tests/fixtures/imageformats/rules_open.json. Writes tests/fixtures/imageformats_open/open.json.
"""
from __future__ import annotations

import io
import re
import struct
import warnings
from typing import Any

from oracle_common import FIXTURES, deterministic, save_json
from PIL import Image, ImageFile

DATA = b"LUMINA-OPEN-TEST" + bytes(16)
ERRORS: dict[str, type[Exception]] = {
    "SyntaxError": SyntaxError, "IndexError": IndexError, "TypeError": TypeError, "struct.error": struct.error,
    "KeyError": KeyError, "EOFError": EOFError, "ValueError": ValueError, "OSError": OSError,
    "RuntimeError": RuntimeError, "OverflowError": OverflowError, "MemoryError": MemoryError,
}
events: list[str] = []


def name_of(error: BaseException | None) -> str | None:
    if error is None:
        return None
    return "struct.error" if isinstance(error, struct.error) else type(error).__name__


def describe_error(error: BaseException) -> dict[str, Any]:
    out: dict[str, Any] = {"error": [name_of(error), re.sub(r" at 0x[0-9a-f]+", "", str(error))]}
    if error.__cause__ is not None:
        out["cause"] = [name_of(error.__cause__), str(error.__cause__)]
    return out


def plugin(name: str, stage: str | None, error: str | None, mode: str, size: tuple[int, int], accept: Any):
    def fail(at: str) -> None:
        if stage == at:
            raise ERRORS[error](f"{name} {at}")  # type: ignore[index]

    class File(ImageFile.ImageFile):
        format = name

        def _open(self) -> None:
            fail("_open")
            self._mode, self._size = mode, size

    def accepts(prefix: bytes) -> Any:
        events.append(f"{name}.accept")
        fail("accept")
        return accept

    def factory(fp: Any, filename: Any) -> ImageFile.ImageFile:
        events.append(f"{name}.open")
        fail("factory")
        return File(fp, filename)

    return factory, accepts


def run(stage: str | None = None, error: str | None = None, *, mode: str = "L", size: tuple[int, int] = (2, 3),
        accept: Any = True, b_accepts: bool = True, bomb: str = "default") -> dict[str, Any]:
    Image.ID[:] = ["A", "B"]
    Image.OPEN.clear()
    Image.OPEN["A"] = plugin("A", stage, error, mode, size, accept)
    Image.OPEN["B"] = plugin("B", None, None, "L", (5, 7), b_accepts)
    Image._initialized = 2
    events.clear()
    case: dict[str, Any] = {
        "stage": stage, "error": error, "mode": mode, "size": list(size), "accept": accept, "b_accepts": b_accepts,
        "bomb": bomb,
    }
    with warnings.catch_warnings(record=bomb != "error") as caught:
        warnings.simplefilter("always")
        if bomb == "error":
            warnings.simplefilter("error", Image.DecompressionBombWarning)
        try:
            im = Image.open(io.BytesIO(DATA))
            case["result"] = {"format": im.format, "mode": im.mode, "size": list(im.size)}
        except Exception as exc:  # noqa: BLE001 - the error itself is the reference
            case["result"] = describe_error(exc)
        case["warnings"] = [[w.category.__name__, str(w.message)] for w in caught or []]
    case["events"] = list(events)
    return case


def init_error(stage: str, error: str) -> dict[str, Any]:
    """The SyntaxError that ImageFile.__init__() makes, and its cause."""
    factory, _ = plugin("A", stage, error, "L", (2, 3), True)
    try:
        factory(io.BytesIO(DATA), "")
    except Exception as exc:  # noqa: BLE001
        return {"stage": stage, "error": error, "result": describe_error(exc)}
    raise AssertionError("no error")


def main() -> None:
    deterministic()
    cases = [run()]
    for stage in ("accept", "factory", "_open"):
        for error in ERRORS:
            cases.append(run(stage, error))
    cases += [
        run("_open", "SyntaxError", b_accepts=False),
        run("_open", "KeyError", b_accepts=False),
        run(accept=False),
        run(accept=False, b_accepts=False),
        run(accept="A needs a module"),
        run(accept="A needs a module", b_accepts=False),
        run(mode=""),
        run(size=(0, 3)),
        run(size=(2, -1)),
    ]
    limit = Image.MAX_IMAGE_PIXELS
    for bomb in ("default", "error"):
        for size in ((limit, 1), (limit + 1, 1), (2 * limit, 1), (2 * limit + 1, 1)):
            cases.append(run(size=size, bomb=bomb))
    init = [init_error("_open", error) for error in ERRORS]
    save_json(FIXTURES / "imageformats_open" / "open.json", {"limit": limit, "cases": cases, "init": init})
    print(len(cases), "cases,", len(init), "errors of ImageFile.__init__()")


main()
