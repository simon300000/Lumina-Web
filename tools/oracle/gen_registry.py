# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for the public catalog layer: core/resource_sources.py, public_resources.py, public_catalog.py,
registry_transport.py, registry_catalog_cache.py, api/routers/resources.py and api/material_sync_scheduler.py.

All catalogs, previews and activity files are made here and served by ``httpx.MockTransport``. Run with
``tools/oracle/run.sh python tools/oracle/gen_registry.py``. It only writes new temporary directories (below
build/oracle) and replaces its own files in tests/fixtures/registry. It deletes nothing.

Results are stored as text: ``json.dumps(value, sort_keys=True)``, so that int and float stay different. Results of
more than 20,000 characters are stored as their SHA-256.
"""
from __future__ import annotations

import os
import tempfile
from pathlib import Path

from oracle_common import FIXTURES, deterministic, save_json, write_manifest

# The browser version has no environment variables, so the original must run without them too.
for _name in list(os.environ):
    if _name.startswith("LUMINA_") and any(word in _name for word in ("REGISTRY", "CATALOG", "MATERIAL_SYNC")):
        del os.environ[_name]
WORK = Path(tempfile.mkdtemp(prefix="registry-"))  # run.sh puts TMPDIR below build/oracle/data.
os.environ["LUMINA_MATERIALS_DIR"] = str(WORK / "materials")
os.environ["LUMINA_CUSTOM_LUT_DIR"] = str(WORK / "lut-preset/Custom")
os.environ["LUMINA_CLOUD_LUT_DIR"] = str(WORK / "lut-preset/Cloud")
os.environ["LUMINA_SETTINGS_PATH"] = str(WORK / "settings/user_settings.json")

import asyncio
import base64
import hashlib
import json
import warnings
from datetime import datetime, timedelta, timezone
from typing import Any, Callable

import httpx

deterministic()
warnings.simplefilter("ignore")

from api import material_sync_scheduler as scheduler
from api.app import create_app
from core import (
    public_catalog, public_resources, registry_catalog_cache, registry_transport, resource_seed, resource_sources,
)

OUT = FIXTURES / "registry"
START = datetime(2026, 12, 1, 8, 30, 0, 123000, tzinfo=timezone.utc)
GENERATED_AT = "2026-11-30T00:00:00Z"
MIB8 = 8 * 1024 * 1024
clock = START
sleeps: list[float] = []


class FakeDatetime(datetime):
    @classmethod
    def now(cls, tz=None):
        return clock


for _module in (public_catalog, registry_catalog_cache, resource_seed):
    _module.datetime = FakeDatetime
registry_transport.sleep = sleeps.append
counter = 0


def new_dir(name: str) -> Path:
    """A directory that did not exist before."""
    global counter
    counter += 1
    path = WORK / f"{name}-{counter}"
    path.mkdir()
    return path


def pack(value: Any) -> Any:
    text = json.dumps(value, sort_keys=True)
    return text if len(text) <= 20_000 else {"length": len(text), "sha256": hashlib.sha256(text.encode()).hexdigest()}


def outcome(fn: Callable[[], Any]) -> dict[str, Any]:
    try:
        return {"value": pack(fn())}
    except Exception as exc:
        assert str(WORK) not in str(exc), exc
        return {"error": type(exc).__name__, "message": str(exc).encode("utf-8", "backslashreplace").decode()}


def canonical_sha(body: Any) -> str:
    text = json.dumps(body, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(text.encode("utf-8", "replace")).hexdigest()


# --- Addresses -----------------------------------------------------------------------------------

ADDRESSES = [
    "https://mirror.test", "https://mirror.test/", "https://mirror.test/public/v1///", "  https://mirror.test/a/  ",
    "　https://mirror.test/a\x85", "https://MIRROR.Test/Public", "HTTPS://mirror.test/a", "https://mirror.test:443/a",
    "https://mirror.test:8443", "https://mirror.test:", "https://mirror.test:0", "https://mirror.test:65535",
    "https://mirror.test:65536", "https://mirror.test:abc", "https://mirror.test:-1", "https://mirror.test:+80",
    "https://mirror.test:８０", "https://mirror.test:80:90", "https://mirror.test: 80", "https://:80/a", "https://",
    "https:///a", "https:/a", "https:a", "//mirror.test/a", "mirror.test/a", "/a", "", " ", "/", "https", ":", "://x",
    "http://mirror.test/a", "http://localhost", "http://localhost:3000/a", "http://LOCALHOST/a", "http://localhost./a",
    "http://localhost.evil.test", "http://evil.test/localhost", "http://127.0.0.1", "http://127.0.0.1:8000/v1",
    "http://127.0.0.2", "http://127.1", "http://0.0.0.0", "http://[::1]", "http://[::1]:8080/a",
    "http://[0:0:0:0:0:0:0:1]/a", "http://[::2]", "http://[::1]x", "http://[::1", "http://::1]", "http://::1/a", "http://[]",
    "http://x[::1]", "https://[2001:db8::1]/a", "https://[2001:DB8::1]:443/a", "https://[2001:db8::1]:x/a",
    "https://[::ffff:1.2.3.4]", "https://[::01.2.3.4]", "https://[1.2.3.4]", "https://[x]", "https://[v1.a]", "https://[v1]",
    "https://[1::2::3]", "https://[00001::1]", "https://[fe80::1%eth0]", "ftp://mirror.test", "file:///a", "ws://mirror.test",
    "javascript:alert(1)", "data:text/plain,a", "https://user@mirror.test", "https://user:pass@mirror.test",
    "https://:pass@mirror.test", "https://@mirror.test", "https://:@mirror.test", "https://a@b@mirror.test",
    "https://mirror.test?x=1", "https://mirror.test/a?x", "https://mirror.test/a?", "https://mirror.test?",
    "https://mirror.test/a#b", "https://mirror.test/a#", "https://mirror.test/a?#", "https://mirror.test/?/",
    "https://mirror.test/a b", "https://mirror.test/a\tb", "https://mirror.test/a\nb", "https://mirror.test/a\rb",
    "https://mirror.test/a\x1cb", "https://mirror.test/a\x85b", "https://mirror.test/a\xa0b", "https://mirror.test/a b",
    "https://mirror.test/a​b", "https://mirror.test/a﻿b", "https://mirror.test/a\x00b", "https://mirror.test/a\x01b",
    "\x01https://mirror.test/a", "﻿https://mirror.test/a", "https://mir ror.test", "https://mirror.test/a%20b",
    "https://mirror.test/%2e%2e", "https://mirror%2etest", "https://mirror.test/a%", "https://mirror.test/a\\b",
    "https:\\\\mirror.test", "https://mirror.test\\@evil.test", "https://mirror.test/.", "https://mirror.test/..",
    "https://mirror.test/./a", "https://mirror.test/a/../b", "https://mirror.test/a/.", "https://mirror.test/.hidden/...",
    "https://mirror.test/a..b", "https://mirror.test/a/..;x", "https://mirror.test/a;x/..", "https://mirror.test/a;..",
    "https://mirror.test/a;", "https://mirror.test//a//b", "https://mirror.test/a:b", "https://mirror.test/a@b",
    "https://mirror.test/目录", "https://目录.test/a", "https://a℀b.test", "https://a／b.test", "https://a＠b.test",
    "https://mirror.test." , "https://-", "https://*.test", "https://mirror.test/" + "a" * 2028, "https://mirror.test/" + "a" * 2029,
    "https://mirror.test/" + "a" * 2028 + "/", " https://mirror.test/" + "a" * 2028 + " ",
    "https://mirror.test/" + "\U0001f600" * 2028, "https://mirror.test/" + "\U0001f600" * 2029,
]


def source_cases() -> dict[str, Any]:
    normalize = [{"args": [mode, url], **outcome(lambda: resource_sources.normalize_source(mode, url))}
                 for mode, url in [*(("mirror", url) for url in ADDRESSES),
                                   *((mode, url) for mode in ("default", "github") for url in ("", "https://mirror.test", "bad", None, 5)),
                                   *((mode, "https://mirror.test") for mode in ("", "Mirror", "mirror ", None, 1, True, 1.0, [], {})),
                                   *(("mirror", url) for url in (None, 5, 1.5, True, [], {}))]]

    mirror = {"schema_version": 1, "mode": "mirror", "mirror_url": "https://mirror.test/v1/"}
    valid = json.dumps(mirror)
    texts: list[str | None] = [
        None, valid, json.dumps({"schema_version": 1, "mode": "github", "mirror_url": ""}),
        json.dumps({"schema_version": 1, "mode": "default"}), json.dumps({**mirror, "extra": {"a": 1.0}}),
        valid + " " * (4096 - len(valid)), valid + " " * (4097 - len(valid)),
        # Fewer than 4,096 characters, but exactly 4,096 and 4,098 bytes.
        '{"schema_version": 1, "mode": "github", "x": "' + "中" * 1349 + 'a"}',
        '{"schema_version": 1, "mode": "github", "x": "' + "中" * 1350 + '"}',
        "", " ", "{", "[]", "5", "null", '"text"', "1.0", "true", "{}", "﻿" + valid, valid + "x", "{'mode': 1}", '{"schema_version": 1,}',
        '{"schema_version": 1, "schema_version": 2, "mode": "github"}', '{"schema_version": 2, "schema_version": 1, "mode": "github"}',
        '{"schema_version": 1, "mode": "github", "x": NaN}', "{\n  \"a\": 1,\n  b\n}",
        *[json.dumps({**mirror, "schema_version": value}) for value in (2, 0, "1", None, True, False, 1.0, 1.5, [1], {"a": 1}, 10 ** 20)],
        json.dumps({"mode": "github"}), json.dumps({"schema_version": 1}), json.dumps({"schema_version": 1, "mode": "mirror"}),
        *[json.dumps({**mirror, "mode": value}) for value in ("other", None, 1, 1.0, True, [], {}, ["mirror"])],
        *[json.dumps({**mirror, "mirror_url": value}) for value in ("http://mirror.test", "", None, 5, 1.0, True, [], {})],
        json.dumps({"schema_version": 1, "mode": "github", "mirror_url": None}), '{"__proto__": {"schema_version": 1, "mode": "github"}}',
        '{"schema_version": 1, "mode": "constructor"}',
    ]

    def stored() -> str | None:
        path = resource_sources.sources_path()
        return path.read_text(encoding="utf-8") if path.exists() else None

    def state() -> dict[str, Any]:
        return {
            "preferences": outcome(resource_sources.source_preferences),
            "effective": outcome(resource_sources.effective_preferences),
            "status": outcome(resource_sources.source_settings_status),
            "material_url": public_resources.material_registry_url(), "lut_url": public_resources.lut_registry_url(),
            "providers": [public_resources.resource_provider(family) for family in ("MATERIAL", "LUT")],
            "defaults": [public_resources.default_registry_url(family) for family in ("MATERIAL", "LUT")],
            "tokens": [public_resources.registry_read_token("MATERIAL"), public_resources.registry_read_token("LUT"),
                       public_resources.registry_read_token("LUT", "https://other.test")],
            "static": {url: public_resources.is_static_catalog(url) for url in (
                "", "/", public_resources.GITHUB_CATALOG_URL, public_resources.GITHUB_CATALOG_URL + "//",
                public_resources.LEGACY_GITHUB_CATALOG_URL,
                "https://mirror.test/v1", "https://mirror.test/v1/", "https://mirror.test", public_resources.PUBLIC_REGISTRY_URL)},
        }

    files = []
    for text in texts:
        os.environ["LUMINA_SETTINGS_PATH"] = str(new_dir("settings") / "user_settings.json")
        if text is not None:
            resource_sources.sources_path().write_text(text, encoding="utf-8")
        case: dict[str, Any] = {"text": text, "before": state(), "saves": []}
        for args in (("mirror", "http://bad.test"), ("mirror", " https://new.test/目录/ "), ("github", "https://ignored.test"), ("default",)):
            result = outcome(lambda: resource_sources.save_source_preferences(*args))
            case["saves"].append({"args": args, **result, "text": stored(), "after": state()})
        files.append(case)
    constants = {
        "PUBLIC_REGISTRY_URL": public_resources.PUBLIC_REGISTRY_URL,
        "PUBLIC_REGISTRY_FALLBACK_URL": public_resources.PUBLIC_REGISTRY_FALLBACK_URL,
        "PUBLIC_CHANNELS": public_resources.PUBLIC_CHANNELS, "GITHUB_CATALOG_URL": public_resources.GITHUB_CATALOG_URL,
        "public_catalog_url": public_resources.public_catalog_url(), "workshop_mirror_url": public_resources.workshop_mirror_url(),
    }
    return {"normalize": normalize, "files": files, "constants": constants}


# --- Transport and HTTP errors -------------------------------------------------------------------


def status_error(status: int, url: str = "https://mirror.test/a", headers: dict[str, str] | None = None) -> httpx.HTTPStatusError:
    try:
        httpx.Response(status, request=httpx.Request("GET", url), headers=headers).raise_for_status()
    except httpx.HTTPStatusError as exc:
        return exc
    raise AssertionError(status)


def make_error(spec: dict[str, Any]) -> Exception:
    name = spec["type"]
    if name == "HTTPStatusError":
        return status_error(spec["status"], headers=spec.get("headers"))
    builtin = {"ValueError": ValueError, "RuntimeError": RuntimeError, "OSError": OSError, "TimeoutError": TimeoutError}
    return (builtin.get(name) or getattr(httpx, name))(spec.get("text", "reason"))


def chain(specs: list[dict[str, Any]]) -> Exception:
    errors = [make_error(spec) for spec in specs]
    for outer, inner in zip(errors, errors[1:]):
        outer.__cause__ = inner
    return errors[0]


def transport_cases() -> dict[str, Any]:
    base = "https://mirror.test/public/v1"
    packages = [
        None, "", 5, 1.0, [], {}, True, "packages/a.zip", "luts/packages/a.zip", "/packages/a.zip", "/public/v1/packages/a.zip", "./packages/a.zip",
        "../v1/packages/a.zip", "../packages/a.zip", "packages/../luts/packages/a.zip", "packages/../catalog.json",
        "packages/", "packages", "packages//a.zip", "Packages/a.zip", "materials/packages/a.zip", "catalog.json",
        base + "/packages/a.zip", base + "//packages/a.zip", "HTTPS://MIRROR.test/public/v1/packages/a.zip",
        "https://mirror.test:443/public/v1/packages/a.zip", "https://mirror.test:/public/v1/packages/a.zip",
        "https://mirror.test:0/public/v1/packages/a.zip", "https://mirror.test:444/public/v1/packages/a.zip",
        "https://mirror.test:x/public/v1/packages/a.zip", "http://mirror.test/public/v1/packages/a.zip",
        "http://mirror.test:443/public/v1/packages/a.zip", "https://evil.test/public/v1/packages/a.zip",
        "//mirror.test/public/v1/packages/a.zip", "//evil.test/public/v1/packages/a.zip",
        "https://u@mirror.test/public/v1/packages/a.zip", "https://@mirror.test/public/v1/packages/a.zip",
        "packages/a.zip?x", "packages/a.zip?", "packages/a.zip#x", "packages/a.zip#", "packages/%2e%2e/a.zip", "packages/a%20b.zip",
        "packages\\a.zip", "packages/a b.zip", "packages/a\tb.zip", "packages/a\nb.zip", "packages/a;b.zip", "packages;x/a.zip",
        "packages/中.zip", " packages/a.zip", "packages/a.zip ", "\x01packages/a.zip", "packages/a/..", "packages/a/.",
        "packages/a/./b.zip", "ftp://mirror.test/public/v1/packages/a.zip", "data:a", "?x", "#x", "https://[::1", "https://[x]/a",
        "https://[1.2.3.4]/a", "https://[v1]/a", "https://a℀b/a",
    ]
    pairs = [(url, base, "https://target.test/x/") for url in packages]
    pairs += [(url, source, target) for url in ("packages/a.zip", "/packages/a.zip", "luts/packages/中;x.zip")
              for source, target in (("https://mirror.test", "https://mirror.test"), ("https://mirror.test/", "//"),
                                     ("http://127.0.0.1:8080/a//", ""), ("http://[::1]:8080/b/", "http://[::1]:8080/b/"),
                                     ("https://mirror.test/a;b/c;d", "https://mirror.test/a;b/c;d"),
                                     ("ftp://mirror.test/a", "x"), ("mirror.test/a", "x"), ("", "x"), ("https://u@mirror.test/a", "x"))]
    errors = [
        *[[{"type": "HTTPStatusError", "status": status}] for status in
          (304, 400, 401, 403, 404, 407, 408, 409, 410, 425, 428, 429, 430, 499, 500, 501, 503, 504, 511, 599)],
        *[[{"type": name}] for name in (
            "ValueError", "RuntimeError", "OSError", "TimeoutError", "HTTPError", "TransportError", "TimeoutException",
            "ConnectTimeout", "ReadTimeout", "NetworkError", "ConnectError", "ReadError", "RemoteProtocolError")],
        [{"type": "ValueError"}, {"type": "ReadError"}], [{"type": "RuntimeError"}, {"type": "ValueError"}, {"type": "ReadTimeout"}],
        [{"type": "ValueError"}, {"type": "HTTPStatusError", "status": 503}], [{"type": "ValueError"}, {"type": "HTTPStatusError", "status": 404}],
        [{"type": "ConnectError"}, {"type": "HTTPStatusError", "status": 404}], [{"type": "ConnectError"}, {"type": "ValueError"}],
        [{"type": "ConnectError"}, {"type": "TimeoutError"}], [{"type": "ValueError"}, {"type": "RuntimeError"}],
        [{"type": "HTTPStatusError", "status": 404}, {"type": "ReadError"}], [{"type": "HTTPStatusError", "status": 500}, {"type": "ValueError"}],
    ]
    plans: list[list[dict[str, Any] | None]] = [
        [None], [{"type": "ConnectError", "text": "first"}, None],
        [{"type": "ConnectError", "text": "first"}, {"type": "ReadError", "text": "second"}],
        [{"type": "ReadTimeout", "text": "first"}, {"type": "ValueError", "text": "second"}],
        [{"type": "ValueError", "text": "first"}, None], [{"type": "RuntimeError", "text": "first"}, None],
        [{"type": "TimeoutError", "text": "first"}, {"type": "TimeoutError", "text": "second"}],
        *[[{"type": "HTTPStatusError", "status": status}, None] for status in (404, 408, 429, 500, 503)],
        [{"type": "HTTPStatusError", "status": 503, "headers": {"Retry-After": "0"}}, None],
        [{"type": "HTTPStatusError", "status": 503, "headers": {"retry-after": ""}}, None],
        [{"type": "HTTPStatusError", "status": 429, "headers": {"Retry-After": "5"}}, None],
        [{"type": "HTTPStatusError", "status": 500}, {"type": "HTTPStatusError", "status": 429}, None],
    ]

    def read(plan: list[dict[str, Any] | None], retry: bool) -> dict[str, Any]:
        calls: list[str] = []
        sleeps.clear()

        def action(source: str) -> str:
            calls.append(source)
            spec = plan[len(calls) - 1]
            if spec is not None:
                raise make_error(spec)
            return f"result {len(calls)}"

        with httpx.Client(transport=httpx.MockTransport(lambda request: httpx.Response(200))) as client:
            result = outcome(lambda: registry_transport.read_with_fallback(
                client=client, primary=base, fallback=None, headers={}, channels=["official"], action=action, retry_primary=retry))
        return {"plan": plan, "retry": retry, **result, "calls": calls, "sleeps": list(sleeps)}

    urls = [
        "https://mirror.test", "https://mirror.test/a/catalog.json", "https://MIRROR.Test/A", "HTTPS://mirror.test/a", "https://mirror.test:443/a",
        "https://mirror.test:8443/a", "http://localhost:80/a", "http://[::1]:8080/a", "https://mirror.test//a//b",
        "https://mirror.test/目录/a", "https://mirror.test/a|b^c`d{e}f", "https://mirror.test/a'b\"c<d>e", "https://mirror.test/[a]!$&()*+,;=:@~_-",
        "https://目录.test/a", "https://mirror.test/\U0001f600",
    ]
    return {
        "valid_base": [{"url": url, "value": registry_transport._valid_base(url)} for url in ADDRESSES],
        "map_package_url": [{"args": list(args), **outcome(lambda: registry_transport.map_package_url(*args))} for args in pairs],
        "retryable": [{"chain": specs, "value": registry_transport._retryable(chain(specs))} for specs in errors],
        "read": [read(plan, retry) for plan in plans for retry in (True, False)],
        # Redirects with a Location header cannot be seen in a browser (`redirect: "error"`).
        "status_errors": [{"status": status, "message": str(status_error(status))}
                          for status in [*range(100, 200), *range(300, 601), 999]],
        "status_error_urls": [{"url": url, "message": str(status_error(404, url))} for url in urls],
    }


# --- Documents and scenarios ---------------------------------------------------------------------

routes: dict[str, list[dict[str, Any]]] = {}
requests: list[str] = []
on_request: Callable[[], Any] | None = None


class FailingStream(httpx.SyncByteStream):
    def __init__(self, data: bytes, error: Exception) -> None:
        self.data, self.error = data, error

    def __iter__(self):
        yield self.data
        raise self.error


def reply_bytes(reply: dict[str, Any]) -> bytes:
    if "b64" in reply:
        return base64.b64decode(reply["b64"])
    if "repeat" in reply:
        head, part, count, tail = reply["repeat"]
        return (head + part * count + tail).encode()
    return reply.get("text", "").encode()


def respond(request: httpx.Request) -> httpx.Response:
    """The last reply of a path is repeated."""
    global on_request
    url = str(request.url.copy_with(query=None))
    requests.append(url)
    assert "if-none-match" not in request.headers
    if on_request is not None:
        hook, on_request = on_request, None
        hook()
    replies = routes.get(url, [{"status": 404}])
    reply = replies.pop(0) if len(replies) > 1 else replies[0]
    failure = reply.get("fail")
    if failure == "connect":
        raise httpx.ConnectError(reply["reason"], request=request)
    if failure in ("read", "timeout"):
        error = (httpx.ReadError if failure == "read" else httpx.ReadTimeout)(reply["reason"], request=request)
        return httpx.Response(200, stream=FailingStream(reply_bytes(reply), error), request=request)
    return httpx.Response(reply.get("status", 200), content=reply_bytes(reply), headers=reply.get("headers"), request=request)


transport = httpx.MockTransport(respond)


def document(response: httpx.Response) -> dict[str, Any]:
    return {"body": response.json(), "cached": response.headers.get("x-lumina-catalog-cached") == "true",
            "fetched_at": response.headers.get("x-lumina-catalog-fetched-at")}


def run_scenario(name: str, steps: list[dict[str, Any]]) -> dict[str, Any]:
    """Every scenario has its own directories. `base` is fixed, so the web test clears its storage instead."""
    global clock
    clock = START
    routes.clear()
    directories = {"MATERIAL": new_dir("catalogs"), "LUT": new_dir("catalogs")}
    family_of = lambda suffix: "MATERIAL" if suffix.startswith("/materials/") else "LUT"
    out = []

    def cache_dir(step: dict[str, Any], family: str) -> Path | None:
        if step.get("use_cache", True) is False:
            return None
        return directories[family] / "public-previews" if step.get("previews") else directories[family]

    for step in steps:
        op = step["op"]
        requests.clear()
        sleeps.clear()
        base = step.get("base", BASE)
        if op == "advance":
            clock += timedelta(milliseconds=step["ms"])
            out.append(step)
            continue
        if op == "route":
            routes[BASE + step["path"]] = [dict(reply) for reply in step["replies"]]
            out.append(step)
            continue
        if op == "edit_cache":
            # Change the saved copy of a document. `body` is JSON text, or text that is not JSON.
            path = registry_catalog_cache.CatalogSnapshot(
                cache_dir(step, family_of(step["suffix"])), BASE, step["suffix"], []).path
            saved = json.loads(path.read_text(encoding="utf-8"))
            for key in ("url", "fetched_at"):
                if key in step:
                    saved[key] = step[key]
            if "body" in step:
                del saved["body"]
                text = json.dumps(saved, ensure_ascii=False)[:-1] + ', "body": ' + step["body"] + "}"
            else:
                text = json.dumps(saved, ensure_ascii=False)
            path.write_text(text, encoding="utf-8")
            out.append(step)
            continue
        with httpx.Client(transport=transport, follow_redirects=False) as client:
            if op == "read":
                result = outcome(lambda: document(public_catalog.read_document(
                    client, base, step["suffix"], cache_dir(step, family_of(step["suffix"])), refresh=step.get("refresh", False),
                    immutable=step.get("immutable", False), expected_sha256=step.get("sha256"))))
            elif op == "catalog":
                result = outcome(lambda: document(public_catalog.fetch_static_catalog(
                    client=client, primary=base, family=step["family"], channels=step["channels"],
                    params=[tuple(pair) for pair in step["params"]], cache_dir=cache_dir(step, step["family"]),
                    refresh=step.get("refresh", False))))
            elif op == "activity":
                result = outcome(lambda: public_catalog.snapshot_activity(
                    client=client, base=base, kind=step["kind"], ids=step["ids"],
                    cache_dir=directories["MATERIAL" if step["kind"] == "materials" else "LUT"]))
            else:
                raise AssertionError(op)
        out.append({**step, "expected": {**result, "requests": sorted(requests), "sleeps": list(sleeps)}})
    return {"name": name, "steps": out}


BASE = "https://mirror.test/public/v1"
MATERIALS = "/materials/catalog.json"
LUTS = "/luts/catalog.json"


def route(path: str, *replies: Any) -> dict[str, Any]:
    """A reply is a JSON value's text, bytes, or a complete reply."""
    def make(reply: Any) -> dict[str, Any]:
        if isinstance(reply, bytes):
            return {"b64": base64.b64encode(reply).decode()}
        return {"text": reply} if isinstance(reply, str) else reply
    return {"op": "route", "path": path, "replies": [make(reply) for reply in replies]}


def read(suffix: str = MATERIALS, **kwargs: Any) -> dict[str, Any]:
    return {"op": "read", "suffix": suffix, **kwargs}


def advance(seconds: float) -> dict[str, Any]:
    return {"op": "advance", "ms": round(seconds * 1000)}


def edit(suffix: str = MATERIALS, **kwargs: Any) -> dict[str, Any]:
    return {"op": "edit_cache", "suffix": suffix, **kwargs}


def catalog(family: str, params: Any = (), channels: Any = ("official", "community"), **kwargs: Any) -> dict[str, Any]:
    return {"op": "catalog", "family": family, "channels": list(channels), "params": [list(pair) for pair in params], **kwargs}


OFFLINE = {"fail": "connect", "reason": "Failed to fetch"}
BROKEN = {"fail": "read", "reason": "network error", "text": '{"schema'}
SLOW = {"fail": "timeout", "reason": "The read operation timed out", "text": '{"schema'}


def doc(**fields: Any) -> str:
    return json.dumps({"schema_version": 1, "generated_at": GENERATED_AT, **fields}, ensure_ascii=False)


def validation_scenarios() -> list[dict[str, Any]]:
    scenarios = []

    def single(name: str, suffix: str, reply: Any, **kwargs: Any) -> None:
        scenarios.append(run_scenario(name, [route(suffix, reply), read(suffix, **kwargs), read(suffix, **kwargs)]))

    for text in ("{}", "[]", "5", "null", '"x"', "1.0", "true", "", " ", "{", "nope", "{}x", '{"a":1,}', "﻿{}",
                 *[json.dumps({"schema_version": value, "materials": []}) for value in
                   (1, 1.0, True, "1", 2, 0, 1.5, None, [1], {"a": 1}, False)],
                 '{"schema_version":1e0,"materials":[]}', '{"schema_version":1,"schema_version":2,"materials":[]}',
                 '{"schema_version":2,"schema_version":1,"materials":[1],"materials":[]}',
                 '{"schema_version":1,"materials":[],"x":NaN}', '{"schema_version":1,"materials":[],"x":[-Infinity,Infinity]}',
                 '{"schema_version":1,"materials":[],"x":"\\ud800"}', '{"schema_version":1,"materials":[],"\\udfff":"\\ud83d\\ude00"}',
                 '{"schema_version":1,"materials":[],"x":1e400}', '{"schema_version":1,"materials":[],"x":"' + "\t" + '"}',
                 '{"schema_version":1,"materials":[],"__proto__":{"a":1}}', '{"schema_version":1,"__proto__":{"materials":[]}}',
                 '{"schema_version":1,"materials":[],"x":[1,1.0,-0.0,0.1,1e16,1e-7,12345678901234567890,1.5e300,-0]}'):
        single(f"root: {text[:60]!r}", MATERIALS, text)
    for suffix, key in ((MATERIALS, "materials"), (LUTS, "items"), ("/other/materials/catalog.json", "items")):
        for value in ([], [{}], [1], [None], [[]], [{}, "x"], [1.0], {}, None, 5, "x"):
            single(f"{suffix} {json.dumps(value)}", suffix, doc(**{key: value}))
        single(f"{suffix} missing rows", suffix, doc())
        single(f"{suffix} other key", suffix, doc(**{"items" if key == "materials" else "materials": []}))
    single("unchecked suffix", "/other.json", doc(items=5))
    single("suffix without a slash", "/xcatalog.json", doc(items=5))
    for count in (20_000, 20_001):
        single(f"{count} rows", LUTS, {"repeat": ['{"schema_version":1,"items":[', "{},", count - 1, "{}]}"]})
        single(f"{count} activity rows", "/luts/activity.json", {"repeat": [
            '{"schema_version":1,"items":[', '{"resource_id":"","likes":0,"saves":0,"downloads":0,"revisions":[]},', count - 1,
            '{"resource_id":"","likes":0,"saves":0,"downloads":0,"revisions":[]}]}']})

    good = {"resource_id": "a", "likes": 1, "saves": 2, "downloads": 3, "revisions": [{"revision_id": "r", "content_hash": "c"}]}
    rows = [good, {**good, "resource_id": "", "likes": 0, "revisions": [], "x": 1.0}, {**good, "likes": 10 ** 20}]
    rows += [{**good, "resource_id": value} for value in (None, 1, 1.0, [])]
    rows += [{**good, name: value} for name in ("likes", "saves", "downloads") for value in (-1, 1.0, 1.5, True, False, "1", None, [])]
    rows += [{**good, "revisions": value} for value in (
        None, {}, "x", [1], [None], [{}], [{"revision_id": "r"}], [{"content_hash": "c"}],
        [{"revision_id": 1, "content_hash": "c"}], [{"revision_id": "r", "content_hash": None}],
        [{"revision_id": "", "content_hash": "", "x": 5}], [{"revision_id": "r", "content_hash": "c"}, []])]
    rows += [{key: value for key, value in good.items() if key != name} for name in good]
    for row in rows:
        single(f"activity row {json.dumps(row)}", "/materials/activity.json", doc(items=[good, row]))
    single("activity rows in materials", "/materials/activity.json", doc(materials=[good]))

    # Encodings, like json.loads(bytes).
    text = doc(materials=[{"channel": "official", "name": "中文 \U0001f600"}])
    for encoding in ("utf-8", "utf-8-sig", "utf-16", "utf-16-le", "utf-16-be", "utf-32", "utf-32-le", "utf-32-be"):
        single(f"encoding {encoding}", MATERIALS, text.encode(encoding))
    single("encoding UTF-16 BE with BOM", MATERIALS, b"\xfe\xff" + text.encode("utf-16-be"))
    single("encoding UTF-32 BE with BOM", MATERIALS, b"\x00\x00\xfe\xff" + text.encode("utf-32-be"))
    for data in (b"5", b"55", b"5\x00", b"\x005", b"\xff\xfe", b"\xef\xbb\xbf", b"\xef\xbb\xbf\xef\xbb\xbf{}", b"\xff\xfe\xff\xfe{\x00}\x00",
                 b"\x00", b"\x00\x00\x00\x00", b"{\x00}", b"{\x00}\x00\x00", b"\x00\x00\x00", b"\xff\xfe\x00\x00", b"{}\x00\x00"):
        single(f"encoding short {data!r}", MATERIALS, data)
    quoted = lambda data: b'{"schema_version":1,"materials":[],"x":"a\xc3\xa9' + data + b'b"}'
    for data in (b"\xff", b"\x80", b"\xc3", b"\xc0\x80", b"\xc1\xbf", b"\xe4\xb8", b"\xe4\xb8\xad\xb8", b"\xe0\x80\x80", b"\xe0\xa0",
                 b"\xed\xa0\x80", b"\xed\xbf\xbf", b"\xed\xa0\xbd\xed\xb8\x80", b"\xed\xa0", b"\xf0\x9f\x98", b"\xf0\x9f", b"\xf0\x80\x80\x80",
                 b"\xf4\x90\x80\x80", b"\xf5\x80\x80\x80", b"\xf0\x9f\x98\x80", b"\xfe", b"\xe4b\xff"):
        single(f"invalid UTF-8 {data!r}", MATERIALS, quoted(data))
        single(f"invalid UTF-8 with BOM {data!r}", MATERIALS, b"\xef\xbb\xbf" + quoted(data))
    for data in (b"\xc3", b"\xe4\xb8", b"\xf0\x9f\x98", b"\xe4", b"\xf0"):
        single(f"truncated UTF-8 {data!r}", MATERIALS, quoted(b"")[:-3] + data)
    for order, high, low in (("utf-16-le", b"\x3d\xd8", b"\x00\xde"), ("utf-16-be", b"\xd8\x3d", b"\xde\x00")):
        for bom in (b"", b"\xff\xfe" if order == "utf-16-le" else b"\xfe\xff"):
            head, tail = ('{"schema_version":1,"materials":[],"x":"a').encode(order), 'b"}'.encode(order)
            for middle in (high, low, low + high, high + high + low, high + low):
                single(f"{order} {bom!r} {middle!r}", MATERIALS, bom + head + middle + tail)
            single(f"{order} {bom!r} odd length", MATERIALS, bom + head + tail + b" ")
            single(f"{order} {bom!r} ends with a high surrogate", MATERIALS, bom + head + high)
    for order in ("utf-32-le", "utf-32-be"):
        end = "little" if order == "utf-32-le" else "big"
        bom = (0xFEFF).to_bytes(4, end)
        head, tail = ('{"schema_version":1,"materials":[],"x":"a').encode(order), 'b"}'.encode(order)
        for prefix in (b"", bom):
            for code in (0xD800, 0x110000, 0xFFFFFFFF):
                single(f"{order} {prefix!r} {code:x}", MATERIALS, prefix + head + code.to_bytes(4, end) + tail)
            for size in (1, 2, 3):
                single(f"{order} {prefix!r} extra {size}", MATERIALS, prefix + head + tail + b" " * size)

    # Checksums of the canonical JSON.
    preview = "/luts/previews/x.json"
    for body in ({"schema_version": 1, "b": 1.0, "a": [1, 1.5e-7, 1e16, 1e22, -0.0, 0.1, 10 ** 20, True, None]},
                 {"schema_version": 1.0, "中文": "\U0001f600é \x7f\"\\\n\t\x01/", "ﬁ": 1, "\U0001f600": 2, "a": {"c": 1, "B": 2, "": 3}},
                 {"schema_version": True, "10": 1, "9": 2, "a": {"2": [], "1": {}}},
                 {"schema_version": 1, "x": float("nan"), "y": float("inf")}, {"schema_version": 1, "x": "a\ud800b"},
                 {"schema_version": 1, "x": "\ud83d😀\udc00", "y": "\U0001f600\udc00\udc01"}):
        text = json.dumps(body)
        for digest in (canonical_sha(body), canonical_sha(body).upper(), "0" * 64, "", canonical_sha({**body, "schema_version": 1})):
            single(f"checksum {text[:60]} {digest[:6]}", preview, text, sha256=digest)
    return scenarios


def cache_scenarios() -> list[dict[str, Any]]:
    first, second = doc(materials=[{"channel": "official", "v": 1.0}]), doc(materials=[{"channel": "official", "v": 2}])
    old = [route(MATERIALS, first), read()]
    result = [
        run_scenario("300 seconds", [
            route(MATERIALS, first, second), read(), advance(299.999), read(), advance(0.001), read(), read(), advance(300), read()]),
        run_scenario("manual refresh", [route(MATERIALS, first, second), read(), read(refresh=True), read(), advance(1), read(refresh=True)]),
        run_scenario("clock moved back", [route(MATERIALS, first, second), read(), advance(-0.001), read(), read()]),
        run_scenario("no cache", [route(MATERIALS, first, second, OFFLINE), read(use_cache=False), read(use_cache=False), read(use_cache=False), read()]),
        run_scenario("cache is not used without a cache directory", [*old, route(MATERIALS, OFFLINE), read(use_cache=False), read()]),
        run_scenario("immutable", [
            route("/luts/previews/x.json", doc(a=1.0), doc(a=2)), read("/luts/previews/x.json", immutable=True, previews=True), advance(10 ** 6),
            read("/luts/previews/x.json", immutable=True, previews=True), advance(-10 ** 7),
            read("/luts/previews/x.json", immutable=True, previews=True),
            read("/luts/previews/x.json", immutable=True, previews=True, refresh=True), read("/luts/previews/x.json")]),
        run_scenario("bases", [read(base=base) for base in (
            "", "x", "ftp://mirror.test", "https://u@mirror.test", "https://mirror.test?x", "https://mirror.test/%61", "https://mirror.test:x",
            "https://mirror.test/..", BASE, "http://mirror.test")]),
    ]
    # A failed refresh of an old document. There is no retry when there is a cached copy.
    failures: list[tuple[str, Any]] = [
        *[(f"status {status}", {"status": status}) for status in (400, 401, 403, 404, 408, 410, 429, 500, 502, 503, 504, 599)],
        ("503 with Retry-After", {"status": 503, "headers": {"Retry-After": "9"}}), ("offline", OFFLINE), ("broken body", BROKEN),
        ("slow body", SLOW), ("not JSON", "x"), ("empty", ""), ("invalid UTF-8", b'"\xff"'), ("schema", '{"schema_version":2,"materials":[]}'),
        ("rows", doc(materials=[1])), ("list", "[]"), ("NaN", '{"schema_version":1,"materials":[],"x":NaN}'),
        ("too large", {"repeat": ['{"schema_version":1,"materials":[],"x":"', "x", MIB8, '"}']}),
        ("too large and broken", {"repeat": ["", "x", MIB8 + 1, ""], "fail": "read", "reason": "network error"}),
        ("error page that is too large", {"status": 500, "repeat": ["", "x", MIB8 + 1, ""]}),
    ]
    for name, reply in failures:
        result.append(run_scenario(f"refresh fails: {name}", [
            *old, advance(301), route(MATERIALS, reply, second), read(), read(), read(refresh=True)]))
        result.append(run_scenario(f"no cached copy: {name}", [route(MATERIALS, reply, second), read(), read()]))
        result.append(run_scenario(f"no cached copy, fails twice: {name}", [route(MATERIALS, reply, reply, second), read(), read()]))
    result.append(run_scenario("second attempt is invalid", [route(MATERIALS, OFFLINE, "x", second), read(), read()]))
    result.append(run_scenario("second attempt is a 404", [route(MATERIALS, SLOW, {"status": 404}, second), read(), read()]))
    digest = canonical_sha(json.loads(doc(a=1.0)))
    for reply in (doc(a=1), OFFLINE, {"status": 503}):
        result.append(run_scenario(f"checksum of a new copy: {reply}", [
            route("/luts/previews/x.json", doc(a=1.0), reply), read("/luts/previews/x.json", sha256=digest),
            read("/luts/previews/x.json", sha256=digest, refresh=True), read("/luts/previews/x.json", sha256=digest)]))

    # A damaged copy is not used, also not when the download fails. The download is tried twice.
    damage: list[dict[str, Any]] = [
        {"body": "{"}, {"body": "x"}, {"body": ""}, {"body": "5"}, {"body": "null"}, {"body": "[]"}, {"body": '"x"'}, {"body": "{}"},
        {"body": '{"schema_version":2,"materials":[]}'}, {"body": '{"schema_version":1,"materials":[1]}'},
        {"body": '{"schema_version":1.0,"materials":[{"v":5.0}]}'}, {"body": '{"schema_version":1,"materials":[],"x":NaN}'},
        {"url": "https://other.test/materials/catalog.json"},
        *[{"fetched_at": value} for value in (
            "", "x", None, 5, 1.5, [], {}, "2026-12-01", "2026-12-01T08:30:00", "2026-12-01T08:30:00.123000", "2026-12-01T08:30:00Z",
            "2026-12-01 08:30:00+00:00", "2026-12-01T16:30:00+08:00", "2026-12-01T08:30+00:00", "2026-12-01T08:25:00.122+00:00",
            "2026-12-01T08:25:00.124+00:00", "2026-12-01T08:30:00.124+00:00", "20261201T083000Z", "2026-12-01T08:30:00.1234567+00:00",
            "Tue, 01 Dec 2026 08:30:00 GMT", "2026-12-32T08:30:00+00:00", "2026-W49-2T08:30:00+00:00")],
    ]
    for change in damage:
        result.append(run_scenario(f"damaged copy: {change}", [*old, edit(**change), route(MATERIALS, second), read(), read()]))
        result.append(run_scenario(f"damaged copy, offline: {change}", [*old, edit(**change), route(MATERIALS, OFFLINE), read(), read(refresh=True)]))
    result.append(run_scenario("damaged preview", [
        route("/luts/previews/x.json", doc(a=1.0)), read("/luts/previews/x.json", sha256=digest, immutable=True),
        edit("/luts/previews/x.json", body=doc(a=1)), read("/luts/previews/x.json", sha256=digest, immutable=True),
        edit("/luts/previews/x.json", body=doc(a=1)), route("/luts/previews/x.json", OFFLINE),
        read("/luts/previews/x.json", sha256=digest, immutable=True)]))

    # Documents near 8 MiB. Documents that are too large to be saved are still returned.
    head, tail = '{"schema_version":1,"x":"', '"}'
    sizes = [("8 MiB", [head, "x", MIB8 - len(head + tail), tail]), ("8 MiB + 1", [head, "x", MIB8 - len(head + tail) + 1, tail]),
             ("8 MiB - 100", [head, "x", MIB8 - len(head + tail) - 100, tail]), ("8 MiB - 300", [head, "x", MIB8 - len(head + tail) - 300, tail]),
             ("8 MiB of spaces", [head + tail, " ", MIB8 - len(head + tail), ""]), ("8 MiB of spaces + 1", [head + tail, " ", MIB8 - len(head + tail) + 1, ""]),
             ("quotes", [head, '\\"', 3_500_000, tail]), ("separators", ['{"schema_version":1,"x":[', "1,", 3_000_000, "1]}"]),
             ("escapes that become smaller", [head, "\\u00e9", 1_390_000, tail]), ("characters of three bytes", [head, "中", 2_796_000, tail])]
    for name, repeat in sizes:
        result.append(run_scenario(f"size: {name}", [route("/x.json", {"repeat": repeat}), read("/x.json"), read("/x.json")]))
    return result


def catalog_scenarios() -> list[dict[str, Any]]:
    material = lambda name, channel, **extra: {"material_id": name, "channel": channel, **extra}
    materials = [
        material("pla-1", "official", display={"name": "Basic PLA", "brand": "Straße", "ratio": 1.0}, compatibility={"printers": ["X1"]}, notes="hidden"),
        material("pla-2", "community", display={"name": "ΜΆΡΙΟΣ σς", "brand": "İstanbul ı I"}, lut_id=1.0),
        material("pla-3", "official", display="中文 材料　丝", compatibility=None),
        material("pla-4", "private", display={"name": "Basic"}), material("pla-5", None), {"material_id": "no channel"},
        material("PLA-6", "community", display={"a": True, "b": None, "c": 1e16, "d": 5e-324, "e": "\"quoted\\ \n"}),
        material("ﬁlament", "official", display=["ᾳ", "ŉ", "ẞ", "Ꭰ ꭰ", "ſ"]),
    ]
    materials_doc = doc(materials=materials)
    queries = ["", "  ", "basic", "BASIC pla", "pla　basic\x1c x1", "strasse", "STRAẞE", "σσ", "μάριος", "i̇stanbul", "istanbul", "ı", "i", "材料", "材料 丝",
               "hidden", "1.0", "1", "null", "true", "None", "\"lut_id\": null", "\"lut_id\":", "lut_id", "1e+16", "5e-324", "\\\"quoted\\\\", "\\n", "filament", "ﬁ", "αι",
               "ʼn", "ss", "ꭰ", "Ꭰ", "s", "display", "channel", "basic missing", "\x85", "​", "official"]
    steps = [route(MATERIALS, materials_doc)]
    steps += [catalog("MATERIAL", [("q", query)]) for query in queries]
    pages = [[], *[[("offset", value)] for value in ("0", "1", "-1", "+2", " 2 ", "1_0", "٢", "99", "", "x", "1.0", "0x1")],
             *[[("limit", value)] for value in ("0", "1", "2", "99", "-1", "-99", "", "x", " 1 ")],
             [("offset", "1"), ("limit", "2")], [("offset", "2"), ("limit", "-1")], [("offset", "1"), ("limit", "-3")], [("offset", "3"), ("limit", "-1")],
             [("offset", "1"), ("offset", "2"), ("limit", "1"), ("limit", "3")], [("offset", "x"), ("limit", "y")], [("q", "basic"), ("q", "中文")],
             [("q", "pla"), ("offset", "1"), ("limit", "1")], [("channel", "community")], [("offset", "99999999999999999999")], [("limit", "99999999999999999999")]]
    steps += [catalog("MATERIAL", params) for params in pages]
    steps += [catalog("MATERIAL", channels=channels) for channels in (
        ["official"], ["community"], ["community", "official"], ["official", "official"], [], ["private"], ["official", "public"], [""])]
    result = [run_scenario("search, pages and channels", steps)]
    for reply in (doc(materials=[{"channel": []}, {"channel": {}}, {"channel": 1}, {"channel": "official"}]), '{"schema_version":1.0,"materials":[]}',
                  '{"schema_version":1,"materials":[],"generated_at":1.0}', '{"schema_version":1,"materials":[{"channel":"official","x":"\\ud800"}]}',
                  '{"schema_version":1,"materials":[{"channel":"private","x":"\\ud800"}]}', '{"schema_version":1,"materials":[{"channel":"official"}],"x":NaN}',
                  '{"schema_version":1,"materials":[{"channel":"official","__proto__":{"display":"a"}}]}'):
        result.append(run_scenario(f"material rows: {reply[:80]}", [
            route(MATERIALS, reply), catalog("MATERIAL"), catalog("MATERIAL", use_cache=False), catalog("MATERIAL", [("q", "a")]),
            catalog("MATERIAL", [("q", "\ufffd")])]))
    result.append(run_scenario("families", [
        route(MATERIALS, materials_doc), route(LUTS, doc(items=[{"lut_id": "a", "channel": "official", "display": {"name": "Ü"}}])),
        catalog("MATERIAL", [("limit", "1")]), catalog("LUT"), catalog("LUT", [("q", "ü")])]))
    result.append(run_scenario("refresh, offline and errors", [
        route(MATERIALS, materials_doc), catalog("MATERIAL", [("limit", "1")]), route(MATERIALS, OFFLINE), catalog("MATERIAL", [("offset", "4")]),
        advance(300), catalog("MATERIAL", [("limit", "1")]), catalog("MATERIAL", [("limit", "1")], refresh=True),
        catalog("MATERIAL", [("limit", "1")], use_cache=False), route(MATERIALS, "x"), catalog("MATERIAL", [("limit", "1")])]))

    def art(name: Any, **extra: Any) -> dict[str, Any]:
        return {"schema_version": 1, "lut_id": name, "revision_id": "r", "content_hash": "c", "note": "中文 \U0001f600", "ratio": 1.0, **extra}

    def entry(body: dict[str, Any], **extra: Any) -> dict[str, Any]:
        return {"lut_id": body["lut_id"], "revision_id": "r", "content_hash": "c", "channel": "official", "preview_sha256": canonical_sha(body), **extra}

    def artwork(*bodies: dict[str, Any]) -> list[dict[str, Any]]:
        return [route(f"/luts/previews/{canonical_sha(body)}.json", json.dumps(body)) for body in bodies]

    def previews(*names: str, **kwargs: Any) -> dict[str, Any]:
        return catalog("LUT", [("preview_id", name) for name in names], **kwargs)

    a, b, c = art("a"), art("b"), art("c")
    listing = doc(items=[entry(b), entry(a), entry(c, channel="community"), entry(art("d"), channel="private"),
                         entry(art("no hash"), preview_sha256=None), entry(art("bad hash"), preview_sha256="A" * 64),
                         entry(art("line"), preview_sha256="a" * 64 + "\n"), entry(art("list"), preview_sha256=[]),
                         entry(art("missing"))])
    result.append(run_scenario("previews", [
        route(LUTS, listing), *artwork(a, b, c), previews("a"), previews("c", "a", "b", "a"), previews("d"), previews("x"), previews(""),
        previews("no hash", "bad hash", "line", "list", "a"), previews("missing"), previews("a", "missing"),
        previews("a", "c", channels=["community"]), catalog("LUT", [("q", "中文"), ("preview_id", "a")]),
        catalog("LUT", [("preview_id", "a"), ("offset", "x"), ("limit", "y")]), previews("a", use_cache=False)]))
    result.append(run_scenario("previews stay in the cache", [
        route(LUTS, listing), *artwork(a), previews("a"), route(LUTS, OFFLINE), route(f"/luts/previews/{canonical_sha(a)}.json", OFFLINE),
        advance(10 ** 6), previews("a"), previews("a", "b"), previews("a", refresh=True), previews("a", use_cache=False)]))
    result.append(run_scenario("preview limit", [
        route(LUTS, doc(items=[])), previews(*[str(index) for index in range(24)]), previews(*[str(index) for index in range(25)]),
        previews(*[str(index % 24) for index in range(30)])]))
    many = [art(f"lut-{index}") for index in range(24)]
    result.append(run_scenario("24 previews in catalog order", [
        route(LUTS, doc(items=[entry(body) for body in reversed(many)])), *artwork(*many), previews(*[body["lut_id"] for body in many])]))
    for name, changes in {
        "other lut": {"lut_id": "x"}, "other revision": {"revision_id": "x"}, "other hash": {"content_hash": "x"}, "null": {"content_hash": None},
        "number": {"revision_id": 1},
    }.items():
        result.append(run_scenario(f"preview identity: {name}", [
            route(LUTS, doc(items=[entry(b), entry(a, **{"preview_sha256": canonical_sha({**a, **changes})})])),
            *artwork(b, {**a, **changes}), previews("a"), previews("a", "b")]))
    # Python compares JSON values: 1 == 1.0 == True, and a missing field is None.
    for left, right in ((1, 1.0), (1, True), (0.0, False), (None, None), ([1, {"a": 1.0}], [1.0, {"a": True}]), ({"a": 1, "b": 2}, {"b": 2, "a": 1}),
                        ({"a": None}, {}), ("1", 1), ([1], [1, 1]), (10 ** 20, 1e20), (2 ** 53 + 1, float(2 ** 53)), (2 ** 53 + 1, 2 ** 53),
                        ([], {}), (0, None), ("", None)):
        body = art("a", content_hash=left)
        result.append(run_scenario(f"preview values {json.dumps([left, right])}", [
            route(LUTS, doc(items=[entry(body, content_hash=right)])), *artwork(body), previews("a")]))
    missing = {key: value for key, value in a.items() if key != "revision_id"}
    result.append(run_scenario("preview identity: missing on one side", [
        route(LUTS, doc(items=[entry(a, revision_id=None, preview_sha256=canonical_sha(missing))])), *artwork(missing), previews("a")]))
    result.append(run_scenario("preview identity: text that looks equal", [
        route(LUTS, doc(items=[{**entry(a), "lut_id": value} for value in (1, 1.0, True, None)])), previews("1", "True", "None", "null")]))
    result.append(run_scenario("preview ids that are not text", [route(LUTS, doc(items=[{**entry(a), "lut_id": []}])), previews("a")]))
    result.append(run_scenario("preview checksum", [
        route(LUTS, doc(items=[entry(a), entry(b)])), *artwork(a),
        route(f"/luts/previews/{canonical_sha(b)}.json", json.dumps({**b, "ratio": 1})), previews("a"), previews("a", "b"), previews("b", use_cache=False)]))
    for reply in (OFFLINE, {"status": 404}, {"status": 503}, "x", '{"schema_version":2}', "[]"):
        result.append(run_scenario(f"preview fails: {json.dumps(reply)}", [
            route(LUTS, doc(items=[entry(b), entry(a)])), *artwork(b), route(f"/luts/previews/{canonical_sha(a)}.json", reply),
            previews("a", "b"), previews("b")]))

    good = {"likes": 1, "saves": 2, "downloads": 3, "revisions": [{"revision_id": "r", "content_hash": "c", "extra": 1.0}]}
    activity = [{"resource_id": "a", **good, "hidden": 1}, {"resource_id": "b", **good, "likes": 10 ** 20}, {"resource_id": "a", **good, "liked": True}]
    ask = lambda *ids, kind="materials": {"op": "activity", "kind": kind, "ids": list(ids)}
    for kind in ("materials", "luts"):
        path = f"/{kind}/activity.json"
        result.append(run_scenario(f"{kind} activity", [
            route(path, doc(items=activity)), ask("a", kind=kind), ask("b", "a", "x", kind=kind), ask(kind=kind), advance(300),
            route(path, OFFLINE), ask("b", kind=kind), route(path, '{"schema_version":1,"items":[],"generated_at":1.0}'), ask("a", kind=kind),
            advance(300), route(path, doc(items=[{"resource_id": "a"}])), ask("a", kind=kind)]))
    result.append(run_scenario("activity without a date", [
        route("/luts/activity.json", json.dumps({"schema_version": 1, "items": activity})), ask("a", kind="luts"), ask("a", kind="other")]))
    return result


# --- Cache -----------------------------------------------------------------------------------------


def cache_cases() -> dict[str, Any]:
    global clock
    clock = START
    snapshot = registry_catalog_cache.CatalogSnapshot

    def plain(response: httpx.Response | None) -> Any:
        return None if response is None else document(response)

    stores = []
    for texts in (["{}"], ["[]"], ["[1.0, 1]"], ["5"], ["null"], ['"x"'], ["x"], [""], ['{"a":NaN}'], ['{"a":"\\ud800"}'], ['{"a":1}', "x"],
                  ['{"a":1}', "5"], ['{"a":1}', '{"a":2}'], ['{"a":1}', '{"a":"\\ud800"}'], ['{"a": 1.0, "a": 2.0}']):
        directory = new_dir("stores")
        item = snapshot(directory, BASE, "/x.json", [])
        rows = []
        for text in texts:
            clock += timedelta(milliseconds=1)
            item.store(httpx.Response(200, content=text.encode()))
            rows.append({"text": text, "now": outcome(lambda: plain(item.response(offline=False))),
                         "offline": outcome(lambda: plain(item.response(offline=True))),
                         "reopened": outcome(lambda: plain(snapshot(directory, BASE, "/x.json", []).response(offline=False))),
                         "other": [snapshot(directory, *args).payload is None for args in (
                             (BASE, "/y.json", []), (BASE + "/", "x.json", []), (BASE, "/x.json", [["a", "b"]]), (BASE + "x", "/x.json", []))]})
        stores.append(rows)

    # At most 32 documents per directory. The oldest are removed first.
    directory = new_dir("prune")
    names = [f"/{index}.json" for index in range(34)]
    prune = []

    def left(where: Path) -> list[str]:
        return [name for name in names if snapshot(where, BASE, name, []).payload is not None]

    def put(where: Path, name: str) -> None:
        item = snapshot(where, BASE, name, [])
        item.store(httpx.Response(200, content=b"{}"))
        # Whatever the resolution of the file system, every write is newer than the previous one.
        prune_time[0] += 1
        os.utime(item.path, ns=(prune_time[0] * 10 ** 9, prune_time[0] * 10 ** 9))

    prune_time = [1_700_000_000]
    for where, label in ((directory / "public-previews", "public-previews"), (directory, "")):
        for index, name in enumerate(names[:33] if not label else names[:3]):
            put(where, name)
            if not label and index == 31:
                # Saving again makes a document the newest one.
                put(where, names[0])
                prune.append({"dir": "", "put": names[0], "left": left(where)})
    prune.append({"dir": "", "put": names[32], "left": left(directory)})
    put(directory, names[33])
    prune.append({"dir": "", "put": names[33], "left": left(directory)})
    prune.append({"dir": "public-previews", "put": None, "left": left(directory / "public-previews")})

    clock = START
    recent = [{"payload": payload, "max_age": age, "value": registry_catalog_cache.snapshot_is_recent(payload, age)}
              for payload in ({}, *({"fetched_at": value} for value in (
                  None, 5, 1.5, [], "", "x", "2026-12-01T08:30:00.123000+00:00", "2026-12-01T08:30:00.123001+00:00", "2026-12-01T08:29:50.123000+00:00",
                  "2026-12-01T08:29:50.122999+00:00", "2026-12-01T08:29:50.123001+00:00", "2026-12-01T08:29:55", "2026-12-01", "2026-12-01T08:29:55Z", "2026-12-01T16:29:55+08:00",
                  "2026-12-01T08:29:55+00:00", "Tue, 01 Dec 2026 08:29:55 GMT", "2026-02-30T08:29:55+00:00")))
              for age in (10, 0, 10.5, 10 ** 9)]

    scopes = [("", [], None), ("", [], ""), (BASE, [], None), (BASE, ["official"], None), (BASE, ["official"], ""), (BASE, ["official"], "token"),
              (BASE, ["official", "community"], None), (BASE, ["community", "official"], None), (BASE, ["official", "official"], None),
              (BASE + "/", ["official"], None), (BASE, ["中", "\U0001f600", "ﬁ"], None), (BASE, ["ﬁ", "\U0001f600", "中"], None)]
    values = [registry_catalog_cache.catalog_source_scope(*args) for args in scopes]
    assert all(len(value) == 64 and set(value) <= set("0123456789abcdef") for value in values)
    denied = registry_catalog_cache.CatalogAccessDenied(403)
    return {
        "stores": stores, "prune": prune, "recent": recent,
        # The key is random, so only which scopes are equal can be compared.
        "scopes": {"args": [list(args) for args in scopes], "same_as": [values.index(value) for value in values]},
        "access_denied": {"message": str(denied), "status_code": denied.status_code, "runtime_error": isinstance(denied, RuntimeError)},
    }


# --- Router and scheduler --------------------------------------------------------------------------

httpx.Client._transport_for_url = lambda self, url: transport


def plain_scope(value: Any) -> Any:
    """`source_scope` uses a random key."""
    if isinstance(value, dict):
        return {key: "scope" if key == "source_scope" else plain_scope(item) for key, item in value.items()}
    return [plain_scope(item) for item in value] if isinstance(value, list) else value


def api_cases() -> list[dict[str, Any]]:
    global on_request, clock
    app = create_app()

    async def call(method: str, path: str, body: Any) -> dict[str, Any]:
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app, raise_app_exceptions=False), base_url="http://localhost:8000",
            headers={"X-Lumina-Contribution": "1"},
        ) as client:
            response = await client.request(method, "/api/resources" + path, **({} if body is None else {"json": body}))
        return {"status": response.status_code, "body": response.json()}

    def source(mode: Any, url: Any = "") -> tuple[str, str, dict[str, Any]]:
        return "PUT", "/source", {"mode": mode, "mirror_url": url}

    def check(kind: Any, url: Any) -> tuple[str, str, dict[str, Any]]:
        return "POST", "/source/check", {"kind": kind, "expected_url": url}

    github = public_resources.GITHUB_CATALOG_URL
    material_doc, lut_doc = doc(materials=[{"material_id": "a", "channel": "official"}]), doc(items=[{"lut_id": "a", "channel": "official"}])
    groups: list[tuple[str, list[Any]]] = [
        ("status and sources", [
            ("GET", "/status", None), source("mirror", " https://mirror.test/目录/ "), ("GET", "/status", None), source("mirror", "http://mirror.test"),
            source("mirror", "x" * 2048), source("mirror", "x" * 2049), source("mirror", "\U0001f600" * 2048), source("mirror"), source("other"),
            source(None), source("mirror", None), source("mirror", 5), source(1, []), ("PUT", "/source", {"mode": "github", "x": 1}), ("PUT", "/source", {}),
            ("PUT", "/source", []), ("PUT", "/source", {"mode": "github"}), ("GET", "/status", None), source("default"), ("GET", "/status", None),
            ("POST", "/source", {}), ("GET", "/source", None)]),
        ("settings of a newer version", [{"settings": '{"schema_version": 2, "mode": "mirror", "mirror_url": "https://mirror.test"}'},
                                         ("GET", "/status", None), source("github"), ("GET", "/status", None)]),
        ("damaged settings", [{"settings": "{"}, ("GET", "/status", None), source("github"), source("mirror", "x")]),
        ("large settings", [{"settings": " " * 4097}, ("GET", "/status", None), source("github")]),
        ("null mirror", [{"settings": '{"schema_version": 1, "mode": "mirror", "mirror_url": null}'}, ("GET", "/status", None), source("github")]),
        ("list mode", [{"settings": '{"schema_version": 1, "mode": []}'}, ("GET", "/status", None), source("github")]),
        ("check", [
            source("mirror", BASE), check("materials", ""), check("materials", BASE + "/"), check("other", BASE), check("luts", None), check("luts", "x" * 2049),
            ("POST", "/source/check", {}), ("POST", "/source/check", {"kind": "luts", "expected_url": BASE, "x": 1}),
            route(MATERIALS, material_doc), route(LUTS, lut_doc), check("materials", BASE), check("luts", BASE), advance(10),
            check("materials", BASE), check("luts", BASE), route(MATERIALS, OFFLINE), route(LUTS, OFFLINE), advance(10),
            check("materials", BASE), check("luts", BASE), route(MATERIALS, {"status": 503}), route(LUTS, {"status": 503}),
            check("materials", BASE), check("luts", BASE), route(MATERIALS, {"status": 403}), route(LUTS, {"status": 401}),
            check("materials", BASE), check("luts", BASE), route(MATERIALS, "x"), route(LUTS, doc(items=[5])),
            check("materials", BASE), check("luts", BASE)]),
        *[(f"check without a saved catalog: {json.dumps(reply)}", [
            source("mirror", BASE + path), route(path + MATERIALS, reply), route(path + LUTS, reply),
            check("materials", BASE + path), check("luts", BASE + path)])
          for path, reply in (("/offline", OFFLINE), ("/slow", SLOW), ("/missing", {"status": 404}), ("/busy", {"status": 429}))],
        *[(f"the source changes during the check of {kind}", [
            source("mirror", f"{BASE}/change-{kind}"), route(f"/change-{kind}{MATERIALS}", material_doc), route(f"/change-{kind}{LUTS}", lut_doc),
            {"change_source": "github"}, check(kind, f"{BASE}/change-{kind}"), check(kind, f"{BASE}/change-{kind}")]) for kind in ("materials", "luts")],
        ("offline collection", [
            *[("GET", f"/{kind}/catalog", None) for kind in ("materials", "luts", "other")],
            *[("POST", f"/{kind}/install", body) for kind in ("materials", "luts", "other")
              for body in ({"resource_id": " a ", "revision_id": "b"}, {"resource_id": " ", "revision_id": ""}, {"resource_id": "a"},
                           {"resource_id": 1, "revision_id": "b", "x": 1}, [])],
            *[("POST", f"/{kind}/restore", None) for kind in ("materials", "luts", "other")], ("GET", "/status", None)]),
    ]
    result = []
    for name, steps in groups:
        clock = START
        routes.clear()
        os.environ["LUMINA_SETTINGS_PATH"] = str(new_dir("settings") / "user_settings.json")
        out = []
        for step in steps:
            if isinstance(step, tuple):
                method, path, body = step
                requests.clear()
                reply = asyncio.run(call(method, path, body))
                assert str(WORK) not in json.dumps(reply), reply
                out.append({"op": "call", "method": method, "path": path, "request": body, **reply, "requests": list(requests)})
            elif "settings" in step:
                resource_sources.sources_path().write_text(step["settings"], encoding="utf-8")
                out.append({"op": "settings", "text": step["settings"]})
            elif "change_source" in step:
                on_request = lambda mode=step["change_source"]: resource_sources.save_source_preferences(mode)
                out.append({"op": "change_source", "mode": step["change_source"]})
            elif step["op"] == "advance":
                clock += timedelta(milliseconds=step["ms"])
                out.append(step)
            else:
                routes[BASE + step["path"]] = [dict(reply) for reply in step["replies"]]
                out.append(step)
        assert github == public_resources.default_registry_url("LUT")
        result.append({"name": name, "steps": out})
    return result


def scheduler_cases() -> dict[str, Any]:
    global clock
    logs: list[dict[str, Any]] = []

    class Log:
        def __getattr__(self, level: str) -> Callable[..., None]:
            return lambda message, extra=None: logs.append({"level": level, "message": message, "extra": extra})

    scheduler.log = Log()
    material_doc, lut_doc = doc(materials=[{"material_id": "a", "channel": "official"}] * 3), doc(items=[{"lut_id": "a", "channel": "official"}] * 2)
    runs = []

    def run(name: str, *replies: Any, busy: bool = False) -> None:
        global clock
        clock = START
        routes.clear()
        logs.clear()
        os.environ["LUMINA_SETTINGS_PATH"] = str(new_dir("settings") / "user_settings.json")
        base = f"{BASE}/{name.replace(' ', '-')}"  # Caches belong to one source.
        resource_sources.save_source_preferences("mirror", base)
        steps = []
        for materials, luts in replies:
            for suffix, reply in ((MATERIALS, materials), (LUTS, luts)):
                item = route(base.removeprefix(BASE) + suffix, reply)
                routes[BASE + item["path"]] = [dict(value) for value in item["replies"]]
            requests.clear()
            sleeps.clear()
            if busy:
                assert scheduler._REFRESH_LOCK.acquire(blocking=False)
            value = asyncio.run(scheduler.run_material_sync_refresh_once(reason=name))
            if busy:
                scheduler._REFRESH_LOCK.release()
            steps.append({"materials": route("", materials)["replies"], "luts": route("", luts)["replies"],
                          "value": pack(plain_scope(value)), "logs": list(logs), "requests": list(requests), "sleeps": list(sleeps)})
            logs.clear()
            clock += timedelta(seconds=400)
        runs.append({"name": name, "base": base, "busy": busy, "steps": steps})

    run("success", (material_doc, lut_doc), (OFFLINE, OFFLINE), (material_doc, "x"), (material_doc, lut_doc))
    run("already running", (material_doc, lut_doc), busy=True)
    for name, reply in {
        "offline": OFFLINE, "slow": SLOW, "missing": {"status": 404}, "denied": {"status": 403}, "busy": {"status": 429}, "server error": {"status": 503},
        "not json": "x", "bad schema": '{"schema_version":2}', "bad rows": doc(materials=[1], items=[1]), "invalid utf8": b"\xff",
        "nan": '{"schema_version":1,"materials":[],"items":[],"x":NaN}',
    }.items():
        run(f"materials {name}", (reply, lut_doc))
        run(f"luts {name}", (material_doc, reply))

    # The loop waits first, and starts the next wait after a run is done.
    os.environ["LUMINA_SETTINGS_PATH"] = str(new_dir("settings") / "user_settings.json")
    events: list[Any] = []

    async def fake_run(*, reason: str) -> None:
        events.append(["run", reason])

    async def start() -> None:
        real_sleep = asyncio.sleep

        async def fake_sleep(seconds: float) -> None:
            events.append(["sleep", seconds])
            if sum(event[0] == "sleep" for event in events) > 3:
                raise asyncio.CancelledError
            await real_sleep(0)

        original_run, scheduler.run_material_sync_refresh_once = scheduler.run_material_sync_refresh_once, fake_run
        scheduler.asyncio.sleep = fake_sleep
        try:
            tasks = scheduler.start_material_sync_auto_refresh_tasks()
            await asyncio.gather(*tasks, return_exceptions=True)
        finally:
            scheduler.asyncio.sleep = real_sleep
            scheduler.run_material_sync_refresh_once = original_run

    logs.clear()
    asyncio.run(start())
    schedule = {"events": events, "logs": list(logs), "startup": scheduler.material_sync_startup_refresh_enabled(),
                "interval_s": scheduler.material_sync_refresh_interval_s()}
    return {"runs": runs, "schedule": schedule}


def main() -> None:
    (WORK / "materials").mkdir(exist_ok=True)
    (WORK / "lut-preset").mkdir(exist_ok=True)
    save_json(OUT / "sources.json", source_cases())
    save_json(OUT / "transport.json", transport_cases())
    save_json(OUT / "scenarios.json", {
        "validation": validation_scenarios(), "cache": cache_scenarios(), "catalog": catalog_scenarios()})
    save_json(OUT / "cache.json", cache_cases())
    save_json(OUT / "api.json", api_cases())
    save_json(OUT / "scheduler.json", scheduler_cases())
    write_manifest(OUT, source="Generated by gen_registry.py with self-made data", license="AGPL-3.0-only")


if __name__ == "__main__":
    main()
