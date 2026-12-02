// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The entry points that `api/ports_wiring.ts` connects at engine start, with the real implementations, compared
 * with the original (`tools/oracle/gen_services_ports.py` → `tests/fixtures/services/ports/`).
 *
 * Comparison rules (fixed in the generator before any web result existed): exact. Print photos: the returned
 * text, or the error type and message. `validate-heightmap` and `image-preview`: status and body; for an
 * accepted preview also whether the served file is the upload, and the format, mode, size and SHA-256 of the
 * RGBA pixels of the served file. Where the original route raises (the test client re-raises it, status 500),
 * the error type and message that the route throws are compared.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { wirePorts } from "../src/api/ports_wiring";
import { initPrintPhotoCodec } from "../src/api/print_photo_codec";
import { cleanAndVerifyPrintPhoto } from "../src/api/routers/contributions";
import { router as systemRouter } from "../src/api/routers/system";
import { fileRegistry, workerPool } from "../src/api/dependencies";
import { serializeError } from "../src/engine/errors";
import { type EngineRequest, HTTPException } from "../src/engine/http";
import { dispatch } from "../src/engine/router";
import { readFileBytes } from "../src/engine/storage";
import { initImageCodec, openImage } from "../src/lib/pillow_open";

const fixture = <T>(name: string): T =>
  JSON.parse(readFileSync(new URL(`../../tests/fixtures/services/ports/${name}.json`, import.meta.url), "utf8")) as T;

const fromBase64 = (text: string) => Uint8Array.from(Buffer.from(text, "base64"));

function errorOf(error: unknown): [string, string] {
  const serialized = serializeError(error);
  return [serialized.registered ?? `unregistered ${serialized.name}`, serialized.message];
}

interface Answer { status: number; body: unknown }

/** Like the app: HTTPException becomes a response; other errors are reported with their type. */
async function post(path: string, file: File): Promise<Answer> {
  const request: EngineRequest = {
    method: "POST", path, query: new URLSearchParams(), headers: new Headers(),
    body: { kind: "form", entries: [["file", file]] }, signal: new AbortController().signal,
  };
  try {
    const response = await dispatch(systemRouter.routes, request);
    return { status: response.status, body: JSON.parse(response.body as string) as unknown };
  } catch (error) {
    if (error instanceof HTTPException) return { status: error.status_code, body: { detail: error.detail } };
    const [type, message] = errorOf(error);
    return { status: 500, body: { _exception: [type, message] } };
  }
}

beforeAll(async () => {
  workerPool.start();
  wirePorts();
  await initPrintPhotoCodec();
  await initImageCodec();
});

// ------------------------------------------------------------------------------------------------ wiring

describe("wirePorts()", () => {
  it("connects everything main implements, including the real preview_resources", async () => {
    const { systemPorts } = await import("../src/api/system_ports");
    const { getLutPath, loadTemplate } = await import("../src/api/feedback_ports");
    const { contributionDeps } = await import("../src/core/resource_contribution_deps");
    const { getPrintPhotoCodec } = await import("../src/api/print_photo_codec");
    expect(typeof systemPorts().heightmapLoadAndValidate).toBe("function");
    expect(typeof systemPorts().prepareBrowserPreview).toBe("function");
    expect(getPrintPhotoCodec()).toBeTruthy();
    // threemf and lutcore are connected (tested with the real modules in services_ports2.test.ts);
    // the registry functions of contributions are connected in services_ports2.test.ts.
    for (const name of ["listPrinterProfiles", "supportedSlicers", "defaultSlicerId", "loadMachineRegistry",
      "machineRegistryAssetExists", "resolveInstalledBedModel", "templates"] as const) {
      expect(systemPorts()[name], name).toBeDefined();
    }
    // converterapi connects the three functions of `api/preview_resources` directly: the port members are the real ones.
    const preview = await import("../src/api/preview_resources");
    for (const name of ["validatePreviewContext", "registerPreviewResourceUpload", "registerPreviewForArtifact"] as const) {
      expect(systemPorts()[name], name).toBe(preview[name]);
    }
    await expect(getLutPath("x")).resolves.toBeNull();
    await expect(loadTemplate("x")).rejects.toThrow("Invalid custom 3MF template ID");
    expect(typeof contributionDeps.getLutPath).toBe("function");
    expect(typeof contributionDeps.parseLut).toBe("function");
    expect(typeof contributionDeps.resolveSavedMaterialDir).toBe("function");
    expect(typeof contributionDeps.measuredGradientPreview).toBe("function");
  });
});

// ------------------------------------------------------------------------------------------------ print photos

interface PhotoCase {
  name: string;
  value?: string;
  zeros?: number;
  result: { ok: string } | { error: [string, string] };
}

function checkPhoto(value: string): PhotoCase["result"] {
  try {
    return { ok: cleanAndVerifyPrintPhoto(value) };
  } catch (error) {
    return { error: errorOf(error) };
  }
}

/**
 * Known differences (see handoff-services-ports): Pillow opens PPM, TGA and ICO and then rejects them with
 * "Use a static JPG, PNG or WebP print photo."; lib/pillow_open.ts has no plugin for these formats, so they are
 * rejected with "Could not read this print photo. Use JPG, PNG or WebP." Both are the same 422 rejection.
 */
const PHOTO_KNOWN_DIFFERENCES = ["ppm", "tga", "ico"];

describe("print photos (setPrintPhotoCodec → lib/pillow_open)", () => {
  const cases = fixture<PhotoCase[]>("print_photos");
  const valueOf = (c: PhotoCase) => c.value ?? Buffer.from(new Uint8Array(c.zeros!)).toString("base64");
  const same = cases.filter((c) => !PHOTO_KNOWN_DIFFERENCES.includes(c.name));
  const known = cases.filter((c) => PHOTO_KNOWN_DIFFERENCES.includes(c.name));
  it.each(same.map((c) => [c.name, c] as const))("%s", (_name, expected) => {
    expect(checkPhoto(valueOf(expected))).toEqual(expected.result);
  });
  it.skip.each(known.map((c) => [c.name, c] as const))("known differences: %s", (_name, expected) => {
    expect(checkPhoto(valueOf(expected))).toEqual(expected.result);
  });
  it("differs from the original exactly in the known cases, and still rejects them", () => {
    const differing = cases.filter((c) => JSON.stringify(checkPhoto(valueOf(c))) !== JSON.stringify(c.result));
    expect(differing.map((c) => c.name)).toEqual(PHOTO_KNOWN_DIFFERENCES);
    for (const c of known) {
      expect(c.result).toEqual({ error: ["ValueError", "Use a static JPG, PNG or WebP print photo."] });
      expect(checkPhoto(valueOf(c))).toEqual({ error: ["ValueError", "Could not read this print photo. Use JPG, PNG or WebP."] });
    }
  });
});

// --------------------------------------------------------------------------------------------- heightmap

interface UploadCase { name: string; filename: string; type: string; data: string; status: number; body: unknown }

describe("POST /api/system/validate-heightmap (compute task system.validate_heightmap)", () => {
  const cases = fixture<UploadCase[]>("heightmap");
  it.each(cases.map((c) => [c.name, c] as const))("%s", async (_name, expected) => {
    const file = new File([fromBase64(expected.data)], expected.filename, { type: expected.type });
    expect(await post("/api/system/validate-heightmap", file)).toEqual({ status: expected.status, body: expected.body });
  });
});

// ------------------------------------------------------------------------------------------------ image preview

interface PreviewCase extends UploadCase {
  file?: { same_as_upload: boolean; format: string; mode: string; size: [number, number]; rgba_sha256: string };
}

describe("POST /api/system/image-preview (compute task system.prepare_browser_preview)", () => {
  const cases = fixture<PreviewCase[]>("browser_preview");
  it.each(cases.map((c) => [c.name, c] as const))("%s", async (_name, expected) => {
    const upload = fromBase64(expected.data);
    const answer = await post("/api/system/image-preview", new File([upload], expected.filename, { type: expected.type }));
    if (answer.status !== 200) {
      expect(answer).toEqual({ status: expected.status, body: expected.body });
      return;
    }
    const { preview_url: url, ...body } = answer.body as { preview_url: string };
    expect({ status: answer.status, body }).toEqual({ status: expected.status, body: expected.body });
    const resolved = await fileRegistry.resolve(url.replace("/api/files/", ""));
    const served = await readFileBytes(resolved!.path);
    const image = openImage(served);
    const rgba = image.convert("RGBA").toUint8Array().data;
    expect({
      same_as_upload: Buffer.from(served).equals(Buffer.from(upload)),
      format: image.format,
      mode: image.mode,
      size: [image.width, image.height],
      rgba_sha256: createHash("sha256").update(rgba).digest("hex"),
    }).toEqual(expected.file);
  });
});
