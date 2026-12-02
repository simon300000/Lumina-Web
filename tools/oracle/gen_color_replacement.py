# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for core/color_replacement.py (ColorReplacementManager).

    tools/oracle/run.sh python tools/oracle/gen_color_replacement.py

Writes tests/fixtures/color_replacement/{cases.json,manifest.json}. Generated once. Each case is a list of steps on
one manager; each step records its result or its error (type and message). Colours are given as lists, because
the Web has no tuples; results that are tuples are written as {"tuple": [...]}, dicts as [[key, value], ...] in
their order, NaN and infinities as {"f": "nan" | "inf" | "-inf"}.
"""
from __future__ import annotations

import math

import numpy as np

from oracle_common import FIXTURES, deterministic, save_json, write_manifest
from core.color_replacement import ColorReplacementManager

OUT = FIXTURES / "color_replacement"


def arg(value):
    """JSON form of an argument: floats that JSON cannot hold are tagged."""
    if isinstance(value, float) and (math.isnan(value) or math.isinf(value)):
        return {"f": "nan" if math.isnan(value) else ("inf" if value > 0 else "-inf")}
    if isinstance(value, list):
        return [arg(v) for v in value]
    if isinstance(value, dict):
        return {"pairs": [[arg(k), arg(v)] for k, v in value.items()]}
    return value


def out(value):
    if isinstance(value, tuple):
        return {"tuple": [out(v) for v in value]}
    if isinstance(value, dict):
        return {"pairs": [[out(k), out(v)] for k, v in value.items()]}
    if isinstance(value, np.ndarray):
        return {"ndarray": value.dtype.str, "shape": list(value.shape), "data": value.ravel().tolist()}
    if isinstance(value, list):
        return [out(v) for v in value]
    return value


def run(steps):
    """Runs (op, args) steps on one manager. `from_dict` replaces the manager on success."""
    manager = ColorReplacementManager()
    recorded = []
    for op, args in steps:
        try:
            if op == "from_dict":
                manager = ColorReplacementManager.from_dict(*args)
                result = None
            elif op == "validate":
                result = ColorReplacementManager._validate_color(*args)
            elif op == "hex":
                result = ColorReplacementManager._hex_to_color(*args)
            elif op == "to_hex":
                result = ColorReplacementManager._color_to_hex(*args)
            elif op == "len":
                result = len(manager)
            elif op == "contains":
                result = args[0] in manager
            elif op == "apply":
                data, shape = args
                result = manager.apply_to_image(np.array(data, dtype=np.uint8).reshape(shape))
            else:
                result = getattr(manager, op)(*args)
            recorded.append({"op": op, "args": arg(list(args)), "result": out(result)})
        except Exception as exc:  # errors are results
            recorded.append({"op": op, "args": arg(list(args)), "error": [type(exc).__name__, str(exc)]})
    return recorded


VALIDATE = [[1, 2, 3], [0, 0, 0], [255, 255, 255], [-5, 300, 128], [1.9, -0.5, 254.99], ["12", " 7 ", "+3"],
            [True, False, 1], [1, 2], [1, 2, 3, 4], [], "abc", None, 5, ["a", 1, 2], ["1.5", 1, 2],
            [float("nan"), 1, 2], [float("inf"), 1, 2], [None, 1, 2], [[1], 2, 3], ["١", "٢", 3]]
HEX = ["#aabbcc", "AABBCC", "  #AaBbCc  ", "##aabbcc", "#abc", "#aabbccdd", "", "#", "#gggggg", "#12 345",
       "+1+2+3", "-1-2-3", "_1_2_3", "0x1234", "rgb(1, 2, 3)", "rgba(10,20,30,0.5)", "rgb(300, 2, 3)",
       "rgb ( 4 ,5,6 )", "rgb(a, b, c)", "rgbx(1,2,3)", "rgb(1,2)", "rgb(1,2,3) rgb(4,5,6)", "rgbxyz rgb(7,8,9)",
       "rgb(١,٢,٣)", "rgb(-1,2,3)", "RGB(1,2,3)", 5, None, "#١٢aabb"]


def main() -> None:
    deterministic()
    OUT.mkdir(parents=True, exist_ok=False)
    cases = {
        "validate": run([("validate", [c]) for c in VALIDATE]),
        "hex": run([("hex", [h]) for h in HEX]),
        "to_hex": run([("to_hex", [c]) for c in [[0, 0, 0], [255, 16, 1], [171, 205, 239]]]),
        "lifecycle": run([
            ("len", []), ("get_replacement", [[1, 2, 3]]), ("add_replacement", [[1, 2, 3], [4, 5, 6]]),
            ("add_replacement", [[7, 7, 7], [7, 7, 7]]), ("add_replacement", [[9, 9, 9], [1, 1, 1]]),
            ("add_replacement", [[1, 2, 3], [10, 11, 12]]), ("add_replacement", [[-1, 256, 3.7], [0, 0, 0]]),
            ("add_replacement", [[9, 9, 9], [9, 9, 9]]), ("len", []), ("get_replacement", [[1, 2, 3]]),
            ("get_replacement", [[1.2, 2.9, 3]]), ("get_replacement", [[0, 255, 3]]), ("get_replacement", [[5, 5, 5]]),
            ("contains", [[9, 9, 9]]), ("contains", [[8, 8, 8]]), ("contains", [[1, 2]]),
            ("get_all_replacements", []), ("to_dict", []), ("remove_replacement", [[9, 9, 9]]),
            ("remove_replacement", [[9, 9, 9]]), ("remove_replacement", [[1, 2]]), ("to_dict", []),
            ("add_replacement", [[1, 2], [3, 4, 5]]), ("add_replacement", [[1, 2, 3], "x"]),
            ("clear", []), ("len", []), ("to_dict", []),
        ]),
        "from_dict": run([
            ("from_dict", [{"#ff0000": "#00ff00", "rgb(0, 0, 255)": "00FF00", "#FF0000": "#0000ff",
                            "#123456": "#123456", " 000001 ": "rgba(2,2,2,1)"}]),
            ("to_dict", []), ("len", []), ("get_all_replacements", []),
            ("from_dict", [{"#ff0000": "#00ff00", "#ff0000 ": "#ff0000"}]), ("to_dict", []),
            ("from_dict", [{}]), ("len", []),
            ("from_dict", [{"#ff0000": "#00ff00", "#bad": "#000000"}]), ("to_dict", []),
            ("from_dict", [{"rgb(300,0,0)": "#000000"}]), ("to_dict", []),
        ]),
        "apply": run([
            ("apply", [[1, 2, 3, 4, 5, 6, 1, 2, 3, 7, 8, 9, 4, 5, 6, 0, 0, 0], [2, 3, 3]]),
            ("add_replacement", [[1, 2, 3], [4, 5, 6]]), ("add_replacement", [[4, 5, 6], [7, 8, 9]]),
            ("apply", [[1, 2, 3, 4, 5, 6, 1, 2, 3, 7, 8, 9, 4, 5, 6, 0, 0, 0], [2, 3, 3]]),
            ("add_replacement", [[0, 0, 0], [255, 255, 255]]),
            ("apply", [[0, 0, 0, 1, 2, 3], [1, 2, 3]]), ("apply", [[], [0, 4, 3]]),
        ]),
    }
    save_json(OUT / "cases.json", cases)
    write_manifest(OUT, source="generated by gen_color_replacement.py", license="AGPL-3.0-only")
    for name, steps in cases.items():
        print(name, len(steps), "steps,", sum("error" in s for s in steps), "errors")


if __name__ == "__main__":
    main()
