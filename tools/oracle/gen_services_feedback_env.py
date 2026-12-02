# SPDX-License-Identifier: AGPL-3.0-only
"""Reference results for every environment variable of the feedback code that the web version has.

    tools/oracle/run.sh python tools/oracle/gen_services_feedback_env.py

Comparison rules, fixed before the web results of these values were known: every value, log field and error must
be the same. Integers are saved as text because JavaScript numbers are not exact. Timeouts are in seconds, as text,
because "inf" is valid. Nothing is sent.
"""
from __future__ import annotations

import logging
import os
import shutil
from datetime import datetime, timedelta

from oracle_common import DATA, FIXTURES, deterministic, save_json

deterministic()

import api.feedback_assembler as assembler
import api.feedback_config as config
import api.feedback_hosted as hosted
from api.feedback_time import BEIJING_TZ, format_received_cst

NOW = datetime(2026, 5, 31, 23, 59, 59, 123000, tzinfo=BEIJING_TZ)
OUT = FIXTURES / "services" / "feedback" / "env.json"
WORK = DATA / "services_feedback_env"

# Every variable is read with every value.
VALUES = [
    None, "", " ", "\t\n", "0", "-0", "+0", " 0 ", "00", "1", " 7 ", "　7\xa0", "\x1c7\x1f", "007", "+5", "- 5",
    "--5", "-1", "-0.5", "0.0", "0.5", ".5", "5.", ".", "1.5", "1e3", "1E-3", "1e", "1_000", "1__0", "_1", "1_",
    "1_0.5_0", "1e1_0", "0x10", "nan", "NaN", "-nan", "inf", "+Infinity", "-inf", " inf ", "infinit", "off", " OFF ",
    "false", "False", " false ", "FALSE", "true", "none", "abc", "5s", "1,000", "１２", "٣", "\U0001d7d7",
    "²", "−" + "1", "﻿1", "5e-324", "1e-400", "1e308", "1e309", "9007199254740993",
    "-9007199254740993", "9" * 30, "-" + "9" * 30, "1" * 310, "1" * 4300, "1" * 4301, "-" + "0" * 4301,
    "14.9999", "15", "15.5", "180",
]
TTL_VALUES = ["0", "1", "3650", "700000", "739766", "739767", "739768", "800000", "999999999", "1000000000",
              "2147483647", "2147483648", "9223372036854775808", "9" * 30, "-1", "", "abc", "off", " 1 "]
URL_VALUES = ["no", "disabled", "DISABLED\n", "off/", "0.0", "http://127.0.0.1:1", " http://127.0.0.1:1/base/// ",
              "/", "//", "127.0.0.1:1", "　off　", "ｏｆｆ", "http://127.0.0.1:1/ /"]


class Records(logging.Handler):
    def __init__(self) -> None:
        super().__init__()
        self.records: list[logging.LogRecord] = []

    def emit(self, record: logging.LogRecord) -> None:
        self.records.append(record)


def with_env(name: str, raw: str | None, function):
    os.environ.pop(name, None)
    if raw is not None:
        os.environ[name] = raw
    try:
        return function()
    finally:
        os.environ.pop(name, None)


def attempt(function):
    try:
        return {"value": function()}
    except Exception as exc:  # noqa: BLE001
        return {"error": type(exc).__name__, "message": str(exc)}


def timeouts() -> dict:
    timeout = hosted._timeout()
    return {name: repr(getattr(timeout, name)) for name in ("connect", "read", "write", "pool")}


def cleanup() -> dict:
    """One ticket that is 20 days old, and one that is a minute old."""
    root = WORK / "feedback"
    shutil.rmtree(root, ignore_errors=True)
    for ticket_id, age in (("LUM-202605-00000001", timedelta(days=20)), ("LUM-202605-00000002", timedelta(minutes=1))):
        directory = root / "2026-05" / ticket_id
        directory.mkdir(parents=True)
        (directory / "ticket.json").write_text(
            f'{{"received_at_cst": "{format_received_cst(NOW - age)}", "assembly_status": "in_progress"}}')
        (directory / "original.png").write_text("x")
    result = attempt(lambda: assembler.run_startup_cleanup(root, now=NOW))
    result["kept"] = sorted(path.parent.name for path in root.glob("*/*/original.png"))
    return result


def main() -> None:
    handler = Records()
    getattr(config.log, "logger", config.log).addHandler(handler)
    integers = []
    for name, read in ((config.ENV_TICKET_TTL_DAYS, config.ticket_attachment_ttl_days),
                       (config.ENV_MATERIALS_BUNDLE_TIMEOUT_S, config.materials_bundle_timeout_s)):
        for raw in VALUES:
            handler.records.clear()
            value = with_env(name, raw, lambda: hex(read()))  # decimal text has a length limit
            logs = [{"message": record.getMessage(), "level": record.levelname, **{
                key: getattr(record, key) for key in ("event", "env_name", "raw_value", "default_value", "error_type",
                                                      "error_message", "purpose")}} for record in handler.records]
            integers.append({"name": name, "raw": raw, "value": value, "logs": logs})
    name = "LUMINA_FEEDBACK_STARTUP_CLEANUP"
    save_json(OUT, {
        "now": round(NOW.timestamp() * 1000),
        "integers": integers,
        "timeouts": [{"raw": raw, **with_env(hosted.ENV_FEEDBACK_SERVER_TIMEOUT_S, raw, lambda: attempt(timeouts))}
                     for raw in VALUES],
        "urls": [{"raw": raw, "url": with_env(hosted.ENV_FEEDBACK_SERVER_URL, raw, hosted.feedback_server_url)}
                 for raw in VALUES + URL_VALUES],
        "cleanup_enabled": [{"raw": raw, **with_env(name, raw, cleanup)} for raw in VALUES],
        "cleanup_ttl": [{"raw": raw, **with_env(config.ENV_TICKET_TTL_DAYS, raw, cleanup)} for raw in TTL_VALUES],
    })


main()
