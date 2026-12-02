# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for the public LUT registry (api/services/lut_registry_sync.py and api/lut_seed.py).

All packages, catalogs and LUTs are made here. Run with
``tools/oracle/run.sh python tools/oracle/gen_registry_lut.py``.
"""
from __future__ import annotations

import os

from oracle_common import DATA, FIXTURES, deterministic, save_json, write_manifest

# The browser version has no environment variables, so the original must run without them too.
for _name in list(os.environ):
    if _name.startswith("LUMINA_") and ("REGISTRY" in _name or "CATALOG" in _name or "LUT_DIR" in _name):
        del os.environ[_name]

import base64
import hashlib
import io
import json
import shutil
import struct
import zipfile
from datetime import datetime, timedelta, timezone
from pathlib import Path, PurePosixPath
from types import SimpleNamespace
from typing import Any, Callable
from urllib.parse import urlsplit

import httpx
import msgpack
import numpy as np

deterministic()

from api import lut_seed
from api.services import lut_registry_sync as sync
from core import public_catalog, registry_catalog_cache, registry_transport, resource_seed
from core.lut_board_preview import lut_board_preview
from utils.lut_manager import LUTManager

OUT = FIXTURES / "registry_lut"
WORK = DATA / "registry_lut"
BASE = "https://mirror.test/public/v1"
START = datetime(2026, 12, 1, 8, 30, 0, 123000, tzinfo=timezone.utc)
SETTINGS = WORK / "settings" / "user_settings.json"
os.environ["LUMINA_SETTINGS_PATH"] = str(SETTINGS)

clock = START


class FakeDatetime(datetime):
    @classmethod
    def now(cls, tz=None):
        return clock


for _module in (sync, public_catalog, registry_catalog_cache, resource_seed):
    _module.datetime = FakeDatetime
registry_transport.sleep = lambda _seconds: None
sync.uuid = SimpleNamespace(uuid4=lambda: SimpleNamespace(hex="0123456789abcdef" * 2))


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def b64(data: bytes) -> str:
    return base64.b64encode(data).decode("ascii")


def outcome(fn: Callable[[], Any]) -> dict[str, Any]:
    try:
        return {"value": fn()}
    except Exception as exc:
        result: dict[str, Any] = {"error": type(exc).__name__, "message": str(exc).replace(str(WORK / "library") + "/", "")}
        if isinstance(exc, sync.LutRegistryError):
            result["status_code"] = exc.status_code
        assert str(WORK) not in result["message"], result
        return result


# --- Generated LUT files -------------------------------------------------------------------------


def npy(array: np.ndarray, *, allow_pickle: bool = False) -> bytes:
    stream = io.BytesIO()
    np.save(stream, array, allow_pickle=allow_pickle)
    return stream.getvalue()


def archive(members: list[tuple[Any, ...]]) -> bytes:
    """Members are (name, data[, external_attr[, compression]]). Dates are fixed."""
    stream = io.BytesIO()
    with zipfile.ZipFile(stream, "w") as zf:
        for name, data, *options in members:
            info = zipfile.ZipInfo(name)
            info.filename = name  # Keep names that ZipInfo would change.
            info.external_attr = options[0] if options else 0o600 << 16
            info.compress_type = options[1] if len(options) > 1 else zipfile.ZIP_DEFLATED
            zf.writestr(info, data)
    return stream.getvalue()


def dumps(value: Any) -> bytes:
    return json.dumps(value, separators=(",", ":")).encode()


def keyed(rgb: list[int]) -> bytes:
    return dumps({"color_mode": "4-Color (RYBW)", "entries": [{"recipe": ["White"] * 5, "rgb": rgb}]})


LUT = keyed([255, 255, 255])
NPY = npy(np.array([[255, 255, 255], [1, 2, 3]], dtype=np.uint8))


def bundle(
    lut: bytes = LUT, *, path: str = "payload/cloud_lut.json", manifest: dict[str, Any] | None = None,
    file: dict[str, Any] | None = None, omit: tuple[str, ...] = (), before: list[tuple[Any, ...]] = [],
    after: list[tuple[Any, ...]] = [], files: Any = None, raw_manifest: bytes | None = None,
) -> bytes:
    entry = {"role": "lut_file", "path": path, "sha256": sha(lut), "bytes": len(lut), "content_hash": sha(lut)}
    entry.update(file or {})
    for key in omit:
        entry.pop(key, None)
    body = {"schema_version": "1.0", "files": [entry] if files is None else files, **(manifest or {})}
    return archive([*before, ("lumina_lut_bundle.json", dumps(body) if raw_manifest is None else raw_manifest),
                    (path, lut), *after])


def entry_for(package: bytes, **overrides: Any) -> dict[str, Any]:
    return {
        "lut_id": "official/test-lut", "revision_id": "rev-1", "content_hash": sha(LUT), "channel": "official",
        "visibility": "public", "local_path": "Official/Test/test_lut.json",
        "display": {"name": "测试 LUT", "note": 1.0, "ratio": 1.5e-7}, "compatibility": {"color_modes": ["4-Color (RYBW)"]},
        "package_url": "luts/packages/test.zip", "package_sha256": sha(package), "package_bytes": len(package),
        **overrides,
    }


def patch_size(package: bytes, name: str, size: int) -> bytes:
    """Change the uncompressed size recorded for one member, without changing its data."""
    data = bytearray(package)
    raw = name.encode()
    for signature, size_at, name_at in ((b"PK\x03\x04", 22, 30), (b"PK\x01\x02", 24, 46)):
        position = data.find(signature)
        while position >= 0:
            if data[position + name_at:position + name_at + len(raw)] == raw:
                struct.pack_into("<I", data, position + size_at, size)
            position = data.find(signature, position + 4)
    return bytes(data)


def set_flags(package: bytes, flags: int) -> bytes:
    data = bytearray(package)
    for signature, at in ((b"PK\x03\x04", 6), (b"PK\x01\x02", 8)):
        position = data.find(signature)
        while position >= 0:
            struct.pack_into("<H", data, position + at, flags)
            position = data.find(signature, position + 4)
    return bytes(data)


# --- Pure functions ------------------------------------------------------------------------------


def pure_cases() -> dict[str, Any]:
    paths = [
        "a.json", "a/b.npy", "", "/", "//", "a//b.json", "/a.json", "a/", "a/b/", "a//", "../a.json", "a/../b.json",
        "./a.json", "a/./b.json", "a\\b.json", "C:/a.json", "a:b.json", "a/b.JSON", " a.json", "a.json ", "\ta.json\n",
        "a.txt", "a", ".json", "a.", "a/.npz", "a.b.msgpack", "Cloud/a.json", "cloud/Official/a.json", "Cloud",
        "Cloud/", "Cloud/_sync/a.json", "_sync/a.json", "_sync.json", "Custom/a.json", "a/_sync/b.json",
        "中文/文件.json", "a.json/b.json", "Cloud/cloud/a.json", "a.json/", "...", "a/.../b.json", "\u3000a.json",
    ]
    values = [*paths, None, 5, True, ["a.json"], {"a": 1}]

    def logical(fn: Callable[[Any], Path | None]) -> Callable[[Any], str | None]:
        def call(value: Any) -> str | None:
            path = fn(value)
            return None if path is None else LUTManager.logical_lut_path(path)
        return call

    single: dict[str, tuple[Callable[[Any], Any], list[Any]]] = {
        "is_safe_zip_path": (sync._is_safe_zip_path, paths),
        "required_parent_dirs": (lambda v: sorted(sync._required_parent_dirs(v)), ["a.json", "a/b.json", "a/b/c/d.npy"]),
        "canonical_cloud_local_path": (sync._canonical_cloud_local_path, values),
        "safe_lut_path": (logical(lambda v: sync._safe_lut_path_under_root(v, cloud=False)), values),
        "safe_lut_path_cloud": (logical(lambda v: sync._safe_lut_path_under_root(v, cloud=True)), values),
        "safe_cloud_target": (logical(sync._safe_cloud_target), values),
        "hex_digest": (sync._hex_digest, [None, "", 0, " SHA256:AB ", "sha256:x:y", "sha256:sha256:a", "Abc", 12, 1.0, True, ["A"]]),
        "required_content_hash": (lambda v: sync._required_content_hash(v, "catalog entry"),
                                  [None, "", "a" * 64, "sha256:" + "A" * 64, "g" * 64, "a" * 63, 5]),
        "required_package_bytes": (lambda v: sync._required_package_bytes({"package_bytes": v}), [
            None, 0, 5, -1, 5.9, "12", " 1_000 ", "x", "", [], {}, True, False, 2 ** 28, 2 ** 28 + 1, 10 ** 30, "1.5", -0.5]),
        "required_package_sha256": (lambda v: sync._required_package_sha256({"package_sha256": v}),
                                    [None, "", "b" * 64, "sha256:" + "B" * 64, "z" * 64, "b"]),
        "required_lut_file_sha256": (lambda v: sync._required_lut_file_sha256({"sha256": v}), [None, "c" * 64, "c"]),
        "required_lut_file_bytes": (sync._required_lut_file_bytes, [
            {}, {"bytes": 5}, {"size": 6}, {"bytes": None, "size": "7"}, {"bytes": 0, "size": 7}, {"bytes": "x"},
            {"bytes": [1]}, {"bytes": -1}, {"bytes": 2 ** 28 + 1}]),
        "manifest_lut_file": (sync._manifest_lut_file, [
            {}, {"files": {}}, {"files": []}, {"files": [1, {"role": "x"}]}, {"files": [{"role": "lut_file", "a": 1}]},
            {"files": [{"role": "lut_file"}, {"role": "lut_file"}]}]),
        "file_entry_path": (sync._file_entry_path, [
            {}, {"path": ""}, {"path": "", "name": "a.json"}, {"path": None, "filename": " b.npy "}, {"path": 5},
            {"path": "  "}, {"path": "../a.json"}, {"path": "a.txt"}, {"path": 0, "name": [], "filename": "c.NPZ"}]),
        "display_name": (sync._catalog_item_display_name, [
            {}, {"display": {"name": " A "}}, {"display": {"name": " ", "title": "T"}, "name": "N"}, {"name": 5, "lut_name": "L"},
            {"local_path": "a\\b\\My LUT.json"}, {"local_path": "x/.json"}, {"local_path": "a/"}, {"local_path": "/"},
            {"lut_id": "id"}, {"lut_id": 5}, {"display": [1], "display_name": "D", "lut_id": "x"}, {"local_path": "a.b.c"}]),
        "record_key": (sync._record_key, [
            {}, {"lut_id": " a ", "revision_id": 5}, {"lut_id": "a", "revision_id": 0}, {"lut_id": 1.0, "revision_id": True}]),
        "record_key_from_item": (sync._record_key_from_item, [{}, {"lut_id": "a", "revision_id": "b"}, {"lut_id": ["x"], "revision_id": {"k": None}}]),
        "rgb_triplet": (sync._rgb_triplet, [
            [1, 2, 3], [1, 2], "123", None, ["1", "2.5", " 3 "], [0, 0, 256], [0, 0, -1], [True, False, 1], [None, 1, 2],
            ["x", 1, 2], [0, 0, 255.0], {"0": 1, "1": 2, "2": 3}]),
        "numeric_triplet": (sync._numeric_triplet, [[1, 2, 3], [1, -2e300, 3], ["nan", 1, 2], ["inf", 1, 2], [1, 2, [3]]]),
        "expected_bytes": (lambda v: sync._validate_expected_bytes(b"abc", v, "LUT file"), [None, 3, "3", 3.7, 4, "x", []]),
        "expected_sha256": (lambda v: sync._validate_expected_sha256(b"abc", v, "LUT file"),
                            [None, "", sha(b"abc"), "SHA256:" + sha(b"abc").upper(), "0" * 64]),
    }
    result: dict[str, Any] = {
        name: [{"input": value, **outcome(lambda: fn(value))} for value in inputs]
        for name, (fn, inputs) in single.items()
    }
    urls = [
        None, "", "  ", 5, "luts/packages/a.zip", "/luts/packages/a.zip", "/public/v1/luts/packages/a.zip",
        " luts/packages/a.zip ", "./luts/packages/a.zip", "../v1/luts/packages/a.zip", "luts/packages/../packages/a.zip",
        "luts/packages/../../materials/a.zip", "luts/packages/", "luts/packages", "luts//packages/a.zip",
        BASE + "/luts/packages/a.zip", BASE + "/luts/packages//a.zip", "HTTPS://mirror.test/public/v1/luts/packages/a.zip",
        "https://MIRROR.test/public/v1/luts/packages/a.zip", "http://mirror.test/public/v1/luts/packages/a.zip",
        "https://mirror.test:443/public/v1/luts/packages/a.zip", "https://evil.test/public/v1/luts/packages/a.zip",
        "//evil.test/public/v1/luts/packages/a.zip", "//mirror.test/public/v1/luts/packages/a.zip",
        "https://user:pass@mirror.test/public/v1/luts/packages/a.zip", "https://@mirror.test/public/v1/luts/packages/a.zip",
        "ftp://mirror.test/public/v1/luts/packages/a.zip", "data:text/plain,a", "javascript:alert(1)", "/admin/debug",
        "luts/packages/%2e%2e/a.zip", "luts/packages/%2E./a.zip", "luts/packages/a%2fb.zip", "luts/packages/a%5cb.zip",
        "luts/packages/a%3Ab.zip", "luts/packages/a:b.zip", "a:luts/packages/a.zip", "luts/packages/a%20b.zip",
        "luts/packages/a%zzb.zip", "luts/packages/a%25b.zip", "luts/packages/%E4%B8%AD.zip", "luts/packages/中.zip",
        "luts/packages/%FF.zip", "luts/packages/%E4%B8.zip", "luts/packages/a.zip?x=1", "luts/packages/a.zip#x", "luts/packages/a.zip?",
        "luts/packages/a.zip#", "luts/packages/a;b.zip", "luts/packages;x/a.zip", "luts\\packages\\a.zip",
        "luts/packages/a\tb.zip", "luts/pack\nages/a.zip", "\x01luts/packages/a.zip", "luts/packages/a.zip/", "luts/packages/a/../b.zip",
        "luts/packages/a/./b.zip", "luts/packages/a/..", "https://[::1/luts/packages/a.zip", "https://[::1]/luts/packages/a.zip",
        "https://[1.2.3.4]/a.zip", "https://[x]/a.zip", "https://a\u2100b/a.zip", "?x=1", "#x", "luts/packages/%00.zip", "luts/packages/a.zip;",
    ]
    result["package_url"] = [
        {"url": url, "base": base, **outcome(lambda: sync._resolve_same_origin_package_url(url, base))}
        for base in (BASE, "https://mirror.test", "http://127.0.0.1:8080/a%20b", "https://mirror.test/a//b",
                     "https://mirror.test/a;b/c;d")
        for url in (urls if base == BASE else urls[4:8] + urls[-6:])
    ]
    result["require_base_url"] = [
        {"base": base, **outcome(lambda: sync._require_base_url(sync.LutRegistryConfig(base, ("official",), None)))}
        for base in (None, "", BASE, "ftp://x/y", "https:///x", "x", "https://u@x/y", "https://:p@x/y", "HTTP://x")
    ]
    return result


# --- LUT content checks --------------------------------------------------------------------------


def payload_cases() -> list[dict[str, Any]]:
    u8 = np.array([[1, 2, 3], [4, 5, 6]], dtype=np.uint8)

    def npz(**members: Any) -> bytes:
        return archive([(f"{key}.npy", value if isinstance(value, bytes) else npy(value)) for key, value in members.items()])

    raw_header = npy(u8)
    cases: list[tuple[str, str, bytes]] = [
        ("npy uint8", ".npy", raw_header),
        ("npy 1-d", ".npy", npy(np.arange(6))),
        ("npy 3-d", ".npy", npy(np.zeros((2, 2, 3), dtype=np.float32))),
        ("npy 3-d not divisible", ".npy", npy(np.zeros((2, 2, 2)))),
        ("npy 1-d not divisible", ".npy", npy(np.zeros(4))),
        ("npy 0-d", ".npy", npy(np.array(5))),
        ("npy 4-d", ".npy", npy(np.zeros((1, 1, 1, 3)))),
        ("npy 2-d four columns", ".npy", npy(np.zeros((3, 4)))),
        ("npy empty", ".npy", npy(np.zeros((0, 3)))),
        ("npy empty 1-d", ".npy", npy(np.zeros(0))),
        ("npy nan", ".npy", npy(np.array([[0, np.nan, 1]]))),
        ("npy infinite", ".npy", npy(np.array([[0, np.inf, 1]]))),
        ("npy negative", ".npy", npy(np.array([[0, -0.5, 1]]))),
        ("npy negative zero", ".npy", npy(np.array([[0, -0.0, 255]]))),
        ("npy too large", ".npy", npy(np.array([[0, 255.01, 1]]))),
        ("npy int64 too large", ".npy", npy(np.array([[0, 2 ** 62, 1]], dtype=np.int64))),
        ("npy bool", ".npy", npy(np.array([[True, False, True]]))),
        ("npy float16", ".npy", npy(np.array([[1.5, 2, 255]], dtype=np.float16))),
        ("npy big-endian", ".npy", npy(np.array([[1, 2, 255]], dtype=">i4"))),
        ("npy fortran", ".npy", npy(np.asfortranarray(np.arange(6).reshape(2, 3)))),
        ("npy numeric strings", ".npy", npy(np.array([["1", " 2.5", "255"]]))),
        ("npy text", ".npy", npy(np.array([["1", "x", "3"]]))),
        ("npy numeric bytes", ".npy", npy(np.array([[b"1", b"2", b"3"]]))),
        ("npy object array", ".npy", npy(np.array([[1, 2, 3]], dtype=object), allow_pickle=True)),
        ("npy object field", ".npy", npy(np.zeros(1, dtype=[("a", "O")]), allow_pickle=True)),
        ("npy pickle only", ".npy", b"\x80\x04K\x01."),
        ("npy empty file", ".npy", b""),
        ("npy text file", ".npy", b"not a numpy file"),
        ("npy magic only", ".npy", raw_header[:6]),
        ("npy bad version", ".npy", raw_header[:6] + b"\x09\x00" + raw_header[8:]),
        ("npy short header length", ".npy", raw_header[:9]),
        ("npy short header", ".npy", raw_header[:40]),
        ("npy short data", ".npy", raw_header[:-1]),
        ("npy bad shape", ".npy", raw_header.replace(b"(2, 3)", b"(2,3.)")),
        ("npy missing key", ".npy", raw_header.replace(b"'shape'", b"'shapf'")),
        ("npy negative shape", ".npy", raw_header.replace(b"(2, 3)", b"(2,-3)")),
        ("npy bad header text", ".npy", raw_header.replace(b"{'descr'", b"('descr'")),
        ("npz content in npy", ".npy", npz(rgb=u8)),
        ("npz", ".npz", npz(rgb=u8, stacks=np.zeros((2, 5), dtype=np.int32))),
        ("npz without stacks", ".npz", npz(rgb=u8)),
        ("npz without rgb", ".npz", npz(other=u8)),
        ("npz object rgb", ".npz", npz(rgb=npy(np.array([[1, 2, 3]], dtype=object), allow_pickle=True))),
        ("npz object stacks", ".npz", npz(rgb=u8, stacks=npy(np.array([[1]], dtype=object), allow_pickle=True))),
        ("npz ignored object member", ".npz", npz(rgb=u8, other=npy(np.array([1], dtype=object), allow_pickle=True))),
        ("npz 1-d stacks", ".npz", npz(rgb=u8, stacks=np.zeros(2))),
        ("npz stacks rows", ".npz", npz(rgb=u8, stacks=np.zeros((3, 5)))),
        ("npz bad rgb", ".npz", npz(rgb=np.array([[1, 2, 300]]))),
        ("npz member is not npy", ".npz", npz(rgb=b"hello")),
        ("npy content in npz", ".npz", raw_header),
        ("npz text", ".npz", b"plain text"),
        ("npz truncated zip", ".npz", npz(rgb=u8)[:60]),
        ("npz empty zip", ".npz", archive([])),
        ("json keyed", ".json", LUT),
        ("json flat", ".json", dumps([{"rgb": [1, 2, 3], "recipe": [0] * 5}])),
        ("json flat no color", ".json", dumps([{"recipe": [0] * 5}, 5, {"rgb": [1, 2, 300]}, {"lab": ["x", 1, 2]}])),
        ("json empty list", ".json", b"[]"),
        ("json no entries", ".json", b'{"color_mode":"4-Color (RYBW)","entries":[]}'),
        ("json scalar", ".json", b"5"),
        ("json null", ".json", b"null"),
        ("json syntax", ".json", b'{"a": 1,\r\n "b": \r x}'),
        ("json empty", ".json", b""),
        ("json bom", ".json", b"\xef\xbb\xbf{}"),
        ("json extra", ".json", "{}中 {}".encode()),
        ("json bad utf-8", ".json", b'{"a": "\xff"}'),
        ("json truncated utf-8", ".json", b'{"a": "\xe4\xb8'),
        ("json surrogate utf-8", ".json", b'"\xed\xa0\x80"'),
        ("json bad continuation", ".json", b'"\xe4\xb8x"'),
        ("json overlong", ".json", b'"\xc0\x80"'),
        ("json high code point", ".json", b'"\xf4\x90\x80\x80"'),
        ("json short four bytes", ".json", b'"\xf0\x9f\x98'),
        ("msgpack flat", ".msgpack", msgpack.packb([{"recipe": [0] * 5, "rgb": [1, 2, 3]}])),
        ("msgpack keyed", ".msgpack", msgpack.packb(json.loads(LUT))),
        ("msgpack no color", ".msgpack", msgpack.packb([{"recipe": [0] * 5}])),
        ("msgpack scalar", ".msgpack", msgpack.packb("text")),
        ("msgpack truncated", ".msgpack", msgpack.packb([1, 2, 3])[:2]),
        ("msgpack package without usable modes", ".msgpack", msgpack.packb({
            "modes": [{"num_candidates": 2, "color_layers": 5, "layer_height_mm": 0.08, "pred_lab": b"", "candidate_recipes": b""}]})),
        ("msgpack model package", ".msgpack", msgpack.packb({"modes": [{
            "num_candidates": 1, "color_layers": 5, "layer_height_mm": 0.08,
            "pred_lab": np.array([50, 0, 0], dtype="<f4").tobytes(), "candidate_recipes": bytes(5)}]})),
        ("unknown extension", ".txt", b""),
    ]
    results = []
    for name, extension, data in cases:
        path = WORK / f"case{extension}"
        path.write_bytes(data)
        results.append({"name": name, "extension": extension, "data": b64(data),
                        **outcome(lambda: sync._validate_lut_payload_file(path))})
    return results


# --- Packages ------------------------------------------------------------------------------------


def package_cases() -> list[dict[str, Any]]:
    good = bundle()
    special = {kind: (mode | 0o777) << 16 for kind, mode in
               {"symlink": 0o120000, "character": 0o020000, "block": 0o060000, "fifo": 0o010000}.items()}
    other = keyed([1, 2, 3])
    logical = sha(f"cloud_lut.json:{sha(LUT)}".encode())
    big = b" " * (sync.MAX_LUT_MANIFEST_BYTES + 1)
    name = "lumina_lut_bundle.json"
    long_lut = LUT + b" " * 200_000
    cases: list[tuple[str, bytes, dict[str, Any]]] = [
        ("valid", good, {}),
        ("valid stored", archive([(name, zipfile.ZipFile(io.BytesIO(good)).read(name), 0, zipfile.ZIP_STORED),
                                  ("payload/cloud_lut.json", LUT, 0, zipfile.ZIP_STORED)]), {}),
        ("parent directories", bundle(before=[("payload/", b"")]), {}),
        ("nested parents", bundle(path="a/b/c.json", before=[("a/", b""), ("a/b/", b"")]), {}),
        ("cloud prefix", good, {"local_path": "Cloud/Official/Test/test_lut.json"}),
        ("npy", bundle(NPY, path="x/y.npy"), {"content_hash": sha(NPY), "local_path": "Official/a.NPY"}),
        ("logical content hash", bundle(omit=("content_hash",), manifest={"content_hash": "SHA256:" + logical}),
         {"content_hash": "sha256:" + logical}),
        ("manifest hash and file hash", bundle(manifest={"content_hash": logical}), {"content_hash": logical}),
        ("missing identity", good, {"lut_id": "", "revision_id": None}),
        ("numeric identity", good, {"lut_id": 12, "revision_id": 3}),
        ("not a zip", b"not a zip", {}),
        ("empty", b"", {}),
        ("truncated", good[:-30], {}),
        ("package sha256", good, {"package_sha256": "0" * 64}),
        ("package sha256 missing", good, {"package_sha256": None}),
        ("package sha256 short", good, {"package_sha256": "abc"}),
        ("package bytes", good, {"package_bytes": len(good) + 1}),
        ("package bytes missing", good, {"package_bytes": None}),
        ("package too large", good, {"package_bytes": sync.MAX_LUT_PACKAGE_BYTES + 1}),
        ("content hash missing", good, {"content_hash": ""}),
        ("content hash invalid", good, {"content_hash": "not-a-sha256"}),
        ("content hash different", good, {"content_hash": "1" * 64}),
        ("local path unsafe", good, {"local_path": "../x.json"}),
        ("local path sync", good, {"local_path": "Cloud/_sync/x.json"}),
        ("local path extension", good, {"local_path": "Official/x.npy"}),
        ("no manifest", archive([("payload/cloud_lut.json", LUT)]), {}),
        ("manifest not utf-8", bundle(raw_manifest=b"\xff"), {}),
        ("manifest not json", bundle(raw_manifest=b"{"), {}),
        ("manifest list", bundle(raw_manifest=b"[]"), {}),
        ("manifest too large", bundle(raw_manifest=big), {}),
        ("manifest files", bundle(files={}), {}),
        ("no lut file", bundle(files=[]), {}),
        ("two lut files", bundle(files=[{"role": "lut_file"}, {"role": "lut_file"}]), {}),
        ("missing lut entry", bundle(file={"path": "payload/other.json"}), {}),
        ("missing lut entry only", archive([(name, dumps({"files": [{"role": "lut_file", "path": "a.json"}]}))]), {}),
        ("path traversal in manifest", bundle(file={"path": "../escape.json"}), {}),
        ("bad extension in manifest", bundle(file={"path": "payload/cloud_lut.txt"}), {}),
        *[(f"unsafe name {value!r}", bundle(after=[(value, b"x")]), {}) for value in (
            "../escape.json", "/absolute.json", "a//b.json", "a/./b.json", "a\\b.json", "C:/a.json", "a:b", "..", "/", "a/../../b")],
        *[(f"special entry {kind}", bundle(after=[("payload/link.json", b"target", attr)]), {}) for kind, attr in special.items()],
        ("special unsafe entry", bundle(after=[("../x", b"", special["symlink"])]), {}),
        ("unexpected file", bundle(after=[("b.txt", b"x"), ("a.txt", b"x"), ("中.txt", b"")]), {}),
        ("unexpected directory", bundle(after=[("payload/extra/", b"")]), {}),
        ("duplicate lut", bundle(after=[("payload/cloud_lut.json", LUT)]), {}),
        ("duplicate manifest", bundle(after=[(name, b"{}")]), {}),
        ("lut sha256 wrong", bundle(file={"sha256": "f" * 64}), {}),
        ("lut sha256 missing", bundle(omit=("sha256",)), {}),
        ("lut bytes wrong", bundle(file={"bytes": 999}), {}),
        ("lut bytes missing", bundle(omit=("bytes",)), {}),
        ("lut size alias", bundle(omit=("bytes",), file={"size": str(len(LUT))}), {}),
        ("lut bytes too large", bundle(file={"bytes": sync.MAX_LUT_FILE_BYTES + 1}), {}),
        ("recorded size too large", patch_size(good, "payload/cloud_lut.json", sync.MAX_LUT_FILE_BYTES + 1), {}),
        ("bomb: more data than recorded", patch_size(
            bundle(long_lut, file={"bytes": len(LUT), "sha256": sha(LUT)}), "payload/cloud_lut.json", len(LUT)), {}),
        ("bomb: stored data longer than recorded", patch_size(archive([
            (name, dumps({"files": [{"role": "lut_file", "path": "a.json", "bytes": 10, "sha256": "0" * 64}]})),
            ("a.json", LUT, 0, zipfile.ZIP_STORED)]), "a.json", 10), {}),
        ("less data than recorded", patch_size(
            bundle(file={"bytes": len(LUT) + 5}), "payload/cloud_lut.json", len(LUT) + 5), {}),
        ("wrong crc", good.replace(struct.pack("<I", zipfile.crc32(LUT)), b"\x01\x02\x03\x04"), {}),
        ("encrypted", set_flags(good, 1), {}),
        ("lut content hash invalid", bundle(file={"content_hash": "different"}), {}),
        ("lut content hash different", bundle(file={"content_hash": "f" * 64}), {}),
        ("lut content hash absent", bundle(omit=("content_hash",)), {}),
        ("manifest content hash invalid", bundle(manifest={"content_hash": "x"}), {}),
        ("manifest content hash different", bundle(manifest={"content_hash": "e" * 64}), {}),
        ("content hash of another file", bundle(other, file={"content_hash": sha(LUT)}), {}),
        ("entry hash of another file", bundle(other), {}),
        ("object array", bundle(npy(np.array([[1, 2, 3]], dtype=object), allow_pickle=True), path="a.npy"), {"local_path": "a.npy"}),
        ("empty rows", bundle(b'{"color_mode":"4-Color (RYBW)","entries":[]}'), {}),
        ("string path with spaces", bundle(file={"path": " payload/cloud_lut.json "}), {}),
    ]
    results = []
    for case, package, overrides in cases:
        reset()
        entry = entry_for(package, **overrides)
        result = outcome(lambda: sync.install_lut_archive_bytes(entry, package, source_url="test:source"))
        results.append({"name": case, "package": b64(package), "entry": entry, **result, "files": tree()})
    return results


# --- Local library scenarios ---------------------------------------------------------------------


def reset() -> None:
    global clock
    clock = START
    shutil.rmtree(WORK / "library", ignore_errors=True)
    shutil.rmtree(SETTINGS.parent, ignore_errors=True)
    SETTINGS.parent.mkdir(parents=True)
    LUTManager.LUT_PRESET_DIR = str(WORK / "library" / "lut-preset")
    LUTManager.invalidate_preset_cache()


def library(path: str) -> Path:
    return WORK / "library" / path


def tree() -> dict[str, str]:
    """Library files. The index is kept as text, so that it must match byte for byte."""
    root = WORK / "library"
    files = sorted(path for path in root.rglob("*") if path.is_file()
                   and "catalogs" not in path.parts and path.name not in ("install.lock", "seed.lock"))
    return {
        path.relative_to(root).as_posix(): path.read_text("utf-8") if path.name in ("index.json", "seed.json") else sha(path.read_bytes())
        for path in files
    }


def run_step(step: dict[str, Any]) -> Any:
    global clock
    op, args = step["op"], step.get("args", {})
    LUTManager.invalidate_preset_cache()
    if op == "advance":
        clock += timedelta(milliseconds=args["ms"])
    elif op == "write":
        library(args["path"]).parent.mkdir(parents=True, exist_ok=True)
        library(args["path"]).write_bytes(base64.b64decode(args["data"]))
    elif op == "remove":
        library(args["path"]).unlink()
    elif op == "install_archive":
        return sync.install_lut_archive_bytes(args["entry"], base64.b64decode(args["package"]), source_url="offline:test")
    elif op == "restore":
        return sync.restore_lut_revision(**args)
    elif op == "status":
        return sync.registry_status()
    elif op == "presence":
        return sync._catalog_item_local_presence(args["item"])
    elif op == "versions":
        return {key.removeprefix(str(library("")) + "/"): value for key, value in sync.installed_lut_versions().items()}
    elif op == "displays":
        return {key.removeprefix(str(library("")) + "/"): value for key, value in sync.installed_lut_displays().items()}
    elif op == "catalog":
        return sync.fetch_remote_catalog(**args)
    elif op == "install":
        return sync.install_lut_package(**args)
    elif op == "seed":
        return getattr(lut_seed, args["name"])(*args.get("args", []))
    else:
        raise AssertionError(op)
    return None


def run_scenario(name: str, steps: list[dict[str, Any]]) -> dict[str, Any]:
    reset()
    (SETTINGS.parent / "resource-sources.json").write_text(
        json.dumps({"schema_version": 1, "mode": "mirror", "mirror_url": BASE}), encoding="utf-8")
    routes: dict[str, Any] = {}
    requests: list[str] = []

    def handle(request: httpx.Request) -> httpx.Response:
        path = request.url.path.removeprefix(urlsplit(BASE).path)
        requests.append(path)
        response = routes.get(path, {"status": 404})
        if response == "network":
            raise httpx.ReadError("connection lost", request=request)
        if request.headers.get("if-none-match") is not None:
            raise AssertionError("no test response has an ETag")
        body = base64.b64decode(response["b64"]) if "b64" in response else json.dumps(response.get("json")).encode()
        return httpx.Response(response.get("status", 200), headers=response.get("headers"), content=body)

    original = sync._make_http_client
    sync._make_http_client = lambda: httpx.Client(transport=httpx.MockTransport(handle))
    recorded = []
    try:
        for step in steps:
            if step["op"] == "routes":
                routes.update(step["args"])
                recorded.append(step)
                continue
            requests.clear()
            result = outcome(lambda: run_step(step))
            result = json.loads(json.dumps(result))
            if isinstance(result.get("value"), dict) and "source_scope" in result["value"]:
                result["value"]["source_scope"] = "<scope>"
            recorded.append({**step, **result, "requests": list(requests), "files": tree()})
    finally:
        sync._make_http_client = original
    return {"name": name, "steps": recorded}


def scenarios() -> list[dict[str, Any]]:
    def step(op: str, **args: Any) -> dict[str, Any]:
        return {"op": op, "args": args}

    old, new_lut = bundle(), keyed([220, 220, 220])
    new = bundle(new_lut)
    first = entry_for(old)
    second = entry_for(new, revision_id="rev-2", content_hash=sha(new_lut), display={"name": "New", "manufacturer": "Brand"})
    unseen = {**second, "revision_id": "rev-3", "content_hash": "b" * 64}
    target = "lut-preset/Cloud/Official/Test/test_lut.json"
    revision = f"lut-preset/Cloud/_revisions/{sha(new_lut)}/test_lut.json"
    install_old = step("install_archive", entry=first, package=b64(old))
    install_new = step("install_archive", entry=second, package=b64(new))
    tick = step("advance", ms=1877)
    look = [step("presence", item=item) for item in (first, second, unseen)] + [step("status"), step("versions"), step("displays")]
    restore = [step("restore", lut_id=first["lut_id"], revision_id=value) for value in ("rev-1", "rev-2", "rev-9")]
    index = "lut-preset/_sync/luts/index.json"

    def legacy_index(records: dict[str, Any], **extra: Any) -> dict[str, Any]:
        return step("write", path=index, data=b64(json.dumps({"luts": records, **extra}).encode()))

    def record(item: dict[str, Any], path: str, at: Any) -> dict[str, Any]:
        return {"lut_id": item["lut_id"], "revision_id": item["revision_id"], "content_hash": item["content_hash"],
                "local_path": item["local_path"], "installed_path": path, "installed_at": at, "display": item["display"]}

    local = [
        run_scenario("update, restore and reinstall", [
            *look, install_old, tick, install_new, *look, tick, *restore, *look, tick, install_new, *look]),
        run_scenario("missing revision", [
            install_old, tick, install_new, step("remove", path=revision), *look, *restore, tick, install_new, *look]),
        run_scenario("modified revision", [
            install_old, tick, install_new, step("write", path=revision, data=b64(b"user changes")), *look,
            restore[1], tick, install_new, *look]),
        run_scenario("modified target before the first install", [
            step("write", path=target, data=b64(b"mine")), step("presence", item=first), install_old, *look]),
        run_scenario("same content before the first install", [
            step("write", path=target, data=b64(LUT)), step("presence", item=first), install_old, *look]),
        run_scenario("target is a directory", [
            step("write", path=target + "/x.json", data=b64(LUT)), install_old]),
        run_scenario("parent is a file", [
            step("write", path="lut-preset/Cloud/Official/Test", data=b64(LUT)), install_old]),
        run_scenario("grandparent is a file", [
            step("write", path="lut-preset/Cloud/Official", data=b64(LUT)), install_old]),
        run_scenario("library files by path and hash", [
            step("write", path="lut-preset/Official/Test/test_lut.json", data=b64(LUT)),
            *[step("presence", item={**first, "content_hash": value, "local_path": path})
              for value in (sha(LUT), "sha256:" + sha(f"test_lut.json:{sha(LUT)}".encode()), "a" * 64, None, "")
              for path in ("Official/Test/test_lut.json", "Cloud/Official/Test/test_lut.json", "Custom/x.json", None)],
            step("write", path="lut-preset/Custom/My.npy", data=b64(NPY)),
            step("presence", item={**first, "content_hash": sha(NPY), "local_path": "Custom/My.npy"}),
            step("presence", item={**first, "content_hash": sha(NPY), "local_path": "custom/My.npy"}),
            step("write", path="lut-preset/Custom/My.json", data=b64(LUT)),
            step("write", path="lut-preset/_sync/x.json", data=b64(LUT)),
            step("write", path="lut-preset/Custom/ß Straße.npz", data=b64(b"x")),
            step("write", path="lut-preset/a.npz", data=b64(b"x")),
            step("write", path="lut-preset/B.npz", data=b64(b"x")),
            step("write", path="lut-preset/notes.txt", data=b64(b"x")),
            step("status")]),
        run_scenario("legacy index", [
            install_old, tick, install_new,
            legacy_index({
                "a": record(first, "Cloud/Official/Test/test_lut.json", "2026-01-01T00:00:00Z"),
                "official/test-lut@rev-2": record(second, revision.removeprefix("lut-preset/"), "2026-02-01T00:00:00Z"),
                "bad": 5, "no id": {"revision_id": "x"},
                "outside": {**record({**first, "lut_id": "other"}, "../outside.json", None)},
                "absolute": {**record({**first, "lut_id": "absolute"}, "/etc/x.json", "")},
                "tie": record({**first, "lut_id": "tie", "revision_id": "t1", "display": None}, "Cloud/missing.json", "2026"),
                "tie2": record({**first, "lut_id": "tie", "revision_id": "t2"}, "Cloud/Official/Test/test_lut.json", "2026"),
            }, current_revisions=["wrong"]), *look, restore[1], restore[0], *look]),
        *[run_scenario(f"damaged index: {text[:12]!r}", [
            step("write", path=index, data=b64(text.encode())), *look[:1], *look[3:], restore[0], install_old])
          for text in ("{", "[]", '{"luts": []}', '{"version": 7, "luts": {}, "other": [1.0, 1e20, "中"]}')],
        run_scenario("no offline collection", [
            step("seed", name="lut_seed_status"), step("seed", name="lut_seed_catalog"),
            step("seed", name="add_matching_seed_previews", args=[{"items": [{"content_hash": "a" * 64}], "total": 1}]),
            step("seed", name="add_matching_seed_previews", args=[{"items": None}]),
            step("seed", name="install_lut_seed_revision", args=["a", "b"]),
            step("seed", name="install_lut_seed_if_needed"), step("seed", name="lut_seed_status"),
            tick, step("seed", name="install_lut_seed_if_needed"), tick,
            step("seed", name="restore_lut_seed"), step("seed", name="lut_seed_status")]),
        run_scenario("no offline collection, existing LUT", [
            step("write", path="lut-preset/_sync/luts/other.json", data=b64(b"{}")),
            step("write", path="lut-preset/Custom/x.NPY", data=b64(NPY)),
            step("seed", name="install_lut_seed_if_needed"), step("seed", name="lut_seed_status")]),
        run_scenario("no offline collection, only other files", [
            step("write", path="lut-preset/_sync/luts/other.json", data=b64(b"{}")),
            step("write", path="lut-preset/readme.txt", data=b64(b"")),
            step("seed", name="install_lut_seed_if_needed"), step("seed", name="lut_seed_status")]),
        run_scenario("damaged offline collection state", [
            step("write", path="lut-preset/_sync/luts/seed.json", data=b64(b'{"state": "unknown"}')),
            step("seed", name="lut_seed_status"), step("seed", name="install_lut_seed_if_needed"),
            step("seed", name="restore_lut_seed"), step("seed", name="lut_seed_status")]),
    ]
    return local + online_scenarios(step, old, new, first, second)


def online_scenarios(step: Any, old: bytes, new: bytes, first: dict[str, Any], second: dict[str, Any]) -> list[dict[str, Any]]:
    board = lut_board_preview(np.array([[17, 28, 61], [200, 3, 9]], dtype=np.uint8), None, {})

    def catalog(items: list[Any], **extra: Any) -> dict[str, Any]:
        return {"json": {"schema_version": 1, "generated_at": "2026-11-30T00:00:00Z", "items": items, **extra}}

    def artwork(item: dict[str, Any], **overrides: Any) -> tuple[str, dict[str, Any]]:
        body = {**{key: item[key] for key in ("lut_id", "revision_id", "content_hash")},
                "schema_version": 1, "display": {**board, "ratio": 1.0, "text": "中"}, **overrides}
        raw = json.dumps(body, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()
        return sha(raw), {"b64": b64(json.dumps(body, indent=2).encode())}

    listed = [
        {**first, "package_url": "luts/packages/old.zip", "lut_id": "embedded", "display": {"name": "Embedded", **board}},
        {"lut_id": "id only", "channel": "official"},
        {**second, "package_url": "luts/packages/new.zip", "channel": "community"},
        {**first, "lut_id": "named", "display": None, "name": " ", "title": "Title", "channel": "community",
         "preview_swatches": {"source": "measured", "black": ["#000000", [1, 2, 3]], "white": ["#FFFFFF", [4, 5, 6]], "board_thickness_mm": 2.0},
         "compatibility": {"palette_rgb": [[1, 2, 3]], "color_mode": "x"}},
        {"lut_id": "private", "channel": "team"},
    ]
    digest, art = artwork(listed[2])
    listed[2]["preview_sha256"] = digest
    wrong_digest, wrong_art = artwork(listed[3], revision_id="another")
    with_previews = [dict(item) for item in listed]
    many = [{**first, "lut_id": f"lut-{i:03d}", "revision_id": "r", "package_url": f"luts/packages/{i}.zip",
             "content_hash": f"{i:064x}", "local_path": f"Many/{i}.json"} for i in range(205)]
    many[204].update(first, lut_id="lut-204", revision_id="r", package_url="luts/packages/old.zip")
    catalog_path = "/luts/catalog.json"
    get = step("catalog", limit=200, offset=0)
    preview = step("catalog", limit=1, preview_ids=[second["lut_id"]])
    install = step("install", lut_id=second["lut_id"], revision_id="rev-2")
    old_file, new_file = {"b64": b64(old)}, {"b64": b64(new)}

    def single(**overrides: Any) -> dict[str, Any]:
        return step("routes", **{catalog_path: catalog([{**first, "package_url": "luts/packages/old.zip", **overrides}]),
                                 "/luts/packages/old.zip": old_file})

    install_first = step("install", lut_id=" official/test-lut ", revision_id="rev-1")
    errors = [
        run_scenario(f"package download: {label}", [
            single(), step("routes", **{"/luts/packages/old.zip": response}), install_first])
        for label, response in {
            "404": {"status": 404}, "503": {"status": 503}, "403": {"status": 403}, "network": "network",
            "short": {"b64": b64(old[:-1])}, "long": {"b64": b64(old + b"x")}, "different": {"b64": b64(bytes(len(old)))},
            "content-length": {"b64": b64(old), "headers": {"content-length": str(len(old) + 1)}},
            "invalid content-length": {"b64": b64(old), "headers": {"content-length": "x"}},
            "huge content-length": {"b64": b64(old), "headers": {"content-length": str(2 ** 40)}},
        }.items()
    ]
    bad_catalogs = [
        run_scenario(f"catalog response: {label}", [
            step("routes", **{catalog_path: response}), get, preview, install])
        for label, response in {
            "404": {"status": 404}, "401": {"status": 401}, "403": {"status": 403}, "500": {"status": 500},
            "429": {"status": 429}, "network": "network", "not json": {"b64": b64(b"<html>")},
            "not utf-8": {"b64": b64(b"\xff\xfe")}, "list": {"json": []}, "schema 2": {"json": {"schema_version": 2, "items": []}},
            "schema missing": {"json": {"items": []}}, "items missing": {"json": {"schema_version": 1}},
            "item types": {"json": {"schema_version": 1, "items": [1]}},
            "too many items": {"b64": b64(dumps({"schema_version": 1, "items": [{}] * 20001}))},
        }.items()
    ]
    return [
        run_scenario("browse, preview and install", [
            step("routes", **{catalog_path: catalog(listed), f"/luts/previews/{digest}.json": art,
                              "/luts/packages/new.zip": new_file, "/luts/packages/old.zip": old_file}),
            get, get, step("catalog", limit=2, offset=1), step("catalog", limit=0, offset=-5), step("catalog", limit=999, offset=99),
            step("catalog", limit=200, offset=0, channels=["community"]),
            step("catalog", limit=200, offset=0, channels=["official", "public"]),
            step("catalog", limit=200, offset=0, channels=["team"]), preview, preview,
            step("catalog", limit=3, preview_ids=["embedded", "missing", "id only", second["lut_id"]]),
            install, get, step("status"), step("displays"), step("advance", ms=2000), install,
            step("install", lut_id="embedded", revision_id="rev-1"), step("install", lut_id="missing", revision_id="rev-1"),
            step("install", lut_id=second["lut_id"], revision_id="rev-2", channels=["official"]),
            step("install", lut_id=" ", revision_id="rev-2"), step("install", lut_id="x", revision_id=""),
            step("status")]),
        run_scenario("preview requests", [
            step("routes", **{catalog_path: catalog(many)}),
            *[step("catalog", limit=1, preview_ids=value) for value in (
                [], ["x"] * 24, [f"lut-{i}" for i in range(25)], [""], ["a" * 128], ["a" * 129], ["😀" * 128])]]),
        run_scenario("preview checks", [
            step("routes", **{catalog_path: catalog([{**with_previews[3], "preview_sha256": wrong_digest}, with_previews[2]]),
                              f"/luts/previews/{wrong_digest}.json": wrong_art, f"/luts/previews/{digest}.json": wrong_art}),
            step("catalog", limit=1, preview_ids=["named"]), preview,
            step("routes", **{f"/luts/previews/{digest}.json": {"status": 404}}), preview,
            step("routes", **{f"/luts/previews/{digest}.json": "network"}), preview,
            step("routes", **{f"/luts/previews/{digest}.json": art}), preview,
            step("advance", ms=86_400_000), step("routes", **{f"/luts/previews/{digest}.json": "network"}), preview]),
        run_scenario("offline use of the cached catalog", [
            step("routes", **{catalog_path: catalog(listed), "/luts/packages/new.zip": new_file}), get,
            step("routes", **{catalog_path: "network"}),
            step("advance", ms=299_999), get, step("advance", ms=1), get, step("catalog", limit=1, offset=1, refresh=True), install,
            step("routes", **{catalog_path: {"status": 503}}), get, step("routes", **{catalog_path: {"status": 404}}), get,
            step("routes", **{catalog_path: {"status": 403}}), get, step("routes", **{catalog_path: {"json": {"schema_version": 2}}}), get,
            step("routes", **{catalog_path: {"b64": b64(b"{")}}), get,
            step("routes", **{catalog_path: catalog(listed[:1])}), get, get]),
        run_scenario("install from the second page", [
            step("routes", **{catalog_path: catalog(many), "/luts/packages/old.zip": old_file}),
            step("catalog", limit=200, offset=200), step("install", lut_id="lut-204", revision_id="r")]),
        run_scenario("duplicate identities use the first entry", [
            step("routes", **{catalog_path: catalog([
                {**first, "package_url": "luts/packages/old.zip"}, {**first, "package_url": "luts/packages/new.zip"}]),
                "/luts/packages/old.zip": old_file}), install_first]),
        *[run_scenario(f"catalog entry: {label}", [single(**fields), install_first]) for label, fields in {
            "no url": {"package_url": None}, "other origin": {"package_url": "https://evil.test/public/v1/luts/packages/a.zip"},
            "query": {"package_url": "luts/packages/a.zip?x=1"}, "other path": {"package_url": "materials/packages/a.zip"},
            "unsafe path": {"local_path": "../x.json"}, "no bytes": {"package_bytes": None}, "no sha256": {"package_sha256": None},
            "no content hash": {"content_hash": None}, "too large": {"package_bytes": 2 ** 28 + 1},
            "extension": {"local_path": "a.txt"}, "no local path": {"local_path": None},
        }.items()],
        *errors, *bad_catalogs,
    ]


# --- Cached pages of a dynamic registry ----------------------------------------------------------


def page_cases() -> dict[str, Any]:
    board = lut_board_preview(np.array([[5, 53, 71]], dtype=np.uint8), None, {})
    another = lut_board_preview(np.array([[50, 3, 1]], dtype=np.uint8), None, {})

    def row(lut_id: Any, revision: Any = "r1", display: Any = None) -> dict[str, Any]:
        return {"lut_id": lut_id, "revision_id": revision, "content_hash": f"h-{lut_id}-{revision}", "display": display}

    def page(body: Any, limit: Any = 2, offset: Any = 0, at: str = "2026-12-01T08:29:00+00:00") -> dict[str, Any]:
        return {"body": body, "params": [["channel", "official"], ["limit", str(limit)], ["offset", str(offset)]], "fetched_at": at}

    a, b, c = row("a", display=board), row("b"), row("c", display=another)
    bodies = [
        page([a, b]), page([a]), page([]), page([], offset=4), page({"luts": [a, b], "total_count": 3}),
        page({"items": [a], "total": 5, "offset": 0, "count": 1}), page({"items": [a], "offset": 1}), page({"items": [a], "count": 2}),
        page({"items": [a, b], "total": 1}), page({"items": [], "total": 0}, offset=3), page({"items": [a], "total": -1}),
        page({"items": [a], "total": "5"}), page({"items": [a], "total": True}), page({"items": [a], "total": 2.0}), page({"items": 5}),
        page({"items": [a], "offset": False}), page({"items": [a], "offset": 0.0}), page([a, b, c]), page([a], limit=0),
        page([a], limit=201), page([a], limit="x"), page([a], offset=-1), page([a], offset=" 1 "), {"body": [a]},
        {"body": [a], "params": None}, {"body": [a], "params": [["limit", "5"]]}, page(None), page("x"),
        page({"items": None, "luts": [a], "total": None, "total_count": 1}),
    ]
    sets = {
        "complete": [page([c], offset=2), page({"items": [a, b], "total": 3})],
        "overlap keeps the newest row": [page({"items": [row("b", "r2"), c], "total": 3}, offset=1), page({"items": [a, b], "total": 3})],
        "gap": [page({"items": [c], "total": 3}, offset=2)],
        "two totals": [page({"items": [a, b], "total": 3}), page({"items": [c], "total": 4}, offset=2)],
        "no total": [page([a, b])],
        "empty": [page([])],
        "none": [],
        "old art": [page({"items": [a, b], "total": 2}, at="2026-12-01T08:00:00+00:00")],
        "future art": [page({"items": [a, b], "total": 2}, at="2027-01-01T00:00:00+00:00")],
        "bad time": [page({"items": [a, b], "total": 2}, at="x")],
        "replaced": [page({"items": [row("a", "r2", {"lut_board_available": True}), b], "total": 2})],
        "two revisions": [page({"items": [a, row("a", "r2", another)], "total": 2})],
        "bad rows": [page({"items": [5, {"lut_id": "a"}], "total": 2})],
    }
    batches = {
        "none": [],
        "a and c": [{"body": {"previews": [a, c]}, "fetched_at": "2026-12-01T08:29:30+00:00"}],
        "old": [{"body": {"previews": [a, c, row("b", display=board)]}, "fetched_at": "2026-12-01T01:00:00+00:00"}],
        "listing body": [{"body": {"items": [a, 5, c]}, "fetched_at": "2026-12-01T08:29:30+00:00"}],
    }

    def source(payloads: list[dict[str, Any]]) -> Any:
        def related(*, max_age_seconds: float | None = None):
            for payload in payloads:
                if max_age_seconds is None or registry_catalog_cache.snapshot_is_recent(payload, max_age_seconds):
                    yield json.loads(json.dumps(payload))
        return SimpleNamespace(url=BASE + "/luts/catalog", related_payloads=related)

    def parsed(snapshot: dict[str, Any]) -> Any:
        result = sync._catalog_page(snapshot)
        return None if result is None else {"offset": result.offset, "rows": result.rows, "total": result.total}

    def sliced(pages: list[Any], offset: int, limit: int) -> Any:
        response = sync._cached_catalog_slice(source(pages), offset, limit)
        return None if response is None else {
            "body": response.json(), "cached": response.headers["x-lumina-catalog-cached"],
            "fetched_at": response.headers["x-lumina-catalog-fetched-at"]}

    live = {"none": None, "c": [c], "a r3": [row("a", "r3", another)]}
    full = [row(f"p{i}", display=board) for i in range(30)]
    config = sync.LutRegistryConfig(BASE, ("official", "community"), None)
    reset()
    return {
        "pages": [{"input": body, "value": parsed(body)} for body in bodies],
        "slices": [{"set": name, "offset": offset, "limit": limit, "value": sliced(pages, offset, limit)}
                   for name, pages in sets.items() for offset, limit in ((0, 2), (1, 2), (2, 200), (5, 1))],
        "covered": [{"spans": spans, "totals": totals, "value": sync._catalog_fully_covered(spans, set(totals))}
                    for spans, totals in (([], []), ([], [0]), ([(0, 2)], [2]), ([(2, 3), (0, 2)], [3]), ([(0, 1), (2, 3)], [3]),
                                          ([(0, 5), (1, 2)], [5]), ([(0, 5)], [4]), ([(0, 5)], [5, 6]), ([(1, 5)], [5]))],
        "previews": [{"set": name, "batch": batch, "offline": offline, "live": live_name, "wanted": wanted,
                      "value": sync._cached_previews(source(pages), source(batches[batch]), set(wanted),
                                                     offline=offline, live_rows=live[live_name])}
                     for name, pages in sets.items() for batch in batches for offline in (False, True)
                     for live_name in live for wanted in (["a"], ["a", "c"])
                     if live_name == "none" or offline],
        "preview_rows": [{"body": body, "wanted": wanted, "value": sync._preview_rows(body, set(wanted))}
                         for body, wanted in (
                             ({"previews": [a, b, c]}, ["a", "b", "c"]), ({"items": [a, a]}, ["a"]), ([a, 1, None, {}], ["a"]),
                             ({"previews": None, "items": [a]}, ["a"]), (None, ["a"]), (full, [f"p{i}" for i in range(30)]),
                             ([row("a", 5, board), row("", "x", board), {**a, "content_hash": ""}], ["a", ""]))],
        "responses": [{"payload": payload, "offset": offset, "set": name,
                       **outcome(lambda: sync._normalize_catalog_response(
                           payload, config, offset=offset, offline_pages=None if name is None else source(sets[name])))}
                      for payload in ([a, 5, b], [], {"luts": [a]}, {"items": 5}, {"items": [a], "total": 9}, {"total_count": 4},
                                      {"items": [a], "total": None, "total_count": 7}, "x", None)
                      for offset in (0, 3) for name in (None, "complete", "no total", "gap")],
        "groups": [{"channels": channels, "previews": previews, "value": sync._snapshot_group(tuple(channels), previews=previews)}
                   for channels in (["official", "community"], ["b", "a", "b"], ["中"]) for previews in (False, True)],
        "sets": sets, "batches": batches, "live": live,
    }


def main() -> None:
    shutil.rmtree(OUT, ignore_errors=True)
    shutil.rmtree(WORK, ignore_errors=True)
    WORK.mkdir(parents=True)
    reset()
    save_json(OUT / "pure.json", pure_cases())
    save_json(OUT / "payloads.json", payload_cases())
    save_json(OUT / "packages.json", package_cases())
    save_json(OUT / "pages.json", page_cases())
    save_json(OUT / "scenarios.json", scenarios())
    write_manifest(OUT, source="Generated by gen_registry_lut.py with self-made data", license="AGPL-3.0-only")


if __name__ == "__main__":
    main()
