// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The single-stage kit in a compute Worker, for tests/e2e/services_kit.spec.ts: the machine registry of the site,
 * fatcat and n3mf, the 3MF and the kit ZIP in storage (OPFS in the browser). Time and UUIDs are fixed as in
 * tools/oracle/gen_services_kit.py. Returns the hashes of the ZIP members and of the members of its 3MF, and
 * removes the files.
 */
import { ensureMachineRegistrySource } from "../api/machine_registry_source";
import { paletteEntry } from "../config/lut_metadata";
import { generateSingleStageKit } from "../core/single_stage/kit";
import { openZipFile } from "../lib/zip_file";
import { fileExists, readFileBytes, removeFile } from "./storage";

async function sha256(data: Uint8Array): Promise<string> {
  const copy = new Uint8Array(data); // not shared
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", copy)), (byte) =>
    byte.toString(16).padStart(2, "0")).join("");
}

export interface KitMember {
  name: string;
  sha256: string;
  /** For the 3MF: its members (PNG files without a hash, as their bytes may differ). */
  members?: { name: string; sha256: string | null }[];
}

export interface KitCheckResult {
  scope: string;
  zipFilename: string;
  manifestFilename: string;
  preview: { size: [number, number]; sha256: string };
  members: KitMember[];
  /** Whether the ZIP and the manifest were in storage before they were removed. */
  stored: boolean;
}

/** The "default" case of the reference: White substrate, Red sample, default arguments. */
export async function runKitCheck(): Promise<KitCheckResult> {
  await ensureMachineRegistrySource();
  let count = 0;
  const result = await generateSingleStageKit({
    palette: [
      paletteEntry({ color: "White", hex_color: "#FFFFFF", color_name: "White" }),
      paletteEntry({ color: "Red", hex_color: "#DC143C" }),
    ],
  }, {
    now: () => new Date(2026, 0, 2, 3, 4, 5),
    uuid4: () => `00000000-0000-5234-8000-${(++count).toString(16).padStart(12, "0")}`,
  });
  try {
    const zip = await openZipFile(new Blob([await readFileBytes(result.zip_path)]));
    const members: KitMember[] = [];
    for (const info of zip.entries) {
      const data = await zip.read(info.name);
      const member: KitMember = { name: info.name, sha256: await sha256(data) };
      if (info.name.endsWith(".3mf")) {
        const inner = await openZipFile(new Blob([new Uint8Array(data)]));
        member.members = [];
        for (const item of inner.entries) {
          let bytes = await inner.read(item.name);
          // The writer uses the current day. The reference has METADATA_DAY of tools/oracle/threemf_common.py.
          if (item.name === "3D/3dmodel.model") {
            bytes = new TextEncoder().encode(new TextDecoder().decode(bytes)
              .replace(/(<metadata name="(?:Creation|Modification)Date">)\d{4}-\d{2}-\d{2}/g, (_match, tag: string) => `${tag}2026-12-02`));
          }
          const png = bytes[0] === 0x89 && bytes[1] === 0x50;
          member.members.push({ name: item.name, sha256: png ? null : await sha256(bytes) });
        }
      }
      members.push(member);
    }
    const preview = result.preview_image;
    return {
      scope: self.constructor.name,
      zipFilename: result.zip_filename,
      manifestFilename: result.manifest_filename,
      preview: { size: [preview.width, preview.height], sha256: await sha256(preview.data) },
      members,
      stored: (await fileExists(result.zip_path)) && (await fileExists(result.manifest_path)),
    };
  } finally {
    await removeFile(result.zip_path);
    await removeFile(result.manifest_path);
  }
}
