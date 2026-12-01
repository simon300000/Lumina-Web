// SPDX-License-Identifier: AGPL-3.0-only
// System services in the browser: settings kept after a reload and under overlapping saves from two tabs, the
// cache cleanup, and the slicer answers of an environment without any slicer. The About window has its own file.
import { api, apiJson, closeStartupDialogs, expect, openApp, test, type Page } from "./services_fixtures";

interface SettingsResponse { status: string; settings: Record<string, unknown> }

async function openSettings(page: Page) {
  await page.getByTestId("header-menu-button").click();
  await page.getByRole("menuitem", { name: /设置|Settings/ }).or(page.getByRole("button", { name: /设置|Settings/ })).first().click();
  await expect(page.getByTestId("settings-panel")).toBeVisible();
}

test("a setting changed in the interface is saved by the engine and kept after a reload", async ({ page, site }) => {
  await openApp(page, site);
  await closeStartupDialogs(page);
  const defaults = await apiJson<SettingsResponse>(page, "GET", "/api/system/settings");
  expect(defaults.settings).toMatchObject({ language: "zh", theme: "light", nozzle_size: "0.4" });
  await openSettings(page);
  const panel = page.getByTestId("settings-panel");
  await panel.getByRole("button", { name: /常规/ }).first().click();
  await panel.getByRole("combobox", { name: "界面语言 / Language" }).click();
  await page.getByRole("option", { name: "English" }).click();
  await expect.poll(async () =>
    (await apiJson<SettingsResponse>(page, "GET", "/api/system/settings")).settings.language).toBe("en");
  await page.reload();
  await expect(page.getByRole("button").first()).toBeVisible({ timeout: 30_000 });
  const loaded = await apiJson<SettingsResponse>(page, "GET", "/api/system/settings");
  expect(loaded.settings.language).toBe("en");
  // A wrong value is refused with the original 422 and does not change what is stored.
  const refused = await api(page, "POST", "/api/system/settings", { language: "fr" });
  expect(refused.status).toBe(422);
  expect(JSON.parse(refused.text).detail[0]).toMatchObject({ loc: ["body", "language"], type: "literal_error" });
  expect((await apiJson<SettingsResponse>(page, "GET", "/api/system/settings")).settings.language).toBe("en");
  // Text with other scripts and emoji is stored as it is.
  await apiJson(page, "POST", "/api/system/settings", { ...loaded.settings, last_lut: "色彩 é 😀" });
  expect((await apiJson<SettingsResponse>(page, "GET", "/api/system/settings")).settings.last_lut).toBe("色彩 é 😀");
});

test("two tabs that save at the same time never leave a mixed or broken settings file", async ({ page, context, site }) => {
  await openApp(page, site);
  const second = await context.newPage();
  await openApp(second, site);
  const base = (await apiJson<SettingsResponse>(page, "GET", "/api/system/settings")).settings;
  const burst = (tab: Page, tag: string, theme: string) => tab.evaluate(async ([settings, label, color]) => {
    const results: number[] = [];
    await Promise.all(Array.from({ length: 15 }, async (_, index) => {
      const response = await fetch("/api/system/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...(settings as object), last_lut: `${label}-${index}`, theme: color }),
      });
      results.push(response.status);
    }));
    return results;
  }, [base, tag, theme] as unknown[]);
  const [first, other] = await Promise.all([burst(page, "a", "dark"), burst(second, "b", "light")]);
  expect([...first, ...other].every((status) => status === 200)).toBe(true);
  const result = (await apiJson<SettingsResponse>(page, "GET", "/api/system/settings")).settings;
  const match = /^([ab])-(\d+)$/.exec(String(result.last_lut));
  expect(match).not.toBeNull();
  // The theme belongs to the same save as the text, so the file is the result of one complete save.
  expect(result.theme).toBe(match![1] === "a" ? "dark" : "light");
  const fromOther = await apiJson<SettingsResponse>(second, "GET", "/api/system/settings");
  expect(fromOther.settings).toEqual(result);
  await second.close();
});

test("clear cache from the settings panel, and its statistics in the answer", async ({ page, site }) => {
  await openApp(page, site);
  await closeStartupDialogs(page);
  // Files that the cleanup may delete: two uploads of the test route become download entries of a session.
  const session = await apiJson<{ session_id: string }>(page, "POST", "/api/e2e/session");
  expect(session.session_id).toBeTruthy();
  const direct = await apiJson<{
    status: string; message: string; deleted_files: number; freed_bytes: number;
    details: { registry_cleaned: number; sessions_cleaned: number; output_files_cleaned: number };
  }>(page, "POST", "/api/system/clear-cache");
  expect(direct.status).toBe("success");
  expect(direct.details.sessions_cleaned).toBeGreaterThanOrEqual(1);
  // Only files count, and the session had none.
  expect(direct.deleted_files).toBe(direct.details.registry_cleaned + direct.details.output_files_cleaned);
  expect(direct.message).toBe(`Cache cleared: ${direct.deleted_files} files deleted`);
  // Settings and statistics are not cache.
  const saved = await apiJson<SettingsResponse>(page, "GET", "/api/system/settings");
  await apiJson(page, "POST", "/api/system/settings", { ...saved.settings, last_lut: "kept" });
  await page.getByTestId("header-menu-button").click();
  await page.getByRole("menuitem", { name: /设置/ }).or(page.getByRole("button", { name: /设置/ })).first().click();
  const panel = page.getByTestId("settings-panel");
  await expect(panel).toBeVisible();
  await panel.getByRole("button", { name: /维护|Maintenance/ }).first().click();
  await panel.getByRole("button", { name: "清除缓存" }).click();
  await expect(panel.getByText(/已清除 \d+ 个临时文件，释放 [\d.]+ (KB|MB)/)).toBeVisible();
  const after = await apiJson<SettingsResponse>(page, "GET", "/api/system/settings");
  expect(after.settings.last_lut).toBe("kept");
  const stats = await apiJson<Record<string, number>>(page, "GET", "/api/system/stats");
  expect(stats).toEqual({ calibrations: 0, extractions: 0, conversions: 0 });
});

/** The size of every file in the real file storage, by path. */
function storedFiles(page: Page): Promise<Record<string, number>> {
  return page.evaluate(async () => {
    const files: Record<string, number> = {};
    const root = await (await navigator.storage.getDirectory()).getDirectoryHandle("lumina", { create: true });
    for await (const [directory, handle] of root.entries()) {
      for await (const [name, file] of (handle as FileSystemDirectoryHandle).entries()) {
        files[`${directory}/${name}`] = (await (file as FileSystemFileHandle).getFile()).size;
      }
    }
    return files;
  });
}

test("clear cache reports exactly the files that left the storage, with two tabs that write files", async ({ page, context, site }) => {
  await openApp(page, site);
  const second = await context.newPage();
  await openApp(second, site);
  // Every file has its own size, so that also files that are written and deleted during the cleanup are known.
  const create = (tab: Page, size: number, query = "") =>
    apiJson<{ file_id: string }>(tab, "POST", `/api/e2e/files?filename=f.3mf&size=${size}${query}`);
  const { session_id: session } = await apiJson<{ session_id: string }>(page, "POST", "/api/e2e/session");
  await create(page, 1001, `&session_id=${session}`);
  await create(page, 1002, "&ttl=3600");
  // Without a session, only files with a TTL can be downloaded.
  const busy = await create(page, 1003, "&ttl=3600");
  const other = await create(second, 1004, "&ttl=3600");
  await apiJson(page, "PUT", `/api/e2e/large/kept?text=${"x".repeat(1005)}`);
  await apiJson(page, "POST", "/api/e2e/library", { "materials/kept/material.json": "{}" });
  const before = await storedFiles(page);
  const busyPath = Object.keys(before).find((path) => before[path] === 1003)!;
  await second.evaluate((path) => new Promise<void>((started) => {
    void navigator.locks.request(`lumina-file:${path}`, { mode: "shared" }, () => {
      started();
      return new Promise(() => undefined);
    });
  }), busyPath);
  const clear = () => apiJson<{ deleted_files: number; freed_bytes: number; message: string }>(
    page, "POST", "/api/system/clear-cache");
  const settings = (await apiJson<SettingsResponse>(page, "GET", "/api/system/settings")).settings;
  const newSizes = Array.from({ length: 12 }, (_, index) => 2000 + index);
  const [first, next] = await Promise.all([
    clear(), clear(),
    ...newSizes.map((size) => create(size % 2 === 0 ? page : second, size)),
    ...newSizes.map((size) =>
      apiJson(size % 2 === 0 ? page : second, "POST", "/api/system/settings", { ...settings, last_lut: "kept" })),
  ]) as Awaited<ReturnType<typeof clear>>[];
  const last = await clear();
  const left = new Set(Object.values(await storedFiles(page)));
  const gone = [...Object.values(before), ...newSizes].filter((size) => !left.has(size));
  expect(gone).toEqual(expect.arrayContaining([1001, 1002]));
  expect([...left]).toEqual(expect.arrayContaining([1003, 1004, 1005, ...newSizes.filter((size) => size % 2 === 1)]));
  const answers = [first, next, last];
  expect(answers.reduce((sum, answer) => sum + answer.deleted_files, 0)).toBe(gone.length);
  expect(answers.reduce((sum, answer) => sum + answer.freed_bytes, 0)).toBe(gone.reduce((sum, size) => sum + size, 0));
  for (const answer of answers) expect(answer.message).toBe(`Cache cleared: ${answer.deleted_files} files deleted`);
  // Files in use, files of the other tab and user data still work.
  expect((await api(page, "GET", `/api/files/${busy.file_id}`)).status).toBe(200);
  expect((await api(second, "GET", `/api/files/${other.file_id}`)).status).toBe(200);
  expect((await apiJson<{ text: string }>(page, "GET", "/api/e2e/large/kept")).text).toHaveLength(1005);
  expect((await apiJson<{ text: string }>(page, "GET", "/api/e2e/library?path=materials/kept/material.json")).text).toBe("{}");
  expect((await apiJson<SettingsResponse>(page, "GET", "/api/system/settings")).settings.last_lut).toBe("kept");
  await second.close();
});

/** The Worker that runs the engine of this page. */
async function engineOf(page: Page) {
  const find = () => page.workers().find((worker) => worker.url().includes("engine_worker"));
  await expect.poll(() => find() !== undefined).toBe(true);
  return find()!;
}

/** Write a finished file that has no record yet, like a request that has not registered its result. */
async function writeUnregistered(page: Page, directory: string, name: string, size: number): Promise<void> {
  await (await engineOf(page)).evaluate(async ([folderName, fileName, length]) => {
    const root = await (await navigator.storage.getDirectory()).getDirectoryHandle("lumina", { create: true });
    const folder = await root.getDirectoryHandle(folderName, { create: true });
    const file = await (await folder.getFileHandle(fileName, { create: true })).createSyncAccessHandle();
    file.write(new Uint8Array(length));
    file.close();
  }, [directory, name, size] as const);
}

interface PausedScope {
  paused: Promise<void>;
  resume: () => void;
}

test("clear cache keeps the files of tabs that start during the cleanup", async ({ page, context, site }) => {
  await openApp(page, site);
  const session = () => apiJson<{ session_id: string; engine_id: string }>(page, "POST", "/api/e2e/session");
  // The startup cleanup also looks for other tabs. It has ended that search when it deletes this old file.
  await writeUnregistered(page, "stopped-engine", "old.3mf", 900);
  expect(await storedFiles(page)).toHaveProperty(["stopped-engine/old.3mf"]);
  await page.reload();
  await expect(page.getByRole("button").first()).toBeVisible({ timeout: 30_000 });
  await expect.poll(async () => Object.keys(await storedFiles(page)), { timeout: 30_000 }).not.toContain("stopped-engine/old.3mf");
  const engine = await engineOf(page);
  const kept: Record<string, number> = {};

  // The cleanup asks three times which tabs are open before it deletes the first file: after it listed the files,
  // after it listed the records, and to check the first file. Each time, a tab starts when the cleanup already has
  // the answer, so it does not know the tab.
  for (const count of [1, 2, 3]) {
    const { session_id: id, engine_id: own } = await session();
    const size = (part: number) => count * 1000 + part;
    const create = (tab: Page, part: number, query: string) =>
      apiJson<{ file_id: string }>(tab, "POST", `/api/e2e/files?filename=f.3mf&size=${size(part)}&${query}`);
    await create(page, 1, `session_id=${id}`);
    await create(page, 2, "ttl=3600");
    await writeUnregistered(page, own, `${count}.3mf`, size(3));
    const before = await storedFiles(page);
    await engine.evaluate((wanted) => {
      const scope = self as unknown as PausedScope;
      const { locks } = navigator;
      const query = locks.query.bind(locks);
      const resumed = new Promise<void>((resolve) => { scope.resume = resolve; });
      let calls = 0;
      scope.paused = new Promise((pause) => {
        locks.query = async () => {
          const answer = await query();
          calls += 1;
          if (calls === wanted) {
            locks.query = query;
            pause();
            await resumed;
          }
          return answer;
        };
      });
    }, count);
    const clearing = apiJson<{
      deleted_files: number; freed_bytes: number; message: string;
      details: { registry_cleaned: number };
    }>(page, "POST", "/api/system/clear-cache");
    await engine.evaluate(() => (self as unknown as PausedScope).paused);
    // Nothing was deleted yet.
    expect(await storedFiles(page)).toEqual(before);

    const started = await context.newPage();
    await openApp(started, site);
    const other = await apiJson<{ session_id: string; engine_id: string }>(started, "POST", "/api/e2e/session");
    const files = [
      await create(started, 4, `session_id=${other.session_id}`),
      await create(started, 5, "ttl=3600"),
    ];
    await writeUnregistered(started, other.engine_id, `${count}.3mf`, size(6));
    const during = await storedFiles(page);
    const added = Object.entries(during).filter(([path]) => !(path in before));
    expect(added.map(([, bytes]) => bytes).sort()).toEqual([size(4), size(5), size(6)]);
    expect(added.every(([path]) => path.startsWith(`${other.engine_id}/`))).toBe(true);
    Object.assign(kept, Object.fromEntries(added));

    await engine.evaluate(() => (self as unknown as PausedScope).resume());
    const answer = await clearing;
    const after = await storedFiles(page);
    const gone = Object.entries(during).filter(([path]) => !(path in after)).map(([, bytes]) => bytes).sort();
    // The files of this tab are deleted. The unregistered file may stay if another request of the page is running.
    expect(gone).toEqual(expect.arrayContaining([size(1), size(2)]));
    expect([size(1), size(2), size(3)]).toEqual(expect.arrayContaining(gone.filter((bytes) => bytes > count * 1000)));
    expect(after).toMatchObject(kept);
    expect(answer.deleted_files).toBe(gone.length);
    expect(answer.freed_bytes).toBe(gone.reduce((sum, bytes) => sum + bytes, 0));
    expect(answer.message).toBe(`Cache cleared: ${gone.length} files deleted`);
    expect(answer.details.registry_cleaned).toBe(2);
    for (const { file_id } of files) expect((await api(started, "GET", `/api/files/${file_id}`)).status).toBe(200);
  }
});

test("a browser has no slicer: the answers are those of an environment without one", async ({ page, site }) => {
  await openApp(page, site);
  expect(await apiJson(page, "GET", "/api/slicer/detect")).toEqual({ slicers: [] });
  const custom = await api(page, "POST", "/api/slicer/custom-path/validate", { path: "/Applications/OrcaSlicer.app" });
  expect(custom.status).toBe(400);
  expect(JSON.parse(custom.text)).toEqual({
    status: "error", message: "未识别到受支持的切片软件，请确认路径指向 .app 应用包。", slicer: null,
  });
  const empty = await api(page, "POST", "/api/slicer/custom-path/validate", { path: "" });
  expect(empty.status).toBe(422);
  const missingSource = await api(page, "POST", "/api/slicer/launch", { slicer_id: "bambu_studio", download_url: "/api/files/nope" });
  expect(missingSource.status).toBe(400);
  expect(JSON.parse(missingSource.text)).toEqual({
    status: "error", message: "找不到要打开的 3MF 文件，请重新生成 3MF 后再试。",
  });
  // A real 3MF download entry reaches "slicer not found", the original answer, and the file stays downloadable.
  const { session_id: sessionId } = await apiJson<{ session_id: string }>(page, "POST", "/api/e2e/session");
  const made = await apiJson<{ file_id: string }>(
    page, "POST", `/api/e2e/files?filename=model.3mf&session_id=${sessionId}`);
  {
    const launch = await api(page, "POST", "/api/slicer/launch", {
      slicer_id: "bambu_studio", download_url: `/api/files/${made.file_id}`,
    });
    expect(launch.status).toBe(404);
    expect(JSON.parse(launch.text)).toEqual({ status: "error", message: "未找到切片软件: bambu_studio" });
    const download = await api(page, "GET", `/api/files/${made.file_id}`);
    expect(download.status).toBe(200);
  }
});
