// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The upgrade from the last version before the upstream e31d78c8 import (768a468b): the old site writes a user's
 * data into a real browser profile, then the same address serves the new site and the same profile opens it.
 *
 * The old site is not in the repository. Build it once with tools/e2e_old_site.sh; without it, the tests that need
 * it are skipped with a message. The projects in tests/fixtures/upgrade/ were saved by the old site in this test, and
 * are opened in any case. To make them again, run this file with LUMINA_UPDATE_UPGRADE_FIXTURES=1 and the old site.
 *
 * The old data is written once per worker. Each test gets its own copy of the profile, so a problem with one kind of
 * data does not hide the others.
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { devices, type BrowserContext } from "@playwright/test";
import { ZipReader } from "../../web/src/lib/zip";
import {
  PRODUCTION_DIST, REPO_DIR, Site, api, apiJson, expect, openApp, test as base, type Page,
} from "./fixtures";
import {
  MATERIAL_ID, Mirror, makeLut, makeMaterial, publish, type Resource,
} from "./registry_mirror";

const OLD_DIST = join(REPO_DIR, "build/e2e-old-dist");
const SAVED = join(REPO_DIR, "tests/fixtures/upgrade");
const FIXTURES = join(REPO_DIR, "tests/fixtures");
const RESELECT = "已载入项目模型，但原选区无法唯一对应当前网格，请重新点击选择覆面。";
const KEEP_NAME = "导出 3MF 时沿用上传文件名";
const RED = "e02e40";
const BLUE = "4b54bd";
const YELLOW = "fcdd3c";
/** All colours of the picture; purple, white and green are not replaced. */
const COLORS = [RED, BLUE, YELLOW, "794397", "fefefe", "89ab7a"];

/* eslint-disable @typescript-eslint/no-explicit-any */
/** What the old version showed and answered. The new version must give the same. */
interface OldData {
  luts: any;
  lutColors: any;
  materials: any;
  sync: any;
  templates: any;
  settings: any;
  source: any;
  layout: any;
  /** The colours of the picture in the saved project and in the newer draft. */
  projectColors: Record<string, number>;
  draftColors: Record<string, number>;
}

interface Upgrade {
  site: Site;
  mirror: Mirror;
  old: OldData;
  /** Files saved by the old version. */
  colorProject: string;
  surfaceProject: string;
  /** The profile after the new version has replaced the old one. */
  profile: string;
  pages: { afterSwitch: string; last: string };
}

type Launch = (profile: string) => Promise<BrowserContext>;

// --- The interface, the same in both versions -----------------------------------------------------------------

/** Open the app and close its announcement, if it has one that this profile has not seen. */
async function open(page: Page, site: Site): Promise<void> {
  // The browser's file pickers cannot be driven by a test; the app then uses downloads and file inputs.
  await page.addInitScript(() => {
    delete (window as any).showSaveFilePicker;
    delete (window as any).showOpenFilePicker;
  });
  await openApp(page, site);
  const close = page.getByRole("button", { name: "知道了", exact: true });
  // The announcement appears 600 ms after the start.
  await close.waitFor({ timeout: 5_000 }).then(() => close.click(), () => undefined);
}

const projectBar = (page: Page) => page.getByTestId("project-bar");

async function saveProject(page: Page, path: string): Promise<void> {
  const download = page.waitForEvent("download", { timeout: 60_000 });
  await projectBar(page).getByRole("button", { name: "保存", exact: true }).click();
  await (await download).saveAs(path);
}

async function openProject(page: Page, path: string): Promise<void> {
  const chooser = page.waitForEvent("filechooser");
  await projectBar(page).getByRole("button", { name: "打开", exact: true }).click();
  await (await chooser).setFiles(path);
  const opened = projectBar(page).getByRole("button", { name: "工程: pixel_art · 已保存" });
  // The first start with a new profile already counts as a change, so the app asks about it.
  const discard = page.getByRole("button", { name: "放弃修改" });
  await expect(opened.or(discard)).toBeVisible({ timeout: 60_000 });
  if (await discard.isVisible()) await discard.click();
  await expect(opened).toBeVisible({ timeout: 60_000 });
}

async function chooseImage(page: Page): Promise<void> {
  await page.locator("input[type=file]").first().setInputFiles(join(FIXTURES, "common/images/pixel_art.png"));
  await expect(page.getByRole("img", { name: "预览图片" })).toBeVisible();
}

/**
 * The colours of the picture in the editor, as shares of its pixels in percent. The list of colours next to the
 * picture shows the colours before the replacements, so read the picture itself.
 */
async function colorShares(page: Page): Promise<Record<string, number>> {
  await page.getByRole("tab", { name: "颜色调整" }).click();
  await expect(page.getByRole("button", { name: /^颜色 [0-9a-f]{6}，/ }).first()).toBeVisible({ timeout: 90_000 });
  await page.getByRole("button", { name: "全不选" }).click();
  // Away from the picture, where a magnifier follows the pointer.
  await page.mouse.move(700, 20);
  const read = async () => {
    const picture = await page.getByRole("img", { name: "2D 预览图" }).screenshot();
    return page.evaluate(async ([base64, colors]) => {
      const image = await createImageBitmap(new Blob([Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))]));
      const context = new OffscreenCanvas(image.width, image.height).getContext("2d")!;
      context.drawImage(image, 0, 0);
      const { data } = context.getImageData(0, 0, image.width, image.height);
      const counts = colors.map(() => 0);
      for (let at = 0; at < data.length; at += 4) {
        const found = colors.findIndex((color) => [0, 1, 2].every((channel) =>
          Math.abs(data[at + channel]! - parseInt(color.slice(2 * channel, 2 * channel + 2), 16)) <= 2));
        if (found >= 0) counts[found]! += 1;
      }
      const total = counts.reduce((sum, count) => sum + count, 0);
      return Object.fromEntries(colors.map((color, index) => [color, Math.round((100 * counts[index]!) / total)]));
    }, [picture.toString("base64"), COLORS] as const);
  };
  let last = {};
  await expect(async () => {
    const before = last;
    last = await read();
    expect(last).toEqual(before);
  }).toPass({ intervals: [1000], timeout: 60_000 });
  return last;
}

/** The shares are rounded, and the edges of the picture depend on its size on the screen. */
function expectColors(actual: Record<string, number>, expected: Record<string, number>): void {
  for (const color of COLORS) {
    expect(Math.abs(actual[color]! - expected[color]!), `#${color}: ${JSON.stringify({ actual, expected })}`)
      .toBeLessThanOrEqual(1);
  }
}

/** Replace all pixels of the colour at a point of the picture by another colour of the image. */
async function replaceColor(page: Page, from: string, [x, y]: readonly [number, number], to: string): Promise<Record<string, number>> {
  await page.getByRole("tab", { name: "颜色调整" }).click();
  await page.getByRole("button", { name: "同颜色全选" }).click();
  const color = page.getByRole("button", { name: new RegExp(`^颜色 ${from}，`) });
  await expect(async () => {
    await page.mouse.click(x, y);
    await expect(color).toHaveAttribute("aria-pressed", "true", { timeout: 5_000 });
  }).toPass({ timeout: 60_000 });
  const target = page.getByRole("region", { name: "目标颜色 B" });
  await target.getByRole("button", { name: `#${to}` }).click();
  await page.getByRole("button", { name: "把选区替换成这个颜色" }).click();
  await expect(async () => expect((await colorShares(page))[from]).toBe(0)).toPass({ timeout: 90_000 });
  return colorShares(page);
}

const layoutOf = (page: Page) => page.evaluate(() => JSON.parse(localStorage.getItem("lumina-widget-layout")!));

function upload(page: Page, path: string, field: string, file: string, bytes: Uint8Array, fields: Record<string, string> = {}) {
  return page.evaluate(async ([url, name, fileName, base64, others]) => {
    const form = new FormData();
    form.append(name, new File([Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))], fileName));
    for (const [key, value] of Object.entries(others)) form.append(key, value);
    const response = await fetch(url, { method: "POST", body: form });
    return { status: response.status, body: await response.json() };
  }, [path, field, file, Buffer.from(bytes).toString("base64"), fields] as const);
}

function installMaterial(page: Page, { entry }: Resource): Promise<any> {
  const { package_url, package_sha256, material_id, revision_id } = entry;
  return apiJson(page, "POST", "/api/material-sync/install-from-registry", {
    package_url, package_sha256, material_id, revision_id,
  });
}

/** The recovery drafts, read directly from their database: the time and the first bytes of the editor state. */
function drafts(page: Page): Promise<{ projectId: string; modifiedAt: string; editorHead: number[] | null }[]> {
  return page.evaluate(async () => {
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("lumina-project-recovery-v1");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error!);
    });
    const records = await new Promise<any[]>((resolve, reject) => {
      const request = database.transaction("snapshots").objectStore("snapshots").getAll();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error!);
    });
    database.close();
    return records.map(({ projectId, snapshot }) => {
      const bytes: Uint8Array | undefined = snapshot.assets["converter.editor"]?.data;
      return {
        projectId, modifiedAt: snapshot.manifest.modifiedAt,
        editorHead: bytes === undefined ? null : Array.from(bytes.subarray(0, 2)),
      };
    });
  });
}

/** The answers that must not change. */
async function readLibrary(page: Page) {
  return {
    luts: await apiJson<any>(page, "GET", "/api/lut/list"),
    lutColors: await apiJson<any>(page, "GET", `/api/lut/${encodeURIComponent("Custom - rybw4")}/colors`),
    materials: await apiJson<any>(page, "GET", "/api/extractor/gradient-card-materials"),
    sync: await apiJson<any>(page, "GET", "/api/material-sync/status"),
    templates: await apiJson<any>(page, "GET", "/api/system/3mf-templates"),
    settings: await apiJson<any>(page, "GET", "/api/system/settings"),
    source: (await apiJson<any>(page, "GET", "/api/resources/status")).source_settings,
  };
}
/* eslint-enable @typescript-eslint/no-explicit-any */

// --- The old version ------------------------------------------------------------------------------------------

async function writeOldData(page: Page, site: Site, mirror: Mirror, files: string) {
  const material = makeMaterial(1);
  publish(mirror, [makeLut(1)], [material]);
  await open(page, site);

  // The mirror as the source, the synchronised material with its index, and an own material.
  await apiJson(page, "PUT", "/api/resources/source", { mode: "mirror", mirror_url: mirror.url() });
  await apiJson(page, "GET", "/api/material-sync/catalog?refresh=true");
  await installMaterial(page, material);
  const { archives } = JSON.parse(readFileSync(join(FIXTURES, "registry_material_old/library.json"), "utf8"));
  const imported = await upload(page, "/api/extractor/gradient-card-materials/import", "archives", "own.zip",
    Buffer.from(archives.export as string, "base64"));
  expect(imported.status, JSON.stringify(imported.body)).toBe(200);

  const template = await upload(page, "/api/system/3mf-templates", "file", "My printer.3mf",
    readFileSync(join(FIXTURES, "threemf/templates/BambuStudio.3mf")), { name: "" });
  expect(template.status, JSON.stringify(template.body)).toBe(200);

  await page.getByRole("button", { name: "LUT管理" }).click();
  await page.locator("input[type=file][accept*='.npy']").setInputFiles(join(FIXTURES, "common/luts/rybw4.npy"));
  await expect(page.getByText("LUT 已保存: Custom - rybw4")).toBeVisible();

  // Settings of the interface; the app also sends them to the engine.
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await page.locator("#settings-category-general").click();
  await page.getByRole("switch", { name: KEEP_NAME }).click();
  await expect.poll(async () => (await readLibrary(page)).settings.settings.preserve_upload_filename_for_3mf).toBe(true);
  await page.getByRole("button", { name: "图像转换" }).click();
  await page.getByText("上传后裁剪", { exact: true }).click();
  await expect(page.getByRole("switch", { name: "上传后裁剪" })).not.toBeChecked();

  // The layout: a panel is opened and moved to the other side.
  const panel = (name: string) => page.getByRole("button", { name, exact: true });
  await panel("高级设置").getByRole("button", { name: "展开" }).click();
  await expect(panel("高级设置")).toHaveAttribute("aria-expanded", "true");
  await panel("高级设置").scrollIntoViewIfNeeded();
  const header = (await panel("高级设置").boundingBox())!;
  await page.mouse.move(header.x + 60, header.y + header.height / 2);
  await page.mouse.down();
  await page.mouse.move(400, 300, { steps: 10 });
  await page.mouse.move(80, 300, { steps: 10 });
  await page.mouse.up();
  await expect.poll(async () => (await layoutOf(page)).state.widgets["advanced-settings"].snapEdge).toBe("left");

  // A project with a picture on a model. The old version saves only the face that was clicked.
  await page.getByText("经典 LUT", { exact: true }).click();
  await chooseImage(page);
  await page.getByRole("button", { name: "选择 LUT 数据库…" }).click();
  const picker = page.getByRole("dialog", { name: "选择 LUT" });
  await picker.getByRole("button", { name: "个人" }).click();
  await picker.getByText("rybw4", { exact: true }).click();
  await picker.getByRole("button", { name: "确认" }).click();
  await selectSurface(page);
  const surfaceProject = join(files, "model_surface.lum");
  await saveProject(page, surfaceProject);

  // A project with a replaced colour, then a newer draft with a second replacement that is not saved.
  await page.getByRole("tab", { name: "创意中心" }).click();
  await page.getByText("模型贴图", { exact: true }).last().click();
  await page.getByRole("button", { name: "预览", exact: true }).click();
  await expect(page.getByRole("heading", { name: "分层预览" })).toBeVisible({ timeout: 60_000 });
  const projectColors = await replaceColor(page, RED, [260, 340], BLUE);
  const colorProject = join(files, "color.lum");
  await saveProject(page, colorProject);
  const savedAt = new Date().toISOString();
  const draftColors = await replaceColor(page, YELLOW, [260, 480], BLUE);
  expect(draftColors).not.toEqual(projectColors);
  await expect.poll(async () => (await drafts(page)).filter(({ modifiedAt }) => modifiedAt > savedAt).length,
    { timeout: 60_000 }).toBeGreaterThan(0);

  const old: OldData = { ...await readLibrary(page), layout: await layoutOf(page), projectColors, draftColors };
  return { old, surfaceProject, colorProject };
}

/** Load the cube and click the middle of the view, which selects its upper face. */
async function selectSurface(page: Page): Promise<void> {
  await page.getByRole("tab", { name: "创意中心" }).click();
  await page.getByText("模型贴图", { exact: true }).last().click();
  await page.locator("input[type=file][accept='.stl,.obj']")
    .setInputFiles(join(FIXTURES, "model_surface/core/models/cube_binary.stl"));
  await expect(page.getByText("右侧点选面")).toBeVisible({ timeout: 60_000 });
  await clickSurface(page);
}

async function clickSurface(page: Page): Promise<void> {
  await expect(async () => {
    await page.mouse.click(640, 400);
    await expect(page.getByText("已选面")).toBeVisible({ timeout: 5_000 });
  }).toPass({ timeout: 60_000 });
}

// --- The upgrade ----------------------------------------------------------------------------------------------

const mainScript = (directory: string) =>
  readFileSync(join(directory, "index.html"), "utf8").match(/<script[^>]+src="(\/assets\/[^"]+)"/)![1]!;
const scriptOf = (page: Page) =>
  page.evaluate(() => new URL(document.querySelector<HTMLScriptElement>("script[src^='/assets/']")!.src).pathname);

const test = base.extend<{ upgradedPage: Page }, { launch: Launch; upgrade: Upgrade }>({
  launch: [async ({ playwright, launchOptions, localProxy }, use) => {
    const contexts: BrowserContext[] = [];
    const external: string[] = [];
    await use(async (profile) => {
      const context = await playwright.chromium.launchPersistentContext(profile, {
        ...devices["Desktop Chrome"], ...launchOptions,
      });
      context.setDefaultTimeout(30_000);
      contexts.push(context);
      context.on("request", (request) => {
        const url = new URL(request.url());
        if (/^https?:$/.test(url.protocol) && !localProxy.target(url.host, url.protocol === "https:" ? 443 : 80)) {
          external.push(request.url());
        }
      });
      return context;
    });
    await Promise.all(contexts.map((context) => context.close()));
    // The proxy of fixtures.ts also checks the requests that it refused.
    expect(external, "requests to other hosts or ports were attempted").toEqual([]);
  }, { scope: "worker" }],
  upgrade: [async ({ launch, localProxy }, use) => {
    const directory = mkdtempSync(join(tmpdir(), "lumina-upgrade-"));
    const profile = join(directory, "profile");
    const site = new Site(OLD_DIST);
    const mirror = new Mirror();
    await site.start();
    await mirror.start();
    localProxy.allowedPorts.add(mirror.port);
    let context = await launch(profile);
    const written = await writeOldData(context.pages()[0]!, site, mirror, directory);
    if (process.env.LUMINA_UPDATE_UPGRADE_FIXTURES === "1") {
      mkdirSync(SAVED, { recursive: true });
      cpSync(written.colorProject, join(SAVED, "color.lum"));
      cpSync(written.surfaceProject, join(SAVED, "model_surface.lum"));
    }
    await context.close();

    // The next visit still runs the old version, which finds and installs the new service worker.
    site.directory = PRODUCTION_DIST;
    context = await launch(profile);
    let page = context.pages()[0]!;
    await openApp(page, site);
    const afterSwitch = await scriptOf(page);
    await page.waitForFunction(async () => {
      const registration = await navigator.serviceWorker.getRegistration();
      return registration?.waiting !== null && registration?.waiting !== undefined;
    }, undefined, { timeout: 60_000 });
    await context.close();
    // Usually the next start runs the new version. On a busy computer, the page can be faster than the activation of
    // the new service worker; then the old version runs once or twice more.
    let last = "";
    for (let starts = 0; last !== mainScript(PRODUCTION_DIST) && starts < 5; starts += 1) {
      context = await launch(profile);
      page = context.pages()[0]!;
      await openApp(page, site);
      last = await scriptOf(page);
      await context.close();
    }
    await use({ site, mirror, ...written, profile, pages: { afterSwitch, last } });
    localProxy.allowedPorts.delete(mirror.port);
    await mirror.stop();
    await site.stop();
    rmSync(directory, { recursive: true, force: true });
  }, { scope: "worker", timeout: 600_000 }],
  /** The new version with the old data, in a copy of the profile. No error may reach the page. */
  upgradedPage: async ({ upgrade, launch }, use) => {
    const profile = mkdtempSync(join(tmpdir(), "lumina-upgrade-copy-"));
    cpSync(upgrade.profile, profile, { recursive: true });
    const context = await launch(profile);
    const page = context.pages()[0]!;
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await open(page, upgrade.site);
    expect(await scriptOf(page), "the new version runs").toBe(mainScript(PRODUCTION_DIST));
    await use(page);
    await context.close();
    rmSync(profile, { recursive: true, force: true });
    expect(errors, "errors of the page").toEqual([]);
  },
});

/** Both kinds of the colour project: just saved by the old version, and the saved reference. */
async function checkColorProject(page: Page, path: string, colors: Record<string, number>): Promise<void> {
  const archive = new ZipReader(readFileSync(path));
  const { resources } = JSON.parse(new TextDecoder().decode(archive.read("manifest.json"))) as
    { resources: { assetId: string; path: string }[] };
  const editor = archive.read(resources.find(({ assetId }) => assetId === "converter.editor")!.path);
  expect([...editor.subarray(0, 2)], "the old format of the editor state (gzip)").toEqual([0x1f, 0x8b]);
  await openProject(page, path);
  expectColors(await colorShares(page), colors);
}

async function checkSurfaceProject(page: Page, path: string): Promise<void> {
  await openProject(page, path);
  // As upstream, the message is in the panel of the model, which only this tab shows.
  await page.getByRole("tab", { name: "创意中心" }).click();
  await expect(page.getByText(RESELECT).first()).toBeVisible({ timeout: 60_000 });
  await expect(page.getByText("cube_binary.stl").first()).toBeVisible();
  await expect(page.getByText("右侧点选面")).toBeVisible();
  // The model and the picture are usable: a new click selects the face.
  await clickSurface(page);
  await expect(page.getByText(RESELECT)).toHaveCount(0);
}

test.skip(({ browserName }) => browserName !== "chromium", "the old data is only made and opened in Chromium");
test.beforeEach(() => test.setTimeout(240_000));

test.describe("with the profile of the old version", () => {
  test.skip(!existsSync(join(OLD_DIST, "index.html")), "build the old site first: tools/e2e_old_site.sh");

  test("the new version replaces the old service worker", async ({ upgrade }) => {
    expect(upgrade.pages.afterSwitch).toBe(mainScript(OLD_DIST));
    expect(upgrade.pages.afterSwitch).not.toBe(mainScript(PRODUCTION_DIST));
    expect(upgrade.pages.last, "the new version runs").toBe(mainScript(PRODUCTION_DIST));
  });

  test("LUTs", async ({ upgradedPage: page, upgrade: { old } }) => {
    const now = await readLibrary(page);
    expect(now.luts).toEqual(old.luts);
    expect(now.lutColors).toMatchObject(old.lutColors);
    await page.getByRole("button", { name: "图像转换" }).click();
    await page.getByText("经典 LUT", { exact: true }).click();
    await expect(page.getByRole("button", { name: /^rybw4/ })).toBeVisible();
  });

  test("materials", async ({ upgradedPage: page, upgrade: { old } }) => {
    const now = await readLibrary(page);
    expect(old.materials.materials).toHaveLength(2);
    expect(now.materials).toMatchObject(old.materials);
    await page.getByRole("button", { name: "耗材管理" }).click();
    await page.getByRole("button", { name: "全部展开" }).click();
    await expect(page.getByText("PLA 白").first()).toBeVisible();
    await expect(page.getByText("PLA White").first()).toBeVisible();
  });

  test("the material index", async ({ upgradedPage: page, upgrade: { old, mirror } }) => {
    const now = await readLibrary(page);
    // The synchronised material and, as a local one, the own material.
    expect(old.sync).toMatchObject({ installed_count: 2, index_state: "ready" });
    // `source_scope` is not saved: every start signs it with a new random key (registry_catalog_cache.ts).
    expect(now.sync).toMatchObject({ ...old.sync, source_scope: expect.stringMatching(/^[0-9a-f]{64}$/) });
    // The choice of the user. The built-in address is another one, as upstream (public_resources.ts).
    const { mode, mirror_url, urls } = old.source;
    expect(mode).toBe("mirror");
    expect(now.source).toMatchObject({ mode, mirror_url, urls });
    // The index still works: the next revision replaces the first one.
    const next = makeMaterial(2);
    publish(mirror, [makeLut(1)], [next]);
    await apiJson(page, "GET", "/api/material-sync/catalog?refresh=true");
    await installMaterial(page, next);
    // As in registry.spec.ts, the directory of the other revision is then also listed, as a local material.
    const current = async () => ((await readLibrary(page)).sync.installed as { material_id: string; revision_id: string }[])
      .find(({ material_id }) => material_id === MATERIAL_ID)?.revision_id;
    expect(await current()).toBe("rev_2");
    await apiJson(page, "POST", "/api/material-sync/rollback", { material_id: MATERIAL_ID, revision_id: "rev_1" });
    expect(await current(), "the revision that the old version installed").toBe("rev_1");
  });

  test("3MF templates", async ({ upgradedPage: page, upgrade: { old } }) => {
    expect(old.templates.templates).toHaveLength(1);
    // The new version also reads the process settings of a saved template.
    const saved = old.templates.templates.map((template: object) => ({ ...template, print_process: {
      initial_layer_line_width_mm: 0.42, min_bead_width_pct: null, min_feature_size_pct: null, wall_generator: "arachne",
    } }));
    expect((await readLibrary(page)).templates).toEqual({ templates: saved });
    expect((await api(page, "DELETE", `/api/system/3mf-templates/${old.templates.templates[0].id}`)).status).toBe(200);
  });

  test("settings", async ({ upgradedPage: page, upgrade: { old } }) => {
    expect(old.settings.settings.preserve_upload_filename_for_3mf).toBe(true);
    expect((await readLibrary(page)).settings.settings).toMatchObject(old.settings.settings);
    await expect(page.getByRole("switch", { name: "上传后裁剪" })).not.toBeChecked();
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await page.locator("#settings-category-general").click();
    await expect(page.getByRole("switch", { name: KEEP_NAME })).toBeChecked();
  });

  test("the layout of the panels", async ({ upgradedPage: page, upgrade: { old } }) => {
    // The choices of the user. The app measures the heights and vertical positions again from the content.
    const choices = ({ state: { widgets } }: OldData["layout"]) => Object.fromEntries(
      Object.entries(widgets as Record<string, Record<string, unknown>>)
        // Version 10 shows the cloisonné panel again, as upstream.
        .filter(([id]) => id !== "cloisonne-settings")
        .map(([id, { collapsed, visible, snapEdge, stackOrder }]) => [id, { collapsed, visible, snapEdge, stackOrder }]));
    expect(old.layout.state.widgets["advanced-settings"]).toMatchObject({ collapsed: false, snapEdge: "left" });
    expect(choices(await layoutOf(page))).toEqual(choices(old.layout));
    await expect(page.getByRole("button", { name: "高级设置", exact: true })).toHaveAttribute("aria-expanded", "true");
  });

  test("the recovery draft", async ({ upgradedPage: page, upgrade: { old } }) => {
    // The draft holds the old format of the editor state (gzip).
    expect((await drafts(page)).map(({ editorHead }) => editorHead)).toContainEqual([0x1f, 0x8b]);
    await projectBar(page).getByRole("button", { name: /^工程/ }).click();
    const center = page.getByRole("dialog", { name: "工程" });
    await expect(center.getByRole("heading", { name: "有较新的恢复草稿" })).toBeVisible();
    await center.getByRole("button", { name: "恢复", exact: true }).first().click();
    await expect(center).toBeHidden({ timeout: 60_000 });
    expectColors(await colorShares(page), old.draftColors);
  });

  test("a project with a replaced colour", async ({ upgradedPage: page, upgrade }) => {
    await checkColorProject(page, upgrade.colorProject, upgrade.old.projectColors);
  });

  test("a project with a picture on a model", async ({ upgradedPage: page, upgrade }) => {
    await checkSurfaceProject(page, upgrade.surfaceProject);
  });
});

test.describe("projects saved by the old version", () => {
  test("a replaced colour", async ({ page, site }) => {
    await open(page, site);
    await checkColorProject(page, join(SAVED, "color.lum"),
      { [RED]: 0, [BLUE]: 32, [YELLOW]: 23, "794397": 35, fefefe: 8, "89ab7a": 3 });
  });

  test("a picture on a model", async ({ page, site }) => {
    await open(page, site);
    await checkSurfaceProject(page, join(SAVED, "model_surface.lum"));
  });
});
