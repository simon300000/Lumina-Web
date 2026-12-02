// SPDX-License-Identifier: AGPL-3.0-only
// Compares every environment variable of the feedback code with upstream. The reference results and the rules are in
// `tools/oracle/gen_services_feedback_env.py`. They were fixed before the web results of these values were known.
//
// These variables have no equivalent in a browser, and no code reads them: LUMINA_FEEDBACK_DUMP_DIR,
// LUMINA_LOG_PATH, and HTTP_PROXY, HTTPS_PROXY and ALL_PROXY in upper and lower case.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetEnv, setEnv } from "../src/api/environ";
import { runStartupCleanup } from "../src/api/feedback_assembler";
import { materialsBundleTimeoutS, ticketAttachmentTtlDays } from "../src/api/feedback_config";
import { feedbackServerUrl, serverTimeoutS } from "../src/api/feedback_hosted";
import type { PyDict } from "../src/api/feedback_python";
import { setLogSink } from "../src/api/structured_logging";
import env from "../../tests/fixtures/services/feedback/env.json";
import { clearTickets, makeTicket } from "./helpers/feedback";

let logs: PyDict[] = [];
beforeEach(() => {
  logs = [];
  setLogSink((line) => logs.push(JSON.parse(line) as PyDict));
});
afterEach(() => resetEnv());

const label = (raw: string | null) => (raw === null ? "not set" : JSON.stringify(raw.slice(0, 40)) + raw.length);

describe("integers", () => {
  it.each(env.integers.map((item) => ({ ...item, label: label(item.raw) })))("$name=$label", (item) => {
    setEnv(item.name, item.raw);
    const value = item.name.endsWith("TTL_DAYS") ? ticketAttachmentTtlDays() : materialsBundleTimeoutS();
    expect(`0x${value.toString(16)}`).toBe(item.value);
    expect(logs.map(({ timestamp: _time, module: _module, ...fields }) => fields)).toEqual(item.logs);
  });
});

describe("server timeouts", () => {
  it.each(env.timeouts.map((item) => ({ ...item, label: label(item.raw) })))("$label", ({ raw, value }) => {
    setEnv("LUMINA_FEEDBACK_SERVER_TIMEOUT_S", raw);
    const seconds = serverTimeoutS();
    const expected = Object.fromEntries(
      Object.entries(value).map(([name, text]) => [name, text === "inf" ? Infinity : Number(text)]),
    );
    // `fetch` has no connect timeout, so nothing uses this value. See `timeLimits`.
    expect({ connect: Math.min(seconds, 15), read: seconds, write: seconds, pool: seconds }).toEqual(expected);
  });
});

describe("server address", () => {
  it.each(env.urls.map((item) => ({ ...item, label: label(item.raw) })))("$label", ({ raw, url }) => {
    setEnv("LUMINA_FEEDBACK_SERVER_URL", raw);
    expect(feedbackServerUrl()).toBe(url);
  });
});

describe("startup cleanup", () => {
  async function check(
    name: string, item: { raw: string | null; value?: object; error?: string; message?: string; kept: string[] },
  ) {
    await clearTickets();
    for (const [id, age] of [["LUM-202605-00000001", 20 * 86_400_000], ["LUM-202605-00000002", 60_000]] as const) {
      const received = new Date(env.now - age + 8 * 3_600_000).toISOString().replace("Z", "+08:00");
      await makeTicket(
        { "original.png": "x" },
        { "ticket.json": `{"received_at_cst": "${received}", "assembly_status": "in_progress"}` },
        id,
      );
    }
    setEnv(name, item.raw);
    const { listTicketDirs } = await import("../src/api/feedback_ticket_store");
    if (item.error === undefined) expect(await runStartupCleanup(new Date(env.now))).toEqual(item.value);
    else {
      await expect(runStartupCleanup(new Date(env.now))).rejects.toThrow(
        expect.objectContaining({ name: item.error, message: item.message }),
      );
    }
    const kept: string[] = [];
    for (const directory of await listTicketDirs()) {
      if ((await directory.listAttachments()).includes("original.png")) kept.push(directory.name);
    }
    expect(kept.sort()).toEqual(item.kept);
  }

  it.each(env.cleanup_enabled.map((item) => ({ ...item, label: label(item.raw) })))(
    "LUMINA_FEEDBACK_STARTUP_CLEANUP=$label", (item) => check("LUMINA_FEEDBACK_STARTUP_CLEANUP", item),
  );
  it.each(env.cleanup_ttl.map((item) => ({ ...item, label: label(item.raw) })))(
    "LUMINA_FEEDBACK_TICKET_TTL_DAYS=$label", (item) => check("LUMINA_FEEDBACK_TICKET_TTL_DAYS", item),
  );
});
