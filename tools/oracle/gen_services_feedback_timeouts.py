# SPDX-License-Identifier: AGPL-3.0-only
"""Shows which steps of an upload upstream's timeouts limit.

    tools/oracle/run.sh python tools/oracle/gen_services_feedback_timeouts.py

The real `_post_bundle` and httpx send one 8 MiB attachment to a socket server on 127.0.0.1, with
LUMINA_FEEDBACK_SERVER_TIMEOUT_S=1. Only the result, and whether the request took longer than 1.5 times this
setting, are saved, because exact times differ between runs.

`unanswered` connects to a port that is bound but not listening. Here macOS does not answer for at
least the one second of this test. With a setting of 60, it refused the connection before the 15 second limit, so
NOT CONFIRMED: that limit was only checked as a setting (`env.json`), not by waiting for it. `closed_port` connects
to a port that was just closed.
"""
from __future__ import annotations

import asyncio
import os
import socket
import threading
import time

from oracle_common import DATA, FIXTURES, deterministic, save_json

deterministic()

import api.feedback_hosted as hosted

SETTING = 1.0
SIZE = 8 * 1024 * 1024
TICKET = "LUM-202605-0123abcd"
WORK = DATA / "services_feedback_timeouts" / TICKET
BODY = b'{"status": "received"}'
HEAD = b"HTTP/1.1 201 Created\r\nContent-Type: application/json\r\nContent-Length: %d\r\n\r\n" % len(BODY)


def read_request(connection: socket.socket, pause_s: float) -> None:
    """Read the whole request. Wait after every 256 KiB."""
    received = b""
    while b"\r\n\r\n" not in received:
        received += connection.recv(4096)
    head, rest = received.split(b"\r\n\r\n", 1)
    length = next(int(line.split(b":")[1]) for line in head.split(b"\r\n") if line.lower().startswith(b"content-length"))
    remaining, pause_at = length - len(rest), 256 * 1024
    while remaining > 0:
        data = connection.recv(min(65536, remaining))
        if not data:
            return
        remaining -= len(data)
        pause_at -= len(data)
        if pause_s and pause_at <= 0:
            pause_at += 256 * 1024
            time.sleep(pause_s)


def serve(kind: str, connection: socket.socket, stop: threading.Event) -> None:
    try:
        with connection:
            if kind == "upload_stalls":  # reads nothing
                stop.wait()
                return
            read_request(connection, 0.15 if kind == "slow_upload" else 0)
            if kind == "no_response":
                stop.wait()
                return
            connection.sendall(HEAD)
            if kind == "slow_response":
                for index in range(len(BODY)):
                    time.sleep(0.15)
                    connection.sendall(BODY[index:index + 1])
                return
            if kind == "response_stalls":
                connection.sendall(BODY[:5])
                stop.wait()
                return
            connection.sendall(BODY)
    except OSError:
        pass  # the client closed the connection


async def upload(port: int, bundle: hosted.TicketBundle) -> dict:
    client = hosted._build_http_client(timeout=hosted._timeout(), transport=None, trust_env=False)
    start = time.monotonic()
    try:
        async with client:
            receipt = await hosted._post_bundle(client, f"http://127.0.0.1:{port}", bundle, {})
        result = {"receipt": receipt}
    except Exception as exc:  # noqa: BLE001
        result = {"error": type(exc).__name__}
    elapsed = time.monotonic() - start
    return {**result, "longer_than_1.5_settings": elapsed > 1.5 * SETTING}


def run(kind: str, bundle: hosted.TicketBundle) -> dict:
    stop = threading.Event()
    with socket.socket() as listener:
        listener.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 65536)
        listener.bind(("127.0.0.1", 0))
        port = listener.getsockname()[1]
        if kind == "closed_port":
            listener.close()
        if kind in {"closed_port", "unanswered"}:  # not listening
            return {"name": kind, **asyncio.run(upload(port, bundle))}
        listener.listen()

        def accept() -> None:
            connection, _address = listener.accept()
            serve(kind, connection, stop)

        thread = threading.Thread(target=accept, daemon=True)
        thread.start()
        try:
            return {"name": kind, **asyncio.run(upload(port, bundle))}
        finally:
            stop.set()
            thread.join(10)


def main() -> None:
    os.environ[hosted.ENV_FEEDBACK_SERVER_TIMEOUT_S] = str(SETTING)
    WORK.mkdir(parents=True, exist_ok=True)
    (WORK / "original.png").write_bytes(bytes(SIZE))
    bundle = hosted.build_ticket_bundle(WORK, {"ticket_id": TICKET})
    kinds = ("normal", "slow_upload", "upload_stalls", "no_response", "slow_response", "response_stalls",
             "closed_port", "unanswered")
    results = [run(kind, bundle) for kind in kinds]
    save_json(FIXTURES / "services" / "feedback" / "timeouts.json", {
        "setting_s": SETTING, "bytes": SIZE, "results": results,
    })


main()
