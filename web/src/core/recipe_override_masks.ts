// SPDX-License-Identifier: AGPL-3.0-only
// Lumina-Web only: the file format of `recipe_override_masks_path` (generate.py and puzzle.py write a pickle of
// {region_id: bool (H, W) mask}; S03 reads it). The Web writes an uncompressed .npz instead. A region_id is any
// string from the client, so a member name is its UTF-16 code units as 4 lowercase hex digits each, plus ".npy".
import type { NpyArray } from "../lib/npy";
import { loadNpz, saveNpz } from "../lib/npy";

/** The npz member name (without ".npy") of a region_id. */
export function encodeRecipeOverrideMaskName(regionId: string): string {
  let out = "";
  for (let i = 0; i < regionId.length; i++) out += regionId.charCodeAt(i).toString(16).padStart(4, "0");
  return out;
}

/** The region_id of an npz member name (without ".npy"), or null for a name this format does not write. */
export function decodeRecipeOverrideMaskName(name: string): string | null {
  if (name.length % 4 !== 0 || !/^[0-9a-f]*$/.test(name)) return null;
  let out = "";
  for (let i = 0; i < name.length; i += 4) out += String.fromCharCode(parseInt(name.slice(i, i + 4), 16));
  return out;
}

/** The bytes of the .npz for {region_id: mask}, in the order of the map. */
export function saveRecipeOverrideMasks(masks: Map<string, NpyArray>): Uint8Array {
  const members: Record<string, NpyArray> = Object.create(null);
  for (const [regionId, mask] of masks) members[encodeRecipeOverrideMaskName(regionId)] = mask;
  return saveNpz(members);
}

/** Read {region_id: mask} back. Errors of the npz reader propagate; S03 treats them like a failed unpickle. */
export function loadRecipeOverrideMasks(bytes: Uint8Array): Map<string, NpyArray> {
  const npz = loadNpz(bytes);
  const out = new Map<string, NpyArray>();
  for (const file of npz.files) {
    const regionId = decodeRecipeOverrideMaskName(file);
    if (regionId === null) continue;
    out.set(regionId, npz.get(file));
  }
  return out;
}
