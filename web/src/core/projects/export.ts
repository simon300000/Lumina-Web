// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/projects/export.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Optional frozen .lum linkage for 3MF exports.
 *
 * The normal 3MF path stays unchanged. Callers that explicitly request an embedded project snapshot can
 * add one OPC part under `Metadata/Lumina`. The whole ZIP is written again, as with Python's `zipfile`,
 * so neroued's L2 marker, which is only in the local headers, is lost.
 */
import { BadZipFile, FileNotFoundError, KeyError, OSError, ParseError } from "../../engine/errors.ts";
import { type FileWriter, newTempPath, openFileWriter, readFile } from "../../engine/storage.ts";
import { DomElement, type DomDocument, documentToXml, parseMinidom } from "../../lib/minidom.ts";
import { Spool, type ZipInfo, ZipSource, ZipTarget, newZipInfo, readParts } from "../../lib/zip_copy.ts";
import { ProjectValidationError } from "./errors.ts";

type Bytes = Uint8Array<ArrayBuffer>;

export const EMBEDDED_PROJECT_PATH = "Metadata/Lumina/project.lum";
export const PROJECT_CONTENT_TYPE = "application/vnd.lumina.project+zip";
export const PROJECT_RELATIONSHIP_TYPE = "https://lumina.studio/relationships/project";
export const MAX_EMBEDDED_PROJECT_BYTES = 512 * 1024 * 1024;
const DEFLATE_LEVEL = 1;
const COMPRESS_THRESHOLD_BYTES = 16 * 1024;
const PRECOMPRESSED_SUFFIXES = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".zip", ".lum"]);

const CONTENT_TYPES_PATH = "[Content_Types].xml";
const RELATIONSHIPS_PATH = "_rels/.rels";
const CONTENT_TYPES_NS = "http://schemas.openxmlformats.org/package/2006/content-types";
const RELATIONSHIPS_NS = "http://schemas.openxmlformats.org/package/2006/relationships";

const toBlob = (data: Uint8Array | Blob): Blob => (data instanceof Blob ? data : new Blob([data as Bytes]));

function opcDocument(data: Uint8Array, namespace: string, rootName: string): DomDocument {
  const ascii = new TextDecoder("latin1").decode(data);
  if (/<!doctype|<!entity/i.test(ascii)) {
    throw new ProjectValidationError("3MF package XML contains a document type");
  }
  let document: DomDocument;
  try {
    document = parseMinidom(data);
  } catch (error) {
    if (!(error instanceof ParseError)) throw error;
    throw new ProjectValidationError("3MF package XML is invalid", { cause: error });
  }
  const { root } = document;
  const declaration = root.prefix === null ? "xmlns" : `xmlns:${root.prefix}`;
  if (root.getAttribute(declaration) !== namespace || root.localName !== rootName) {
    throw new ProjectValidationError("3MF package XML has an invalid root");
  }
  return document;
}

function childElements(root: DomElement, localName: string): DomElement[] {
  return root.children.filter(
    (child): child is DomElement => child instanceof DomElement && child.localName === localName,
  );
}

function appendOpcElement(root: DomElement, name: string, attributes: Record<string, string>): void {
  // Preserve the existing prefix (normally the default namespace). Several
  // slicers require unprefixed OPC element names despite XML equivalence.
  const child = new DomElement(root.prefix === null ? name : `${root.prefix}:${name}`);
  for (const [key, value] of Object.entries(attributes)) child.attributes.set(key, value);
  root.children.push(child);
}

export function ensureContentType(xml: Uint8Array): Bytes {
  const document = opcDocument(xml, CONTENT_TYPES_NS, "Types");
  const found = childElements(document.root, "Override")
    .find((child) => child.getAttribute("PartName") === `/${EMBEDDED_PROJECT_PATH}`);
  if (found) {
    if (found.getAttribute("ContentType") !== PROJECT_CONTENT_TYPE) {
      throw new ProjectValidationError("3MF project part has a conflicting content type");
    }
  } else {
    appendOpcElement(document.root, "Override", {
      PartName: `/${EMBEDDED_PROJECT_PATH}`, ContentType: PROJECT_CONTENT_TYPE,
    });
  }
  return documentToXml(document);
}

export function ensureRelationships(xml: Uint8Array): Bytes {
  const document = opcDocument(xml, RELATIONSHIPS_NS, "Relationships");
  const children = childElements(document.root, "Relationship");
  for (const child of children) {
    if (child.getAttribute("Target") !== `/${EMBEDDED_PROJECT_PATH}`) continue;
    if (child.getAttribute("Type") !== PROJECT_RELATIONSHIP_TYPE) {
      throw new ProjectValidationError("3MF project relationship has a conflicting type");
    }
    return documentToXml(document);
  }
  const usedIds = new Set(children.map((child) => child.getAttribute("Id")));
  let suffix = 1;
  let relationshipId = "rLuminaProject";
  while (usedIds.has(relationshipId)) {
    suffix += 1;
    relationshipId = `rLuminaProject${suffix}`;
  }
  appendOpcElement(document.root, "Relationship", {
    Id: relationshipId, Type: PROJECT_RELATIONSHIP_TYPE, Target: `/${EMBEDDED_PROJECT_PATH}`,
  });
  return documentToXml(document);
}

function shouldDeflateMember(info: ZipInfo): boolean {
  if (info.filename.endsWith("/") || PRECOMPRESSED_SUFFIXES.has(fileSuffix(info.filename).toLowerCase())) return false;
  return info.fileSize >= COMPRESS_THRESHOLD_BYTES || info.method === 8;
}

/** Copy a member. Large members are compressed, and members that are already compressed are only stored. */
function copyMember(source: ZipSource, destination: ZipTarget, info: ZipInfo): Promise<void> {
  return destination.add({ ...info, method: shouldDeflateMember(info) ? 8 : 0 }, source.stream(info));
}

/** Copy mesh members in bounded chunks and replace the frozen project. */
async function embedProjectStream(
  source3mf: Blob, sink: (chunk: Bytes) => void | Promise<void>, project: Blob,
): Promise<void> {
  if (project.size > MAX_EMBEDDED_PROJECT_BYTES) {
    throw new ProjectValidationError("Embedded project exceeds size limit");
  }
  let source: ZipSource;
  try {
    source = await ZipSource.open(source3mf);
  } catch (error) {
    if (!(error instanceof BadZipFile || error instanceof OSError)) throw error;
    throw new ProjectValidationError("3MF package is not a valid ZIP", { cause: error });
  }

  const { names } = source;
  if (names.filter((name) => name === EMBEDDED_PROJECT_PATH).length > 1) {
    throw new ProjectValidationError("3MF contains duplicate project parts");
  }
  const readXml = async (name: string, root: string, namespace: string): Promise<Uint8Array> =>
    names.includes(name)
      ? source.read(name)
      : new TextEncoder().encode(`<?xml version="1.0" encoding="UTF-8"?><${root} xmlns="${namespace}" />`);
  const contentTypes = ensureContentType(await readXml(CONTENT_TYPES_PATH, "Types", CONTENT_TYPES_NS));
  const relationships = ensureRelationships(await readXml(RELATIONSHIPS_PATH, "Relationships", RELATIONSHIPS_NS));

  const destination = new ZipTarget(sink, DEFLATE_LEVEL);
  for (const info of source.infos) {
    if ([EMBEDDED_PROJECT_PATH, CONTENT_TYPES_PATH, RELATIONSHIPS_PATH].includes(info.filename)) continue;
    await copyMember(source, destination, info);
  }
  for (const [name, data] of [
    [CONTENT_TYPES_PATH, new Blob([contentTypes])], [RELATIONSHIPS_PATH, new Blob([relationships])],
    [EMBEDDED_PROJECT_PATH, project],
  ] as const) {
    await destination.add(newZipInfo(name, data.size), readParts(data));
  }
  await destination.finish(source.comment);
}

/** Add one frozen project part, returning new bytes without changing input. For small files only. */
export async function embedProjectBytesIn3mf(
  threeMf: Uint8Array | Blob, project: Uint8Array | Blob,
): Promise<Bytes> {
  const chunks: Bytes[] = [];
  await embedProjectStream(toBlob(threeMf), (chunk) => void chunks.push(chunk), toBlob(project));
  return new Uint8Array(await new Blob(chunks).arrayBuffer());
}

/** Write a new storage file with the suffix of `path`. Nothing remains if writing fails. */
async function writeNewFile(
  path: string, write: (source: Blob, file: FileWriter) => Promise<void>,
): Promise<string> {
  const source = await readFile(path);
  if (source === null) throw new FileNotFoundError(2, "No such file or directory", path);
  const file = await openFileWriter(newTempPath(fileSuffix(path)));
  try {
    await write(source, file);
  } catch (error) {
    await file.abort();
    throw error;
  }
  // close() checks the stored size and removes an incomplete file.
  await file.close();
  return file.path;
}

/** `Path(path).suffix`. */
function fileSuffix(path: string): string {
  return /[^/]+?(\.[^./]+)$/.exec(path)?.[1] ?? "";
}

/**
 * Write the explicit embedded-project form of a 3MF to a new storage file and return its path.
 * The original replaces the file atomically. Here it stays unchanged, and the caller deletes it
 * after switching to the new path.
 */
export function embedProjectFileIn3mf(threeMfPath: string, project: Uint8Array | Blob): Promise<string> {
  return writeNewFile(threeMfPath, (source, file) =>
    embedProjectStream(source, (chunk) => file.write(chunk), toBlob(project)));
}

/** Read the optional frozen project part without executing its contents. */
export async function extractEmbeddedProjectFrom3mf(threeMf: Uint8Array | Blob): Promise<Bytes | null> {
  try {
    const archive = await ZipSource.open(toBlob(threeMf));
    return archive.names.includes(EMBEDDED_PROJECT_PATH) ? await archive.read(EMBEDDED_PROJECT_PATH) : null;
  } catch (error) {
    if (!(error instanceof BadZipFile || error instanceof OSError || error instanceof KeyError)) throw error;
    throw new ProjectValidationError("3MF package is not a valid ZIP", { cause: error });
  }
}

/**
 * Embed one frozen revision in a generated 3MF, or in each 3MF of a generated tile archive. The suffix
 * of the storage path decides which. As above, returns the path of a new file.
 */
export async function embedProjectInGeneratedFile(
  outputPath: string, project: Uint8Array | Blob,
): Promise<string> {
  const suffix = fileSuffix(outputPath).toLowerCase();
  if (suffix === ".3mf") return embedProjectFileIn3mf(outputPath, project);
  if (suffix !== ".zip") throw new ProjectValidationError("Project embedding requires a 3MF or ZIP output");
  return writeNewFile(outputPath, async (data, file) => {
    let count = 0;
    const source = await ZipSource.open(data);
    const destination = new ZipTarget((chunk) => file.write(chunk), DEFLATE_LEVEL);
    for (const info of source.infos) {
      if (!info.filename.toLowerCase().endsWith(".3mf")) {
        await copyMember(source, destination, info);
        continue;
      }
      // Nested ZIP readers need random access. Large tiles are kept in temporary files, so
      // neither the compressed 3MF nor its mesh fills the memory.
      const tileSource = new Spool();
      const tileOutput = new Spool();
      try {
        for await (const part of source.stream(info)) await tileSource.write(part);
        await embedProjectStream(await tileSource.blob(), (chunk) => tileOutput.write(chunk), toBlob(project));
        const output = await tileOutput.blob();
        await destination.add({ ...info, fileSize: output.size }, readParts(output));
      } finally {
        await tileSource.dispose();
        await tileOutput.dispose();
      }
      count += 1;
    }
    if (count === 0) throw new ProjectValidationError("Generated archive contains no 3MF files");
    await destination.finish(source.comment);
  });
}
