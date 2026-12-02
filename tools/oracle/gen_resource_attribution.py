# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for core/resource_attribution.py, and for the Python operations in web/src/core/python_dict.ts.

    tools/oracle/run.sh python tools/oracle/gen_resource_attribution.py

All sample data is made here. Writes tests/fixtures/services/attribution/:
- attribution.json: `cases` has the same cases and results as `attribution` in the reference data of the
  community code (commit 85dd1af21dbb, tests/fixtures/services/community/functions.json). `more` has JSON
  texts as inputs and results, because JSON files cannot have lone surrogates and JSON.parse() cannot tell
  1 from 1.0. `characters` has the results for single characters (see gen_characters).
- python_dict.json: `isinstance(value, dict)`, `{**value}`, the check of a string that is not blank, and all
  numbers as floats (big-endian hex), for JSON texts. `blank` has all characters (up to U+FFFF) that
  `str.strip()` removes.

Comparison rules: everything is exact. Values, the order of the keys, error types and messages must be equal,
both for input from JSON.parse() and, for JSON texts, from the port of Python's JSON parser. The input must
not change. Converted numbers must be the same float64, including -0.0.
"""
from __future__ import annotations

import copy
import json
import struct
from typing import Any

from oracle_common import FIXTURES, deterministic, save_json, write_manifest

deterministic()

from core.resource_attribution import normalize_attribution

OUT = FIXTURES / "services" / "attribution"

GOOD = {"relationship": "adapted", "original_author": " Maker ", "rights_basis": "CC\r\n\tBY",
        "source_url": "https://example.test/x"}
SOURCE = {"kind": "luts", "resource_id": "lut_a", "revision_id": "rev_1", "content_hash": "sha256:" + "a" * 64}


def outcome(fn: Any) -> dict[str, Any]:
    try:
        return {"value": fn()}
    except Exception as exc:
        return {"error": type(exc).__name__, "message": str(exc)}


def gen_cases() -> list[dict[str, Any]]:
    """The cases of gen_attribution() in gen_services_community.py, without changes."""
    good, source = GOOD, SOURCE
    cases: list[Any] = [
        None, [], "original", {}, {"relationship": 1}, {"relationship": "stolen"},
        {"relationship": "original", "original_author": "Somebody", "source": {"kind": 1}},
        good, {**good, "relationship": "redistributed", "unknown": 1},
        {**good, "original_author": "a" * 200}, {**good, "original_author": "a" * 201},
        {**good, "original_author": " " + "\U0001f600" * 200 + " "}, {**good, "original_author": "\U0001f600" * 201},
        {**good, "original_author": "a\nb"}, {**good, "original_author": None}, {**good, "original_author": "  "},
        {**good, "rights_basis": ""}, {**good, "rights_basis": "a\x00"}, {**good, "rights_basis": "b" * 1001},
        {**good, "source_url": ""}, {**good, "source_url": "", "source": source},
        {**good, "source_url": "ftp://example.test"}, {**good, "source_url": "https://"},
        {**good, "source_url": "https://u@example.test"}, {**good, "source_url": "https://u:p@example.test"},
        {**good, "source_url": "https://:p@example.test"}, {**good, "source_url": "http://["},
        {**good, "source_url": "http://[::1]/x"}, {**good, "source_url": "http://[1.2.3.4]/x"},
        {**good, "source_url": "http://[v1.a]/x"}, {**good, "source_url": "http://[vz.a]/x"},
        {**good, "source_url": "http://a[::1]/x"}, {**good, "source_url": "http://[::1]a/x"},
        {**good, "source_url": "HTTPS://EXAMPLE.test:abc/"}, {**good, "source_url": "http://exa℀mple.test/"},
        {**good, "source_url": "https:/example.test"}, {**good, "source_url": "example.test"},
        {**good, "source": None}, {**good, "source": source}, {**good, "source": {**source, "extra": 1}},
        {**good, "source": "x"}, {**good, "source": {**source, "kind": "other"}}, {**good, "source": {**source, "kind": []}},
        {**good, "source": {**source, "resource_id": "-a"}}, {**good, "source": {**source, "resource_id": "a" * 200}},
        {**good, "source": {**source, "resource_id": "a" * 201}}, {**good, "source": {**source, "revision_id": 1}},
        {**good, "source": {**source, "revision_id": "rev\n"}},
        {**good, "source": {**source, "content_hash": "a" * 64}},
        {**good, "source": {**source, "content_hash": "sha256:" + "A" * 64}},
    ]
    return [{"input": case, **outcome(lambda case=case: normalize_attribution(copy.deepcopy(case)))} for case in cases]


def gen_more() -> list[dict[str, Any]]:
    def without(value: dict[str, Any], key: str) -> dict[str, Any]:
        return {name: item for name, item in value.items() if name != key}

    cases: list[Any] = [True, 0, 1.0, "", {"relationship": True}, {"relationship": []}, {"relationship": {}},
                        {"relationship": "Original"}, {"relationship": "original "}, {"__proto__": GOOD}]
    for relationship in ("adapted", "redistributed"):
        cases.append({"relationship": relationship})
    # Every field can be missing or have another type. The first error is reported.
    for field in ("original_author", "source_url", "rights_basis"):
        cases.append(without(GOOD, field))
        cases += [{**GOOD, field: value} for value in (None, True, 0, 1, 1.0, [], {}, ["a"], "", " \u3000\x85 ", "\ud800")]
    cases += [
        dict(reversed(list({**GOOD, "source": SOURCE}.items()))), {**GOOD, "__proto__": 1, "constructor": 2},
        {**GOOD, "original_author": "", "rights_basis": 1}, {**GOOD, "original_author": "", "source_url": "x", "source": 1},
        {**GOOD, "source_url": "x", "source": 1}, {**GOOD, "source_url": "x" * 2049, "rights_basis": None},
        {**GOOD, "original_author": "\ud83d\ude00" * 100}, {**GOOD, "original_author": "\ud83d" * 200},
        {**GOOD, "original_author": "\ud83d" * 201}, {**GOOD, "original_author": "e\u0301" * 100},
        {**GOOD, "original_author": "e\u0301" * 100 + "a"}, {**GOOD, "rights_basis": "\u3000" * 5 + "b" * 1000 + "\r\n\t"},
        {**GOOD, "rights_basis": "\U0001f600" * 1000}, {**GOOD, "rights_basis": "\U0001f600" * 1001},
        {**GOOD, "source_url": " https://example.test/" + "x" * 2027 + " "},
        {**GOOD, "source_url": "https://example.test/" + "x" * 2028},
    ]
    urls = [
        "http://@example.test", "http://:@example.test", "http://a@b@example.test", "http://%40example.test",
        "http://example.test:99999", "http://example.test:", "http://:80", "http://:80/x", "http://?x", "https:///x",
        "http://#x", "http:example.test", "//example.test", "http:\\\\example.test", "http://\\example.test",
        "http://exa mple.test", "http:// ", "hTTp://x", "https+x://a", "1http://a", "http\xa0://a", "\ufeffhttp://a",
        "\xa0http://a\xa0", "javascript:alert(1)", "data:text/html,x", "file:///x", "http://xn--", "http://例え.テスト/道",
        "http://a／b", "http://a＃b", "http://a？b", "http://a：b", "http://a＠b", "http://user＠host/x", "http://a/＠b",
        "http://a\x7fb", "http://a\xadb", "http://[::1%25en0]/", "http://[fe80::1%en0]/", "http://[::ffff:1.2.3.4]/",
        "http://[v1f.a:b]/", "http://[V1.a]/", "http://[v.a]/", "http://[v1.]/", "http://[12345::]/", "http://[]/",
        "http://]/", "http://[::1", "http://::1]", "http://[[::1]]/", "http://u@[::1]/", "http://u@[::1", "http://a/[",
        "http://a?[", "http://a#[", "http://a[b]", "http://\ud800/", "http://\U0001f600/", "0", "http", "http:", "http:/",
        "http://", "https://user:@example.test", "https://user@", "https://.", "https://-", "https://example.test?a=1#b",
    ]
    for url in urls:
        cases += [{**GOOD, "source_url": url}]
    cases += [{**GOOD, "source": value} for value in (False, True, 0, 1.0, "", [], [SOURCE], {}, {"kind": "luts"})]
    cases += [{**GOOD, "source": {**SOURCE, "kind": value}} for value in ("materials", "Materials", "lut", "", None, 1, {}, True)]
    for field in ("kind", "resource_id", "revision_id", "content_hash"):
        cases.append({**GOOD, "source": without(SOURCE, field)})
    for field in ("resource_id", "revision_id", "content_hash"):
        cases += [{**GOOD, "source": {**SOURCE, field: value}} for value in (None, True, 1, 1.5, [], {}, "", " ", "a ", " a", "a\n")]
    for field in ("resource_id", "revision_id"):
        cases += [{**GOOD, "source": {**SOURCE, field: value}} for value in
                  ("a", "0", "a" * 200, "a" * 201, "a..", "a/b", "../a", "_a", ".a", "aé", "é", "a\ud800", "a\U0001f600", "a\r", "a\nb")]
    digits = "0123456789abcdef" * 4
    cases += [{**GOOD, "source": {**SOURCE, "content_hash": value}} for value in (
        "sha256:" + digits, "sha256:" + digits[:-1], "sha256:" + digits + "0", "sha256:" + digits + "\n",
        "SHA256:" + digits, " sha256:" + digits, "sha256:" + digits[:-1] + "g", "sha256:" + digits[:-1] + "１",
        "sha512:" + digits, "sha256" + digits, "sha256:", "sha256:" + digits[:32] + "\n" + digits[:31])]
    for url in ("", "  "):
        cases += [{**GOOD, "source_url": url, "source": None}, {**GOOD, "source_url": url, "source": {}},
                  {**GOOD, "source_url": url, "source": {**SOURCE, "kind": "materials", "name": "x"}}]

    result = []
    for case in cases:
        # Parse it first, as the result must be the one for the text: json joins surrogate pairs, for example.
        text = json.dumps(case)
        shown = outcome(lambda text=text: json.dumps(normalize_attribution(json.loads(text))))
        result.append({"input": text, **shown})
    return result


def gen_characters() -> dict[str, Any]:
    """Code points up to U+FFFF.

    - `rejected`: those that cause the error of the field when they are between other characters
    - `stripped`: those that are removed from both ends of a field, if they are accepted
    - `first`, `second`: those accepted as that character of an ID
    """
    def rejected(field: str, before: str) -> list[int]:
        found = []
        for point in range(0x10000):
            shown = outcome(lambda: normalize_attribution({**GOOD, field: f"{before}{chr(point)}b"}))
            if shown.get("message") == f"Invalid attribution field: {field}.":
                found.append(point)
            elif shown.get("value", {}).get(field) != f"{before}{chr(point)}b":
                raise AssertionError((field, point, shown))
        return found

    def stripped(field: str) -> list[int]:
        found = []
        for point in range(0x10000):
            text = f"{chr(point)}a{chr(point)}"
            value = outcome(lambda: normalize_attribution({**GOOD, field: text})).get("value")
            if value is not None and value[field] != text:
                assert value[field] == "a"
                found.append(point)
        return found

    def accepted(field: str, before: str) -> list[int]:
        return [point for point in range(0x10000) if "value" in outcome(
            lambda: normalize_attribution({**GOOD, "source": {**SOURCE, field: before + chr(point)}}))]

    return {
        "rejected": {"original_author": rejected("original_author", "a"), "rights_basis": rejected("rights_basis", "a"),
                     "source_url": rejected("source_url", "https://a/")},
        "stripped": {field: stripped(field) for field in ("original_author", "rights_basis")},
        "first": {field: accepted(field, "") for field in ("resource_id", "revision_id")},
        "second": {field: accepted(field, "a") for field in ("resource_id", "revision_id")},
    }


def floats(value: Any) -> Any:
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return {"float64": struct.pack(">d", float(value)).hex()}
    if isinstance(value, list):
        return [floats(item) for item in value]
    # A list of pairs cannot be confused with a converted number, and it keeps the order.
    return {"items": [[key, floats(item)] for key, item in value.items()]} if isinstance(value, dict) else value


def gen_python_dict() -> dict[str, Any]:
    texts = [
        "null", "true", "false", "0", "1", "-1", "1.0", "-0.0", "0.1", "1e-7", "5e-324", "1.7976931348623157e308", "1e400",
        "-1e400", "NaN", "Infinity", "-Infinity", "9007199254740991", "9007199254740993", "-9007199254740995",
        "123456789012345678901234567890", '""', '" "', '"a"', '" a "', '"0"', '"\\u0085\\u3000\\u001c"', '"\\ufeff"', '"\\u200b"',
        '"\\ud800"', "[]", "[1]", "[[1, 1.0, true, null]]", "{}", '{"a": 1}', '{"a": 1.0, "b": [2.0, {"c": 1e2}], "d": null}',
        '{"b": 1, "a": 2, "b": 3}', '{"a": {}, "b": [], "c": "", "d": false}', '{"__proto__": {"a": 1.0}, "constructor": 2.0}',
        '{"toString": "x", "": 12345678901234567890}', '{"c": {"float64": 1.0}, "a": {"items": []}}',
    ]
    result = []
    for text in texts:
        value = json.loads(text)
        result.append({"text": text, "is_dict": isinstance(value, dict),
                       "not_blank": isinstance(value, str) and bool(value.strip()),
                       "unpack": outcome(lambda value=value: json.dumps({**value})),
                       "plain": json.dumps(floats(value))})
    return {"values": result, "blank": [point for point in range(0x10000) if not chr(point).strip()]}


def main() -> None:
    save_json(OUT / "attribution.json", {"cases": gen_cases(), "more": gen_more(), "characters": gen_characters()})
    save_json(OUT / "python_dict.json", gen_python_dict())
    write_manifest(OUT, source="Made by this script with the original Lumina Studio code @ ec3df716", license="AGPL-3.0-only")


if __name__ == "__main__":
    main()
