// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The 3MF and GLB export in a compute Worker, for tests/e2e/threemf.spec.ts. Node runs the same function in
 * web/test/e2e_threemf.test.ts; both must give the hashes in tests/fixtures/threemf/web-output.json.
 *
 * It loads fatcat (with its data pack) and n3mf, writes a Bambu Studio project for two boxes to storage
 * (OPFS in the browser), reads it back, and checks that a failed write leaves no file.
 */
import { setMachineRegistrySource } from "../core/machine_registry";
import { Scene, Trimesh } from "../lib/trimesh";
import { exportSceneGlb } from "../lib/trimesh_gltf";
import { loadFatcat } from "../wasm/fatcat";
import { detectWatermark } from "../wasm/n3mf";
import { exportSceneWithSlicerMetadata } from "../utils/slicer_3mf_writer";
import { publishFile } from "../utils/threemf_io";
import { readStaticData } from "./static_data";
import { fileExists, newTempPath, readFileBytes, removeFile } from "./storage";

const BOX_FACES = [
  0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4, 1, 2, 6, 1, 6, 5, 2, 3, 7, 2, 7, 6, 3, 0, 4, 3, 4, 7,
];

function box([x0, y0, z0, x1, y1, z1]: number[]): Trimesh {
  return new Trimesh(Float64Array.of(
    x0!, y0!, z0!, x1!, y0!, z0!, x1!, y1!, z0!, x0!, y1!, z0!,
    x0!, y0!, z1!, x1!, y0!, z1!, x1!, y1!, z1!, x0!, y1!, z1!,
  ), Int32Array.from(BOX_FACES));
}

async function sha256(data: Uint8Array): Promise<string> {
  const copy = new Uint8Array(data); // not shared
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", copy)), (byte) =>
    byte.toString(16).padStart(2, "0")).join("");
}

export interface ThreemfCheckResult {
  scope: string;
  threemf: { sha256: string; size: number; hasL2: boolean };
  glb: { sha256: string; size: number };
  /** A write that fails part way leaves no file. */
  failedWriteRemoved: boolean;
  /** The 3MF itself, only with `keepBytes` (for the Node test). */
  bytes?: Uint8Array;
}

export async function runThreemfCheck(options: { keepBytes?: boolean } = {}): Promise<ThreemfCheckResult> {
  setMachineRegistrySource({
    registryJson: new TextDecoder().decode(await readStaticData("machine_registry/registry.json")),
  });
  await loadFatcat();

  // The first case of tests/fixtures/threemf/cases.json.gz.
  const names = ["白色 White", "Cyan & <Blue>"];
  const scene = new Scene();
  scene.addGeometry(box([-20.1, -15.25, 0.0, 20.3, 15.75, 1.2]), names[0]!);
  scene.addGeometry(box([-20.1, -15.25, 1.2, 0.1, 15.75, 1.6]), names[1]!);
  let count = 0;
  const path = await exportSceneWithSlicerMetadata({
    scene, outputPath: "device BambuStudio:bbl:bambu-lab-a1:0.2.3mf",
    baseHeightMm: 1.2, colorHeightMm: 0.4, faceOrientation: "up", slicer: "BambuStudio", nozzleSize: "0.2",
    deviceProfileId: "BambuStudio:bbl:bambu-lab-a1:0.2", printerId: "bambu-lab-a1",
    materialTypes: new Map(names.map((name) => [name, "PLA"])), slotNames: names,
    previewColors: new Map([[0, [200, 0, 10, 255]], [1, [180, 30, 10, 255]]]),
    metadataDate: "2026-12-02",
    uuid4: () => `00000000-0000-5234-8000-${(count += 1).toString(16).padStart(12, "0")}`,
  });
  const bytes = await readFileBytes(path);
  const watermark = await detectWatermark(bytes);
  await removeFile(path);

  const colored = new Scene();
  for (const [name, mesh] of scene.geometry) {
    mesh.visual.faceColors = name === names[0] ? [200, 0, 10, 255] : [180, 30, 10, 255];
    colored.addGeometry(mesh, name);
  }
  const glb = exportSceneGlb(colored);

  const failedPath = newTempPath(".3mf");
  try {
    await publishFile(failedPath, (file) => {
      file.write(new Uint8Array(1 << 20));
      throw new Error("stop");
    });
  } catch {
    // Expected.
  }

  return {
    scope: globalThis.constructor?.name ?? "",
    threemf: { sha256: await sha256(bytes), size: bytes.length, hasL2: watermark.hasL2 },
    glb: { sha256: await sha256(glb), size: glb.length },
    failedWriteRemoved: !(await fileExists(failedPath)),
    ...(options.keepBytes ? { bytes } : {}),
  };
}
