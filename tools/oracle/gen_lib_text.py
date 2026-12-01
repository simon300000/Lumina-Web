# SPDX-License-Identifier: AGPL-3.0-only
"""Generate reference results for ``web/src/lib/python_url.ts`` and text functions in ``py_builtins.ts``.

Run with ``tools/oracle/run.sh python tools/oracle/gen_lib_text.py``. All inputs are made here. In every case,
only the tested function is inside ``try``.
"""

from __future__ import annotations

import json
import math
import random
import re
import sys
import unicodedata
from collections.abc import Callable
from typing import Any
from urllib.parse import quote, unquote, urljoin, urlparse, urlsplit

from oracle_common import DATA, FIXTURES, deterministic, save_json

OUT = FIXTURES / "lib"


def attempt(call: Callable[[], Any]) -> dict[str, Any]:
    try:
        value = call()
    except ValueError as exc:
        # UnicodeError is a ValueError. The exact class is part of the result.
        return {"error": type(exc).__name__, "message": str(exc)}
    return {"value": value}


HOSTS = [
    "", "h", "H.Example.COM", "127.0.0.1", "localhost", "h.", ".h", "-", "é.example", "中文.example", "İ.example",
    "%41", "h%zZ", "[::1]", "[::1%eTh0]", "[::1%]", "[::1%a%b]", "[%eth0]", "[FE80::ABCD]", "[::ffff:1.2.3.4]",
    "[1.2.3.4]", "[01.2.3.4]", "[1.2.3]", "[1.2.3.256]", "[::1.2.3.04]", "[v1.a]", "[v1.A:b]", "[vF.]", "[v.a]",
    "[V1.a]", "[vg.a]", "[v1.a\u2028]", "[]", "[", "]", "][", "x[::1]", "[::1]x", "[[::1]]", "[::1]]", "[1:2:3:4:5:6:7:8]",
    "[1:2:3:4:5:6:7:8:9]", "[1::2::3]", "[:::]", "[:1]", "[1:]", "[12345::]", "[1:2:3:4:5:6:7::]", "[::2:3:4:5:6:7:8]",
    "[1:2:3:4:5:6:7::8]", "[0000::0]", "[00000::0]", "[::g]", "[::\u0661]", "[:: 1]", "[::1/64]", "[1:2:3:4:5:6:1.2.3.4]",
    "[1:2:3:4:5:6:7:1.2.3.4]", "[::1.2.3.4:5]", "[h]",
    "a\u2100b", "a\u2488com", "a\uff0eb", "a\uff03b", "a\uff1fb", "a\uff20b", "a\uff1ab", "a\uff0fb", "a\u2105",
    "a\u2048", "a\u1e9b", "\ufb01", "a\u0301", "\u212b", "a\\b", "a b", "a\u00a0b", "a\u200bb", "a\x00b", "a\x7fb",
]
PORTS = [
    "", ":", ":0", ":80", ":00080", ":65535", ":65536", ":-1", ":+1", ":1.5", ":x", ": 80", ":80 ", ":8_0", ":\u0661",
    ":\u00b2", ":0x50", ":1:2", "::", ":99999999999999999999999999",
]
USERS = ["", "@", ":@", "u@", "u:@", ":p@", "u:p@", "u:p:q@", "u@v@", "u:p@v:q@", "%40:%3A@", "\u2100@", "[@", "]@", "u[::1]@"]
TAILS = [
    "", "/", "/a/b", "/a;p", "/a;p;q/b;r", ";p", "/a;", "?", "?q", "?a?b", "#", "#f", "#a#b", "/?#", "/a?b#c", "/a#c?b",
    "?q/a", "#f/a", "//a", "/a//b", "/../a", "/./a", "/%2e%2E/%zz", "/a b", "/\u4e2d?\u6587#\U0001f600", "\\a", "/a\\b",
    "/a@b", "/a:b", "/[a]", "?[a]", "/\u2100",
]
SCHEMES = [
    "https:", "http:", "HTTP:", "ftp:", "file:", "mailto:", "data:", "javascript:", "a:", "a1+.-:", "1a:", "+a:", "-a:",
    ".a:", "a_b:", "é:", "\u017f:", "\u212a:", ":", "", "a b:", "sip:", "tel:", "ws:", "svn+ssh:", "x:y:", "h\tttp:",
    "ht\ntp:", "http\r:", "a/b:", "a?b:", "\u0661:",
]


def url_inputs() -> list[str]:
    urls = [f"https://{host}/x" for host in HOSTS] + [f"//{host}" for host in HOSTS]
    urls += [f"https://{host}:80" for host in HOSTS] + [f"https://u:p@{host}:8/x" for host in HOSTS]
    urls += [f"https://{host}{port}/x" for port in PORTS for host in ("h", "", "[::1]", "u@h")]
    urls += [f"https://{user}h:1/x" for user in USERS] + [f"https://{user}[::1]" for user in USERS]
    urls += [f"{scheme}//h{tail}" for scheme in ("https:", "", "mailto:", "sip:", "a:") for tail in TAILS]
    urls += [f"{scheme}{tail}" for scheme in SCHEMES for tail in ("", "//h/a;p?q#f", "/a;p", "a;p", "80", "//", "///a")]
    for char in [*(chr(code) for code in range(0x21)), "\x7f", "\x85", "\xa0", "\u3000", "\ufeff"]:
        urls += [f"{char}https://h/a", f"https://h/a{char}", f"https:{char}//h", f"https://h{char}:1/a{char}b", f"{char}"]
    urls += ["http", "http:", "//", "///", "////h", "/", "?", "#", "a", "https:/h", "https:h", "https//h", " \t\n https://h \t\n "]
    return list(dict.fromkeys(urls))


PROPERTIES = ("scheme", "netloc", "path", "query", "fragment", "username", "password", "hostname")


def url_cases() -> list[dict[str, Any]]:
    cases: list[dict[str, Any]] = []
    for url in url_inputs():
        case: dict[str, Any] = {"url": url}
        for name, parse in (("urlsplit", urlsplit), ("urlparse", urlparse)):
            parsed: list[Any] = []
            result = attempt(lambda: parsed.append(parse(url)))
            if "error" in result:
                case[name] = result
                continue
            names = PROPERTIES if name == "urlsplit" else (*PROPERTIES, "params")
            case[name] = {"value": {key: getattr(parsed[0], key) for key in names},
                          "port": attempt(lambda: parsed[0].port)}
        cases.append(case)
    return cases


def join_cases() -> list[dict[str, Any]]:
    bases = [
        "http://a/b/c/d;p?q", "https://h/a/b/", "https://h/a/b", "https://h", "https://h?q", "https://u:p@h:1/a", "",
        "/a/b/c", "a/b", "file:///a/b", "mailto:a@b", "data:a", "x://h/a/b", "svn+ssh://h/a/b", "sip:a/b", "//h/a/b",
        "https://h/a/../b/./c", "https://h//a//b", "https://h/a;p/b;q?r#s", "https:///a", "HTTPS://H/a", "https://[::1]/a",
    ]
    urls = [
        "", "g", "./g", "g/", "/g", "//g", "?y", "g?y", "#s", "g#s", "g?y#s", ";x", "g;x", "g;x?y#s", ".", "./", "..", "../",
        "../g", "../..", "../../", "../../g", "../../../g", "../../../../g", "/./g", "/../g", "g.", ".g", "g..", "..g", "./../g",
        "./g/.", "g/./h", "g/../h", "g;x=1/./y", "g;x=1/../y", "g?y/./x", "g?y/../x", "g#s/./x", "g#s/../x", "http:g",
        "HTTP:g", "https:g", "https:", "https://", "https://x", "https://x/../y", "///g", "////g", "g//h", "g//", "//x//y/../z",
        "mailto:a", "javascript:x", "data:,x", "x:y", "a:b:c", " g", "g ", "\tg\n", "g\rh", "%2e%2e/g", "..\\g", "\\g",
        "\u4e2d", "//\u2100", "//[", "//[::1]/x", "//[x]", ":g", "1:g", "?", "#", ";", "?#", "/", "g/..", "g/.",
    ]
    return [{"base": base, "url": url, **attempt(lambda: urljoin(base, url))} for base in bases for url in urls]


def quote_cases() -> list[dict[str, Any]]:
    texts = [
        "", "abc", "a/b", "a b", "a+b", "~-_.", "!\"#$%&'()*+,:;<=>?@[\\]^`{|}", "%41", "é", "中文", "\U0001f600",
        "\x00\x1f\x7f\x80\xa0", "e\u0301", "\ufeff", "\uffff", "\U0010ffff", "模型 1/图.3mf", "community.img2svg-0.1.8+b",
        *(chr(code) for code in range(0x80)),
    ]
    cases = [
        {"text": text, "safe": safe, **attempt(lambda: quote(text, safe=safe))}
        for text in texts for safe in ("", "/")
    ]
    # Lone surrogates cannot be saved as UTF-8, so these inputs are UTF-16 numbers.
    for units in ([0xD800], [0x61, 0xDC00, 0x62], [0xD83D, 0x61], [0x1F600, 0xD800, 0xD801]):
        text = "".join(map(chr, units))
        for safe in ("", "/"):
            result = attempt(lambda: quote(text, safe=safe))
            cases.append({"code_points": units, "safe": safe, **result})
    return cases


def unquote_cases() -> list[dict[str, Any]]:
    texts = [
        "", "abc", "%", "%%", "%4", "%41", "%4g", "%g1", "%zz", "a%41b", "%41%42", "%2F%2f", "%25%34%31", "+", "%20", "%00",
        "%7F%80", "%C3%A9", "%c3%a9", "%C3", "%C3%", "%C3x%A9", "%C3é", "é%C3%A9", "%C3%A9é", "%E4%B8%AD", "%E4%B8", "%E4%B8x",
        "%E4x", "%F0%9F%98%80", "%F0%9F%98", "%F0%9F", "%F4%90%80%80", "%F5%80%80%80", "%ED%A0%80", "%ED%B0%80", "%C0%80",
        "%C1%BF", "%E0%80%80", "%E0%A0%80", "%F0%80%80%80", "%FE%FF", "%80%80%80", "%C3%C3%A9", "%EF%BB%BF", "%EF%BB%BFa",
        "a%EF%BB%BF", "\ufeff%41", "%4\u4e2d", "%\u0661\u0661", "%+1", "% 1", "%-1", "%0x", "\U0001f600%F0%9F%98%80",
        "%E4\u4e2d%B8%AD", "a%0Ab", "%%41", "%4%41", "%E1%80%E2%F0%91%92%F1%BF%41", "lumina.bead-pattern-1.0.9.lumina-workshop",
    ]
    generator = random.Random(1)
    for _ in range(400):
        count = generator.randint(1, 8)
        texts.append("".join(
            generator.choice([f"%{generator.randint(0x80, 0xFF):02X}", f"%{generator.randint(0, 0x7F):02x}", "a", "é", "%"])
            for _ in range(count)
        ))
    return [{"text": text, **attempt(lambda: unquote(text))} for text in texts]


def utf16(text: str) -> list[int]:
    data = text.encode("utf-16-le", "surrogatepass")
    return [int.from_bytes(data[index:index + 2], "little") for index in range(0, len(data), 2)]


def text_cases() -> dict[str, Any]:
    characters = [chr(code) for code in range(sys.maxunicode + 1)]
    spaces = [ord(char) for char in characters if char.isspace()]
    # str.split() and str.strip() must agree with str.isspace() for every character.
    assert spaces == [ord(char) for char in characters if f"a{char}b".split() == ["a", "b"]]
    assert spaces == [ord(char) for char in characters if f"{char}a{char}".strip() == "a"]
    inputs = [
        "", " ", "   ", "a", " a", "a ", " a ", "a b", "a  b", "a \t\n\r\x0b\x0c b", "\x1c\x1d\x1e\x1f", "a\x1cb\x1db\x1ec\x1fd",
        "a\x85b", "a\xa0b", "a\u1680b", "a\u2000b\u200ac", "a\u200bb", "a\u2028b\u2029c", "a\u202fb\u205fc\u3000d", "a\ufeffb",
        "\ufeff a \ufeff", "a\u180eb", "a\u2060b", "\x00 \x00", "中 文", "\U0001f600 \U0001f600\u3000x", "0 0 1 1", "\u3000\u3000",
        "a\r\nb\n\nc", "1,2 3", "\xa0a\xa0\xa0b\xa0",
    ]
    digits = [[ord(char), unicodedata.decimal(char)] for char in characters if unicodedata.category(char) == "Nd"]
    # `\d` in a `str` pattern and int() must agree with the Nd category for every character.
    assert digits == [[ord(char), int(char)] for char in characters if re.fullmatch(r"\d", char)]
    return {
        "unicode": unicodedata.unidata_version,
        "digits": digits,
        # Every character that lower() changes on its own. Capital sigma also depends on its context.
        "lower": [[ord(char), utf16(char.lower())] for char in characters if char.lower() != char],
        "lower_texts": [
            {"text": text, "value": text.lower()} for text in (
                "", "ABC", "É", "İ", "İ", "ẞ", "K", "Å", "Σ", "ΣΣ", "ΑΣ", "ΑΣ ", "ΑΣΑ", "Α Σ", "ΑΣ.Α", "ΑΣ.", "Σ.Α",
                "ΆΣ", "ΆΣ́", "ΆΣ́Α", "1Σ", "1Σ1", "aΣ", "aΣb", "aΣ-b", "aΣ'b", "aΣ­b", "aΣ:b",
                "ʰΣ", "ªΣ", "\U00010400Σ", "\U0001f600Σ", "ΑΣΣ", "ΑΣ‍Α", "Α‍Σ", "ǅΣ", "Ꭰ", "\U0001e900ᲀ",
            )
        ],
        "spaces": spaces,
        "split": [{"text": text, "value": text.split()} for text in inputs],
        # Every character that casefold() changes. All other characters stay the same.
        "casefold": [[ord(char), utf16(char.casefold())] for char in characters if char.casefold() != char],
        # Surrogates are separate, because they cannot be saved as UTF-8. Lone surrogates never change, and
        # nothing is normalized, so canonically equivalent texts stay different.
        "casefold_units": [
            {"units": utf16(text), "value": utf16(text.casefold()), "lower": utf16(text.lower())} for text in (
                "\ud800", "\udfff", "A\ud800B", "\ud801A", "A\udc00", "\udc00\ud801", "ß\udbff", "\ud83dß", "\ud800Σ",
                "Α\ud800Σ", "ΑΣ\udc00", "ΑΣ\ud800Α", "\U00010400\ud801", "\ud801\U00010400",
            )
        ],
        "casefold_pairs": [
            {"left": left, "right": right, "equal": left.casefold() == right.casefold()} for left, right in (
                ("é", "é"), ("É", "é"), ("É", "É"), ("Å", "Å"), ("Å", "Å"), ("ẞ", "ss"),
                ("ß", "SS"), ("ß", "ẞ"), ("ſ", "S"), ("K", "k"), ("Ω", "Ω"), ("µ", "μ"), ("ς", "Σ"), ("ς", "σ"),
                ("ΑΣ", "ας"), ("ΑΣ", "ασ"), ("İ", "i"), ("İ", "i̇"), ("ı", "i"), ("ı", "I"), ("ﬁ", "FI"), ("ﬃ", "ffi"),
                ("ŉ", "ʼn"), ("ǆ", "Ǆ"), ("ǅ", "Ǆ"), ("ͅ", "ι"), ("ᾳ", "αι"), ("ᾼ", "ΑΙ"), ("Ꭰ", "ꭰ"),
                ("Ᏸ", "ᏸ"), ("ᲀ", "В"), ("Ა", "ა"), ("\U00010400", "\U00010428"), ("\U0001e900", "\U0001e922"),
                ("Ａ", "ａ"), ("Ａ", "a"), ("①", "1"), ("ui/INDEX.html", "UI/index.HTML"), ("가", "가"),
                ("ΐ", "ΐ"), ("ß́", "sś"), ("A‍", "a"), ("ﬅ", "ﬆ"),
            )
        ],
        "casefold_texts": [
            {"text": text, "value": text.casefold()} for text in (
                "", "ABC", "Straße", "STRASSE", "\u1e9e", "ſtyle", "K", "İ", "I\u0307", "ı", "Σίσυφος", "ΣΣ", "ςσ", "ﬁ", "ŉ", "ǰ",
                "ΐ", "\u0390", "\u1fd3", "\u0345", "\u1f80", "\uab70", "\u13a0", "\u13f8", "\U00010400", "\U0001e900", "中文", "\U0001f600",
                "ui/Index.HTML", "Assets/ICON.png", "con", "COM¹", "\u0130\u0130", "\u1e9e\u1e9e",
            )
        ],
    }


def number_cases() -> dict[str, Any]:
    """Floats are saved with float.hex(), because JSON numbers may not keep every bit or sign."""
    values = [
        0.0, -0.0, 1.0, -1.0, 0.5, 1.5, 2.5, -2.5, 0.125, 0.375, 1.005, 2.675, 1e15, 1e16, 123456789.0, 1234567.5, 999999.5,
        9999995.0, 0.0001, 0.00001, 0.00009999995, 1e-5, 12345.678901234567, 0.1, 0.2, 0.30000000000000004, 1 / 3, 2 / 3,
        1e22, 1e23, 1e100, 1.7976931348623157e308, 2.2250738585072014e-308, 5e-324, 4.9e-322, 2.0**53, 2.0**53 + 2,
        2.0**-20, 3 * 2.0**-30, 8.5, 9.5, 99.5, 999999999999.5, 1234567890125.0, 1e-7, 5e-7, 1.5e-7, 100000.0, 1000000.0,
    ]
    generator = random.Random(2)
    for _ in range(300):
        values.append(generator.choice([-1, 1]) * generator.random() * 10.0 ** generator.randint(-12, 18))
        # A value with few bits is often exactly halfway between two results.
        values.append(generator.randint(1, 4095) * 2.0 ** generator.randint(-14, 4))
    special = [float("inf"), float("-inf"), float("nan")]
    pairs = [
        (a, b, tolerance)
        for a, b in (
            (0.0, 0.0), (0.0, -0.0), (0.0, 1e-12), (1e-12, 0.0), (1.0, 1.0 + 1e-9), (1.0, 1.0 + 1e-10), (1.0, 1.0 + 2e-9),
            (1.0 + 2e-9, 1.0), (1e9, 1e9 + 1), (1e9 + 1, 1e9), (1e9, 1e9 + 2), (-1.0, 1.0), (5e-324, 0.0), (1e308, -1e308),
            (float("inf"), float("inf")), (float("inf"), float("-inf")), (float("inf"), 1.0), (1e308, float("inf")),
            (float("nan"), float("nan")), (float("nan"), 1.0), (0.1 + 0.2, 0.3), (1.0, 2.0),
        )
        for tolerance in (0.0, 1e-9, 1e-12, 1.0, float("inf"))
    ]
    return {
        "format_general": [
            [value.hex(), precision, format(value, f".{precision}g")]
            for value in values + special for precision in (0, 1, 2, 6, 12, 15, 17)
        ],
        "format_general_default": [[value.hex(), format(value, "g")] for value in values + special],
        "round": [[value.hex(), digits, round(value, digits).hex()] for value in values + special for digits in (0, 1, 2, 3, 6, 10)],
        "isclose": [
            [a.hex(), b.hex(), tolerance.hex(), math.isclose(a, b, abs_tol=tolerance)] for a, b, tolerance in pairs
        ],
    }


def integer_limit_cases() -> list[dict[str, Any]]:
    """Long texts for int(). They are saved as parts, each with the number of times it is repeated."""
    cases = [
        ([[sign, 1], [digit, count]], 10)
        for sign in ("", "-", "+") for digit in ("1", "0", "\u0661") for count in (4299, 4300, 4301)
    ]
    for count in (4299, 4300):
        cases += [
            ([["1_", count], ["1", 1]], 10), ([[" ", 1], ["1", count + 1], [" ", 1]], 10),
            ([["1", count + 1], ["x", 1]], 10), ([["1", count + 1], ["_", 1]], 10),
            ([["1", count + 1], ["__", 1], ["1", 1]], 10), ([["x", 1], ["1", count + 1]], 10),
        ]
        cases += [([["1", count + 1]], base) for base in (2, 3, 8, 16, 36)]
    cases.append(([["0x", 1], ["f", 5000]], 16))
    result = []
    for parts, base in cases:
        text = "".join(part * count for part, count in parts)
        # The integer itself could not be saved as decimal text.
        result.append({"parts": parts, "base": base, **attempt(lambda: hex(int(text, base)))})
    return result


def main() -> None:
    deterministic()
    urls = {"parse": url_cases(), "join": join_cases(), "quote": quote_cases(), "unquote": unquote_cases()}
    save_json(OUT / "python_url.json", urls)
    text = text_cases()
    save_json(OUT / "python_text.json", text)
    numbers = number_cases()
    save_json(OUT / "python_numbers.json", numbers)
    limits = integer_limit_cases()
    save_json(OUT / "python_int_limit.json", limits)
    # Copied to web/src/lib/unicode15.json. The sandbox cannot write there. The mapped text never has lone
    # surrogates. Digits come in blocks of ten, and only the first of each block is saved.
    zeros = [code for code, value in text["digits"] if value == 0]
    assert text["digits"] == [[zero + value, value] for zero in zeros for value in range(10)]
    save_json(DATA / "unicode15.json", {
        "version": text["unicode"],
        "casefold": {chr(code): chr(code).casefold() for code, _ in text["casefold"]},
        "lower": {chr(code): chr(code).lower() for code, _ in text["lower"]},
        "digitZeros": zeros,
    })
    print(json.dumps({
        "digits": len(text["digits"]),
        "digit_blocks": len(zeros),
        "lower": len(text["lower"]),
        "lower_texts": len(text["lower_texts"]),
        **{name: len(cases) for name, cases in numbers.items()},
        **{name: len(cases) for name, cases in urls.items()},
        "int_limit": len(limits),
        "int_limit_errors": sorted({case["message"][:60] for case in limits if "error" in case}),
        "parse_errors": sum("error" in case["urlsplit"] for case in urls["parse"]),
        "port_errors": sum("error" in case["urlsplit"].get("port", {}) for case in urls["parse"]),
        "messages": sorted({case["urlsplit"]["message"][:60] for case in urls["parse"] if "error" in case["urlsplit"]})[:12],
        "join_errors": sum("error" in case for case in urls["join"]),
        "quote_errors": sum("error" in case for case in urls["quote"]),
        "unicode": text["unicode"],
        "spaces": len(text["spaces"]),
        "split": len(text["split"]),
        "casefold": len(text["casefold"]),
    }, ensure_ascii=False, indent=1))


if __name__ == "__main__":
    main()
