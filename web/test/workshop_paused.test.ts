// SPDX-License-Identifier: AGPL-3.0-only
// The Creative Workshop is paused: the lists of the "测量记录" tab are empty, everything else is not supported.
import { describe, expect, it } from "vitest";
import { handleRequest } from "../src/api/app";

async function get(path: string, query = ""): Promise<{ status: number; body: unknown }> {
  const response = await handleRequest({
    method: "GET", path, query: new URLSearchParams(query), headers: new Headers(), body: null,
    signal: new AbortController().signal,
  });
  return { status: response.status, body: JSON.parse(response.body as string) as unknown };
}

describe("paused Creative Workshop", () => {
  it.each([
    ["backings", "backings"],
    ["measurements/inbox", "records"],
    ["measurements/conflicts", "records"],
    ["recipe-validations", "records"],
  ])("%s is an empty list", async (path, field) => {
    expect(await get(`/api/workshop/v1/v3/${path}`)).toEqual({ status: 200, body: { [field]: [] } });
    expect(await get(`/api/workshop/v1/v3/${path}`, "source_scope_prefix=module.a"))
      .toEqual({ status: 200, body: { [field]: [] } });
  });

  it.each(["modules", "catalog", "v3/catalog"])("%s is still not supported", async (path) => {
    expect((await get(`/api/workshop/v1/${path}`)).status).toBe(501);
  });
});
