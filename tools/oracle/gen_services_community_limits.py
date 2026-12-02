# SPDX-License-Identifier: AGPL-3.0-only
"""Reference data for the time limits and the environment settings of the community code.

    tools/oracle/run.sh python tools/oracle/gen_services_community_limits.py

Requests of upstream code get a reply inside this process. `transfers` uses the real `httpx` with a server on
127.0.0.1 and limits of 0.5 seconds.

Comparison rules (written before any web result existed):
- `environment`: everything must be equal. The web version has no protected account storage (vault), so only
  settings that upstream also reports as unavailable have an equivalent.
- `timeouts`: the web version must use upstream's `read` limit for every part of the reply after the headers,
  and as its limit up to the headers for requests without a body. `fetch` has no separate `connect` limit
  and does not report upload progress. For requests with a body, the limit up to the headers is therefore an
  approximation and must never be smaller than `read`.
- `transfers`: the result (a status, a timeout, or another transport error, which is all that the community
  code distinguishes) must be equal, except for `upload_slow` and `upload_pause`. There, the web version
  may stop earlier or later. Its tests must state which one happens.
"""
from __future__ import annotations

import os
import socket
import threading
import time
from typing import Any
from unittest import mock

from oracle_common import FIXTURES, save_json, write_manifest

BASE = "http://127.0.0.1:9/api/material-registry/v1"
os.environ["LUMINA_CONTRIBUTION_REGISTRY_URL"] = BASE

import httpx

from api.services.community_vault import CommunityVault
from api.services.resource_contribution import ContributionConnection, ContributionError

OUT = FIXTURES / "services" / "community_limits"


def gen_timeouts() -> list[dict[str, Any]]:
    seen: list[dict[str, Any]] = []

    def reply(_self: httpx.HTTPTransport, request: httpx.Request) -> httpx.Response:
        seen.append(request.extensions["timeout"])
        return httpx.Response(200, json={})

    result = []
    with mock.patch.object(httpx.HTTPTransport, "handle_request", reply):
        for method, path, options in (
            ("POST", "/auth/studio/start", {}),
            ("GET", "/auth/studio/status", {}),
            ("POST", "/auth/studio/disconnect", {}),
            ("GET", "/me/material-submissions", {}),
            ("GET", "/me/resources/luts/activity", {"params": {"offset": 0}}),
            ("PUT", "/me/resources/luts/activity", {"json": {"a": 1}}),
            ("GET", "/me/material-submissions/a/archive", {"archive": True}),
            ("POST", "/me/material-submissions", {"files": {"archive": ("a.zip", b"1" * 1000, "application/zip")}}),
            ("POST", "/me/material-submissions/a/submit", {"json": {"print_images": ["x" * 1000]}}),
        ):
            ContributionConnection()._request(method, path, **options)
            result.append({"method": method, "path": path, **seen.pop()})
        with mock.patch.dict(os.environ, LUMINA_LUT_REGISTRY_URL=BASE):
            from core import public_resources

            with mock.patch.object(public_resources, "is_static_catalog", lambda _url: False):
                ContributionConnection().activity("luts", ["a"])
        result.append({"method": "GET", "path": "/resources/luts/activity", **seen.pop()})
    return result


def gen_environment() -> dict[str, Any]:
    good = "https://example.test/api/material-registry/v1"
    values = [
        None, "", " ", "\t\n", "0", "-1", "nan", "inf", "1", "off", "OFF", "false", "none", "disabled", "/", "///",
        good, good + "/", f"  {good}//  ", f"\t{good}\r\n", f"{good} /", f"/{good}", good.upper(), good + "?", good + "#",
        "HTTPS" + good[5:], "http" + good[5:], good.replace("example.test", ""), good.replace("example.test", "a:0"),
        good.replace("example.test", "a:99999"), good.replace("example.test", "a:x"), good.replace("example.test", ":1"),
        f"\x1c{good}\x1f", f"\x85{good}\xa0", f" {good}　", f"﻿{good}", f"{good}﻿", f"​{good}",
        good.replace("/api", "/%20/api"), good.replace("/api", "//api"), good + "%2F", "localhost" + good[20:],
    ]
    urls = []
    for value in values:
        with mock.patch.dict(os.environ):
            os.environ.pop("LUMINA_CONTRIBUTION_REGISTRY_URL", None)
            if value is not None:
                os.environ["LUMINA_CONTRIBUTION_REGISTRY_URL"] = value
            try:
                urls.append({"value": value, "status": ContributionConnection().status()})
            except ContributionError as error:
                urls.append({"value": value, "error": error.status, "message": str(error)})
            except ValueError as error:
                urls.append({"value": value, "error": type(error).__name__, "message": str(error)})
    vault = []
    url, token = "http://127.0.0.1:1/", "a" * 64
    for pair in (
        (None, None), ("", ""), (url, None), (None, token), (url, ""), (url, "0"), (url, "off"), (url, token.upper()),
        (url, f" {token}"), (url, token + "\n"), ("0", token), ("-1", token), ("nan", token), ("off", token), (" ", token),
        ("http://127.0.0.1/", token), ("http://127.0.0.1:0/", token), ("http://127.0.0.1:x/", token),
        ("http://127.0.0.1:1", token), ("https://127.0.0.1:1/", token), ("http://localhost:1/", token),
        ("http://example.test:1/", token), (url, token), (f" {url}", token),
    ):
        settings = dict(zip(("LUMINA_COMMUNITY_VAULT_URL", "LUMINA_COMMUNITY_VAULT_TOKEN"), pair))
        with mock.patch.dict(os.environ, {name: value for name, value in settings.items() if value is not None}):
            vault.append({"url": pair[0], "token": pair[1], "available": CommunityVault().available})
    return {"LUMINA_CONTRIBUTION_REGISTRY_URL": urls, "vault": vault}


SIZE = 16 * 1024 * 1024
LIMIT = 0.5
PAUSE = 1.5


def serve(name: str, server: socket.socket) -> None:
    client, _ = server.accept()
    with client:
        data = b""
        while b"\r\n\r\n" not in data:
            data += client.recv(65536)
        head, body = data.split(b"\r\n\r\n", 1)
        length = next((int(line.split(b":")[1]) for line in head.split(b"\r\n")
                       if line.lower().startswith(b"content-length:")), 0)
        received, marks = len(body), 0
        try:
            if name == "upload_pause":
                time.sleep(PAUSE)
            while received < length:
                chunk = client.recv(65536)
                if not chunk:
                    return
                received += len(chunk)
                if name == "upload_slow" and received // (1024 * 1024) > marks:
                    marks = received // (1024 * 1024)
                    time.sleep(LIMIT * 0.3)
            if name == "closed":
                return
            if name.startswith("no_answer"):
                time.sleep(PAUSE)
            if name == "late_answer":
                time.sleep(LIMIT * 0.5)
            client.sendall(b"HTTP/1.1 200 OK\r\nContent-Length: 6\r\n\r\n")
            for index in range(6):
                if name == "reply_slow":
                    time.sleep(LIMIT * 0.4)
                if name == "reply_pause" and index == 3:
                    time.sleep(PAUSE)
                client.sendall(b"x")
        except OSError:
            pass  # The client has stopped.


def gen_transfers() -> list[dict[str, Any]]:
    result = []
    for name, size in (
        ("ok", 0), ("ok", SIZE), ("upload_slow", SIZE), ("upload_pause", SIZE), ("no_answer", 0),
        ("no_answer_after_upload", SIZE), ("late_answer", 0), ("reply_slow", 0), ("reply_pause", 0),
        ("reply_pause", SIZE), ("closed", 0), ("refused", 0),
    ):
        server = socket.create_server(("127.0.0.1", 0))
        port = server.getsockname()[1]
        thread = threading.Thread(target=serve, args=(name, server), daemon=True)
        if name == "refused":
            server.close()
        else:
            thread.start()
        files = {"files": {"archive": ("a.zip", b"\0" * size, "application/zip")}} if size else {}
        started = time.monotonic()
        try:
            with httpx.Client(timeout=httpx.Timeout(LIMIT, connect=LIMIT), follow_redirects=False) as client:
                outcome = str(client.request("POST", f"http://127.0.0.1:{port}/", **files).status_code)
        except httpx.HTTPError as error:
            outcome = type(error).__name__
        result.append({"name": name, "body_bytes": size, "result": outcome})
        print(name, size, outcome, round(time.monotonic() - started, 2))
        if name != "refused":
            thread.join()
            server.close()
    return result


save_json(OUT / "timeouts.json", gen_timeouts())
save_json(OUT / "environment.json", gen_environment())
save_json(OUT / "transfers.json", {"limit_s": LIMIT, "pause_s": PAUSE, "cases": gen_transfers()})
write_manifest(OUT, source="made by this generator", license="AGPL-3.0-only", extra={"httpx": httpx.__version__})
