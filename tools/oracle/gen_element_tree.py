# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for web/src/lib/element_tree.ts (CPython's ElementTree and expat).

    tools/oracle/run.sh python tools/oracle/gen_element_tree.py [--check] [--codecs]

--check compares new results with the stored files instead of writing them (use it with
ORACLE_ENV=PYTHONHASHSEED=...). --codecs only writes the table of Python codecs that is
compiled into native/wasm/expat to the data directory. --bench prints parse times.

web/test/lib/element_tree.test.ts describes the format and the comparison rules.
All documents are written here or generated with fixed seeds (AGPL-3.0-only).
"""
from __future__ import annotations

import copy
import encodings
import encodings.aliases
import functools
import gzip
import hashlib
import io
import json
import pkgutil
import pyexpat
import random
import subprocess
import sys
import time
import xml.etree.ElementTree as ET

from oracle_common import DATA, FIXTURES, write_manifest

OUT = FIXTURES / "element_tree"
LIMIT = 3000
SVG = "http://www.w3.org/2000/svg"
EVENTS = ("start", "end", "start-ns")

Input = list  # [latin1 text, repeat count] pairs


def to_bytes(parts: Input) -> bytes:
    return b"".join(text.encode("latin-1") * count for text, count in parts)


def dumps(value) -> bytes:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


def compact(value):
    data = dumps(value)
    if len(data) <= LIMIT:
        return value
    return {"bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()}


def error_json(error: BaseException):
    result = [type(error).__name__, str(error)]
    if isinstance(error, ET.ParseError):
        position = getattr(error, "position", None)
        result += [getattr(error, "code", None), None if position is None else list(position)]
    if isinstance(error, UnicodeDecodeError):
        result += [error.encoding, error.object.decode("latin-1"), error.start, error.end, error.reason]
    return {"error": result}


def attempt(action):
    try:
        return compact(action())
    except Exception as error:  # noqa: BLE001 - every error is part of the result
        return error_json(error)


def tree_json(root):
    rows = []
    stack = [(root, 0)]
    while stack:
        element, depth = stack.pop()
        rows.append([depth, element.tag, [list(item) for item in element.attrib.items()], element.text, element.tail])
        stack.extend((child, depth + 1) for child in reversed(list(element)))
    return rows


def events_json(data: bytes, mutate: bool):
    ids: dict[int, int] = {}
    keep = []  # keeps the elements alive, so that id() is unique
    rows = []
    try:
        for name, value in ET.iterparse(io.BytesIO(data), events=EVENTS):
            if name == "start-ns":
                rows.append([name, *value])
                continue
            if id(value) not in ids:
                ids[id(value)] = len(ids)
                keep.append(value)
            number = ids[id(value)]
            rows.append([name, number, value.tag, [list(item) for item in value.attrib.items()],
                         value.text, value.tail, len(value)])
            if mutate:
                if name == "start" and number % 3 == 0:
                    value.text = f"T{number}"
                if name == "start" and number % 3 == 1:
                    value.text = None
                if name == "end" and number % 2 == 0:
                    value.tail = f"E{number}"
                if name == "end" and number % 5 == 1:
                    value.tail = None
        ending = tree_json(keep[0]) if keep else None
    except Exception as error:  # noqa: BLE001
        ending = error_json(error)
    return [compact(rows), compact(ending)]


def tostring(element) -> str:
    return ET.tostring(element, encoding="utf-8").decode("latin-1")


def write(element) -> str:
    path = DATA / "write.xml"
    ET.ElementTree(element).write(path, encoding="utf-8", xml_declaration=True)
    return path.read_bytes().decode("latin-1")


def deepcopy(root):
    """copy.deepcopy, except for trees that make it overflow the native stack and crash Python."""
    depth, level = 0, [root]
    while level:
        depth, level = depth + 1, [child for element in level for child in element]
    return root if depth > 50_000 else copy.deepcopy(root)  # the copy must equal the tree


def output_json(root):
    result = [
        attempt(lambda: tostring(root)),
        attempt(lambda: write(root)),
        attempt(lambda: tree_json(deepcopy(root))),
    ]
    for child in list(root)[:2]:
        result += [attempt(lambda: tostring(child)), attempt(lambda: write(deepcopy(child)))]
    return result


def case_json(name: str, parts: Input):
    data = to_bytes(parts)
    path = DATA / "input.xml"
    path.write_bytes(data)
    roots = []

    def parse():
        roots.append(ET.parse(path).getroot())
        return tree_json(roots[0])

    result = {"name": name, "input": parts, "parse": attempt(parse)}
    whole = attempt(lambda: tree_json(ET.fromstring(data)))
    if whole != result["parse"]:
        result["fromstring"] = whole
    result["iterparse"] = events_json(data, False)
    mutated = events_json(data, True)
    if mutated != result["iterparse"]:
        result["mutated"] = mutated
    if roots:
        result["output"] = output_json(roots[0])
    return result


# --------------------------------------------------------------------------------------
# Documents

def text_case(value: str) -> Input:
    return [[value.encode("utf-8").decode("latin-1"), 1]]


def bytes_case(value: bytes) -> Input:
    return [[value.decode("latin-1"), 1]]


def utf16(value: str, order: str, bom: bool) -> Input:
    return bytes_case((("\ufeff" if bom else "") + value).encode(f"utf-16-{order}"))


def syntax_cases():
    documents = [
        "", " ", "\n\t \r\n", "\ufeff", "\ufeff ", "x", "<", "<a", "<a ", "<a b", "<a b=", "<a b='", "<a b='1'", "<a/",
        "<a/>", "<a></a>", "<a>", "<a><b>", "<a></b>", "<a></a", "</a>", "<a/><b/>", "<a/>x", "<a/> \n ", "x<a/>",
        " <a/>", "\ufeff<a/>", "\ufeff\ufeff<a/>", "<a/>\ufeff", "<a>\ufeffx\ufeff</a>", "<a/>\0", "\0<a/>", "<a>\0</a>",
        "<a\0/>", "<a b='\0'/>", "<a>\x01</a>", "<a>\x7f\x80\x85\u2028</a>", "<a>\ufffe</a>", "<a>\uffff</a>",
        "<a>\ufffd\U0001f600\U0010ffff</a>", "<a>]]></a>", "<a>]]</a>", "<a>]</a>]", "<a>>'\"</a>", "<a b='<'/>",
        "<a b='>'/>", "<a b=\"'\" c='\"'/>", "<a b=1/>", "<a b='1'c='2'/>", "<a b='1' b='2'/>", "<a  b = '1'\n/>",
        "<a z='1' y='2' x='3' a='4' b='5'/>", "<a b='x\ty\nz\r\nw\rq'/>", "<a>x\r\ny\rz\n\rw\r</a>", "<a>\r</a>",
        "<a b='&#13;&#10;&#9;&#32;'/>", "<a>&#13;&#10;&#9;&#x41;&#65;</a>", "<a>&#0;</a>", "<a>&#x0;</a>", "<a>&#1;</a>",
        "<a>&#xD800;</a>", "<a>&#xDFFF;</a>", "<a>&#xFFFE;</a>", "<a>&#x10FFFF;</a>", "<a>&#x110000;</a>",
        "<a>&#99999999999999999999;</a>", "<a>&#;</a>", "<a>&#x;</a>", "<a>&#xG;</a>", "<a>&#6</a>", "<a b='&#0;'/>",
        "<a>&lt;&gt;&amp;&apos;&quot;</a>", "<a b='&lt;&gt;&amp;&apos;&quot;'/>", "<a>&LT;</a>", "<a>&</a>", "<a>& </a>",
        "<a>&x</a>", "<a>&;</a>", "<a>&x;</a>", "<a>\n  <b>text &nbsp; more</b>\n</a>", "<a b='&x;'/>", "<a>&x;&y;</a>",
        "<a><b/>&x;<c></a>", "<a>&x;<b></a>", "<a>" + "&" + "n" * 120 + ";</a>", "<a>&" + "é" * 60 + ";</a>",
        "<a>&x" + "é" * 60 + ";</a>", "<a>&xy" + "\u4e2d" * 60 + ";</a>", "<a>&é;</a>", "&x;<a/>", "<a/>&x;",
        "<!-- c --><a/><!-- d -->", "<a>1<!-- c -->2<!----><b/>3<!-- d -->4<?pi x?>5</a>", "<a><!-- -- --></a>",
        "<a><!-- ---></a>", "<a><!-- </a>", "<!--", "<a><b/><!--x-->t<!--y-->u</a>", "<?pi?><a/><?pi data ?>",
        "<a>x<?pi?>y<b/>z<?pi d?>w</a>", "<?XML version='1.0'?><a/>", " <?xml version='1.0'?><a/>", "<a><?xml x?></a>",
        "<?pi", "<a><?pi</a>", "<?1?><a/>", "<a><![CDATA[<x>&y;]] >]]>z<![CDATA[]]></a>", "<a><![CDATA[x</a>",
        "<a><![CDATA[a]]><![CDATA[b]]>c<b/><![CDATA[d\r\ne]]></a>", "<![CDATA[x]]><a/>", "<a><![cdata[x]]></a>",
        "<a><![CDATA[\0]]></a>", "<a><![CDATA[x]]", "<a><![CDATA[\x01]]></a>", "<a><!x></a>", "<!x><a/>",
        "<é ü='ö'>ß</é>", "<\u4e2d\u6587 \u5c5e='\U0001f600'/>", "<\U00010000/>", "<a\u00b7b/>", "<\u00b7/>", "<1/>", "<-a/>",
        "<a.b-c_d:e/>", "<_a/>", "< a/>", "<a / >", "<a></a >", "<a></ a>", "<a></a b>", "<a/ >",
        "<a>" + "x" * 5000 + "</a>", "<" + "n" * 3000 + " " + "m" * 3000 + "='" + "v" * 3000 + "'/>",
        "<a><b>1</b>2<b>3<c/>4</b>5</a>6", "<a> <b> </b> </a>", "<a>\n<b/>\n</a>\n", "<a><b></a></b>",
        "<a xml:space='preserve' xml:lang='en'> <b/> </a>", "<!DOCTYPE a><a/>", "<a/><!DOCTYPE a>",
        "\n\n  <a>\n\té\U0001f600<b></a>", "<a>\r\r\n\n\r<b c=></a>", "<a b='é\u4e2d\U0001f600' c></a>",
    ]
    for index, document in enumerate(documents):
        yield f"syntax/{index}", text_case(document)
    raw = [
        b"<a>\xff</a>", b"<a>\xc3</a>", b"<a>\xc3", b"<a>\xc0\x80</a>", b"<a>\xe0\x80\x80</a>", b"<a>\xed\xa0\x80</a>",
        b"<a>\xed\xbf\xbf</a>", b"<a>\xf0\x80\x80\x80</a>", b"<a>\xf4\x90\x80\x80</a>", b"<a>\xf8\x88\x80\x80\x80</a>",
        b"<a>\x80</a>", b"<a b='\xe9'/>", b"<\xe9/>", b"<a>\xe4\xb8", b"<a>\xf0\x9f\x98", b"\xef", b"\xef\xbb", b"\xef\xbb\xbf",
        b"\xef\xbb<a/>", b"\xfe", b"\xff", b"\xfe\xff", b"\xff\xfe", b"\0", b"\0<", b"<\0", b"\0\0\0<", b"<\0\0\0",
        b"\xef\xbf\xbe", b"<a>\xef\xbf\xbf</a>", b"<a>\xef\xbf\xbd</a>",
    ]
    for index, document in enumerate(raw):
        yield f"syntax/raw{index}", bytes_case(document)


def declaration_cases():
    for index, text in enumerate([
        "version='1.0'", "version='1.1'", "version='2.0'", "version=''", "", "encoding='utf-8'", "version='1.0' encoding=''",
        "version='1.0' standalone='yes'", "version='1.0' standalone='no'", "version='1.0' standalone='maybe'",
        "version='1.0' encoding='utf-8' standalone='yes'", "version='1.0' standalone='yes' encoding='utf-8'",
        "version='1.0'encoding='utf-8'", "version=\"1.0\" encoding=\"UTF-8\"", "version='1.0' encoding='UTF-8\"",
        "version='1.0' foo='bar'", "version='1.0' encoding='utf-8' foo='x'", "version='1.0' encoding='-x'",
        "version='1.0' encoding='a b'", "version='1.0' encoding='é'", "version = '1.0'  encoding\n=\n'utf-8' ",
        "version='1.0' encoding=utf-8", "version='1.0' encoding='utf-16'", "version='1.0' encoding='UTF-16BE'",
        "version='1.0' encoding='us-ascii'", "version='1.0' encoding='" + "q" * 500 + "'",
        "version='1.0' encoding='rot13" + "-" * 500 + "'", "version='1.0' encoding='big5" + "-" * 500 + "'",
    ]):
        for body in ("<a>x</a>", "<a>é</a>"):
            yield f"declaration/{index}", text_case(f"<?xml {text}?>{body}")
    for name in ("iso-8859-1", "ISO-8859-1", "US-ASCII", "UTF-8", "utf-8", "utf8", "latin1", "windows-1252", "cp037"):
        for body in (b"<\xe9 \xe8='\x80'>\xa0\xff</\xe9>", b"<a>\x85\xa4</a>", b"<a>&\xe9;</a>", b"<a>&" + b"\xe9" * 1500 + b";</a>"):
            yield f"declaration/{name}", bytes_case(b"<?xml version='1.0' encoding='" + name.encode() + b"'?>" + body)
    # A non-UTF-8 document is converted in pieces of 1024 bytes before the default handler sees it.
    for count in range(1005, 1030):
        for name in ("iso-8859-1", "cp1252"):
            head = f"<?xml version='1.0' encoding='{name}'?>"
            yield "declaration/pieces", [[f"{head}<!DOCTYPE a [<!ENTITY e '", 1], ["x", count],
                                         ["&\xe9\xe9\xe9'>]><a/>", 1]]
            yield "declaration/pieces", [[f"{head}<a>&", 1], ["\xe9", count], [";</a>", 1]]
    for count in range(490, 530):
        yield "declaration/pieces", [[f"<?xml version='1.0' encoding='iso-8859-1'?><!DOCTYPE a [<!--", 1], ["\xe9", count],
                                     ["&", 1], ["\xe9", 600], ["--> <!ATTLIST a b CDATA '", 1], ["x", count],
                                     ["&", 1], ["\xe9", 600], ["'>]><a/>", 1]]


def utf16_cases():
    for order in ("le", "be"):
        for bom in (True, False):
            for index, text in enumerate([
                "", " ", "<", "<a/>", "<a b='\u4e2d\U0001f600'>é\U0010ffff\ufffd</a>", "<\u4e2d>x</\u4e2d>", "<a>\ufffe</a>",
                "<a>\uffff</a>", "<a>\0</a>", "<a>&x\u4e2d;</a>", "<a>\n<b>&\u4e2d;</b></a>", "<a>]]></a>", "<a>x\r\ny\rz</a>",
                "<?xml version='1.0' encoding='utf-16'?><a>é</a>", "<?xml version='1.0' encoding='UTF-16'?><a>é</a>",
                "<?xml version='1.0' encoding='utf-8'?><a>é</a>", "<?xml version='1.0' encoding='UTF-16LE'?><a>é</a>",
                "<?xml version='1.0' encoding='UTF-16BE'?><a>é</a>", "<?xml version='1.0' encoding='utf-16-le'?><a/>",
                "<?xml version='1.0' encoding='cp1252'?><a/>", "<?xml version='1.0' encoding='nope'?><a/>",
                "<!DOCTYPE a [<!ENTITY \u4e2d '<b>\u6587</b>'>]><a>&\u4e2d;&\u6587;</a>", "<a><![CDATA[\u4e2d]]>\U0001f600<!--\u4e2d--></a>",
            ]):
                yield f"utf16/{order}{int(bom)}-{index}", utf16(text, order, bom)
        for tail in (b"", b"<", b"\0"):
            data = "\ufeff<a>x</a>".encode(f"utf-16-{order}")
            yield f"utf16/odd-{order}", bytes_case(data + tail)
        for units in ([0xD83D], [0xDE00], [0xD83D, 0x41], [0xDBFF, 0xDBFF], [0xDE00, 0xD83D], [0xD83D, 0xDE00]):
            middle = b"".join(unit.to_bytes(2, "little" if order == "le" else "big") for unit in units)
            encode = lambda text: text.encode(f"utf-16-{order}")  # noqa: E731
            yield f"utf16/surrogate-{order}", bytes_case(encode("\ufeff<a>") + middle + encode("</a>"))
            yield f"utf16/surrogate-{order}", bytes_case(encode("\ufeff<a b='") + middle + encode("'/>"))
            yield f"utf16/surrogate-{order}", bytes_case(encode("\ufeff<a") + middle + encode("/>"))
            yield f"utf16/surrogate-{order}", bytes_case(encode("\ufeff<a>&b") + middle + encode(";</a>"))
            yield f"utf16/surrogate-{order}", bytes_case(encode("\ufeff<a>") + middle)
        for count in range(505, 518):  # conversion pieces
            yield f"utf16/pieces-{order}", utf16("<!DOCTYPE a [<!ENTITY e '" + "x" * count + "&\u4e2d\u4e2d'>]><a/>", order, True)
            yield f"utf16/pieces-{order}", utf16("<!DOCTYPE a [<!ENTITY e '" + "x" * (2 * count - 4) + "&\u4e2d\u4e2d'>]><a/>", order, True)
            yield f"utf16/pieces-{order}", utf16("<a>&" + "\u4e2d" * count + ";</a>", order, True)
            yield f"utf16/pieces-{order}", utf16("<a>&" + "\u4e2d" * (count - 170) + ";</a>", order, True)


def dtd_cases():
    subsets = [
        ("<!ENTITY e 'text'>", "<a b='&e;'>&e;x&e;</a>"),
        ("<!ENTITY e 'one'><!ENTITY e 'two'>", "<a>&e;</a>"),
        ("<!ENTITY e '<b>x</b>y'>", "<a>&e;z&e;</a>"),
        ("<!ENTITY e '<b>'>", "<a>&e;</b></a>"),
        ("<!ENTITY e '</a>'>", "<a>&e;"),
        ("<!ENTITY e '</a><a>'>", "<a>&e;</a>"),
        ("<!ENTITY e '<b>x</b>'>", "<a b='&e;'/>"),
        ("<!ENTITY e '&#60;b/>'>", "<a>&e;</a>"),
        ("<!ENTITY e '&#38;#60;b/>'>", "<a>&e;</a>"),
        ("<!ENTITY e '&#38;#60;'>", "<a b='&e;'/>"),
        ("<!ENTITY lt '&#38;#60;'><!ENTITY amp '&#38;#38;'>", "<a>&lt;&amp;</a>"),
        ("<!ENTITY e '&f;'><!ENTITY f '&e;'>", "<a>&e;</a>"),
        ("<!ENTITY e '&f;'><!ENTITY f '&e;'>", "<a b='&e;'/>"),
        ("<!ENTITY e '&e;'>", "<a>&e;</a>"),
        ("<!ENTITY e '&f;'>", "<a>&e;</a>"),
        ("<!ENTITY e '&f;'>", "<a b='&e;'/>"),
        ("<!ENTITY e 'a\r\nb\tc'>", "<a b='&e;'>&e;</a>"),
        ("<!ENTITY e ''>", "<a b='&e;'>&e;</a>"),
        ("<!ENTITY e ''>", "<a>x&e;y<b/>&e;z</a>"),
        ("<!ENTITY e SYSTEM 'file:///nothing'>", "<a>x&e;y</a>"),
        ("<!ENTITY e SYSTEM 'file:///nothing'>", "<a b='&e;'/>"),
        ("<!ENTITY e PUBLIC 'p' 's'>", "<a>&e;</a>"),
        ("<!ENTITY e SYSTEM 's' NDATA n>", "<a>&e;</a>"),
        ("<!NOTATION n SYSTEM 'x'><!ENTITY e SYSTEM 's' NDATA n>", "<a b='e'/>"),
        ("<!ENTITY e SYSTEM 's' NDATA n>", "<a b='&e;'/>"),
        ("<!ENTITY % p '<!ENTITY e \"x\">'>%p;", "<a>&e;</a>"),
        ("<!ENTITY % p '<!ENTITY e \"x\">'>%p;", "<a b='&e;'/>"),
        ("<!ENTITY % p SYSTEM 'x'>%p;", "<a>&u;</a>"),
        ("<!ENTITY % p SYSTEM 'x'>%p;<!ENTITY e 'v'>", "<a>&e;</a>"),
        ("<!ENTITY % p SYSTEM 'x'>%p;", "<a b='&u;'/>"),
        ("%undefined;", "<a>&u;</a>"),
        ("%undefined;", "<a b='x&u;y'/>"),
        ("%undefined;<!ENTITY e 'v'><!ATTLIST a c CDATA 'd'>", "<a>&e;</a>"),
        ("<!ENTITY % p '%q;'>", "<a/>"),
        ("<!ENTITY e '%p;'>", "<a/>"),
        ("<!ENTITY % p 'x'><!ENTITY e '%p;'>", "<a/>"),
        ("<!ENTITY % p '%p;'>%p;", "<a/>"),
        ("<!ENTITY % p '&#37;p;'>%p;", "<a/>"),
        ("<!ENTITY % d '<!ATTLIST a x CDATA \"1\">'>%d; %d;", "<a/>"),
        ("<!ATTLIST a b CDATA 'def' c CDATA #IMPLIED d CDATA #REQUIRED e CDATA #FIXED 'f'>", "<a/>"),
        ("<!ATTLIST a b CDATA 'def' c CDATA 'x'>", "<a c='1' z='2'/>"),
        ("<!ATTLIST a b CDATA 'def'><!ATTLIST a b CDATA 'other' q CDATA 'r'>", "<a/>"),
        ("<!ATTLIST a b NMTOKENS '  x  y '>", "<a/>"),
        ("<!ATTLIST a b NMTOKENS #IMPLIED i ID #IMPLIED>", "<a b='  x \n y ' i='  z '/>"),
        ("<!ATTLIST a b (x|y|z) 'y' n NOTATION (p|q) 'p'>", "<a b=' x '/>"),
        ("<!ATTLIST a b CDATA '&e;'><!ENTITY e 'late'>", "<a/>"),
        ("<!ENTITY e 'v&#10;w'><!ATTLIST a b CDATA '&e;&lt;'>", "<a/>"),
        ("<!ATTLIST a b CDATA '<'>", "<a/>"),
        ("<!ATTLIST a xmlns CDATA 'urn:d'>", "<a b='1'><c/></a>"),
        ("<!ATTLIST a xmlns:p CDATA 'urn:p' p:x CDATA 'v'>", "<a><p:c/></a>"),
        ("<!ATTLIST a xmlns:p CDATA #FIXED 'urn:p' p:x CDATA 'v'>", "<a xmlns:p='urn:q'/>"),
        ("<!ATTLIST p:a p:x CDATA 'v'>", "<p:a xmlns:p='u'/>"),
        ("<!ATTLIST a p:x CDATA 'v'>", "<a/>"),
        ("<!ELEMENT a (b, c?, (d | e)+)><!ELEMENT b EMPTY><!ELEMENT c ANY><!ELEMENT d (#PCDATA|a)*>", "<a/>"),
        ("<!ELEMENT a (b", "<a/>"),
        ("<!ELEMENT a (b,c|d)>", "<a/>"),
        ("<!ELEMENT a " + "(" * 40 + "b" + ")" * 40 + ">", "<a/>"),
        ("<!NOTATION n PUBLIC 'p'><!-- c --><?pi d?>", "<a/>"),
        ("<!NOTATION n SYSTEM>", "<a/>"), ("<!ENTITY>", "<a/>"), ("<!ENTITY e>", "<a/>"), ("<!ENTITY e x>", "<a/>"),
        ("<!ENTITY e '&'>", "<a/>"), ("<!ENTITY e '&#0;'>", "<a/>"), ("<!ENTITY e '\0'>", "<a/>"), ("<!FOO>", "<a/>"),
        ("<![INCLUDE[<!ENTITY e 'x'>]]>", "<a/>"), ("<![IGNORE[x]]>", "<a/>"), ("x", "<a/>"), ("&e;", "<a/>"),
        ("<!ENTITY e 'a'", "<a/>"), ("<!ATTLIST a b FOO 'x'>", "<a/>"), ("<!ATTLIST a b CDATA>", "<a/>"),
        ("<!ENTITY e '" + "x" * 3000 + "'>", "<a b='&e;'>&e;&e;</a>"),
        ("<!ENTITY e '\u4e2d'><!ENTITY é '\U0001f600'>", "<a b='&e;&é;'>&é;&e;</a>"),
        ("<!ENTITY a 'x&b;y'><!ENTITY b '<i>&c;</i>&c;'><!ENTITY c '1'>", "<a>p&a;q<b/>&a;</a>"),
        ("<!ENTITY e 'a&u;b'>", "<a>x\n&e;</a>"), ("<!ENTITY e '<b>&u;</b>'>", "<a>x\n&e;<c/></a>"),
        ("<!ENTITY e '<b><c></b>'>", "<a>\n&e;</a>"), ("<!ENTITY e '\n\n<b'>", "<a>&e;</a>"),
        ("<!ENTITY e 'x]]>'>", "<a>&e;</a>"), ("<!ENTITY e '<![CDATA[z]]>'>", "<a>&e;</a>"),
        ("<!ENTITY e '<!--c--><?p?>t'>", "<a>&e;</a>"), ("<!ENTITY e '<b xmlns=\"u\"/>'>", "<a>&e;</a>"),
        ("", "<a>&u;</a>"), (" ", "<b/>"),
    ]
    for index, (subset, body) in enumerate(subsets):
        yield f"dtd/{index}", text_case(f"<!DOCTYPE a [{subset}]>\n{body}")
        if "%" in subset or "&" in body:
            yield f"dtd/{index}s", text_case(f"<?xml version='1.0' standalone='yes'?><!DOCTYPE a [{subset}]>{body}")
            yield f"dtd/{index}e", text_case(f"<!DOCTYPE a SYSTEM 'x.dtd' [{subset}]>{body}")
    for index, head in enumerate([
        "<!DOCTYPE a SYSTEM 'x'>", "<!DOCTYPE a PUBLIC 'p' 'x'>", "<!DOCTYPE a PUBLIC 'p'>", "<!DOCTYPE a SYSTEM>",
        "<!DOCTYPE>", "<!DOCTYPE a", "<!DOCTYPE a [", "<!DOCTYPE a []", "<!DOCTYPE a [] x>", "<!DOCTYPE a []><!DOCTYPE a []>",
        "<!DOCTYPE p:a [<!ATTLIST p:a q:b CDATA 'x'>]>", "<!doctype a>", "<!DOCTYPE a PUBLIC 'p{' 'x'>", "<!DOCTYPE é SYSTEM 'ü'>",
    ]):
        for body in ("<a>&u;</a>", "<a b='&u;'/>", "<a/>"):
            yield f"dtd/head{index}", text_case(head + body)
        yield f"dtd/head{index}", text_case("<?xml version='1.0' standalone='yes'?>" + head + "<a b='&u;'>x&u;</a>")


def namespace_cases():
    for index, text in enumerate([
        "<a xmlns='u'/>", "<a xmlns=''/>", "<a xmlns='u'><b xmlns=''><c/></b><d/></a>", "<a xmlns:p='u'/>",
        "<a xmlns:p=''/>", "<p:a/>", "<a p:b='1'/>", "<p:a xmlns:p='u' p:b='1' b='2'/>",
        "<a xmlns:p='u' xmlns:q='u' p:x='1' q:x='2'/>", "<a xmlns:p='u' xmlns:p='v'/>", "<a xmlns='u' xmlns='v'/>",
        "<a xmlns:p='u'><b xmlns:p='v'><p:c/></b><p:d/></a>", "<a xmlns='u' b='1'><b xmlns='v' c='2'/></a>",
        "<a xmlns:xml='http://www.w3.org/XML/1998/namespace' xml:x='1'/>", "<a xmlns:xml='u'/>",
        "<a xmlns:p='http://www.w3.org/XML/1998/namespace'/>", "<a xmlns='http://www.w3.org/XML/1998/namespace'/>",
        "<a xmlns:xmlns='u'/>", "<a xmlns:p='http://www.w3.org/2000/xmlns/'/>", "<a xmlns='http://www.w3.org/2000/xmlns/'/>",
        "<xmlns:a/>", "<xml:a xml:b='c'/>", "<a:b:c xmlns:a='u'/>", "<:a/>", "<a:/>", "<a :b='1'/>", "<a b:='1'/>",
        "<a xmlns:='u'/>", "<a xmlns:p='u'><p:b></q:b></a>", "<a xmlns:p='u' xmlns:q='u'><p:b></q:b></a>",
        "<a xmlns='u}v'/>", "<a xmlns='u{v'><b/></a>", "<a xmlns:p='x}y' p:b='1'/>", "<a xmlns='u v&#9;w'/>",
        "<a xmlns='&lt;&amp;&quot;é\u4e2d'><b/></a>", "<a xmlns=' u '/>", "<é:a xmlns:é='ü' é:b='1'/>",
        "<b:a xmlns:b='u' xmlns='v' b:x='1' x='2'><y xmlns:c='u' c:z='3'/></b:a>",
        "<r xmlns:a='1' xmlns:b='2' xmlns:c='3' xmlns='4' c:x='' b:x='' a:x='' x=''><b:q/><a:q/><q/><c:q/></r>",
        "<r>" + "".join(f"<p{i}:e xmlns:p{i}='urn:{i % 13}' p{i}:a{i}='{i}'/>" for i in range(30)) + "</r>",
        "<a " + " ".join(f"x{i}='{i}'" for i in range(100)) + "/>",
        "<a " + " ".join(f"xmlns:p{i}='u{i}' p{i}:k='{i}'" for i in range(60)) + "/>",
        "<a " + " ".join(f"xmlns:p{i}='u{i % 59}' p{i}:k='{i}'" for i in range(60)) + "/>",
        f"<svg xmlns='{SVG}' xmlns:xlink='http://www.w3.org/1999/xlink'><use xlink:href='#a'/><style>a&gt;b</style></svg>",
        "<html xmlns='http://www.w3.org/1999/xhtml'><rdf:RDF xmlns:rdf='http://www.w3.org/1999/02/22-rdf-syntax-ns#'"
        " xmlns:dc='http://purl.org/dc/elements/1.1/' dc:title='t' xmlns:xs='http://www.w3.org/2001/XMLSchema'"
        " xmlns:z='urn:z' z:a='1'><xs:q xmlns:xsi='http://www.w3.org/2001/XMLSchema-instance' xsi:type='t'/></rdf:RDF></html>",
        "<a xmlns='" + "u" * 3000 + "'><b/></a>",
    ]):
        yield f"namespaces/{index}", text_case(text)


UNIT = ("<g id='1' xmlns:q='urn:q'>t\u4e2d&#65;&amp;<q:p a='v\U0001f600' b='&lt;'/>tail\r\n<!-- c -->more<?pi d?>x"
        "<![CDATA[c<d]]>end</g>z").encode("utf-8").decode("latin-1")


def chunk_cases():
    """Every way to split the unit at the 16 KiB and 64 KiB limits."""
    for size in (16384, 65536):
        for offset in range(len(UNIT) + 1):
            filler = size - 3 - offset
            yield f"chunks/{size}", [["<a>", 1], ["y", filler], [UNIT, 1], ["</a>", 1]]
            if offset % 4 == 0:
                yield f"chunks/{size}-elements", [["<a>", 1], ["<b/>", filler // 4], ["y", filler % 4], [UNIT, 2], ["<c>", 1]]
    for before in range(16384 - 12, 16384 + 3):
        yield "chunks/declaration", [["<?xml version='1.0'?>", 1], [" ", before - 21], ["<a>&x;</a>", 1]]
        yield "chunks/undefined", [["<a><b/>", 1], ["\n", before - 7], ["&xyz;<c/>", 1], ["<d/>", 20000], ["</a>", 1]]
        yield "chunks/error", [["<a><b/>", 1], ["\n", before - 7], ["<c d='1' d='2'/><e/></a>", 1]]
        yield "chunks/end", [["<a>", 1], ["x", before - 7], ["</a>", 1]]
        yield "chunks/end", [["<a>", 1], ["x", before - 7], ["</a>\n", 1]]
        yield "chunks/truncated", [["<a>", 1], ["<b/>", 100], ["x", before - 407], ["<c/>tail</", 1]]
    for order in ("le", "be"):
        for before in range(8190, 8194):
            data = ("\ufeff<a>" + "\u4e2d" * (before - 4) + "\U0001f600<b/>\U0001f600</a>").encode(f"utf-16-{order}").decode("latin-1")
            yield "chunks/utf16", [[data, 1]]
    # Reparse deferral: tokens that are much longer than one chunk.
    for length in (1000, 16383, 16384, 20000, 32768, 49152, 65536, 100000, 131072, 200000, 600000):
        yield "long/text", [["<a><b/>", 1], ["x", length], ["<c/></a>", 1]]
        yield "long/lines", [["<a><b/>", 1], ["x\n", length // 2], ["<c/></a>", 1]]
        yield "long/attribute", [["<a><b/><c d='", 1], ["v", length], ["'/><e/></a>", 1]]
        yield "long/attribute-open", [["<a><b/><c d='", 1], ["v", length]]
        yield "long/comment", [["<a><b/>t<!--", 1], ["v", length], ["-->u<e/></a>", 1]]
        yield "long/comment-open", [["<a><b/>t<!--", 1], ["v", length]]
        yield "long/pi", [["<a><b/>t<?p ", 1], ["v", length], ["?>u<e/></a>", 1]]
        yield "long/cdata", [["<a><b/>t<![CDATA[", 1], ["v]", length // 2], ["]]>u<e/></a>", 1]]
        yield "long/cdata-open", [["<a><b/>t<![CDATA[", 1], ["v", length]]
        yield "long/name", [["<a><b/><", 1], ["n", length], [">t</", 1], ["n", length], ["><e/></a>", 1]]
        yield "long/entity", [["<!DOCTYPE a [<!ENTITY e '", 1], ["v", length], ["'>]><a>&e;<b c='&e;'/></a>", 1]]
        yield "long/doctype", [["<!DOCTYPE a [<!--", 1], ["v", length], ["-->]><a>&e;</a>", 1]]
        yield "long/end", [["<a><b/></a>", 1], [" ", length], ["<!--", 1], ["x", length]]
        yield "long/undefined", [["<a>\n&", 1], ["\xc3\xa9", length], [";</a>", 1]]
        yield "long/split", [["<a><b/>", 1], [" ", 16384 - 10], ["<c d='", 1], ["v", length], ["'/><e/></b>", 1]]
    for count in (2000, 20000):
        yield "long/many", [["<r>", 1], ["<a b='1' c='2'>text<d/>tail</a>\n", count], ["</r>", 1]]
        yield "long/many-error", [["<r>", 1], ["<a b='1' c='2'>text<d/>tail</a>\n", count], ["</q>", 1]]
        yield "long/many-ns", [["<r xmlns:p='urn:p'>", 1], ["<p:a xmlns='urn:q' p:b='1'><x/>\xe4\xb8\xad</p:a>", count], ["</r>", 1]]


def nested_cases():
    for depth in (100, 500, 1000, 10000, 100000):
        yield "nested/closed", [["<a>", depth], ["x", 1], ["</a>", depth]]
        yield "nested/open", [["<a b='1'>t", depth]]
        yield "nested/mismatch", [["<a>", depth], ["</a>", depth - 1], ["</b>", 1]]
    # Entities that contain each other.
    for depth in (10, 1000, 3000):
        chain = "".join(f"<!ENTITY e{i} '<b>&e{i + 1};</b>'>" for i in range(depth)) + f"<!ENTITY e{depth} 'x'>"
        yield "nested/entities", text_case(f"<!DOCTYPE a [{chain}]><a>&e0;</a>")
        chain = chain.replace("<b>", "").replace("</b>", "")
        yield "nested/entities-attribute", text_case(f"<!DOCTYPE a [{chain}]><a b='&e0;'/>")


def laughs(levels: int, width: int, use: str) -> Input:
    text = "<!DOCTYPE a [<!ENTITY e0 'lolol'>"
    for level in range(1, levels + 1):
        text += f"<!ENTITY e{level} '" + f"&e{level - 1};" * width + "'>"
    return text_case(text + "]>\n" + use.replace("TOP", f"&e{levels};"))


def limit_families():
    """Documents that reach an amplification limit at some count."""
    def text(count):  # entity text in content
        return [["<!DOCTYPE a [<!ENTITY e '", 1], ["x", 2000], ["'>]><a>", 1], ["&e;", count], ["</a>", 1]]

    def attribute(count):
        return [["<!DOCTYPE a [<!ENTITY e '", 1], ["x", 2000], ["'>]><a>\n<b c='", 1], ["&e;", count], ["'/></a>", 1]]

    def elements(count):
        return [["<!DOCTYPE a [<!ENTITY e '<b>y</b>", 1], ["x", 2000], ["'>]><a>", 1], ["&e;", count], ["</a>", 1]]

    def latin1(count):
        return [["<?xml version='1.0' encoding='iso-8859-1'?><!DOCTYPE a [<!ENTITY e '", 1], ["\xe9", 2000],
                ["'>]><a>", 1], ["&e;", count], ["</a>", 1]]

    # These use much memory inside expat: it depends on the size of its structures.
    def bindings(count):
        return [["<!DOCTYPE a [<!ATTLIST a xmlns CDATA '", 1], ["u", 700], ["'>]>", 1], ["<a>", count]]

    def small_bindings(count):
        return [["<!DOCTYPE a [<!ATTLIST a", 1],
                ["".join(f" xmlns:p{i} CDATA 'u{i}'" for i in range(40)), 1], [">]>", 1], ["<a>", count]]

    def more_bindings(count):
        return [["<!DOCTYPE a [<!ATTLIST a", 1],
                ["".join(f" xmlns:p{i} CDATA 'u{i}'" for i in range(7)) + " x CDATA 'y'", 1], [">]>", 1],
                ["<a>", count], ["</a><a b='1'>", 100]]

    return {"text": (text, 1, 20000), "attribute": (attribute, 1, 20000), "elements": (elements, 1, 20000),
            "latin1": (latin1, 1, 20000),
            "bindings": (bindings, 1, 400000), "small-bindings": (small_bindings, 1, 100000),
            "more-bindings": (more_bindings, 1, 400000)}


def limit_cases():
    for use in ("<a>TOP</a>", "<a b='TOP'/>", "<a>\n  <b>TOP</b></a>"):
        yield "limits/laughs", laughs(9, 10, use)
        yield "limits/laughs-small", laughs(4, 10, use)
    yield "limits/laughs-dtd", [["<!DOCTYPE a [<!ENTITY e '", 1], ["x", 1000], ["'><!ATTLIST a b CDATA '", 1],
                                ["&e;", 9000], ["'>]><a/>", 1]]
    for name, (make, low, high) in limit_families().items():
        def fails(count):
            try:
                for _event in ET.iterparse(io.BytesIO(to_bytes(make(count))), events=()):
                    pass
            except ET.ParseError as error:
                return error.code in (1, 43)
            return False

        assert fails(high), name
        while high - low > 1:
            middle = (low + high) // 2
            low, high = (low, middle) if fails(middle) else (middle, high)
        print(f"limit {name}: {low} accepted, {high} rejected")
        for count in (low, high, 2 * high):
            yield f"limits/{name}-{count}", make(count)


NAMES = ["a", "b", "svg", "g", "path", "p:x", "q:y", "xml:z", "é", "_n", "r:s"]
KEYS = ["id", "d", "x", "p:k", "q:k", "xml:lang", "ü", "style", "r:k"]
TEXTS = ["x", " ", "\n", "\r\n", "\t", "\u4e2d", "\U0001f600", "&amp;", "&lt;", "&#65;", "&#x4e2d;", "]]", ">", "&e;", "&f;",
         "<!-- c -->", "<?pi d?>", "<![CDATA[<&]]>", "long text " * 8, "\ufeff", "'", '"']
ODD = ["<", ">", "&", "&u;", "&#0;", "]]>", "'", '"', "=", "/", "<!--", "-->", "<![CDATA[", "<?", "?>", "\0", "\x01", "\xff",
       "\x80", "\xc3", "xmlns='u' ", "xmlns:p='v' ", " a='1'", "</a>", "<a>", "<!DOCTYPE a>", "%", ";", ":", "}", "\r", "\n"]


def random_document(rng: random.Random) -> str:
    def words(limit):
        return "".join(rng.choice(TEXTS) for _ in range(rng.randrange(limit)))

    def element(depth, scope):
        scope = set(scope)
        attributes = []
        for prefix in ("p", "q", "r"):
            if rng.random() < 0.15:
                attributes.append((f"xmlns:{prefix}", rng.choice(["urn:1", "urn:2", SVG])))
                scope.add(prefix)
        if rng.random() < 0.1:
            attributes.append(("xmlns", rng.choice(["", "urn:1", SVG])))

        def pick(names):
            while True:
                name = rng.choice(names)
                prefix = name.partition(":")[0] if ":" in name else "xml"
                if prefix == "xml" or prefix in scope or rng.random() < 0.01:
                    return name

        used = set()
        for _ in range(rng.randrange(4)):
            key = pick(KEYS)
            if key not in used or rng.random() < 0.03:
                used.add(key)
                value = "".join(rng.choice([item for item in TEXTS if "<" not in item and item not in "'\""])
                                for _ in range(rng.randrange(4)))
                attributes.append((key, value))
        rng.shuffle(attributes)
        name = pick(NAMES)
        start = name + "".join(f"{rng.choice([' ', chr(10), '  '])}{k}={q}{v}{q}" for k, v in attributes for q in [rng.choice("'\"")])
        if rng.random() < 0.2:
            return f"<{start}/>"
        body = words(4)
        if depth < 5:
            for _ in range(rng.randrange(4)):
                body += element(depth + 1, scope) + words(3)
        return f"<{start}>{body}</{name}>"

    head = rng.choice(["", "", "<?xml version='1.0'?>", "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n", "\ufeff", "<!-- x -->\n"])
    if rng.random() < 0.85:
        head += "<!DOCTYPE a [<!ENTITY e '" + rng.choice(["v", "<i>v</i>", "1&#38;amp;2", ""]) + "'><!ENTITY f 'w&#10;'>"
        if rng.random() < 0.4:
            head += "<!ATTLIST " + rng.choice(NAMES) + " def CDATA 'auto' " + rng.choice(KEYS) + " NMTOKENS ' m  n '>"
        head += "]>"
    return head + element(0, set()) + rng.choice(["", "\n", "<!-- end -->"])


def random_cases():
    rng = random.Random(20261202)
    for _ in range(330):
        data = random_document(rng).encode("utf-8").decode("latin-1")
        kind = rng.random()
        if kind < 0.3:
            yield "random/plain", [[data, 1]]
        elif kind < 0.42:
            yield "random/cut", [[data[:rng.randrange(len(data) + 1)], 1]]
        elif kind < 0.8:
            for _ in range(rng.choice([1, 1, 1, 2, 4])):
                at = rng.randrange(len(data) + 1)
                action = rng.randrange(4)
                if action == 0:
                    data = data[:at] + rng.choice(ODD) + data[at:]
                elif action == 1:
                    data = data[:at] + data[at + rng.randrange(1, 5):]
                elif action == 2:
                    data = data[:at] + chr(rng.randrange(256)) + data[at + 1:]
                else:
                    other = rng.randrange(len(data) + 1)
                    data = data[:at] + data[other:other + rng.randrange(30)] + data[at:]
            yield "random/changed", [[data, 1]]
        elif kind < 0.9:
            order = rng.choice(["le", "be"])
            text = data.encode("latin-1").decode("utf-8").replace("encoding=\"UTF-8\"", "encoding=\"UTF-16\"")
            data = ("\ufeff" + text).encode(f"utf-16-{order}").decode("latin-1")
            if rng.random() < 0.4:
                at = rng.randrange(len(data))
                data = data[:at] + chr(rng.randrange(256)) + data[at + 1:]
            yield "random/utf16", [[data, 1]]
        else:  # the document starts before the end of a 16 KiB chunk
            at = data.find("]>") + 2 if "]>" in data else -1
            if at > 0:
                size = rng.choice([16384, 65536])
                fill = max(1, size - rng.randrange(len(data.encode("latin-1"))))
                yield "random/chunk", [[data[:at], 1], [" ", fill], [data[at:], 1]]


def document_cases():
    for source in (syntax_cases, declaration_cases, utf16_cases, dtd_cases, namespace_cases, chunk_cases,
                   nested_cases, limit_cases, random_cases):
        yield from source()


# --------------------------------------------------------------------------------------
# Encodings

def codec_names() -> list[str]:
    names = set(encodings.aliases.aliases) | {module.name for module in pkgutil.iter_modules(encodings.__path__)}
    return sorted(name for name in names if name == name.lower())  # others cannot be found


def simple(data: bytes):
    try:
        return tree_json(ET.fromstring(data))
    except Exception as error:  # noqa: BLE001
        return error_json(error)


def encoding_data():
    def declaration(name):
        return f"<?xml version='1.0' encoding='{name}'?>".encode("latin-1")

    names = codec_names()
    rng = random.Random(7)
    spellings = list(names)
    for name in names:
        spellings += [name.replace("_", "-").upper(), "".join(
            rng.choice([char.upper(), char, char + "-", char + "_"]) if char != "_" else rng.choice("_-.") for char in name)]
    spellings += ["utf8.", "utf.8", "iso.8859.1", "iso..8859.1", "latin.1.", "a..b", "nope", "x-user-defined", "utf-8-sig",
                  "UTF-16LE", "UTF-16BE", "UTF-32", "codecs", "os", "encodings", "utf_8_sig.x", "cp1252.", "c.p1252",
                  "windows.1252", "mac.roman", "aliases", "l1", "csHPRoman8", "cshproman8"]
    name_results = []
    for name in spellings:
        name_results.append([name, simple(declaration(name) + b"<a b='x\x80\xe9\xff'>\xa4\xe9</a>")])

    tables = {}
    for name in names:
        table, _ = decode_table(name)
        if table is not None and not name[0].isdigit():
            tables.setdefault(table, name)
    for name in ("utf-8", "iso-8859-1", "us-ascii"):  # expat's own
        tables[name] = name
    table_results = []
    for name in sorted(tables.values()):
        results = []
        for byte in range(256):
            char = bytes([byte])
            for body in (b"<a>%s</a>" % char, b"<a b='%s'/>" % char, b"<%sa %sb='1' c%s='2'/>" % (char, char, char)):
                results.append(simple(declaration(name) + body))
        table_results.append([name, compact(results)])
    return {"names": name_results, "tables": table_results}


def decode_table(name: str):
    """The table pyexpat would use, or (None, reason)."""
    try:
        text = bytes(range(256)).decode(name, "replace")
    except LookupError as error:
        return None, "unknown" if str(error).startswith("unknown encoding: ") else "not_text"
    except UnicodeError as error:
        return None, type(error).__name__ + ": " + str(error)
    return (text, None) if len(text) == 256 else (None, "multibyte")


def write_codecs():
    names = codec_names()
    tables: list[str] = []
    reasons = {
        "multibyte": "LX_MULTIBYTE",
        "not_text": "LX_NOT_TEXT",
        "UnicodeError: undefined encoding": "LX_UNDEFINED",
        "UnicodeError: Unsupported error handling replace": "LX_IDNA",
        "UnicodeDecodeError: 'ascii' codec can't decode byte 0x80 in position 82: ordinal not in range(128)": "LX_PUNYCODE",
    }
    entries = []
    for name in names:
        table, reason = decode_table(name)
        alias = int(name in encodings.aliases.aliases)
        if table is not None:
            assert all(ord(char) < 0x10000 for char in table), name
            if table not in tables:
                tables.append(table)
            entries.append(f'    {{"{name}", {tables.index(table)}, {alias}}},')
        elif reason != "unknown":
            entries.append(f'    {{"{name}", {reasons[reason]}, {alias}}},')
    lines = [
        "/* SPDX-License-Identifier: AGPL-3.0-only AND PSF-2.0 */",
        f"/* Generated by tools/oracle/gen_element_tree.py --codecs from CPython {sys.version.split()[0]}:",
        "   bytes(range(256)).decode(name, \"replace\"). U+FFFD marks bytes without a character.",
        "   Names are sorted and normalized. The last field tells if the name is a Python alias. */",
        f"static const unsigned short lx_tables[{len(tables)}][256] = {{",
    ]
    for table in tables:
        values = [f"{ord(char):#x}" for char in table]
        lines.append("    {" + ",\n     ".join(",".join(values[i:i + 16]) for i in range(0, 256, 16)) + "},")
    lines += ["};", "", f"static const struct lx_codec lx_codecs[{len(entries)}] = {{", *entries, "};", ""]
    path = DATA / "python_codecs.h"
    path.write_text("\n".join(lines))
    print(path)


# --------------------------------------------------------------------------------------
# Recursion

SHAPES = {
    "plain": ["<a>", "<a/>", "</a>"],
    "text": ["<a>", "<a>x</a>", "</a>"],
    "attribute": ["<a>", "<a b='1'/>", "</a>"],
    "text-above": ["<a>t", "<a/>", "</a>"],
    "tail": ["<a>", "<a/>", "<b/>x</a>"],
    "namespace": ["<a>", "<a xmlns='u'/>", "</a>"],
    "namespaces": ["<a xmlns='u' b='c'>t", "<a/>", "</a>u"],
}
CALLERS = [1, 2, 3, 10, 100, 500, 900, *range(975, 1001)]


def nested(shape: str, depth: int):
    opening, leaf, closing = SHAPES[shape]
    text = opening * (depth - 1) + leaf + closing * (depth - 1)
    return ET.fromstring(text[:-1] if shape == "namespaces" and depth > 1 else text)


def call_at(frames: int, action) -> BaseException | None:
    """Calls action (a C callable around a Python function) from a stack of this many frames."""
    def descend(remaining):
        if remaining > 0:
            return descend(remaining - 1)
        action()

    frame, current = sys._getframe(), 0
    while frame is not None:
        frame, current = frame.f_back, current + 1
    assert frames > current
    try:
        descend(frames - current - 1)
    except RecursionError as error:
        return error
    return None


def recursion_probe(requests):
    """Runs in its own process, so that a crash cannot lose other results and the stack starts empty."""
    results = []
    for function, shape, caller, depth in requests:
        root = nested(shape, depth)
        if function == "tostring":
            action = functools.partial(ET.tostring, root, encoding="utf-8")
        elif function == "write":
            action = functools.partial(ET.ElementTree(root).write, str(DATA / "deep.xml"), encoding="utf-8", xml_declaration=True)
        else:
            held = list(root.iter())  # noqa: F841 - other references change how deepcopy recurses
            action = functools.partial(copy.deepcopy, root)
        error = call_at(caller, action)
        results.append(None if error is None else error_json(error))
    return results


def run_probe(requests):
    path = DATA / "probe.json"
    path.write_text(json.dumps(requests))
    output = subprocess.run([sys.executable, __file__, "--probe", str(path)], capture_output=True, text=True, check=True)
    return json.loads(output.stdout)


def recursion_data():
    # A module-level call is one frame, but the probe itself needs four.
    callers = [caller for caller in CALLERS if caller >= 6]
    keys = [(function, shape, caller) for function in ("tostring", "write", "deepcopy_held")
            for shape in (SHAPES if function != "deepcopy_held" else ("plain", "attribute")) for caller in callers]
    low = {key: 0 for key in keys}
    high = {key: 1100 for key in keys}
    while any(high[key] - low[key] > 1 for key in keys):
        active = [key for key in keys if high[key] - low[key] > 1]
        for key, result in zip(active, run_probe([[*key, (low[key] + high[key]) // 2] for key in active])):
            middle = (low[key] + high[key]) // 2
            if result is None:
                low[key] = middle
            else:
                high[key] = middle
    rows = []
    errors = [run_probe([[*key, depth] for key, depth in zip(keys, (high[key] + extra for key in keys))]) for extra in (0, 1)]
    errors.append(run_probe([[*key, 20000] for key in keys]))
    for index, key in enumerate(keys):
        found = [result[index] for result in errors]
        assert found[0] is not None and found.count(found[0]) == 3, (key, found)
        rows.append({"function": key[0], "shape": key[1], "caller": key[2], "last_ok": low[key], "error": found[0]})
    rows += direct_rows()
    return rows


DIRECT = """
import copy, json, sys
import xml.etree.ElementTree as ET
function, opening, leaf, closing, depth, extra, path = json.loads(sys.argv[1])
text = opening * (depth - 1) + leaf + closing * (depth - 1)
root = ET.fromstring(text[:-1] if extra and depth > 1 else text)
held = list(root.iter()) if function == "deepcopy_held" else None
tree = ET.ElementTree(root)
try:
    if function == "tostring": ET.tostring(root, encoding="utf-8")
    elif function == "write": tree.write(path, encoding="utf-8", xml_declaration=True)
    else: copy.deepcopy(root)
    print("null")
except RecursionError as error:
    print(json.dumps({"error": [type(error).__name__, str(error)]}))
"""


def direct_rows():
    """Calls directly from the top level of a script (caller depth 1)."""
    script = DATA / "direct.py"
    script.write_text(DIRECT)

    def probe(function, shape, depth):
        request = json.dumps([function, *SHAPES[shape], depth, shape == "namespaces", str(DATA / "deep.xml")])
        output = subprocess.run([sys.executable, str(script), request], capture_output=True, text=True, check=True)
        return json.loads(output.stdout)

    rows = []
    for function in ("tostring", "write", "deepcopy_held"):
        for shape in SHAPES if function != "deepcopy_held" else ("plain", "attribute"):
            low, high = 900, 1100
            while high - low > 1:
                middle = (low + high) // 2
                low, high = (middle, high) if probe(function, shape, middle) is None else (low, middle)
            rows.append({"function": function, "shape": shape, "caller": 1, "last_ok": low, "error": probe(function, shape, high)})
    return rows


def any_depth_data():
    """Functions that do not use the Python stack, and where deepcopy overflows the native stack (not compared)."""
    depths = [100, 500, 1000, 10000, 100000, 300000]
    for depth in depths:
        data = b"<a>" * depth + b"</a>" * depth
        root = ET.fromstring(data)
        assert sum(1 for _ in root.iter()) == depth
        assert sum(1 for _ in ET.iterparse(io.BytesIO(data), events=EVENTS)) == 2 * depth
    return {"function": "parse, iterparse, iter", "depths": depths}


# --------------------------------------------------------------------------------------
# Changes to trees (the test runs the same steps)

def script_data():
    results = []

    def save(element):
        results.extend([tostring(element), write(element)])

    source = ET.fromstring(
        f'<svg xmlns="{SVG}" xmlns:x="urn:x" xmlns:y="urn:y"><g id="1" x:k="v">a<stop x="1"/>b<x:stop/>'
        '<stop x="2"/>c</g><y:t/>d</svg>')
    group = source[0]
    results.append([stop.get("x") for stop in group.findall("svg:stop", {"svg": SVG})])
    results.append([stop.get("x", "none") for stop in group.findall("svg:stop", {"svg": "urn:x"})])
    results.extend([len(list(source.iter(f"{{{SVG}}}stop"))), len(list(source.iter("*"))), len(list(source.iter("stop")))])
    results.extend([source.get("id"), group.get("id"), group.get("missing", "default"), len(source)])

    root = ET.Element(f"{{{SVG}}}svg", {"width": "1&<>\"'\r\n\t é\U0001f600"})
    root.set("height", "2")
    root.set("width", "3\0\ud800")
    child = ET.SubElement(root, "{urn:new}child", {"{urn:x}a": "1", "{urn:y}b": "2", "c": "3"})
    child.text = "&<>\"'\r\n\t é\U0001f600\udfff"
    child.tail = "]]>"
    ET.SubElement(root, "empty").text = ""
    ET.SubElement(root, "{http://www.w3.org/XML/1998/namespace}x").set("{http://www.w3.org/1999/xhtml}y", "")
    for i in range(12):
        ET.SubElement(child, f"{{urn:{i}}}n").set(f"{{urn:a{i}}}m", str(i))
    save(root)
    root.append(copy.deepcopy(group))
    root.append(child)
    duplicate = copy.deepcopy(root)
    results.extend([duplicate[0] is duplicate[-1], duplicate[0] is child])
    duplicate[0].set("changed", "yes")
    save(duplicate)
    root.remove(child)
    results.extend([len(root), root[-1] is child])
    save(root)
    root.remove(child)
    for action in (
        lambda: root.remove(child),
        lambda: tostring(ET.Element("{broken")),
        lambda: group.findall("bad:stop", {"svg": SVG}),
        lambda: ET.register_namespace("ns1", "urn:x"),
        lambda: ET.register_namespace("ns1\n", "urn:x"),
        lambda: len(tostring(ET.Element("ok"))),
    ):
        results.append(attempt(action))
    growing = ET.fromstring("<a><b/><c/></a>")
    seen = []
    for item in growing:
        seen.append(item.tag)
        if len(seen) == 1:
            growing.remove(item)
        if len(seen) == 2:
            ET.SubElement(growing, "d")
    results.append(seen)

    saved = dict(ET._namespace_map)
    try:
        ET.register_namespace("p", "urn:x")
        save(source)
        ET.register_namespace("q", "urn:x")
        ET.register_namespace("q", "urn:y")
        save(source)
        ET.register_namespace("", SVG)
        save(source)
        save(root)
    finally:
        ET._namespace_map.clear()
        ET._namespace_map.update(saved)
    return results


# --------------------------------------------------------------------------------------

def bench():
    for megabytes in (1, 10, 50):
        unit = b'<path id="p1" d="M 10.5 20.25 L 30 40 C 1 2 3 4 5 6 Z" fill="#ff8800" transform="translate(1,2)"/>\n  '
        data = (b'<svg xmlns="' + SVG.encode() + b'" viewBox="0 0 100 100">\n  <g>'
                + unit * (megabytes * 1_000_000 // len(unit)) + b"</g></svg>")
        path = DATA / "bench.svg"
        path.write_bytes(data)
        for name, action in (
            ("parse", lambda: ET.parse(path)),
            ("fromstring", lambda: ET.fromstring(data)),
            ("iterparse", lambda: sum(1 for _ in ET.iterparse(path, events=EVENTS))),
        ):
            best = float("inf")
            for _ in range(3):
                start = time.perf_counter()
                action()
                best = min(best, time.perf_counter() - start)
            print(f"{megabytes} MB {name}: {best * 1000:.0f} ms")


def main() -> None:
    if "--probe" in sys.argv:
        with open(sys.argv[-1]) as file:
            print(json.dumps(recursion_probe(json.load(file))))
        return
    if "--codecs" in sys.argv:
        write_codecs()
        return
    if "--bench" in sys.argv:
        bench()
        return
    assert pyexpat.EXPAT_VERSION == "expat_2.9.0" and sys.getrecursionlimit() == 1000
    documents = [case_json(name, parts) for name, parts in document_cases()]
    files = {
        "documents.json.gz": {"cases": documents},
        "encodings.json.gz": encoding_data(),
        "recursion.json.gz": {"shapes": SHAPES, "rows": recursion_data(), "any_depth": any_depth_data(),
                              "script": script_data()},
    }
    different = []
    for name, value in files.items():
        data = json.dumps(value, ensure_ascii=True, separators=(",", ":")).encode("ascii")
        path = OUT / name
        if "--check" in sys.argv:
            if gzip.decompress(path.read_bytes()) != data:
                different.append(name)
        else:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(gzip.compress(data, 9, mtime=0))
        print(f"{name}: {len(data)} bytes, {path.stat().st_size} compressed")
    print(f"{len(documents)} documents")
    if "--check" in sys.argv:
        print("different: " + ", ".join(different) if different else "all files are the same")
        sys.exit(1 if different else 0)
    write_manifest(OUT, source="tools/oracle/gen_element_tree.py", license="AGPL-3.0-only",
                   extra={"python": sys.version.split()[0], "expat": pyexpat.EXPAT_VERSION})


if __name__ == "__main__":
    main()
