// SPDX-License-Identifier: AGPL-3.0-only

/**
 * `prepare_contribution("luts", key)` with the real LUT parser, `filament_display` and `lut_board_preview`, as
 * `api/ports_wiring.ts` registers them, compared with the original (`tools/oracle/gen_services_lutdeps.py`).
 * The comparison rules are in that file and were fixed before any web result existed: everything is exact (error
 * type and message, or fingerprint, files, resource ID, bytes, and display/compatibility as sorted JSON text,
 * keeping 1 vs 1.0). Only `getLutPath` is replaced, as in the reference.
 */
import { readFileSync } from "node:fs";
import { beforeAll, expect, test } from "vitest";
import "../src/api/app";
import { type PreparedContribution, prepareContribution } from "../src/core/resource_contribution";
import { setResourceContributionDeps } from "../src/core/resource_contribution_deps";
import { changeUserFiles } from "../src/engine/user_files";
import { pyJsonDumps, pyJsonLoads } from "../src/lib/python_json";

interface Case {
  key: string;
  files: Record<string, string>;
  value?: Record<string, unknown>;
  error?: string;
  message?: string;
}

const cases = JSON.parse(readFileSync(
  new URL("../../tests/fixtures/services/lutdeps/prepare.json", import.meta.url), "utf8")) as Case[];
const LUT_DIR = "lut-preset/Custom";
const base64 = (data: Uint8Array) => Buffer.from(data).toString("base64");
const sorted = (value: unknown) => pyJsonDumps(value, { sortKeys: true });

function describePrepared(prepared: PreparedContribution): Record<string, unknown> {
  return {
    kind: prepared.kind, key: prepared.key, fingerprint: prepared.fingerprint,
    display: sorted(prepared.display), compatibility: sorted(prepared.compatibility),
    files: [...prepared.files].map(([name, data]) => [name, base64(data)]),
    resource_id: prepared.resource_id, bytes: prepared.summary().bytes,
  };
}

beforeAll(async () => {
  await changeUserFiles(async (files) => {
    for (const { files: entries } of cases) {
      for (const [name, data] of Object.entries(entries)) {
        await files.write(`${LUT_DIR}/${name}`, new Uint8Array(Buffer.from(data, "base64")));
      }
    }
  });
  const paths = new Map(cases.filter((item) => Object.keys(item.files).length > 0)
    .map((item) => [item.key, `${LUT_DIR}/${Object.keys(item.files)[0]!}`]));
  setResourceContributionDeps({ getLutPath: (key) => paths.get(key) ?? null });
});

test.each(cases.map((item) => [item.key, item] as const))("prepares %s", async (_key, item) => {
  let result: Record<string, unknown>;
  try {
    result = { value: describePrepared(await prepareContribution("luts", item.key)) };
  } catch (error) {
    const { name, message } = error as Error;
    result = { error: name, message };
  }
  if (item.error !== undefined) {
    expect(result).toEqual({ error: item.error, message: item.message });
    return;
  }
  const value = item.value!;
  expect(result).toEqual({
    value: {
      ...value,
      display: sorted(pyJsonLoads(value.display as string)),
      compatibility: sorted(pyJsonLoads(value.compatibility as string)),
    },
  });
});
