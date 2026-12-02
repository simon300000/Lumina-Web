# SPDX-License-Identifier: AGPL-3.0-only
"""Reference results of ElementTree (expat) for the streaming XML parser.

Writes tests/fixtures/merged_threemf/xml.json.gz: documents with the events of
``ET.iterparse``, the resulting tree and ``ET.tostring``, or the error after those events;
and the results of ``float()``, ``int()`` and the uint32 conversion for attribute texts.

Run: tools/oracle/run.sh python tools/oracle/gen_xml_stream.py
"""
from __future__ import annotations

import base64
import gzip
import hashlib
import io
import json
import random
import warnings
import xml.etree.ElementTree as ET
from typing import Any

import numpy as np

from oracle_common import FIXTURES, deterministic

deterministic()
OUT = FIXTURES / "merged_threemf"
OUT.mkdir(parents=True, exist_ok=True)

CORE = "http://schemas.microsoft.com/3dmanufacturing/core/2015/02"
PROD = "http://schemas.microsoft.com/3dmanufacturing/production/2015/06"


def tree(element: ET.Element) -> list[Any]:
    return [element.tag, list(element.attrib.items()), element.text, element.tail, [tree(child) for child in element]]


def parse(data: bytes) -> dict[str, Any]:
    events: list[Any] = []
    result: dict[str, Any] = {}
    try:
        parser = ET.iterparse(io.BytesIO(data), events=("start", "end"))
        for event, element in parser:
            events.append([event, element.tag, list(element.attrib.items())])
        result["tree"] = tree(parser.root)
        result["text"] = ET.tostring(parser.root, encoding="unicode")
    except Exception as error:  # the type and text are part of the reference
        result["error"] = [type(error).__name__, str(error)]
    result["events"] = events
    return result


cases: list[dict[str, Any]] = []
seen: set[bytes] = set()


def add(data: bytes | str, group: str) -> None:
    raw = data.encode() if isinstance(data, str) else data
    if raw in seen:
        return
    seen.add(raw)
    result = parse(raw)
    text = json.dumps(result, ensure_ascii=True)
    case: dict[str, Any] = {"group": group, "data": base64.b64encode(raw).decode()}
    if len(text) > 3000:
        case["sha256"] = hashlib.sha256(text.encode()).hexdigest()
        case["error"] = result.get("error")
    else:
        case["result"] = result
    cases.append(case)


MODEL = f"""<?xml version="1.0" encoding="UTF-8"?>
<model unit="millimeter" xml:lang="en-US" xmlns="{CORE}" xmlns:p="{PROD}" requiredextensions="p">
 <metadata name="Title">中文 &amp; &lt;x&gt; &#x4e2d;&#65;</metadata>
 <resources>
  <basematerials id="1"><base name="a&quot;b" displaycolor="#FFFFFFFF"/></basematerials>
  <object id="2" p:UUID="0" type="model"><mesh><vertices><vertex x="1" y="-2.5e-3" z="0"/>
   <vertex x='1' y="2" z="3" /></vertices><triangles><triangle v1="0" v2="1" v3="2" pid="1" p1="0"/></triangles></mesh></object>
 </resources><!-- note --><?pi data?>
 <build p:UUID="1"><item objectid="2" transform="1 0 0 0 1 0 0 0 1 1 2 3"/></build>
</model>
"""
DTD = """<?xml version='1.0' standalone='no'?>
<!DOCTYPE r [
<!-- c --> <?p i?>
<!ELEMENT r (a | (b, c?)+ | d)*> <!ELEMENT m ( #PCDATA |a | b)*>
<!ELEMENT a EMPTY> <!ELEMENT b ANY>
<!ATTLIST a id ID #IMPLIED t NMTOKENS ' x   y ' u CDATA #FIXED "f  &lt; g" k (one|two) "one" n NOTATION (gif) #REQUIRED>
<!NOTATION gif PUBLIC "-//x" "y"> <!NOTATION png SYSTEM 'z'>
<!ENTITY e "v&#38;amp;w"> <!ENTITY el "<a id='q'>t</a>&e;"> <!ENTITY ext SYSTEM "x.xml"> <!ENTITY un SYSTEM "u" NDATA gif>
<!ENTITY % pe "x"> <!ENTITY % px PUBLIC "a" "b">
]>
<r>&e;<a t=" 1  2 " id="&e;"/>&el;<b/></r>
"""
add(MODEL, "valid")
add(DTD, "valid")

VALID = [
    "<a/>", "<a></a>", "<a />", "<a\n/>", "<a\t></a \r\n>", "<a b=''/>", "<a b = \"1\" c\n=\n'2'/>", "\n<a/>\n", " <a/> ",
    "<a>x</a>", "<a>x<b/>y<b>z</b>w</a>", "<a>\r\n\r\n\rx\r</a>", "<a b='\r\nx\ry\tz\n'/>", "<a b='&#13;&#10;&#9;'/>",
    "<a>&#13;&#10;</a>", "<a>&lt;&gt;&amp;&quot;&apos;</a>", "<a b=\"&lt;&gt;&amp;&quot;&apos;'\"/>", "<a>]] > ]&gt;]]&gt;</a>",
    "<a><![CDATA[]]></a>", "<a><![CDATA[<x>&amp;]] >\r\n\r]]]></a>", "<a>1<![CDATA[2]]>3<!--4-->5<?x 6?>7</a>",
    "<a><!----><!-- - - --><?x?><?x ??></a>", "<!-- a --><?b c?><a/><!-- d --><?e?>", "<a>😀&#x1F600;&#x10FFFF;\x7f\x80\ud7ff</a>".encode(
        "utf-8", "surrogatepass").decode(), "<é·ñ_-.1 à='1'/>", "<a x='1' X='2'/>", "<a> </a> ",
    "<xml:a/>", "<a xml:space='preserve' xml:id=' x '/>", "<a xmlns='u'/>", "<a xmlns=''/>", "<a xmlns='u'><b xmlns=''><c/></b><d/></a>",
    "<p:a xmlns:p='u' p:b='1' b='2'><p:c xmlns:p='v' p:b='3'/><p:d/></p:a>", "<a xmlns:p='u' xmlns:q='v' p:b='1' q:b='2' b='3'/>",
    "<a xmlns='u' b='1' xmlns:q='u' q:b='2'><q:c/><c/></a>", "<a xmlns:xml='http://www.w3.org/XML/1998/namespace'/>",
    "<a xmlns:xsi='http://www.w3.org/2001/XMLSchema-instance' xsi:nil='1' xmlns:h='http://www.w3.org/1999/xhtml'><h:b/></a>",
    "<a xmlns=' u  v&amp;\t&#10;w'/>", "<a b='a}b'>a}b</a>", "<a xmlns:n1='1' xmlns:n2='2' n2:z='' n1:y=''><n1:b/></a>",
    "<a>" + "".join(f"<n:b xmlns:n='u{i}'/>" for i in range(12)) + "</a>",
    "<?xml version='1.0'?><a/>", "<?xml version=\"1.0\" encoding='utf-8' standalone=\"yes\" ?>\n<a/>", "<?xml version='1.1'?><a/>",
    "<?xml version='1.0' encoding='US-ASCII'?><a>x</a>", "<?xml version='x.y-z:_'?><a/>", "<?xmlx?><a/>", "<?xml-stylesheet x?><a/>",
    "<!DOCTYPE a><a/>", "<!DOCTYPE a SYSTEM 'x'><a>1</a>", "<!DOCTYPE a PUBLIC \"-//a b\" 'x' ><a/>", "<!DOCTYPE a []><a/>",
    "<!DOCTYPE a [ ] ><a/>", "<!DOCTYPE p:a [<!ATTLIST p:a xmlns:p CDATA 'u' p:z CDATA 'd'>]><p:a/>",
    "<!DOCTYPE a [<!ENTITY e 'x'><!ENTITY e 'y'>]><a b='&e;'>&e;</a>", "<!DOCTYPE a [<!ENTITY e '&#60;b/>'>]><a>&e;</a>",
    "<!DOCTYPE a [<!ENTITY e '<b c=\"&f;\">1</b>'><!ENTITY f ' q&#10;&#9;\n '>]><a>0&e;2<d z='&f;'/></a>",
    "<!DOCTYPE a [<!ENTITY e '&#38;#60;'>]><a b='&e;'>&e;</a>", "<!DOCTYPE a [<!ATTLIST a b NMTOKEN '  x  ' b CDATA 'y' c CDATA '1\n2'>]><a/>",
    "<!DOCTYPE a [<!ATTLIST a b ID #IMPLIED c IDREFS #IMPLIED d ENTITY #IMPLIED>]><a d=' x ' b=' 1&#32;&#32;2 ' c='\n q \n r '/>",
    "<!DOCTYPE a [<!ENTITY lt '&#38;#60;'><!ENTITY amp '&#38;#38;'>]><a>&lt;&amp;</a>",
    "<!DOCTYPE a [<!ENTITY % p '<!ENTITY e \"x\">'> %p; <!ENTITY f 'y'>]><a/>",
    "<?xml version='1.0' standalone='yes'?><!DOCTYPE a [<!ENTITY % p ''> %p; <!ENTITY f 'y'>]><a>&f;</a>",
    "<!DOCTYPE a [<!ATTLIST b c CDATA 'd'>]><a><b/><b c='e' f='g'/></a>", "<!DOCTYPE a [<!ELEMENT a (#PCDATA)><!ELEMENT b (a,b?,(c|d)*)+>]><a/>",
    "<!DOCTYPE a [<!ENTITY e ''>]><a>&e;x&e;</a>", "<!DOCTYPE a [<!ENTITY e 'x<b>y</b>z'>]><a>0&e;1&e;2</a>",
    "<!DOCTYPE a [<!ATTLIST a x CDATA #IMPLIED x CDATA 'q' y CDATA #REQUIRED>]><a/>", "<!DOCTYPE a [<!ENTITY e 'a\r\nb\rc'>]><a b='&e;'>&e;</a>",
    "<a>" * 200 + "</a>" * 200, "<a b='" + "x" * 5000 + "'>" + "é" * 5000 + "</a>",
]
for item in VALID:
    add(item, "valid")

INVALID = [
    "", " ", "\n\n", "x", "<", "<a", "<a ", "<a b", "<a b=", "<a b='", "<a b='x'", "<a b='x'/", "<a>", "<a><", "<a></", "<a></a", "<a>x", "<a>&", "<a>&a",
    "<a>&#", "<a>&#x", "<a>&#x1", "<a>&lt", "<a><!", "<a><!-", "<a><!--", "<a><!-- -", "<a><!-- --", "<a><![", "<a><![CDATA", "<a><![CDATA[",
    "<a><![CDATA[x", "<a><![CDATA[x]", "<a><![CDATA[x]]", "<a><?", "<a><?x", "<a><?x ", "<a><?x ?", "<a>]", "<a>]]", "<a>\r", "<?xml", "<?xml ", "<?",
    "<!", "<!-", "<!--", "<!-- x", "<!D", "<!DOCTYPE", "<!DOCTYPE ", "<!DOCTYPE a", "<!DOCTYPE a [", "<!DOCTYPE a [ <!ENTITY", "<!DOCTYPE a [ <!ENTITY e 'x'",
    "<!DOCTYPE a []", "<!DOCTYPE a>", "<!DOCTYPE a> ", "<!-- x -->", "<?x?>",
    "<a></b>", "<a><b></a>", "<a><b></a></b>", "</a>", "<a/><b/>", "<a/>x", "<a/> &amp;", "<a/></a>", "<a/><![CDATA[x]]>", "<a/><!DOCTYPE a>",
    "<a/>\n \nx", "<a/><?xml version='1.0'?>", " <?xml version='1.0'?><a/>", "<a><?xml version='1.0'?></a>", "<a><?XML x?></a>", "<?xMl?><a/>",
    "<a><!-- -- --></a>", "<a><!-- --->--></a>", "<a>]]></a>", "<a>x]]>y</a>", "<a>]]]></a>", "<a>& </a>", "<a>&;</a>", "<a>&1;</a>", "<a>&a b;</a>", "<a>&a:b;</a>",
    "<a>&undefined;</a>", "<a b='&undefined;'/>", "<a>\n  &nbsp;</a>", "<a>&LT;</a>",
    "<a>&#0;</a>", "<a>&#1;</a>", "<a>&#x1F;</a>", "<a>&#xFFFE;</a>", "<a>&#xFFFF;</a>", "<a>&#xD800;</a>", "<a>&#xDFFF;</a>", "<a>&#x110000;</a>",
    "<a>&#99999999999999999999;</a>", "<a>&#;</a>", "<a>&#x;</a>", "<a>&#xg;</a>", "<a>&#1a;</a>", "<a>&#X41;</a>", "<a>&# 65;</a>", "<a b='&#0;'/>", "<a b='&#x;'/>",
    "<a b='&#xD800;'/>", "<a b='&'/>", "<a b='&x'/>", "<a b='<'/>", "<a b='\x01'/>", "<a>\x00</a>", "<a>\x01</a>", "<a>\x1f\x0b</a>", "<a\x0c/>",
    "<a b/>", "<a b=/>", "<a b=1/>", "<a 'x'/>", "<a b='1'c='2'/>", "<a b='1' b='2'/>", "<a  x='1'\n  b='1'  b = '2'/>", "<a b=\"1'/>", "<a =''/>", "<a/ >", "<a / >", "<a//>",
    "< a/>", "<1/>", "<-a/>", "<.a/>", "<a!/>", "<a><1/></a>", "<a></ a></a>", "<a></a b></a>", "<a></a/>", "<a></1>", "<a></></a>", "<a><></a>", "<a><!x></a>", "<a><!DOCTYPE a></a>",
    "<a><![cdata[x]]></a>", "<a><![CDATA [x]]></a>", "<a><? x?></a>", "<a><?x:y z?></a>", "<a><?x!?></a>", "<a><?1?></a>", "<a><?x\x01?></a>", "<a><!--\x01--></a>", "<a><![CDATA[\x01]]></a>",
    "<p:a/>", "<a p:b='1'/>", "<p:a xmlns:p=''/>", "<a xmlns:p=''/>", "<a xmlns:xmlns='u'/>", "<a xmlns:xml='u'/>", "<a xmlns:p='http://www.w3.org/XML/1998/namespace'/>",
    "<a xmlns='http://www.w3.org/XML/1998/namespace'/>", "<a xmlns='http://www.w3.org/2000/xmlns/'/>", "<a xmlns:p='http://www.w3.org/2000/xmlns/'/>",
    "<a xmlns:p='u' xmlns:q='u' p:b='1' q:b='2'/>", "<a xmlns:p='u' xmlns:p='v'/>", "<a xmlns='u' xmlns='v'/>", "<:a/>", "<a:/>", "<a:b:c/>", "<a :b='1'/>", "<a b:='1'/>", "<a b:c:d='1'/>",
    "<a xmlns:='u'/>", "<a xmlns:p='a}b'/>", "<a xmlns='a}b'/>", "<a xmlns:1='u'/>", "<xmlns:a/>", "<a xmlns:p='u'><b/></a><p:c/>", "<a><b xmlns:p='u'/><p:c/></a>",
    "<a xmlns:p='u'><p:b></q:b></a>", "<a xmlns:p='u' xmlns:q='u'><p:b></q:b></a>", "<a></a:b></a>",
    "<?xml?><a/>", "<?xml ?><a/>", "<?xml version?><a/>", "<?xml version=1.0?><a/>", "<?xml version='1.0?><a/>", "<?xml version=''?><a/>", "<?xml version='1 0'?><a/>",
    "<?xml encoding='utf-8'?><a/>", "<?xml encoding='utf-8' version='1.0'?><a/>", "<?xml version='1.0' standalone='maybe'?><a/>", "<?xml version='1.0' standalone='yes' encoding='utf-8'?><a/>",
    "<?xml version='1.0'encoding='utf-8'?><a/>", "<?xml version='1.0' encoding=''?><a/>", "<?xml version='1.0' encoding='1x'?><a/>", "<?xml version='1.0' encoding='utf 8'?><a/>",
    "<?xml version='1.0' x='1'?><a/>", "<?xml version='1.0' encoding='utf-8' x='1'?><a/>", "<?xml version='1.0' version='1.0'?><a/>", "<?xml version='1.0' encoding='utf-16'?><a/>",
    "<?xml version='1.0' encoding='utf-16le'?><a/>", "<?xml version='1.0' encoding='nope'?><a/>", "\n<?xml version='1.0' encoding='nope'?><a/>", "<?xml version='1.0' encoding='utf-8' standalone='yes'x?><a/>",
    "<?xml version='1.0' encoding='utf-8' standalone='yes' x?><a/>", "<?XML version='1.0'?><a/>",
    "<!DOCTYPE><a/>", "<!DOCTYPE 1><a/>", "<!DOCTYPE a b><a/>", "<!DOCTYPE a SYSTEM><a/>", "<!DOCTYPE a SYSTEM x><a/>", "<!DOCTYPE a PUBLIC 'x'><a/>", "<!DOCTYPE a PUBLIC '{' 'x'><a/>",
    "<!DOCTYPE a PUBLIC 'x' 'y' 'z'><a/>", "<!DOCTYPE a [x]><a/>", "<!DOCTYPE a [<b/>]><a/>", "<!DOCTYPE a [<!FOO>]><a/>", "<!DOCTYPE a [<!ENTITY>]><a/>", "<!DOCTYPE a [<!ENTITY e>]><a/>",
    "<!DOCTYPE a [<!ENTITY e 'x]><a/>", "<!DOCTYPE a [<!ENTITY e x>]><a/>", "<!DOCTYPE a [<!ENTITY e '&'>]><a/>", "<!DOCTYPE a [<!ENTITY e '%p;'>]><a/>", "<!DOCTYPE a [<!ENTITY e '&#0;'>]><a/>",
    "<!DOCTYPE a [<!ENTITY e 'x' NDATA g>]><a/>", "<!DOCTYPE a [<!ENTITY % e SYSTEM 'x' NDATA g>]><a/>", "<!DOCTYPE a [<!ENTITY e:f 'x'>]><a/>", "<!DOCTYPE a [<!ENTITY %e 'x'>]><a/>",
    "<!DOCTYPE a [<!ENTITY e 'x'>]]><a/>", "<!DOCTYPE a [%x;]><a/>", "<!DOCTYPE a [%x;]><a>&y;</a>", "<!DOCTYPE a [%x;]><a b='&y;'/>", "<!DOCTYPE a SYSTEM 's'><a>&y;</a>", "<!DOCTYPE a SYSTEM 's'><a b='&y;'/>",
    "<?xml version='1.0' standalone='yes'?><!DOCTYPE a SYSTEM 's'><a>&y;</a>", "<?xml version='1.0' standalone='yes'?><!DOCTYPE a SYSTEM 's'><a b='&y;'/>",
    "<!DOCTYPE a []><a>&y;</a>", "<!DOCTYPE a [<!ENTITY e '&e;'>]><a>&e;</a>", "<!DOCTYPE a [<!ENTITY e '&e;'>]><a b='&e;'/>", "<!DOCTYPE a [<!ENTITY e '&f;'><!ENTITY f 'x&e;'>]><a>0\n&e;</a>",
    "<!DOCTYPE a [<!ENTITY e '<b>'>]><a>&e;</b></a>", "<!DOCTYPE a [<!ENTITY e '</a>'>]><a>&e;", "<!DOCTYPE a [<!ENTITY e '</b><b>'>]><a><b>&e;</b></a>", "<!DOCTYPE a [<!ENTITY e '<b'>]><a>&e;></a>",
    "<!DOCTYPE a [<!ENTITY e '<b></c>'>]><a>12\n34&e;</a>", "<!DOCTYPE a [<!ENTITY e '<b/>'>]><a b='&e;'/>", "<!DOCTYPE a [<!ENTITY e '&#38;'>]><a>&e;</a>", "<!DOCTYPE a [<!ENTITY e '&#38;'>]><a b='&e;'/>",
    "<!DOCTYPE a [<!ENTITY e SYSTEM 'file:///etc/hosts'>]><a>x\n&e;</a>", "<!DOCTYPE a [<!ENTITY e SYSTEM 'file:///etc/hosts'>]><a b='&e;'/>", "<!DOCTYPE a [<!ENTITY e PUBLIC 'p' 's'>]><a>&e;</a>",
    "<!DOCTYPE a [<!NOTATION g SYSTEM 'g'><!ENTITY e SYSTEM 's' NDATA g>]><a>&e;</a>", "<!DOCTYPE a [<!NOTATION g SYSTEM 'g'><!ENTITY e SYSTEM 's' NDATA g>]><a b='&e;'/>",
    "<!DOCTYPE a [<!ENTITY % p SYSTEM 'x'>%p;<!ENTITY e 'y'>]><a>&e;</a>", "<!DOCTYPE a [<!ENTITY % p 'x'>%p;<!ENTITY e 'y'>]><a>&e;</a>",
    "<?xml version='1.0' standalone='yes'?><!DOCTYPE a [%p;<!ENTITY e 'y'>]><a>&e;</a>",
    "<!DOCTYPE a [<!ENTITY e 'y'>%p;]><a>&e;&f;</a>",
    "<!DOCTYPE a [<!ATTLIST>]><a/>", "<!DOCTYPE a [<!ATTLIST a b>]><a/>", "<!DOCTYPE a [<!ATTLIST a b CDATA>]><a/>", "<!DOCTYPE a [<!ATTLIST a b FOO 'x'>]><a/>", "<!DOCTYPE a [<!ATTLIST a b CDATA #FOO>]><a/>",
    "<!DOCTYPE a [<!ATTLIST a b () 'x'>]><a/>", "<!DOCTYPE a [<!ATTLIST a b (x|) 'x'>]><a/>", "<!DOCTYPE a [<!ATTLIST a b CDATA '<'>]><a/>", "<!DOCTYPE a [<!ATTLIST a b CDATA '&u;'>]><a/>",
    "<!DOCTYPE a [<!ATTLIST a b CDATA #FIXED>]><a/>", "<!DOCTYPE a [<!ATTLIST a b NOTATION 'x'>]><a/>", "<!DOCTYPE a [<!ATTLIST a>]><a/>", "<!DOCTYPE a [<!ATTLIST a b CDATA 'x' c>]><a/>",
    "<!DOCTYPE a [<!ELEMENT>]><a/>", "<!DOCTYPE a [<!ELEMENT a>]><a/>", "<!DOCTYPE a [<!ELEMENT a FOO>]><a/>", "<!DOCTYPE a [<!ELEMENT a ()>]><a/>", "<!DOCTYPE a [<!ELEMENT a (b,c|d)>]><a/>",
    "<!DOCTYPE a [<!ELEMENT a (#PCDATA|b)>]><a/>", "<!DOCTYPE a [<!ELEMENT a (#FOO)>]><a/>", "<!DOCTYPE a [<!ELEMENT a (b>]><a/>", "<!DOCTYPE a [<!ELEMENT a (b))>]><a/>", "<!DOCTYPE a [<!ELEMENT a (b) x>]><a/>",
    "<!DOCTYPE a [<!ELEMENT a (b ?)>]><a/>", "<!DOCTYPE a [<!ELEMENT a (#PCDATA)?>]><a/>", "<!DOCTYPE a [<!ELEMENT a %x;>]><a/>",
    "<!DOCTYPE a [<!NOTATION>]><a/>", "<!DOCTYPE a [<!NOTATION n>]><a/>", "<!DOCTYPE a [<!NOTATION n PUBLIC>]><a/>", "<!DOCTYPE a [<!NOTATION n PUBLIC 'x'>]><a/>", "<!DOCTYPE a [<!NOTATION n SYSTEM>]><a/>",
    "<!DOCTYPE a [<!NOTATION n PUBLIC '|' 'x'>]><a/>", "<!DOCTYPE a [<![INCLUDE[]]>]><a/>", "<!DOCTYPE a [ ]x><a/>", "<!DOCTYPE a [<?xml version='1.0'?>]><a/>", "<!DOCTYPE a [<!--x-- >]><a/>",
    "<!DOCTYPE a [<!ENTITY e 'x'\n>\n\n&]><a/>", "<!DOCTYPE a><!DOCTYPE a><a/>", "<!doctype a><a/>", "<!DOCTYPE a\n  ]><a/>", "<!DOCTYPE a:b:c><a/>", "<!DOCTYPE a [<!ELEMENT a (b)>\n<!ELEMENT b+>]><a/>",
    "<!DOCTYPE a 'x'><a/>", "<!DOCTYPE a #x><a/>", "<!DOCTYPE a (x)><a/>", "<!DOCTYPE a x*><a/>", "<!DOCTYPE a [<!ENTITY e\"x\">]><a/>", "<!DOCTYPE a [<!ENTITY e SYSTEM\"x\">]><a/>",
    "<!DOCTYPE a [<!ENTITY e \"x\"x>]><a/>", "<!DOCTYPE a [<!ATTLIST a b(x)#IMPLIED>]><a/>", "<!DOCTYPE a [<!ATTLIST a b (x)#IMPLIED>]><a/>", "<!DOCTYPE a [<!ATTLIST a b (1|-2|:x)'1'>]><a/>",
]
for item in INVALID:
    add(item, "invalid")
for tail in (b"\x80", b"\xc3", b"\xc3(", b"\xc0\xaf", b"\xc1\xbf", b"\xe0\x80\x80", b"\xe0\x9f\xbf", b"\xe2\x82", b"\xe2(\xa1", b"\xed\xa0\x80", b"\xed\x9f\xbf", b"\xef\xbf\xbe",
             b"\xef\xbf\xbf", b"\xef\xbb\xbf", b"\xf0\x80\x80\x80", b"\xf0\x8f\xbf\xbf", b"\xf0\x90\x80\x80", b"\xf4\x8f\xbf\xbf", b"\xf4\x90\x80\x80", b"\xf5\x80\x80\x80", b"\xf0\x9f\x98", b"\xff", b"\xfe"):
    for prefix in ("<a>x\n中", "<a>]", "<a b='1' c='", "<a><![CDATA[", "<a><!--", "<a><?x ", "<a", "<", "<a></a", "", "<a/>", "<!DOCTYPE a [<!ENTITY e '", "<a>&", "<a>&x", "<a>&#", "<a><!-", "<a "):
        add(prefix.encode() + tail, "bytes")
        add(prefix.encode() + tail + b"</a>      ", "bytes")

for text in ("<a/>", "<?xml version='1.0' encoding='UTF-16'?>\n<a b='é中😀'>é中😀\r\n&amp;</a>", "<?xml version='1.0' encoding='utf-8'?><a/>",
             "<?xml version='1.0' encoding='utf-16le'?><a/>", "<?xml version='1.0' encoding='utf-16be'?><a/>", "<?xml version='1.0' encoding='iso-8859-1'?><a/>",
             "<a>中文\n中<</a>", "<a", "", "<!DOCTYPE a [<!ENTITY e '中'>]><a>&e;</a>", "<?xml version='1.0' encoding='nope'?><a/>"):
    for codec in ("utf-16-le", "utf-16-be"):
        bom = b"\xff\xfe" if codec == "utf-16-le" else b"\xfe\xff"
        for raw in (bom + text.encode(codec), text.encode(codec), bom + text.encode(codec) + b"\x00", bom + text.encode(codec)[:-1]):
            add(raw, "utf16")
    add(b"\xef\xbb\xbf" + text.encode(), "utf8 bom")
    add(b"\xef\xbb\xbf\xef\xbb\xbf" + text.encode(), "utf8 bom")
for raw in (b"\xff\xfe<\x00a\x00>\x00\x00\xd8x\x00<\x00/\x00a\x00>\x00", b"\xff\xfe<\x00a\x00>\x00\x00\xdc<\x00", b"\xff\xfe", b"\xfe\xff", b"\xff", b"\xfe", b"\xef", b"\xef\xbb", b"\xef\xbb\xbf",
            b"\xff\xfe<\x00a\x00>\x00\xfe\xff<\x00", b"\x00", b"\x00<", b"<\x00", b"<\x00\x00", b"\xff\xfe<", b"a\x00", b"\x00a\x00"):
    add(raw, "utf16")

encodings = [*[f"iso-8859-{i}" for i in range(1, 17)], *[f"windows-125{i}" for i in range(9)], "koi8-r", "koi8-u", "macintosh", "mac-roman", "cp437", "cp866", "cp1252", "latin-1", "latin1",
             "ISO8859-15", "iso_8859-2", "ascii", "us-ascii", "utf8", "UTF8", "utf_8", "gbk", "gb2312", "gb18030", "big5", "shift_jis", "euc-jp", "euc-kr", "utf-7", "utf-32", "ucs-2", "cp037", "tis-620",
             "hz", "iso-10646-ucs-2", "utf-8-sig", "unicode", "x-unknown", "windows-874", "cp932", "iso-2022-jp"]
for label in encodings:
    head = f"<?xml version='1.0' encoding='{label}'?>\n<a>x".encode()
    add(head + b"</a>", "encoding")
    allowed = b""
    for byte in range(0x80, 0x100):
        if "error" not in parse(head + bytes([byte]) + b"</a>"):
            allowed += bytes([byte])
    add(head + allowed + b"</a>", "encoding")
    denied = [byte for byte in range(0x80, 0x100) if byte not in allowed]
    if denied:
        add(head + bytes([denied[0]]) + b"</a>", "encoding")

# Entity expansion limits.
LAUGHS = "<!DOCTYPE a [<!ENTITY x0 'lollollollol'>" + "".join(
    f"<!ENTITY x{i} '{f'&x{i - 1};' * 10}'>" for i in range(1, 9)) + "]>"
add(LAUGHS + "<a>&x8;</a>", "expansion")
add(LAUGHS + "<a b='&x8;'/>", "expansion")
add(LAUGHS + "<a>&x3;</a>", "expansion")

# Mutations of valid documents.
random.seed(20261202)
TOKENS = [b"<", b">", b"&", b"'", b'"', b"/", b"=", b" ", b"\n", b"\r", b"]", b"]]>", b"<!", b"<!--", b"-->", b"--", b"<?", b"?>", b"?", b":", b";", b"#", b"%", b"&#x", b"&amp;", b"<a>", b"</a>",
          b"a", b"1", b"-", b".", b"xmlns", b"xmlns:p='u'", b"p:", b"<![CDATA[", b"\x00", b"\x0b", b"\x80", b"\xe4\xb8\xad", b"\xc3", b"(", b")", b"|", b",", b"*", b"+", b"[", b"CDATA", b"}", b"\t"]
seeds = [item.encode() for item in VALID if len(item) < 400] + [DTD.encode()] * 25 + [MODEL.encode()] * 10
for _ in range(6000):
    data = bytearray(random.choice(seeds))
    for _ in range(random.choice((1, 1, 1, 2, 3))):
        position = random.randrange(len(data) + 1)
        action = random.randrange(5)
        if action == 0:
            data[position:position + random.choice((1, 1, 2, 5))] = b""
        elif action == 1:
            data[position:position] = random.choice(TOKENS)
        elif action == 2:
            data[position:position + 1] = random.choice(TOKENS)
        elif action == 3 and random.random() < 0.3:
            del data[position:]
        else:
            other = random.randrange(len(data) + 1)
            data[position:position] = data[other:other + random.randrange(1, 12)]
    add(bytes(data), "mutation")

# --------------------------------------------------------------------------- numbers
texts = ["", " ", "0", "-0", "+0", "1", "-1", "+1", "01", "1.", ".5", "-.5", "+.5", ".", "-", "+", "e5", "1e5", "1E5", "1e+5", "1e-5", "1e", "1e+", "1.5e", "1_000", "1__0", "_1", "1_", "1_.5", "1._5",
         " 1 ", "\t1.5\n", "\u00a01\u3000", "\u0661\u0662", "\u0661.\u0665", "１２", "1 2", "0x10", "1.0.0", "inf", "-inf", "Infinity", "+iNfInItY", "nan", "-NaN", "nan(1)", "1f", "1d", "1,5", "--1",
         "1e400", "-1e400", "1e-400", "4.9e-324", "2.4703282292062327e-324", "2.4703282292062328e-324", "1.7976931348623157e308", "1.7976931348623159e308", "9007199254740993", "9007199254740992.5",
         "0.1", "0.30000000000000004", "123456789012345678", "0.000001", "1e22", "1e23", "1e-22", "1e-23", "8.5e22", "179769313486231580793728971405301e277", "3.4028235677973366e38", "3.4028235677973365e38",
         "1.0000000596046447753906250", "1.00000005960464477539062501", "16777217", "16777217.0000000001", "7.0064923216240853e-46", "7.006492321624085e-46", "4294967295", "4294967296", "-4294967296",
         "99999999999999999999", "-99999999999999999999", "9223372036854775807", "9223372036854775808", "-9223372036854775808", "00000000000000000000000000000012", "1" * 400, "0." + "0" * 330 + "1",
         "0.1" + "0" * 40 + "1", "1\x00", "1\x1f", "\x1c1", "1\u200b", "१२३", "²", "½", "𝟏𝟐", "+ 1", "0e0", "0e999999999999", "1e-99999999999", "0.0000000000000000000001", "5e-1", "12345678901234567e-5"]
for _ in range(3000):
    digits = "".join(random.choice("0123456789") for _ in range(random.randrange(1, 20)))
    point = random.randrange(len(digits) + 1)
    text = random.choice(["", "", "-"]) + digits[:point] + random.choice([".", ".", ""]) + digits[point:]
    if random.random() < 0.4:
        text += random.choice("eE") + random.choice(["", "-", "+"]) + str(random.randrange(40 if random.random() < 0.9 else 330))
    texts.append(text)


def outcome(call: Any) -> Any:
    try:
        return call()
    except Exception as error:
        return [type(error).__name__, str(error)]


def as_float32(text: str) -> str:
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        return float(np.fromiter((float(value) for value in [text]), dtype=np.float32, count=1)[0]).hex()


numbers = [[text, outcome(lambda: float(text).hex()), outcome(lambda: as_float32(text)),
            outcome(lambda: int(np.fromiter((int(value) for value in [text]), dtype=np.uint32, count=1)[0]))]
           for text in dict.fromkeys(texts)]

payload = json.dumps({"cases": cases, "numbers": numbers}, ensure_ascii=True)
(OUT / "xml.json.gz").write_bytes(gzip.compress(payload.encode(), 9, mtime=0))
errors: dict[str, int] = {}
for case in cases:
    error = case["result"].get("error") if "result" in case else case["error"]
    key = "ok" if error is None else f"{error[0]}: {error[1].split(': line')[0][:60]}"
    errors[key] = errors.get(key, 0) + 1
print(len(cases), "documents,", len(numbers), "numbers,", (OUT / "xml.json.gz").stat().st_size, "bytes")
for key, count in sorted(errors.items(), key=lambda item: -item[1]):
    print(count, key)
