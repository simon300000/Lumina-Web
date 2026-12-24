# SPDX-License-Identifier: AGPL-3.0-only
"""References for embedding a project in a 3MF (core/projects/export.py).

Writes tests/fixtures/project_embed/cases.json.gz. All inputs are made here, except the small
3MF files in tests/fixtures/threemf/templates (from gen_threemf.py). ZIP results are described
field by field, with everything except the bytes that deflate produces. The clock is fixed.

Run: ORACLE_DATA=project-embed tools/oracle/run.sh python tools/oracle/gen_project_embed.py
"""
from __future__ import annotations

import base64
import gzip
import hashlib
import io
import json
import struct
import time
import warnings
import zipfile
import zlib
from types import SimpleNamespace
from typing import Any, Callable

from oracle_common import DATA, FIXTURES, deterministic

deterministic()

import neroued_3mf as n3mf  # noqa: E402

from core.projects import export  # noqa: E402

OUT = FIXTURES / "project_embed"
OUT.mkdir(parents=True, exist_ok=True)
WORK = DATA / "project_embed"
WORK.mkdir(parents=True, exist_ok=True)
warnings.simplefilter("ignore")
NOW = (2031, 5, 17, 14, 33, 21, 5, 137, 0)
zipfile.time = SimpleNamespace(time=time.time, localtime=lambda _=None: time.struct_time(NOW))

CT, RELS, PROJECT = "[Content_Types].xml", "_rels/.rels", export.EMBEDDED_PROJECT_PATH
CT_NS, RELS_NS = export._CONTENT_TYPES_NS, export._RELATIONSHIPS_NS
TARGET = "/" + PROJECT
CT_XML = f'<?xml version="1.0" encoding="UTF-8"?>\n<Types xmlns="{CT_NS}">\n <Default Extension="rels" ContentType="a/b"/></Types>'.encode()
RELS_XML = f'<?xml version="1.0"?><Relationships xmlns="{RELS_NS}"><Relationship Id="rel0" Type="t" Target="/3D/3dmodel.model"/></Relationships>'.encode()


def b64(data: bytes) -> str:
    return base64.b64encode(data).decode()


def describe(payload: bytes) -> dict[str, Any]:
    """Every header field. Deflated bytes may differ, so only their decompressed content counts."""
    eocd = payload.rfind(b"PK\x05\x06")
    count, _, size, offset, comment_size = struct.unpack("<HHLLH", payload[eocd + 8:eocd + 22])
    zip64 = payload[eocd - 20:eocd - 16] == b"PK\x06\x07"
    result: dict[str, Any] = {
        "count": count, "comment": b64(payload[eocd + 22:]), "zip64": zip64, "entries": [],
    }
    assert comment_size == len(payload) - eocd - 22
    end = eocd
    if zip64:
        end = eocd - 76
        record = struct.unpack("<4sQ2H2L4Q", payload[end:end + 56])
        result["zip64_record"] = list(record[1:8])
        size, offset = record[8:]
    assert offset + size == end
    position, expected_offset = offset, 0
    while position < end:
        central = struct.unpack("<4s4B4HL2L5H2L", payload[position:position + 46])
        name_size, extra_size, entry_comment_size = central[12:15]
        rest = payload[position + 46:position + 46 + name_size + extra_size + entry_comment_size]
        local_at = central[18]
        assert local_at == expected_offset
        local = struct.unpack("<4s2B4HL2L2H", payload[local_at:local_at + 30])
        local_rest = payload[local_at + 30:local_at + 30 + local[10] + local[11]]
        start = local_at + 30 + len(local_rest)
        raw = payload[start:start + central[10]]
        expected_offset = start + len(raw)
        method = central[6]
        data = raw if method == 0 else zlib.decompress(raw, -15)
        assert len(data) == central[11] and zlib.crc32(data) == central[9]
        local_extra = local_rest[local[10]:]
        local_fields = list(local[1:8]) + list(local[8:])
        if local_fields[7] == 0xFFFFFFFF:  # a ZIP64 field follows the other extra fields
            original, compressed = struct.unpack("<QQ", local_extra[-16:])
            assert [original, compressed] == [len(data), len(raw)]
            local_extra = local_extra[:-16] + b"sizes"
        else:
            assert local_fields[7:9] == [len(raw), len(data)]
            local_fields[7:9] = []
        result["entries"].append({
            "name": b64(rest[:name_size]), "local_name": b64(local_rest[:local[10]]),
            "extra": b64(rest[name_size:name_size + extra_size]), "local_extra": b64(local_extra),
            "comment": b64(rest[name_size + extra_size:]),
            # versions, systems, flags, method, time, date, CRC, lengths, disk, attributes
            "central": list(central[1:10]) + list(central[11:18]), "local": local_fields,
            "sha256": hashlib.sha256(data).hexdigest(),
            **({"package": describe(data)} if rest[:name_size].lower().endswith(b".3mf") and data[:2] == b"PK" else {}),
        })
        # The content of a nested package contains deflated bytes: see "package".
        if "package" in result["entries"][-1]:
            entry = result["entries"][-1]
            del entry["sha256"]
            entry["central"][8:10] = []
            entry["local"][6:7] = []
        position += 46 + len(rest)
    return result


def outcome(call: Callable[[], Any]) -> dict[str, Any]:
    try:
        return {"output": call()}
    except Exception as error:  # the type and text are part of the reference
        return {"error": {"type": type(error).__name__, "message": str(error)}}


cases: dict[str, list[dict[str, Any]]] = {
    "content_types": [], "relationships": [], "embed": [], "generated": [], "extract": [], "files": [],
}


# ------------------------------------------------------------------------------- XML
def xml_case(kind: str, data: bytes) -> None:
    call = export._ensure_content_type if kind == "content_types" else export._ensure_relationships
    cases[kind].append({"input": b64(data), **outcome(lambda: b64(call(data)))})


def types(body: str = "", root: str = "", prefix: str = "", tail: str = "", head: str = "") -> bytes:
    name = f"{prefix}Types"
    declared = f'xmlns:{prefix[:-1]}="{CT_NS}"' if prefix else f'xmlns="{CT_NS}"'
    return f"{head}<{name} {declared}{root}>{body}</{name}>{tail}".encode()


OVERRIDE = f'<Override PartName="{TARGET}" ContentType="{export.PROJECT_CONTENT_TYPE}"/>'
BODIES = [
    "", " ", "\r\n\t<Default Extension='png' ContentType='image/png' />\r<x/>\n", OVERRIDE, OVERRIDE * 2,
    f'<Override ContentType="other" PartName="{TARGET}"/>', f'<Override PartName="{TARGET}"/>',
    f'<a:Override xmlns:a="urn:x" PartName="{TARGET}" ContentType="{export.PROJECT_CONTENT_TYPE}"/>',
    f'<x>{OVERRIDE}</x>', f'<Override xmlns:p="urn:p" p:PartName="{TARGET}"/>',
    f'<Override PartName="/Metadata&#47;Lumina/project.lum" ContentType="{export.PROJECT_CONTENT_TYPE}"></Override>',
    "<!-- comment \r\n & < > --><!---->text &amp; &lt;&gt;&quot;&apos; \"'&#13;&#10;&#9;&#x1F600;é😀",
    "<![CDATA[]]><![CDATA[a<b>&\"\r\n]]><![CDATA[c]]>]]&gt;<b><![CDATA[only]]></b>x<![CDATA[]]>y",
    "a<![CDATA[b]]>c<![CDATA[]]>d<![CDATA[]]>", "a<!--1-->b<?pi?>c<?pi   data  \r\n x ?><?p-i.2 a=\"&lt;\"?>",
    "<a z='1' a=\"2\" m='&lt;&amp;&gt;&quot;&apos;\"'/><a b='x\r\ny\tz\r&#13;&#10;&#9; '></a><a\n b = 'c'\t/>",
    "<a xmlns:z='urn:z' q='1' xmlns:a='urn:a' z:b='2' xmlns='urn:d' a:b='3' b='4'><z:c/><d><a:e xmlns:a='urn:a2'/></d></a>",
    "<a xml:lang='en' xml:space='preserve' xmlns:xml='http://www.w3.org/XML/1998/namespace'> <b/> </a>",
    "<a xmlns=''/>", "<a xmlns=''><b xmlns='urn:b'/></a>", "<a xmlns:x=''/>", "<a xmlns:x='urn:a b'/>",
    "<a xmlns='&#32;'/>", "<a xmlns:x='urn:}b' x:y='1'/>", "<a xmlns:x='urn:|b'/>", "<a xmlns:xmlns='urn:x'/>",
    "<a xmlns:x='http://www.w3.org/2000/xmlns/'/>", "<x:a/>", "<a x:b='1'/>", "<a b='1' b='2'/>",
    "<a xmlns:x='urn:q' xmlns:y='urn:q' x:b='1' y:b='2'/>", "<a xmlns:x='urn:q' xmlns:y='urn:r' x:b='1' y:b='2'/>",
    "<a:b:c xmlns:a='urn:a'/>", "<a", "<a>", "</a>", "<a/><", "&undefined;", "&#0;", "&#xD800;", "&#x10FFFF;", "]]>", "\x01",
    "<a b=c/>", "<a b='<'/>", "<!-- -- -->", "<?xml version='1.0'?>", "<é ß='1'/>", "<a>" * 40 + "</a>" * 40, "￾",
]
for text in BODIES:
    xml_case("content_types", types(text))
for head in (
    '<?xml version="1.0"?>', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n',
    "<?xml version='1.1' encoding='utf-8' standalone='no' ?>\n<!-- head --> <?style a?>\n\n", "\n", " <?xml version='1.0'?>",
    "﻿", "﻿<?xml version='1.0' encoding='utf-8'?>", '<?xml version="1.0" encoding="latin-1"?>',
    '<?xml encoding="utf-8"?>', '<?xml version="1.0" encoding="nope-1"?>', '<?xml version="1.0" encoding="shift_jis"?>',
    '<?xml version="1.0" encoding="us-ascii"?>', "<!DOCTYPE Types>", "<!docType Types>", "x", "<!-- <!ENTITY -->",
):
    xml_case("content_types", types("<a>é</a>", head=head))
    xml_case("content_types", types("<a>e</a>", head=head))
for tail in ("\n<!-- end -->\r\n<?end now?> \n", "x", "<a/>", "&amp;", "<![CDATA[]]>"):
    xml_case("content_types", types(tail=tail))
for encoding in ("iso-8859-1", "windows-1252", "cp1251", "koi8-r", "cp437", "iso8859-15", "ISO-8859-1", "US-ASCII"):
    body = {"cp1251": "Привет", "koi8-r": "Привет"}.get(encoding, "" if "ASCII" in encoding else "é")
    text = f'<?xml version="1.0" encoding="{encoding}"?><Types xmlns="{CT_NS}"><a b="{body}">{body}</a><!--{body}--></Types>'
    xml_case("content_types", text.encode(encoding))
xml_case("content_types", types("<a/>", head='<?xml version="1.0" encoding="windows-1252"?>').replace(b"<a/>", b"\x81"))
for encoding in ("utf-16", "utf-16-le", "utf-16-be"):
    text = f'<?xml version="1.0" encoding="utf-16"?><Types xmlns="{CT_NS}"><a b="é😀">紽}}é\r\n</a></Types>'
    xml_case("content_types", text.encode(encoding))
    xml_case("content_types", text.replace("utf-16", "utf-8").encode(encoding))
for data in (
    b"", b" ", b"<", b"<a/>", b"\xff", types(prefix="ct:"), types(prefix="ct:", body=f"<ct:{OVERRIDE[1:]}"),
    types(prefix="ct:", root=' xmlns="urn:other" z="1" a="2"'), types(root=' xmlns:p="urn:p" z="1" a="2" p:q="3"'),
    f'<Types xmlns="{CT_NS}"/>'.encode(), f"<Types xmlns='{CT_NS}' />".encode(), f'<types xmlns="{CT_NS}"/>'.encode(),
    f'<Types xmlns="{CT_NS}/"/>'.encode(), b"<Types/>", f'<a:Types xmlns="{CT_NS}" xmlns:a="urn:a"/>'.encode(),
    f'<Types a="{CT_NS}"/>'.encode(), f'<Types xmlns=" {CT_NS}"/>'.encode(), f'<Types xmlns="&#{ord(CT_NS[0])};{CT_NS[1:]}"/>'.encode(),
    b"<xml:Types/>", b"<Types xmlns=''/>", types("\xe9")[:-9] + b"\xc3</Types>", types("<a>\xe9</a>").decode().encode("latin-1"),
    types("<a>").replace(b"Types>", b"Types >"), types() + b"\x00",
):
    xml_case("content_types", data)


def rels(body: str = "", prefix: str = "") -> bytes:
    declared = f'xmlns:{prefix[:-1]}="{RELS_NS}"' if prefix else f'xmlns="{RELS_NS}"'
    return f'<?xml version="1.0" encoding="UTF-8"?>\n<{prefix}Relationships {declared}>{body}</{prefix}Relationships>'.encode()


def rel(identifier: str, target: str = "/a", kind: str = "t") -> str:
    return f'<Relationship Id="{identifier}" Type="{kind}" Target="{target}"/>'


KIND = export.PROJECT_RELATIONSHIP_TYPE
for body in (
    "", "\n" + rel("rel0") + "\n", rel("rLuminaProject"), rel("rLuminaProject") + rel("rLuminaProject2"),
    rel("rLuminaProject2"), rel("rLuminaProject3") + rel("rLuminaProject2") + rel("rLuminaProject"),
    rel("x", TARGET, KIND), rel("x", TARGET, KIND) + rel("y", TARGET, "other"), rel("x", TARGET, "other"),
    rel("y", TARGET, "other") + rel("x", TARGET, KIND), rel("x", TARGET[1:], KIND), rel("x", "/other", KIND),
    f"<a>{rel('rLuminaProject')}</a>", '<Relationship/><Relationship Id=""/>',
    f'<p:Relationship xmlns:p="urn:p" Id="rLuminaProject"/><Other Id="rLuminaProject2"/>',
    rel("x", TARGET, KIND) + "<a xmlns=''/>", "<a xmlns=''/>" + rel("x", TARGET, "other"),
):
    xml_case("relationships", rels(body))
xml_case("relationships", rels(prefix="r:"))
xml_case("relationships", rels(prefix="r:", body="<r:Relationship Id='rLuminaProject'/>"))
xml_case("relationships", types())
xml_case("relationships", rels() + b"<!DOCTYPE a>")
xml_case("relationships", f'<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="{RELS_NS}" />'.encode())


# ------------------------------------------------------------------------------- ZIPs
class Unseekable(io.RawIOBase):
    def __init__(self) -> None:
        self.data = bytearray()

    def writable(self) -> bool:
        return True

    def write(self, data: Any) -> int:
        self.data += data
        return len(data)


def info(name: str, **fields: Any) -> zipfile.ZipInfo:
    result = zipfile.ZipInfo(name, fields.pop("date_time", (2020, 2, 29, 23, 58, 58)))
    result.compress_type = fields.pop("method", zipfile.ZIP_DEFLATED)
    for key, value in fields.items():
        setattr(result, key, value)
    return result


Member = tuple[zipfile.ZipInfo, bytes]
MODEL = b"<model>" + b"<vertex x='1.5' y='-2'/>" * 3000 + b"</model>"


def base() -> list[Member]:
    return [(info(CT), CT_XML), (info("3D/3dmodel.model"), MODEL), (info(RELS, method=0), RELS_XML)]


def build(members: list[Member], comment: bytes = b"", unseekable: bool = False) -> bytes:
    target: Any = Unseekable() if unseekable else io.BytesIO()
    with zipfile.ZipFile(target, "w") as archive:
        archive.comment = comment
        for member, data in members:
            archive.writestr(member, data)
    return bytes(target.data) if unseekable else target.getvalue()


def central_at(data: bytes, index: int) -> int:
    """The position of the central directory record with this index."""
    eocd = data.rfind(b"PK\x05\x06")
    position = struct.unpack("<L", data[eocd + 16:eocd + 20])[0]
    for _ in range(index):
        position += 46 + sum(struct.unpack("<3H", data[position + 28:position + 34]))
    return position


def patch(data: bytes, offset: int, fmt: str, *values: int) -> bytes:
    new = struct.pack("<" + fmt, *values)
    return data[:offset] + new + data[offset + len(new):]


def patch_central(data: bytes, index: int, field: int, fmt: str, *values: int) -> bytes:
    return patch(data, central_at(data, index) + field, fmt, *values)


def patch_local(data: bytes, index: int, field: int, fmt: str, *values: int) -> bytes:
    position = central_at(data, index)
    return patch(data, struct.unpack("<L", data[position + 42:position + 46])[0] + field, fmt, *values)


def embed_case(name: str, source: bytes, project: bytes = b"project \x00\xff", compare: bool = True) -> None:
    case = {"name": name, "input": b64(source), "project": b64(project)}
    result = outcome(lambda: export.embed_project_bytes_in_3mf(source, project))
    if "output" in result:
        output = result["output"]
        result["output"] = describe(output)
        result["l2"] = [bool(n3mf.has_l2_signature(source)), bool(n3mf.has_l2_signature(output))]
        assert export.extract_embedded_project_from_3mf(output) == project
    cases["embed"].append({**case, **result})


FIELDS = [
    (info(CT, comment=b"dropped", extra=b"\x99\x99\x01\x00z"), CT_XML),
    (info("3D/", method=0, external_attr=0o40775 << 16 | 0x10), b""),
    (info("3D/3dmodel.model", comment="模型".encode(), extra=b"\x55\x54\x05\x00\x01abcd\x99\x99\x00\x00", internal_attr=1,
          external_attr=0x81A40000, create_system=0, create_version=63, extract_version=46, reserved=7), MODEL),
    (info("3D/Objects/模型 é.model", date_time=(1980, 1, 1, 0, 0, 0), external_attr=0x20), b"x"),
    (info("Metadata/plate.png", method=0, date_time=(2107, 12, 31, 23, 59, 58), volume=3), b"\x89PNG" + bytes(range(256))),
    (info("empty", extract_version=10, create_version=10), b""), (info("empty stored", method=0), b""),
    (info(RELS), RELS_XML), (info("zip64.bin", file_size=1), b"z" * 100),
]
embed_case("fields", build(FIELDS, comment=b"archive \xff comment"))
RULES = [
    *((info(name), b"abc" * 9) for name in ("a.png", "b.JPG", "c.jpeg", "d.webp", "e.gif", "f.zip", "g.LUM", "dir.png/h",
                                           ".png", "a/.png", "..png", "i.png.", "i.png ", "j.png.bin")),
    (info("small stored", method=0), b"a" * (16 * 1024 - 1)), (info("large stored", method=0), b"a" * 16 * 1024),
    (info("small deflated"), b"a"), (info("large.png", method=0), b"a" * 20_000), (info("large deflated.png"), b"a" * 20_000),
    (info("deflated directory/"), b""),
]
embed_case("compression rules", build(RULES))
embed_case("data descriptors", build(FIELDS, unseekable=True))
embed_case("empty archive", build([]))
embed_case("no XML parts", build([(info("a"), b"a")]), b"")
embed_case("only content types", build([(info(CT), CT_XML)]))
embed_case("only relationships", build([(info(RELS), RELS_XML)]))
embed_case("old project part", build([(info(PROJECT, method=0, comment=b"old"), b"old"), *base()]), bytes(range(256)) * 300)
embed_case("project twice", build([*base(), (info(PROJECT), b"1"), (info(PROJECT), b"2")]))
embed_case("project twice and bad XML", build([(info(CT), b"<"), (info(PROJECT), b"1"), (info(PROJECT), b"2")]))
embed_case("duplicate names", build([
    (info("a"), b"1"), (info(CT), b"broken"), (info("a", comment=b"second"), b"2"), (info(CT), CT_XML), (info(RELS), b"<"),
    (info(RELS), RELS_XML)]))
embed_case("conflicting type", build([(info(CT), types(BODIES[5])), (info(RELS), b"<")]))
embed_case("conflicting relationship", build([(info(RELS), rels(rel("x", TARGET, "other")))]))
embed_case("bad content types", build([(info(CT), b"<a/>")]))
embed_case("document type", build([(info(CT), b"<!DOCTYPE a>" + CT_XML)]))
embed_case("bytes before the ZIP", b"prefix " * 9 + build(base()))
embed_case("case of names", build([(info("[content_types].xml"), b"a"), (info("_RELS/.rels"), b"b"), (info("metadata/lumina/project.lum"), b"c")]))

# Names
def unicode_path(name: bytes, replacement: bytes, version: int = 1, crc: int | None = None) -> bytes:
    field = struct.pack("<BL", version, zlib.crc32(name) if crc is None else crc) + replacement
    return struct.pack("<HH", 0x7075, len(field)) + field


for label, extra in (
    ("rename", unicode_path(b"name", "模型.model".encode())), ("content types", unicode_path(b"name", CT.encode())),
    ("project", unicode_path(b"name", PROJECT.encode())), ("other CRC", unicode_path(b"name", b"new", crc=1)),
    ("version 2", unicode_path(b"name", b"new", version=2)), ("empty", unicode_path(b"name", b"")),
    ("NUL", unicode_path(b"name", b"new\x00name")), ("short", b"\x75\x70\x04\x00abcd"),
    ("bad UTF-8", unicode_path(b"name", b"\xff")), ("after another field", b"\x01\x99\x02\x00ab" + unicode_path(b"name", b"new")),
    ("incomplete field", b"\x01\x99\x05\x00ab"), ("three bytes", b"abc"), ("three bytes after a field", b"\x01\x99\x00\x00abc"),
):
    data = build([(info("name", extra=extra), CT_XML), (info("b"), b"b")])
    embed_case(f"unicode path: {label}", data)
raw_name = build([(info("a~~.model"), b"a"), (info("b"), b"b")])
embed_case("cp437 name", raw_name.replace(b"a~~", b"a\x82\xff"))
embed_case("cp437 control characters", raw_name.replace(b"a~~", b"a\x01\x7f"))
embed_case("NUL in a name", raw_name.replace(b"a~~", b"a\x00~"))
utf8 = build([(info("é.model"), b"a"), (info("b"), b"b")])
embed_case("bad UTF-8 name", utf8.replace("é".encode(), b"\xc3("))
embed_case("bad UTF-8 local name", utf8.replace("é".encode(), b"\xc3(", 1))
embed_case("UTF-8 flag on an ASCII name", patch_local(patch_central(build(base()), 1, 8, "H", 0x800), 1, 6, "H", 0x800))
embed_case("other flags", patch_central(build(base()), 1, 8, "H", 0x0006 | 0x1000))

# ZIP64
zip64 = io.BytesIO()
with zipfile.ZipFile(zip64, "w") as archive:
    for member, content in base():
        with archive.open(member, "w", force_zip64=True) as handle:
            handle.write(content)
zip64_source = zip64.getvalue()
embed_case("local ZIP64 sizes", zip64_source)
small = build([(info("a", extra=b"\x01\x00\x18\x00" + struct.pack("<QQQ", 5000, 11, 0)), b"a" * 5000), (info("b"), b"b")])
compressed = struct.unpack("<L", small[central_at(small, 0) + 20:central_at(small, 0) + 24])[0]
small = small.replace(struct.pack("<QQQ", 5000, 11, 0), struct.pack("<QQQ", 5000, compressed, 0))
embed_case("central ZIP64 sizes", patch_central(patch_central(small, 0, 20, "LL", 0xFFFFFFFF, 0xFFFFFFFF), 0, 42, "L", 0xFFFFFFFF))
embed_case("central ZIP64 size", patch_central(small, 0, 24, "L", 0xFFFFFFFF))
for label, fields, size in (("File size", ("LL", 0xFFFFFFFF, 0xFFFFFFFF), 0), ("Compress size", ("LL", 0xFFFFFFFF, 0xFFFFFFFF), 8)):
    data = build([(info("a", extra=struct.pack("<HH", 1, size) + b"\x01" * size), b"a")])
    embed_case(f"missing ZIP64 field: {label}", patch_central(data, 0, 20, *fields))
data = build([(info("a", extra=struct.pack("<HH", 1, 0)), b"a")])
embed_case("missing ZIP64 field: Header offset", patch_central(data, 0, 42, "L", 0xFFFFFFFF))
embed_case("very large declared size", patch_central(build(base()), 1, 24, "L", 3_000_000_000))
embed_case("large declared stored size", patch_central(build([(info("a", method=0), b"a")]), 0, 24, "L", 2_100_000_000))


def zip64_end(data: bytes, **change: int) -> bytes:
    eocd = data.rfind(b"PK\x05\x06")
    count, _, size, offset = struct.unpack("<HHLL", data[eocd + 8:eocd + 20])
    values = {"record_size": 44, "size": size, "offset": offset, "at": eocd, "disk": 0, "disks": 1, "signature": 0x06064B50, **change}
    record = struct.pack("<LQ2H2L4Q", values["signature"], values["record_size"], 45, 45, 0, 0, count, count,
                         values["size"], values["offset"])
    locator = struct.pack("<4sLQL", b"PK\x06\x07", values["disk"], values["at"], values["disks"])
    return data[:eocd] + record + locator + patch(data[eocd:], 8, "HHLL", 0xFFFF, 0xFFFF, 0xFFFFFFFF, 0xFFFFFFFF)


plain = build(base())
embed_case("ZIP64 end", zip64_end(plain))
for change in ({"disk": 1}, {"disks": 2}, {"disks": 0}, {"at": len(plain) + 100}, {"record_size": 45}, {"signature": 1},
               {"size": 10}, {"offset": 1}, {"at": 0}, {"size": 2**40, "offset": 1}):
    embed_case(f"ZIP64 end {change}", zip64_end(plain, **change))
embed_case("bytes before a ZIP64 end", b"prefix " + zip64_end(plain))
embed_case("only a ZIP64 locator", b"PK\x06\x07" + bytes(16) + build([]))

# Broken archives
embed_case("no ZIP", b"This is not a ZIP file, but it is longer than 22 bytes.")
embed_case("empty file", b"")
embed_case("short file", b"PK\x05\x06")
embed_case("truncated", plain[:-30])
embed_case("truncated end", plain[:-1])
embed_case("bytes after the end", plain + b"more")
embed_case("comment shorter than declared", patch(plain, len(plain) - 2, "H", 9) + b"abc")
embed_case("comment longer than declared", patch(plain, len(plain) - 2, "H", 2) + b"abcd")
embed_case("end record in a comment", build(base(), comment=b"x" * 30 + b"PK\x05\x06" + b"y" * 10))
embed_case("bad directory offset", patch(plain, len(plain) - 10, "L", len(plain)))
embed_case("bad directory size", patch(plain, len(plain) - 10, "L", 7))
embed_case("small directory size", patch(patch(plain, len(plain) - 10, "L", 7), len(plain) - 6, "L", 1))
embed_case("bad central signature", patch_central(plain, 1, 0, "B", 0))
embed_case("central record too long", patch_central(plain, 2, 32, "H", 40000))
embed_case("central name too long", patch_central(plain, 0, 28, "H", 40000))
embed_case("version 63", patch_central(plain, 1, 6, "B", 63))
embed_case("version 64", patch_central(plain, 1, 6, "B", 64))
embed_case("version 255", patch_central(plain, 1, 6, "B", 255))
embed_case("month 0", patch_central(plain, 1, 12, "HH", 0xFFFF, 0))
embed_case("time 65535", patch_central(plain, 1, 12, "HH", 0xFFFF, 0xFFFF))

# Broken members: 0 is read as XML by name, 1 is copied.
for index in (0, 1):
    for label, data in (
        ("local signature", patch_local(plain, index, 0, "B", 0)),
        ("local name", patch_local(plain, index, 30, "B", 0xE9)),
        ("local name with quotes", patch_local(plain, index, 30, "BB", 0x27, 0x0A)),
        ("long local name", patch_local(plain, index, 26, "H", 1000)),
        ("local extra too long", patch_local(plain, index, 28, "H", 60000)),
        ("header offset past the end", patch_central(plain, index, 42, "L", len(plain) - 5)),
        ("CRC", patch_central(plain, index, 16, "L", 12345)),
        ("local CRC is not used", patch_local(plain, index, 14, "L", 12345)),
        ("bad deflate block", patch_local(plain, index, 30 + len(base()[index][0].filename), "B", 0xFF)),
        ("bad stored block", patch_local(plain, index, 30 + len(base()[index][0].filename), "BBBBB", 1, 5, 0, 5, 0)),
        ("encrypted", patch_central(plain, index, 8, "H", 1)),
        ("patched data", patch_central(plain, index, 8, "H", 0x20)),
        ("strong encryption", patch_central(plain, index, 8, "H", 0x41)),
        ("method 99", patch_central(plain, index, 10, "H", 99)),
        ("method 9", patch_central(plain, index, 10, "H", 9)),
        ("stored instead of deflated", patch_central(plain, index, 10, "H", 0)),
        ("size too small", patch_central(plain, index, 24, "L", len(base()[index][1]) - 1)),
        ("size 0", patch_central(plain, index, 24, "L", 0)),
        ("size too large", patch_central(plain, index, 24, "L", len(base()[index][1]) + 5)),
        ("compressed size too large", patch_central(plain, index, 20, "L", 100000)),
        ("compressed size too small", patch_central(plain, index, 20, "L", 20)),
        ("compressed size 0", patch_central(plain, index, 20, "L", 0)),
        ("shared header", patch_central(plain, index, 42, "L", 0 if index else 1)),
    ):
        embed_case(f"member {index}: {label}", data)
for label, attributes, options in (
    ("plain", 0, {}), ("file mode", 0o100644 << 16, {}), ("special mode", 0o107777 << 16 | 0x20, {"method": 0}),
    ("special mode without x", 0o107666 << 16, {"method": 0}), ("link", 0o120755 << 16, {}), ("type 0", 0o755 << 16 | 1, {}),
):
    data = build([(info("a 'b'", external_attr=attributes, **options), b"content")])
    embed_case(f"encrypted {label}", patch_central(data, 0, 8, "H", 1))
for name, mode in (("dir/", 0o40755 << 16 | 0x10), ("dir/", 0), ("empty", 0o140000 << 16)):
    data = build([(info(name, method=0, external_attr=mode), b"")])
    embed_case(f"encrypted empty {name} {mode:o}", patch_central(data, 0, 8, "H", 1))
two_parts = [(info("a"), MODEL), (info("b"), b"b")]
part = zlib.compressobj(6, zlib.DEFLATED, -15)
stream = part.compress(b"first") + part.flush()
trailing = build([(info("a", method=0), stream + b"trailing bytes"), (info("b"), b"b")])
trailing = patch_central(patch_central(trailing, 0, 10, "H", 8), 0, 24, "L", 5)
embed_case("bytes after a deflate stream", patch_central(trailing, 0, 16, "L", zlib.crc32(b"first")))
longer = patch_central(build(two_parts), 0, 24, "L", 1000)
embed_case("only the declared size is read", patch_central(longer, 0, 16, "L", zlib.crc32(MODEL[:1000])))
longer = patch_central(build([(info("a", method=0), MODEL), (info("b"), b"b")]), 0, 24, "L", 1000)
embed_case("only the declared size is copied", patch_central(longer, 0, 16, "L", zlib.crc32(MODEL[:1000])))
embed_case("large member", build([(info("a", method=0), bytes(700_000)), (info("b"), bytes(range(256)) * 4000)]))
open_stream = zlib.compressobj(6, zlib.DEFLATED, -15)
unfinished = open_stream.compress(b"complete data") + open_stream.flush(zlib.Z_SYNC_FLUSH)
for size in (13, 20):
    data = build([(info("a", method=0), unfinished), (info("b"), b"b")])
    data = patch_central(patch_central(data, 0, 10, "H", 8), 0, 24, "L", size)
    embed_case(f"unfinished deflate stream, size {size}", patch_central(data, 0, 16, "L", zlib.crc32(b"complete data")))

# Written by neroued: the L2 marker is only in the local headers, which zipfile does not copy.
for path in sorted((FIXTURES / "threemf" / "templates").glob("*.3mf")):
    source = path.read_bytes()
    result = export.embed_project_bytes_in_3mf(source, b"frozen")
    cases["files"].append({
        "file": path.name, "project": b64(b"frozen"), "output": describe(result),
        "l2": [bool(n3mf.has_l2_signature(source)), bool(n3mf.has_l2_signature(result))],
        "l1": [b64(n3mf.detect_watermark(value).payload) for value in (source, result)],
    })


# ------------------------------------------------------------------- many entries (ZIP64)
def many_entries() -> dict[str, Any]:
    """65,534 empty entries become 65,537. The test builds the same input and checks its hash."""
    source = io.BytesIO()
    with zipfile.ZipFile(source, "w") as archive:
        for index in range(65534):
            archive.writestr(info(f"{index:x}", method=0, external_attr=1), b"")
    output = describe(export.embed_project_bytes_in_3mf(source.getvalue(), b"many"))
    entries = output.pop("entries")
    digest = hashlib.sha256(json.dumps(entries[:65533], separators=(",", ":")).encode()).hexdigest()
    return {"input_sha256": hashlib.sha256(source.getvalue()).hexdigest(), "end": output, "count": len(entries),
            "last": entries[-4:], "first": entries[0], "entries_sha256": digest}


# ------------------------------------------------------------------------------- files
def generated_case(name: str, suffix: str, source: bytes | None, project: bytes = b"frozen revision") -> None:
    path = WORK / f"{'missing' if source is None else 'generated'}{suffix}"
    if source is not None:
        path.write_bytes(source)
    result = outcome(lambda: export.embed_project_in_generated_file(path, project))
    if "output" in result:
        result["output"] = describe(path.read_bytes())
    else:
        result["error"]["message"] = result["error"]["message"].replace(str(path), "<path>")
        assert source is None or path.read_bytes() == source
    assert not [item for item in WORK.iterdir() if item.name.endswith(".tmp")]
    cases["generated"].append({"name": name, "suffix": suffix, "input": None if source is None else b64(source),
                               "project": b64(project), **result})


tile = build(base(), comment=b"tile")
other = build([(info("3D/3dmodel.model", method=0), b"other"), (info(PROJECT), b"old")])
tiles: list[Member] = [
    (info("readme 说明.txt", comment=b"text"), b"read me"),
    (info("tiles/Tile 1.3mf", method=0, comment=b"first", extra=b"\x99\x99\x02\x00ab", external_attr=0x81A40000), tile),
    (info("tiles/", method=0), b""), (info("TILE 2.3MF", date_time=(1999, 9, 9, 9, 9, 10)), other),
]
generated_case("3MF", ".3mf", tile)
generated_case("3MF suffix in capitals", ".3MF", tile)
generated_case("tiles", ".zip", build(tiles, comment=b"outer"))
generated_case("tiles with data descriptors", ".ZIP", build(tiles, unseekable=True))
generated_case("same tile name twice", ".zip", build([(info("a.3mf"), tile), (info("a.3mf"), other)]))
generated_case("declared tile size above 2 GiB", ".zip", patch_central(build([(info("a.3mf"), tile)]), 0, 24, "L", 3_000_000_000))
generated_case("compression rules", ".zip", build([*RULES[:-1], (info("b.3mf", method=0), build(RULES)), (info("b/c.3MF"), tile)]))
generated_case("no 3MF", ".zip", build([(info("a.txt"), b"a")], comment=b"c"))
generated_case("empty ZIP", ".zip", build([]))
generated_case("other suffix", ".obj", b"data")
generated_case("no suffix", "", b"data")
generated_case("missing 3MF", ".3mf", None)
generated_case("missing ZIP", ".zip", None)
generated_case("broken 3MF", ".3mf", b"data")
generated_case("broken ZIP", ".zip", b"data")
generated_case("broken tile", ".zip", build([*tiles, (info("broken.3mf"), b"data")]))
generated_case("broken tile CRC", ".zip", patch_central(build(tiles), 3, 16, "L", 1))
generated_case("broken other file", ".zip", patch_central(build(tiles), 0, 16, "L", 1))
generated_case("tile with conflicts", ".zip", build([(info("a.3mf"), build([(info(CT), types(BODIES[5]))]))]))
generated_case("directory named like a 3MF", ".zip", build([(info("a.3mf/", method=0), b""), (info("a.3mf"), tile)]))

for name, data in (
    ("without project", plain), ("with project", build([(info(PROJECT), b"first"), (info(PROJECT), b"second")])),
    ("no ZIP", b"no"), ("empty", b""), ("CRC", patch_central(build([(info(PROJECT), b"p")]), 0, 16, "L", 1)),
    ("encrypted", patch_central(build([(info(PROJECT), b"p")]), 0, 8, "H", 1)),
    ("method", patch_central(build([(info(PROJECT), b"p")]), 0, 10, "H", 97)),
    ("local signature", patch_local(build([(info(PROJECT), b"p")]), 0, 0, "B", 0)),
    ("deflate", patch_local(build([(info(PROJECT), b"p")]), 0, 30 + len(PROJECT), "B", 0xFF)),
):
    cases["extract"].append({"name": name, "input": b64(data), **outcome(
        lambda: None if (value := export.extract_embedded_project_from_3mf(data)) is None else b64(value))})

text = json.dumps({
    "now": list(NOW[:6]), "max_project_bytes": export.MAX_EMBEDDED_PROJECT_BYTES,
    "too_large": outcome(lambda: export.embed_project_bytes_in_3mf(b"no ZIP", bytes(export.MAX_EMBEDDED_PROJECT_BYTES + 1))),
    **cases, "many": many_entries(),
}, ensure_ascii=False, separators=(",", ":"))
(OUT / "cases.json.gz").write_bytes(gzip.compress(text.encode(), 9, mtime=0))
print({key: len(value) for key, value in cases.items()}, (OUT / "cases.json.gz").stat().st_size)
