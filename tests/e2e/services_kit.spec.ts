// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The single-stage kit (core/single_stage/kit.ts) in a compute Worker, against the Python reference
 * (tests/fixtures/services/kit/cases.json, case "default").
 *
 * Acceptance, fixed before the first browser run: the file names, the preview hash, the ZIP member names and
 * order, the SHA-256 of every ZIP member except the 3MF, and the names and SHA-256 of every non-PNG member of the
 * 3MF are those of Python. The 3MF member's own bytes are not compared: its two small PNG thumbnails are
 * encoded differently (same pixels; web/test/single_stage_kit.test.ts lists this known difference). The task
 * `single_stage.kit` itself also runs in the Worker and returns storage paths and the preview.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { KitCheckResult } from "../../web/src/engine/e2e_kit";
import { REPO_DIR, apiJson, expect, openApp, test } from "./services_fixtures";

const reference = JSON.parse(readFileSync(join(REPO_DIR, "tests/fixtures/services/kit/cases.json"), "utf8"));
const expected = reference.cases.find((item: { name: string }) => item.name === "default").result;

test("the single-stage kit in a compute Worker matches Python", async ({ page, site }) => {
  test.setTimeout(180_000);
  await openApp(page, site);
  const { result } = await apiJson<{ result: KitCheckResult }>(
    page, "POST", "/api/e2e/task", { task: "e2e.singleStageKit", payload: {} },
  );
  expect(result.scope).toBe("DedicatedWorkerGlobalScope");
  expect(result.stored).toBe(true);
  expect(result.zipFilename).toBe(expected.zip_name);
  expect(result.manifestFilename).toBe(expected.manifest_name);
  expect(result.preview).toEqual({ size: expected.preview.size, sha256: expected.preview.sha256 });
  expect(result.members.map((member) => member.name)).toEqual(expected.zip.map((member: { name: string }) => member.name));
  for (const [index, member] of result.members.entries()) {
    const python = expected.zip[index];
    if (member.members === undefined) {
      expect([member.name, member.sha256]).toEqual([python.name, python.sha256]);
      continue;
    }
    expect(member.members).toEqual(python.package.entries.map((entry: { name: string; sha256?: string }) => ({
      name: entry.name, sha256: entry.sha256 ?? null,
    })));
  }

  const { result: task } = await apiJson<{ result: Record<string, unknown> }>(page, "POST", "/api/e2e/task", {
    task: "single_stage.kit",
    payload: { palette: [{ color: "Red", material: "PLA Basic", hex_color: "#DC143C", color_name: null }] },
  });
  expect(task.message).toBe("Single-stage shared 3MF packaged into kit zip.");
  expect(task.jobs).toEqual([]);
  expect(String(task.zip_filename)).toMatch(/^Lumina_SingleStage_Kit_\d{8}_\d{6}\.zip$/);
  expect(String(task.manifest_filename)).toMatch(/^Lumina_SingleStage_Manifest_\d{8}_\d{6}\.json$/);
  expect(task.preview_image).toMatchObject({ width: 67, height: 34, channels: 3 });
});
