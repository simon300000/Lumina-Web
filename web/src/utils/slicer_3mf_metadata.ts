// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) utils/slicer_3mf_metadata.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

/** Caller-owned project facts and the legacy FatCat assembly compatibility bridge. */

import { ValueError } from "../engine/errors.ts";
import { formatGeneral, pyFloatValue, pyGet, pyGetItem, pyStr } from "../lib/py_builtins.ts";
import { pathStem } from "../lib/python_path.ts";
import { XmlElement, parseXml, xmlToString } from "../lib/xml_stream.ts";

/**
 * Complete Bambu-family package facts before the native builder writes once. Changes `description`.
 *
 * FatCat writes single-assembly placement; older descriptions can omit the assembly element.
 * Resource paths come from the composed parts, never assumed file names.
 * Prusa has no model_settings config or these thumbnail resources.
 */
export function completeNativeMetadata(
  description: Record<string, any>, request: Readonly<Record<string, any>>,
  resources: Readonly<Record<string, unknown>>,
  options: { outputPath: string; metadataDate?: string | null; title?: string | null },
): void {
  const parts: Record<string, any>[] = pyGet(description, "parts", []);
  const modelSettings = parts.find(
    (part) => part["role"] === "model_settings" && part["path"] === "Metadata/model_settings.config",
  );
  if (modelSettings === undefined) return;

  const root = parseXml(modelSettings["content"]);
  if (root.find("assemble") === null && "assembly_id" in request) {
    const missing = ["transform", "offset_mm"].filter((name) => !(name in request));
    if (missing.length > 0) throw new ValueError(`Assembly request is missing ${missing.join(", ")}`);
    const transform = Array.from(request["transform"] as Iterable<unknown>, pyFloatValue);
    const offset = Array.from(request["offset_mm"] as Iterable<unknown>, pyFloatValue);
    if (transform.length !== 12 || offset.length !== 3 || ![...transform, ...offset].every(Number.isFinite)) {
      throw new ValueError("Assembly requires a finite 12-value transform and 3-value offset");
    }
    const text = (values: number[]): string => values.map((value) => formatGeneral(value, 17)).join(" ");
    const assemble = new XmlElement("assemble");
    assemble.children.push(new XmlElement("assemble_item", new Map([
      ["object_id", pyStr(request["assembly_id"])],
      ["instance_id", pyStr(pyGet(request, "instance_id", "0"))],
      ["transform", text(transform)],
      ["offset", text(offset)],
    ])));
    root.children.push(assemble);
    modelSettings["content"] = `<?xml version='1.0' encoding='UTF-8'?>\n${xmlToString(root)}`;
  }

  const day = options.metadataDate ?? new Date().toISOString().slice(0, 10);
  const facts = new Map<string, string>([
    ["CreationDate", day], ["ModificationDate", day], ["Title", options.title ?? pathStem(options.outputPath)],
  ]);
  for (const [role, name] of [["thumbnail_middle", "Thumbnail_Middle"], ["thumbnail_small", "Thumbnail_Small"]] as const) {
    const resource = parts.find((part) => part["resource_role"] === role);
    if (resource !== undefined && role in resources) facts.set(name, `/${resource["path"].replace(/^\/+/, "")}`);
  }
  const model = pyGetItem(description, "root_model");
  const metadata: { name: string; value: string }[] = pyGet(model, "metadata", []);
  // Replace caller-owned facts while retaining all dialect and provenance data.
  const names = new Set([...facts.keys(), "Thumbnail_Middle", "Thumbnail_Small"]);
  model["metadata"] = [
    ...metadata.filter((entry) => !names.has(entry.name)), ...Array.from(facts, ([name, value]) => ({ name, value })),
  ];
}
