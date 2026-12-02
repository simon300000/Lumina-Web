// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Test replacements for the library and image functions that contributions need, and routes to use the queue
 * directly. They are only included with `LUMINA_E2E=1`.
 */
import type { Dict } from "../../core/python_dict";
import { type ResourceKind, encodeUtf8, sha } from "../../core/resource_contribution";
import { type ResourceContributionDeps, setResourceContributionDeps } from "../../core/resource_contribution_deps";
import { FileNotFoundError, UnidentifiedImageError } from "../../engine/errors";
import { APIRouter } from "../../engine/router";
import * as t from "../../engine/schema";
import { getUserFile } from "../../engine/user_files";
import { type PrintPhotoCodec, setPrintPhotoCodec } from "../print_photo_codec";
import { captureCalibration, processOne } from "../services/contribution_queue";
import { connection } from "../services/resource_contribution";

/** A direct port of `_material_content_hash_from_file_records`. The material package module will own it. */
export async function materialContentHashFromFileRecords(records: Dict[]): Promise<string> {
  const lines = records
    .filter((record) => ["material_archive", "stage_a_parameters"].includes(String(record.role)))
    .sort((a, b) => (String(a.role) < String(b.role) ? -1 : 1))
    .map((record) => {
      const name = record.role === "material_archive" ? "material.json" : String(record.path).split("/").at(-1);
      return `${name}:${String(record.sha256)}`;
    });
  return `sha256:${await sha(encodeUtf8(lines.join("\n")))}`;
}

const testLibrary: Partial<ResourceContributionDeps> = {
  async resolveSavedMaterialDir(key) {
    if (!await getUserFile(`materials/${key}/material.json`)) {
      throw new FileNotFoundError(`Saved material directory not found: ${key}`);
    }
    return `materials/${key}`;
  },
  resolveStageAParamsPath: (directory) => `${directory}/stage_A_parameters.json`,
  displayPayloadFromMaterialArchive: (archive) =>
    ({ material_name: archive.material_name, brand: archive.brand, material_type: archive.material_type }),
  measuredGradientPreview: () => ({}),
  pickerMetadataFromArchive: () => ({}),
  materialContentHashFromFileRecords,
  installedMaterials: () => [],
};

const testCodec: PrintPhotoCodec = {
  init: () => Promise.resolve(),
  open(data) {
    if (data[0] !== 0x89) throw new UnidentifiedImageError("cannot identify image file");
    const view = new DataView(data.buffer, data.byteOffset);
    return { format: "PNG", isAnimated: false, width: view.getUint32(16), height: view.getUint32(20), load: () => null };
  },
  withBombWarningAsError: (fn) => fn(),
};

export function createE2eCommunityRouter(): APIRouter {
  const router = new APIRouter("/community");

  router.post("/setup", {}, () => {
    setResourceContributionDeps(testLibrary);
    setPrintPhotoCodec(testCodec);
    return { ok: true };
  });

  router.post("/capture", {
    body: t.model("Capture", { kind: t.literal("materials", "luts"), key: t.str(), print_images: t.list(t.any()) }),
  }, ({ body }) => captureCalibration(body.kind as ResourceKind, body.key, { printImages: body.print_images }));

  router.post("/process-one", {}, async () => {
    await processOne();
    return { ok: true };
  });

  /** What a page could see of the connection object. */
  router.get("/connection-object", {}, () => ({ text: JSON.stringify(connection) }));

  return router;
}
