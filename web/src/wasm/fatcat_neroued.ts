// SPDX-License-Identifier: AGPL-3.0-only
// Ported from fatcat-metadata python/fatcat_metadata_neroued.py @ 08cf530
// https://github.com/MOVIBALE/fatcat-metadata

/** Apply Fat Cat metadata descriptions to a neroued 3MF builder. */
import { RuntimeError } from "../engine/errors.ts";
import { pyGet, pyGetItem, pyRepr } from "../lib/py_builtins.ts";
import type { DocumentBuilder } from "./n3mf.ts";

type Mapping = Record<string, any>;

const isMapping = (value: unknown): value is Mapping =>
  typeof value === "object" && value !== null && Object.getPrototypeOf(value) === Object.prototype;

/** Apply the composed root metadata to a writer builder. */
export function applyRootModelMetadata(builder: DocumentBuilder, rootModel: Mapping): void {
  for (const namespace of pyGet(rootModel, "namespaces", [])) {
    builder.addNamespace(pyGetItem(namespace, "prefix"), pyGetItem(namespace, "uri"));
  }
  for (const metadata of pyGet(rootModel, "metadata", [])) {
    builder.addMetadata(pyGetItem(metadata, "name"), pyGetItem(metadata, "value"));
  }
  for (const metadata of pyGet(rootModel, "external_metadata", [])) {
    builder.addExternalModelMetadata(pyGetItem(metadata, "name"), pyGetItem(metadata, "value"));
  }
}

/** Register Fat Cat-described package parts, content types, and relations. */
export function applyMetadataComponents(
  builder: DocumentBuilder, description: Mapping, resourceBytes: ReadonlyMap<string, Uint8Array>,
): void {
  const parts = pyGet(description, "parts");
  if (!Array.isArray(parts)) throw new RuntimeError("Fat Cat metadata composer returned no parts");
  for (const part of parts) {
    if (!isMapping(part)) throw new RuntimeError("Fat Cat metadata composer returned an invalid part");
    const path = pyGet(part, "path");
    const mediaType = pyGet(part, "media_type");
    if (typeof path !== "string" || typeof mediaType !== "string") {
      throw new RuntimeError("Fat Cat metadata part omitted its path or media type");
    }
    let data: Uint8Array | undefined;
    if ("content" in part) {
      const content: unknown = part["content"];
      if (typeof content !== "string") {
        throw new RuntimeError(`Fat Cat text part ${path} has non-text content`);
      }
      data = new TextEncoder().encode(content);
    } else {
      const role = pyGet(part, "resource_role");
      data = typeof role === "string" ? resourceBytes.get(role) : undefined;
      if (data === undefined) {
        throw new RuntimeError(`Caller did not provide Fat Cat resource role ${pyRepr(role)}`);
      }
    }
    builder.addCustomPart(path, mediaType, data);
  }

  const contentTypes = pyGet(description, "content_types");
  if (!Array.isArray(contentTypes)) {
    throw new RuntimeError("Fat Cat metadata composer returned no content types");
  }
  for (const item of contentTypes) {
    if (!isMapping(item)) throw new RuntimeError("Fat Cat metadata composer returned an invalid content type");
    const extension = pyGet(item, "extension");
    const mediaType = pyGet(item, "media_type");
    if (typeof extension !== "string" || typeof mediaType !== "string") {
      throw new RuntimeError("Fat Cat content type omitted its extension or media type");
    }
    builder.addCustomContentType(extension, mediaType);
  }

  const relationships = pyGet(description, "relationships");
  if (!Array.isArray(relationships)) {
    throw new RuntimeError("Fat Cat metadata composer returned no relationships");
  }
  for (const relationship of relationships) {
    if (!isMapping(relationship)) {
      throw new RuntimeError("Fat Cat metadata composer returned an invalid relationship");
    }
    const [source, id, type, target] = ["source", "id", "type", "target"].map((name) => pyGet(relationship, name));
    if ([source, id, type, target].some((value) => typeof value !== "string")) {
      throw new RuntimeError("Fat Cat relationship omitted a required text field");
    }
    builder.addCustomRelationship(source, id, type, target);
  }
}
