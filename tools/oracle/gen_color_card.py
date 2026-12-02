# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for core/color_card.py.

    tools/oracle/run.sh python tools/oracle/gen_color_card.py

Runs upstream ec3df716. Writes tests/fixtures/color_card/:
  cases.json   the SVG text of generate_color_card_svg() (read back from its file) and the shape and
               SHA-256 of render_color_card_image(), or the error of each call
  arrays.npz   the smaller images
"""
from __future__ import annotations

import tempfile
from pathlib import Path
from typing import Any

import numpy as np
from oracle_common import FIXTURES, array_digest, deterministic, save_json, save_npz, write_manifest

deterministic()

from core import color_card

OUT = FIXTURES / "color_card"


def palette(count: int) -> list[str]:
    return [f"#{(i * 2654435761) % 16777216:06x}" for i in range(count)]


LISTS: dict[str, list[str]] = {
    "one": ["#112233"],
    "twelve": palette(12),
    "thirteen": palette(13),
    "thirty_six": palette(36),
    "hundred": palette(100),
    "no_hash": ["abcdef", "#ABCDEF", "00ff7f"],
    "short": ["#abc"],
    "long": ["#12345678"],
    "letters": ["#zz00ff"],
    "space": [" #123456"],
    "unicode_digits": ["#١٢٣٤٥٦"],
    "non_ascii": ["#ß12345", "ﬁ0000"],
    "plus": ["#+1+2+3"],
    "empty": [],
}


def call(function, *args, **kwargs) -> dict[str, Any]:
    try:
        return {"result": function(*args, **kwargs)}
    except Exception as error:  # noqa: BLE001
        return {"error": {"type": type(error).__name__, "message": str(error)}}


def main() -> None:
    arrays: dict[str, np.ndarray] = {}
    cases: list[dict[str, Any]] = []
    with tempfile.TemporaryDirectory() as folder:
        for name, colors in LISTS.items():
            for labels in (True, False):
                outcome = call(color_card.generate_color_card_svg, colors, show_labels=labels, output_dir=folder)
                if "result" in outcome:
                    outcome = {"svg": Path(outcome["result"]).read_text(encoding="utf-8")}
                cases.append({"kind": "svg", "colors": colors, "show_labels": labels, **outcome})
            for scale in (2.0, 1.0, 1.5, 0.5, 3.7, 0.01, -1.0, float("inf"), float("nan")):
                outcome = call(color_card.render_color_card_image, colors, scale=scale)
                entry: dict[str, Any] = {"kind": "image", "colors": colors, "scale": str(scale)}
                if "result" in outcome:
                    image = outcome["result"]
                    entry |= {"dtype": str(image.dtype), "shape": list(image.shape), "sha256": array_digest(image)}
                    if image.size <= 200_000:
                        key = f"{name}_{scale}"
                        arrays[key] = image
                        entry["array"] = key
                else:
                    entry |= outcome
                cases.append(entry)
    save_json(OUT / "cases.json", {"cases": cases})
    save_npz(OUT / "arrays.npz", **arrays)
    write_manifest(OUT, source="Upstream ec3df716 outputs for inputs made by gen_color_card.py", license="AGPL-3.0-only")


if __name__ == "__main__":
    main()
