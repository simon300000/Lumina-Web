// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The features that came with upstream e31d78c8, only by clicking in the original interface: from the upload to a
 * downloaded 3MF. The unit tests compare the files with the original byte by byte; here the 3MF must open, and have
 * the expected objects, parts and filaments. No test may leave a page error, an error in the console, an error
 * prompt or an error banner.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ZipReader } from "../../web/src/lib/zip";
import { useLocalCatalog } from "./local_catalog";
import { REPO_DIR, closeStartupDialogs, expect, openApp, test, type Page } from "./services_fixtures";

const fixture = (path: string) => join(REPO_DIR, "tests/fixtures", path);
/** 200 × 200 pixels with a transparent margin: a blue disc with nine dots. */
const FLOWER = fixture("cloisonne_pipeline/flower.png");
const COLORS = ["White", "Red", "Yellow", "Blue"];
const GENERATE = "生成并下载";

/** Collects page errors and errors in the console, except those that `allowed` matches. */
function watchErrors(page: Page, allowed?: RegExp): string[] {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(`page error: ${error.stack ?? error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error" && !allowed?.test(message.text())) errors.push(message.text());
  });
  return errors;
}

async function expectNoErrors(page: Page, errors: string[]): Promise<void> {
  const prompts = page.getByRole("alertdialog");
  expect(await prompts.count(), (await prompts.allInnerTexts()).join("\n")).toBe(0);
  await expect(page.getByTestId("converter-diagnostic-banner")).toHaveCount(0);
  expect(errors).toEqual([]);
}

/** Open the converter with a LUT from "LUT管理" and the image, in the tab that has all panels. */
async function openConverter(page: Page, site: Parameters<typeof openApp>[1], image: string): Promise<void> {
  await openApp(page, site);
  await closeStartupDialogs(page);
  await page.getByRole("button", { name: "LUT管理" }).click();
  await page.locator("input[type=file][accept*='.npy']").setInputFiles(fixture("common/luts/rybw4.npy"));
  await expect(page.getByText("LUT 已保存: Custom - rybw4")).toBeVisible();

  await page.getByRole("button", { name: "图像转换" }).click();
  await page.getByText("经典 LUT", { exact: true }).click();
  await page.getByRole("button", { name: "选择 LUT 数据库…" }).click();
  const picker = page.getByRole("dialog", { name: "选择 LUT" });
  await picker.getByRole("button", { name: "个人" }).click();
  await picker.getByText("rybw4", { exact: true }).click();
  await picker.getByRole("button", { name: "确认" }).click();

  await page.locator("input[type=file]").first().setInputFiles(image);
  await page.getByRole("dialog", { name: "裁切与旋转" }).getByRole("button", { name: "使用原图" }).click();
  await page.getByRole("tab", { name: "创意中心" }).click();
}

/** Open a panel that is closed on a first visit. */
async function openPanel(page: Page, title: string): Promise<void> {
  await page.getByLabel(title, { exact: true }).getByRole("button", { name: "展开" }).click();
}

/** The inputs are hidden below their drawing, so click the label like a user. */
async function turnOn(page: Page, name: string): Promise<void> {
  await page.locator("label").getByText(name, { exact: true }).click();
  await expect(page.getByRole("switch", { name, exact: true })).toBeChecked();
}

async function choose(page: Page, name: string): Promise<void> {
  const option = page.getByRole("radio", { name, exact: true });
  await page.locator("label").filter({ has: option }).click();
  await expect(option).toBeChecked();
}

async function setNumber(page: Page, name: string, value: number): Promise<void> {
  const input = page.getByRole("textbox", { name: `${name} value`, exact: true });
  await input.fill(String(value));
  await input.press("Enter");
}

/** Resolves when the 3D view has loaded another GLB. The page logs this line then. */
function modelShown(page: Page): Promise<unknown> {
  return page.waitForEvent("console", {
    predicate: (message) => message.text().includes("preview: GLB loaded"), timeout: 120_000,
  });
}

async function preview(page: Page): Promise<void> {
  const shown = modelShown(page);
  await page.getByRole("button", { name: "预览", exact: true }).click();
  await expect(page.getByRole("heading", { name: "分层预览" })).toBeVisible({ timeout: 120_000 });
  await shown;
}

interface Part {
  name: string;
  extruder: number;
}
interface Model {
  /** The parts of each object. */
  objects: Part[][];
  filaments: string[];
  /** Lowest and highest vertex. */
  z: [number, number];
}

/** Unpack a 3MF, which also checks each CRC, and read what a slicer shows. */
function readModel(bytes: Uint8Array): Model {
  const zip = new ZipReader(bytes);
  const texts = new Map(zip.names.map((name) => [name, new TextDecoder().decode(zip.read(name))]));
  expect(texts.has("3D/3dmodel.model")).toBe(true);
  const objects = [...texts.get("Metadata/model_settings.config")!.matchAll(/<object [\s\S]*?<\/object>/g)].map(([xml]) =>
    [...xml.matchAll(/<part [\s\S]*?<\/part>/g)].map(([part]) => ({
      name: /key="name" value="([^"]*)"/.exec(part)![1]!,
      extruder: Number(/key="extruder" value="(\d+)"/.exec(part)![1]),
    })));
  const { filament_colour: filaments } =
    JSON.parse(texts.get("Metadata/project_settings.config")!) as { filament_colour: string[] };

  // One mesh for each part, and none is empty.
  const meshes = [...texts].filter(([name]) => name.startsWith("3D/Objects/"))
    .flatMap(([, xml]) => [...xml.matchAll(/<mesh>[\s\S]*?<\/mesh>/g)].map(([mesh]) => mesh));
  expect(meshes).toHaveLength(objects.flat().length);
  const z: [number, number] = [Infinity, -Infinity];
  for (const mesh of meshes) {
    expect(mesh).toContain("<triangle ");
    for (const [, value] of mesh.matchAll(/<vertex [^>]*\bz="([^"]*)"/g)) {
      z[0] = Math.min(z[0], Number(value));
      z[1] = Math.max(z[1], Number(value));
    }
  }
  for (const part of objects.flat()) {
    expect(part.extruder).toBeGreaterThanOrEqual(1);
    expect(part.extruder).toBeLessThanOrEqual(filaments.length);
  }
  return { objects, filaments, z };
}

const names = (parts: Part[] | undefined) => (parts ?? []).map((part) => part.name).sort();

/** Click a button that downloads a file, and return the file. */
async function download(page: Page, click: () => Promise<void>): Promise<{ name: string; bytes: Uint8Array }> {
  const started = page.waitForEvent("download", { timeout: 180_000 });
  await click();
  const file = await started;
  const path = join(test.info().outputDir, "download");
  await file.saveAs(path);
  return { name: file.suggestedFilename(), bytes: new Uint8Array(readFileSync(path)) };
}

async function generate(page: Page): Promise<Model> {
  const { name, bytes } = await download(page, () => page.getByRole("button", { name: GENERATE, exact: true }).click());
  expect(name).toMatch(/\.3mf$/);
  return readModel(bytes);
}

test.beforeEach(() => test.setTimeout(300_000));

test("cloisonné with the default wires", async ({ page, site }) => {
  const errors = watchErrors(page);
  await openConverter(page, site, FLOWER);
  await setNumber(page, "宽度", 40);
  await openPanel(page, "掐丝珐琅设置");
  await turnOn(page, "启用掐丝珐琅");
  await expect(page.getByRole("radio", { name: "结构轮廓" })).toBeChecked();
  await preview(page);

  // After the export, the 3D view shows the finished wires instead of the quick preview.
  const finished = modelShown(page);
  const model = await generate(page);
  await finished;
  expect(model.objects).toHaveLength(1);
  expect(names(model.objects[0])).toEqual([...COLORS, "Backing", "Wire"].sort());
  // The wire has its own gold filament.
  expect(model.filaments).toHaveLength(5);
  expect(model.objects[0]!.find((part) => part.name === "Wire")!.extruder).toBe(5);
  await expectNoErrors(page, errors);
});

test("cloisonné with an uploaded wire map", async ({ page, site }) => {
  const errors = watchErrors(page);
  await openConverter(page, site, FLOWER);
  await setNumber(page, "宽度", 40);
  await openPanel(page, "掐丝珐琅设置");
  await turnOn(page, "启用掐丝珐琅");
  await choose(page, "自定义掐丝图");
  await expect(page.getByText("请先上传掐丝图，再生成模型。")).toBeVisible();
  await page.locator("input[type=file][accept='.png,.jpg,.jpeg,.webp,.bmp,.svg']")
    .setInputFiles(fixture("cloisonne_pipeline/map.png"));
  // Without a session, the map waits for the preview, which uploads it.
  await expect(page.getByText("已选择文件，预览主图后会自动上传。")).toBeVisible();
  await preview(page);
  await expect(page.getByText("已选择文件，预览主图后会自动上传。")).toBeHidden({ timeout: 60_000 });
  await expect(page.getByRole("button", { name: "清除", exact: true })).toBeVisible();

  const finished = modelShown(page);
  const model = await generate(page);
  await finished;
  expect(names(model.objects[0])).toEqual([...COLORS, "Backing", "Wire"].sort());
  expect(model.filaments).toHaveLength(5);
  await expectNoErrors(page, errors);
});

test("a puzzle has one object for each piece", async ({ page, site }) => {
  const errors = watchErrors(page);
  await openConverter(page, site, FLOWER);
  await setNumber(page, "宽度", 40);
  await openPanel(page, "拼图设置");
  await turnOn(page, "启用拼图模式");
  await preview(page);
  const model = await generate(page);
  // 40 × 40 mm in pieces of 20 × 20 mm.
  expect(model.objects.map(names)).toEqual(Array(4).fill([...COLORS].sort()));
  expect(model.filaments).toHaveLength(4);
  await expectNoErrors(page, errors);
});

test("a batch of two images is one 3MF with two objects", async ({ page, site }) => {
  // The second image cancels the automatic preview of the first one. This deletes its input, and a preview that is
  // already running then logs that the file is missing. Nobody waits for its result.
  const errors = watchErrors(page, /"event":"preview_pipeline_aborted".*"error_type":"FileNotFoundError"/);
  await openConverter(page, site, FLOWER);
  await setNumber(page, "宽度", 30);
  await page.locator("input[type=file][multiple]").setInputFiles(fixture("common/images/alpha.png"));
  await expect(page.getByText("已选 2 个文件")).toBeVisible();
  const shown = modelShown(page);
  await page.getByRole("button", { name: "批量生成" }).click();
  const link = page.getByRole("link", { name: "下载批量 3MF" });
  await expect(link).toBeVisible({ timeout: 180_000 });
  await expect(page.getByText("成功 2 / 总计 2")).toBeVisible();
  await shown;
  const { name, bytes } = await download(page, () => link.click());
  expect(name).toMatch(/\.3mf$/);
  const model = readModel(bytes);
  expect(model.objects.map(names)).toEqual(Array(2).fill([...COLORS].sort()));
  expect(model.filaments).toHaveLength(4);
  await expectNoErrors(page, errors);
});

test("a large format is a ZIP with one 3MF for each tile", async ({ page, site }) => {
  const errors = watchErrors(page);
  await openConverter(page, site, FLOWER);
  await setNumber(page, "宽度", 60);
  await turnOn(page, "大画幅模式");
  await setNumber(page, "切片宽度", 50);
  await setNumber(page, "切片高度", 50);
  await expect(page.getByText("2×2 = 4 (10×10mm)")).toBeVisible();
  await preview(page);
  const { name, bytes } = await download(page, () =>
    page.getByRole("button", { name: `${GENERATE} ZIP`, exact: true }).click());
  expect(name).toMatch(/\.zip$/);
  const zip = new ZipReader(bytes);
  // The corner tile (R2C2) of the disc is transparent, so it may be left out or empty: check the others.
  const tiles = zip.names.map((tile) => /_(R\dC\d)\.3mf$/.exec(tile)?.[1]);
  expect(tiles).toEqual(expect.arrayContaining(["R1C1", "R1C2", "R2C1"]));
  for (const tile of zip.names) {
    const model = readModel(zip.read(tile));
    expect(model.objects, tile).toHaveLength(1);
    expect(model.filaments, tile).toHaveLength(4);
  }
  await expectNoErrors(page, errors);
});

test("the viewing face up with a separate backing", async ({ page, site }) => {
  const errors = watchErrors(page);
  await openConverter(page, site, FLOWER);
  await setNumber(page, "宽度", 30);
  await choose(page, "单面");
  await choose(page, "朝上");
  await openPanel(page, "高级设置");
  await turnOn(page, "分离底板");
  await preview(page);
  const model = await generate(page);
  expect(names(model.objects[0])).toEqual([...COLORS, "Backing"].sort());
  expect(model.filaments).toHaveLength(4);
  await expectNoErrors(page, errors);
});

test("a double-sided model with a coating", async ({ page, site }) => {
  const errors = watchErrors(page);
  await openConverter(page, site, FLOWER);
  await setNumber(page, "宽度", 30);
  await choose(page, "双面");
  await openPanel(page, "透明镀层设置");
  await turnOn(page, "启用透明镀层");
  await preview(page);
  const model = await generate(page);
  expect(names(model.objects[0])).toEqual([...COLORS, "Coating"].sort());
  expect(model.filaments).toHaveLength(5);
  // 5 colour layers of 0.08 mm on both sides of the 1.2 mm backing, and a coating of 0.08 mm on both sides.
  expect(model.z[1] - model.z[0]).toBeCloseTo(2.16, 3);
  await expectNoErrors(page, errors);
});

test("a relief is higher than a flat model", async ({ page, site }) => {
  const errors = watchErrors(page);
  await openConverter(page, site, FLOWER);
  await setNumber(page, "宽度", 30);
  await openPanel(page, "浮雕设置");
  await turnOn(page, "启用浮雕");
  await preview(page);
  const model = await generate(page);
  expect(names(model.objects[0])).toEqual([...COLORS].sort());
  // A flat model has 1.2 mm backing and 5 colour layers of 0.08 mm.
  expect(model.z[1] - model.z[0]).toBeGreaterThan(1.7);
  await expectNoErrors(page, errors);
});

for (const [kind, other] of [["外", "内"], ["内", "外"]] as const) {
  test(`only the ${kind === "外" ? "outer" : "inner"} outline`, async ({ page, site }) => {
    const errors = watchErrors(page);
    // A ring: the inner outline needs a closed hole.
    await page.goto("about:blank");
    const ring = await page.evaluate(() => {
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 120;
      const context = canvas.getContext("2d")!;
      context.lineWidth = 30;
      for (const [index, color] of ["#e03030", "#2040d0"].entries()) {
        context.strokeStyle = color;
        context.beginPath();
        context.arc(60, 60, 40, index * Math.PI, (index + 1) * Math.PI);
        context.stroke();
      }
      return canvas.toDataURL("image/png").split(",")[1]!;
    });
    const image = test.info().outputPath("ring.png");
    writeFileSync(image, Buffer.from(ring, "base64"));

    await openConverter(page, site, image);
    await setNumber(page, "宽度", 30);
    await openPanel(page, "外轮廓设置");
    await turnOn(page, `启用${kind}轮廓`);
    await expect(page.getByRole("switch", { name: `启用${other}轮廓` })).not.toBeChecked();
    await preview(page);
    const model = await generate(page);
    expect(model.objects).toHaveLength(1);
    expect(names(model.objects[0])).toContain("Outline");
    expect(model.filaments).toHaveLength(5);
    await expectNoErrors(page, errors);
  });
}

test("the 2D view simulates the print", async ({ page, site }) => {
  const errors = watchErrors(page);
  await openConverter(page, site, FLOWER);
  await setNumber(page, "宽度", 30);
  await preview(page);
  await page.getByRole("tab", { name: "颜色调整" }).click();
  await page.getByTestId("color-preview-2d-view-print").click();
  const canvas = page.getByTestId("print-resolution-preview-canvas");
  await expect(canvas).toHaveAttribute("data-active", "true", { timeout: 60_000 });
  /** The number of different colours that are drawn. */
  const colors = () => canvas.evaluate((element: HTMLCanvasElement) => {
    const { data } = element.getContext("2d")!.getImageData(0, 0, element.width, element.height);
    const found = new Set<number>();
    for (let index = 0; index < data.length; index += 4) {
      if (data[index + 3] === 255) found.add((data[index]! << 16) | (data[index + 1]! << 8) | data[index + 2]!);
    }
    return found.size;
  });
  await expect.poll(colors, { timeout: 30_000 }).toBeGreaterThan(3);
  await page.getByTestId("color-preview-2d-view-design").click();
  await expect(canvas).not.toHaveAttribute("data-active", "true");
  await expectNoErrors(page, errors);
});

test("all pages open without errors", async ({ page, site, localProxy }) => {
  // The Creative Workshop is paused, and its page asks for the modules.
  const errors = watchErrors(page, /\/workshop\/v1\/(modules|catalog)|status of 501/);
  await openApp(page, site);
  await closeStartupDialogs(page);
  const stopCatalog = await useLocalCatalog(page, localProxy);
  try {
    const main = page.locator("main").last();
    const visit = async (name: string) => {
      await expect.poll(async () => (await main.innerText()).trim().length, { message: `${name} is empty` })
        .toBeGreaterThan(10);
      // Requests of the page can still fail after its first text appeared.
      await page.waitForTimeout(700);
      await expect(page.getByRole("alertdialog"), name).toHaveCount(0);
      await expect(page.getByRole("dialog"), name).toHaveCount(0);
      expect(errors, name).toEqual([]);
    };
    const visited: string[] = [];
    for (const name of ["图像转换", "耗材管理", "LUT管理", "图像转矢量", "创意工坊", "设置"]) {
      await page.locator("header").getByRole("button", { name, exact: true }).click();
      await visit(name);
      visited.push(name);
      if (!["图像转换", "耗材管理", "LUT管理"].includes(name)) continue;
      for (const tab of await page.getByRole("tab").all()) {
        const label = (await tab.getAttribute("aria-label"))!;
        await tab.click();
        await expect(tab).toHaveAttribute("aria-selected", "true");
        await visit(`${name} / ${label}`);
        visited.push(label);
      }
    }
    // 6 pages with 3, 8 and 7 tabs.
    expect(visited).toHaveLength(24);
  } finally {
    await stopCatalog();
  }
});
