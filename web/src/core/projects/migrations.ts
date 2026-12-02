// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/projects/migrations.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Migrations from legacy lumina-recipe inputs.
 *
 * 旧 lumina-recipe 输入迁移。
 */
import { BinasciiError, ValueError } from "../../engine/errors";
import { pyBool, pyStr } from "../../lib/py_builtins";
import { ProjectFormatError } from "./errors";
import { AssetBlob, ProjectSnapshot, WorkflowDocument, dictGet, isDict } from "./schema";

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/**
 * `base64.b64decode(text, validate=True)` (binascii strict mode): only the alphabet, padding only at the end and
 * only as much as needed. The texts of binascii.Error are not kept (the caller replaces them).
 */
export function b64decodeStrict(text: string): Uint8Array {
  if (/[^\x00-\x7f]/.test(text)) throw new ValueError("string argument should contain only ASCII characters");
  if (text.startsWith("=")) throw new BinasciiError("Leading padding not allowed");
  const match = /^([A-Za-z0-9+/]*)(=*)$/.exec(text);
  if (match === null) throw new BinasciiError("Only base64 data is allowed");
  const [, data, padding] = match as unknown as [string, string, string];
  if (data.length % 4 === 1) {
    throw new BinasciiError(
      `Invalid base64-encoded string: number of data characters (${data.length}) cannot be 1 more than a multiple of 4`,
    );
  }
  const needed = (4 - (data.length % 4)) % 4;
  if (padding.length !== needed) {
    throw new BinasciiError(padding.length > needed && needed === 0 ? "Excess data after padding" : "Incorrect padding");
  }
  const out = new Uint8Array(Math.floor((data.length * 3) / 4));
  let bits = 0;
  let value = 0;
  let index = 0;
  for (const char of data) {
    value = (value << 6) | ALPHABET.indexOf(char);
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[index++] = (value >> bits) & 0xff;
    }
  }
  return out;
}

/**
 * Convert a legacy recipe without inventing omitted editing state.
 *
 * 将旧配方转换为工程，但不捏造旧格式不存在的编辑状态。
 */
export function migrateLegacyRecipe(raw: unknown): ProjectSnapshot {
  if (!isDict(raw) || dictGet(raw, "format") !== "lumina-recipe") {
    throw new ProjectFormatError("legacy input is not a lumina-recipe");
  }
  const assets: AssetBlob[] = [];
  const rawAssets = dictGet(raw, "asset");
  if (isDict(rawAssets)) {
    for (const [assetId, descriptor] of rawAssets) {
      if (!isDict(descriptor)) continue;
      const payload = dictGet(descriptor, "payload_b64");
      if (dictGet(descriptor, "encoding") !== "base64" || typeof payload !== "string") continue;
      let data: Uint8Array;
      try {
        data = b64decodeStrict(payload);
      } catch (exc) {
        if (exc instanceof ValueError) {
          throw new ProjectFormatError(`legacy asset is invalid: ${assetId}`, { cause: exc });
        }
        throw exc;
      }
      const mimeType = dictGet(descriptor, "mime_type");
      assets.push(new AssetBlob({
        asset_id: pyStr(assetId),
        data,
        media_type: pyStr(pyBool(mimeType) ? mimeType : "application/octet-stream"),
        filename: dictGet(descriptor, "filename"),
      }));
    }
  }
  let recipe = dictGet(raw, "recipe");
  if (!isDict(recipe)) recipe = new Map();
  let converter = dictGet(recipe as Map<string, unknown>, "converter");
  if (!isDict(converter)) converter = new Map();
  const document = new WorkflowDocument({
    document_id: "converter",
    kind: "converter",
    schema_version: 1,
    payload: new Map<string, unknown>([
      ["legacyRecipe", converter],
      ["spatialEdits", null],
      ["modelSurface", null],
    ]),
    resource_refs: assets.map((asset) => asset.asset_id),
    required_capabilities: ["converter.v1"],
  });
  const name = dictGet(raw, "name");
  return ProjectSnapshot.new({
    name: pyStr(pyBool(name) ? name : "Imported Lumina project"),
    workflow_kinds: ["converter"],
    documents: [document],
    assets,
    degraded_fields: ["converter.color_ops.spatial_region_edits", "converter.model_surface"],
    warnings: ["Legacy lumina-recipe did not contain spatial edits or model-surface data."],
  });
}
