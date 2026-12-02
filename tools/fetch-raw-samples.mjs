// SPDX-License-Identifier: AGPL-3.0-only
// Downloads the CC0 camera files listed in tests/fixtures/heicraw/raw_samples.json to
// tests/local-data/raw/, which is not in Git. Every file must match its recorded SHA-256.
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";

const root = new URL("../", import.meta.url);
const folder = new URL("tests/local-data/raw/", root);
const { samples } = JSON.parse(await readFile(new URL("tests/fixtures/heicraw/raw_samples.json", root), "utf8"));
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

await mkdir(folder, { recursive: true });
for (const { file, url, sha256: expected } of samples) {
  const target = new URL(file, folder);
  const existing = await readFile(target).catch(() => null);
  if (existing && sha256(existing) === expected) continue;
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${file}: HTTP ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (sha256(bytes) !== expected) throw new Error(`${file}: SHA-256 does not match`);
  const part = new URL(`${file}.part`, folder);
  await writeFile(part, bytes);
  await rename(part, target);
  console.log(`${file}: ${bytes.length} bytes`);
}
console.log(`${samples.length} samples are ready`);
