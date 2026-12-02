# SPDX-License-Identifier: AGPL-3.0-only
"""Generate reference results for ``decodeUtf8`` in ``web/src/lib/utf8.ts``: ``bytes.decode("utf-8")``.

Run with ``tools/oracle/run.sh python tools/oracle/gen_lib_utf8.py``. All inputs are made here. Only the
decoding is inside ``try``.
"""

from __future__ import annotations

import json

from oracle_common import FIXTURES, deterministic, save_json

INPUTS = [
    b"", b"a", b"\x00", b"\x7f", "é中😀".encode(), b"\xef\xbb\xbfa", b"\x83", b"a\x83", b"\x80", b"\xbf",
    b"\xc0\x80", b"\xc1\xbf", b"\xc2", b"\xc2a", b"\xc2\x80", b"\xdf\xbf", b"\xe0", b"\xe0\x80\x80", b"\xe0\x9f\xbf",
    b"\xe0\xa0", b"\xe0\xa0a", b"\xe0\xa0\x80", b"\xed\x9f\xbf", b"\xed\xa0\x80", b"\xed\xbf\xbf", b"\xee\x80",
    b"\xef\xbf\xbf", b"\xf0", b"\xf0\x8f\xbf\xbf", b"\xf0\x90", b"\xf0\x90\x80", b"\xf0\x90\x80a",
    b"\xf0\x90\x80\x80", b"\xf4\x8f\xbf\xbf", b"\xf4\x90\x80\x80", b"\xf5\x80\x80\x80", b"\xf8\x88\x80\x80\x80",
    b"\xfe", b"\xff", b"ab\xffcd\xfe", b"\x83\xa4name", "测试".encode()[:-1], b"ok \xe2\x82",
]


def main() -> None:
    deterministic()
    cases = []
    for data in INPUTS:
        try:
            text = data.decode("utf-8")
        except UnicodeDecodeError as exc:
            result = {"start": exc.start, "end": exc.end, "reason": exc.reason, "message": str(exc)}
        else:
            result = {"code_points": [ord(char) for char in text]}
        cases.append({"bytes": data.hex(), **result})
    save_json(FIXTURES / "lib" / "utf8.json", cases)
    print(json.dumps({"cases": len(cases), "errors": sum("message" in case for case in cases)}))


if __name__ == "__main__":
    main()
