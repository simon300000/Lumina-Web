# SPDX-License-Identifier: AGPL-3.0-only
"""Measure how deeply ``json.loads`` can nest, from different call depths and threads.

Run with ``tools/oracle/run.sh python tools/oracle/probe_json_depth.py``. CPython's C recursion limit depends on
the version, platform and build, so the result is only valid for the environment that is saved with it.
"""

from __future__ import annotations

import json
import platform
import sys
import threading
from collections.abc import Callable
from typing import Any

from oracle_common import FIXTURES, save_json


def accepts(text: str, options: dict[str, Any]) -> bool:
    try:
        json.loads(text, **options)
    except RecursionError:
        return False
    return True


def limit(make: Callable[[int], str], options: dict[str, Any]) -> int:
    low, high = 1, 50_000
    assert not accepts(make(high), options)
    while high - low > 1:
        middle = (low + high) // 2
        low, high = (middle, high) if accepts(make(middle), options) else (low, middle)
    return low


TEXTS: dict[str, Callable[[int], str]] = {
    "array": lambda depth: "[" * depth + "]" * depth,
    "object": lambda depth: '{"a":' * depth + "1" + "}" * depth,
    "mixed": lambda depth: '[{"a":' * (depth // 2) + "[" * (depth % 2) + ("" if depth % 2 else "1")
    + "]" * (depth % 2) + "}]" * (depth // 2),
}


def measure() -> dict[str, int]:
    return {
        f"{name}, {hook}": limit(make, options)
        for name, make in TEXTS.items()
        for hook, options in (
            ("no hook", {}),
            ("C function as hook", {"object_pairs_hook": dict}),
            ("Python function as hook", {"object_pairs_hook": lambda pairs: dict(pairs)}),
        )
    }


def below(frames: int, call: Callable[[], Any]) -> Any:
    """Call from below this many Python frames."""
    return call() if frames == 0 else below(frames - 1, call)


def through_c(levels: int, call: Callable[[], Any]) -> Any:
    """Call from below this many C functions, which also use the C recursion limit."""
    return call() if levels == 0 else next(map(lambda _: through_c(levels - 1, call), [0]))


def main() -> None:
    results: dict[str, dict[str, int]] = {"main thread": measure()}
    for frames in (10, 100, 500):
        results[f"main thread, {frames} Python frames deeper"] = below(frames, measure)
    for levels in (1, 10):
        results[f"main thread, {levels} C calls deeper"] = through_c(levels, measure)
    for size in (0, 64 * 1024 * 1024):
        threading.stack_size(size)
        found: list[dict[str, int]] = []
        thread = threading.Thread(target=lambda: found.append(measure()))
        thread.start()
        thread.join()
        results[f"other thread, stack size {size or 'default'}"] = found[0]
    data = {
        "environment": f"{platform.python_implementation()} {platform.python_version()} "
                       f"{platform.system()} {platform.machine()}",
        "recursion_limit": sys.getrecursionlimit(),
        "limits": results,
    }
    save_json(FIXTURES / "lib" / "python_json_depth.json", data)
    print(json.dumps(data, indent=1))


if __name__ == "__main__":
    main()
