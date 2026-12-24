// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Settings of the community code. Reference and comparison rules: `tools/oracle/gen_services_community_limits.py`.
 * Everything must be equal.
 */
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, test } from "vitest";
import { resetEnv, setEnv } from "../src/api/environ";
import { ContributionConnection } from "../src/api/services/resource_contribution";
import { normalizeAttribution } from "../src/core/resource_attribution";

const load = <T>(name: string) => JSON.parse(readFileSync(
  new URL(`../../tests/fixtures/services/community_limits/${name}.json`, import.meta.url), "utf8")) as T;
const ENV = "LUMINA_CONTRIBUTION_REGISTRY_URL";
const BASE = "http://127.0.0.1:9/api/material-registry/v1";

afterEach(() => resetEnv());

describe("settings", () => {
  const environment = load<{
    LUMINA_CONTRIBUTION_REGISTRY_URL: {
      value: string | null; status?: Record<string, unknown>; error?: number; message?: string;
    }[];
    vault: { url: string | null; token: string | null; available: boolean }[];
  }>("environment");

  test.each(environment[ENV])("server address $value", async ({ value, status, error, message }) => {
    setEnv(ENV, value);
    const result = await new ContributionConnection().status().then(
      (actual) => ({ status: actual }),
      (reason: unknown) => ({ error: (reason as { status: number }).status, message: (reason as Error).message }));
    expect(result).toEqual(status ? { status } : { error, message });
  });

  test.each(["materials.luminastudio.com.cn", "MATERIALS.luminastudio.com.cn."])("the read-only mirror %s is refused", async (host) => {
    setEnv(ENV, `https://${host}/api/material-registry/v1`);
    await expect(new ContributionConnection().status()).rejects.toMatchObject({
      status: 503, message: "The configured contribution server is a read-only mirror. Use a writable registry.",
    });
  });

  test("the vault settings are not used", async () => {
    // Upstream needs a server of the desktop app on 127.0.0.1 and its key. All other values are ignored.
    for (const { url, available } of environment.vault) {
      if (available) expect(url!.trim()).toMatch(/^http:\/\/127\.0\.0\.1:1\/$/);
    }
    setEnv(ENV, BASE);
    for (const { url, token } of environment.vault) {
      setEnv("LUMINA_COMMUNITY_VAULT_URL", url);
      setEnv("LUMINA_COMMUNITY_VAULT_TOKEN", token);
      expect(await new ContributionConnection().status()).toMatchObject({ persistent: false, can_remember: false });
    }
  });
});

test("text is stripped like in Python", () => {
  // U+FEFF is only a space in JavaScript. U+0085 is only one in Python.
  const source = {
    relationship: "adapted", original_author: "\x85 A\ufeff\u3000", rights_basis: "b\x85", source_url: "\x85https://a/\xa0",
  };
  expect(normalizeAttribution(source)).toEqual({
    relationship: "adapted", original_author: "A\ufeff", rights_basis: "b", source_url: "https://a/",
  });
});
