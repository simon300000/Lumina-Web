// SPDX-License-Identifier: AGPL-3.0-only
import { inflateRawSync } from "node:zlib";
import { type EngineRequest, type FormEntry, type RequestBody } from "../../src/engine/http";
import { transaction } from "../../src/engine/db";
import { deleteLargeFile, listLargeFiles } from "../../src/engine/large_files";
import { handleRequest } from "../../src/api/app";
import { TicketDir, activeTicketIds } from "../../src/api/feedback_ticket_store";

/** Read a ZIP file through its central directory, including ZIP64 fields. */
export function readZip(bytes: Uint8Array): Map<string, Buffer> {
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const entries = new Map<string, Buffer>();
  let end = data.length - 22;
  while (data.readUInt32LE(end) !== 0x06054b50) end -= 1;
  let offset = data.readUInt32LE(end + 16);
  for (let index = 0; index < data.readUInt16LE(end + 10); index++) {
    if (data.readUInt32LE(offset) !== 0x02014b50) throw new Error("Bad central directory");
    const [compressed, size, nameLength, extraLength] = [
      data.readUInt32LE(offset + 20), data.readUInt32LE(offset + 24),
      data.readUInt16LE(offset + 28), data.readUInt16LE(offset + 30),
    ];
    const name = data.toString("utf8", offset + 46, offset + 46 + nameLength);
    const start = data.readUInt32LE(offset + 42);
    const contents = start + 30 + data.readUInt16LE(start + 26) + data.readUInt16LE(start + 28);
    const content = inflateRawSync(data.subarray(contents, contents + compressed));
    if (content.length !== size) throw new Error(`Wrong size: ${name}`);
    entries.set(name, content);
    offset += 46 + nameLength + extraLength;
  }
  return entries;
}

export async function send(method: string, path: string, body: RequestBody = null, headers: HeadersInit = {}) {
  const request: EngineRequest = {
    method, path, query: new URLSearchParams(), headers: new Headers(headers), body, signal: new AbortController().signal,
  };
  const response = await handleRequest(request);
  return { status: response.status, body: JSON.parse(response.body as string) as Record<string, unknown> };
}

export const sendJson = (path: string, text: string) =>
  send("POST", path, { kind: "text", text }, { "Content-Type": "application/json" });
export const sendForm = (path: string, entries: FormEntry[]) => send("POST", path, { kind: "form", entries });

/** Wait until the background work of a ticket has ended. */
export async function ticketDone(ticketId: string): Promise<void> {
  while ((await activeTicketIds()).has(ticketId)) await new Promise((done) => setTimeout(done, 2));
}

export function ticketDirOf(ticketId: string): TicketDir {
  return new TicketDir(`${ticketId.slice(4, 8)}-${ticketId.slice(8, 10)}`, ticketId);
}

export async function attachmentBytes(directory: TicketDir, name: string): Promise<Buffer> {
  const file = await directory.attachment(name);
  if (file === null) throw new Error(`No attachment: ${name}`);
  return Buffer.from(await file.arrayBuffer());
}

/** Delete every ticket. */
export async function clearTickets(): Promise<void> {
  for (const { key } of await listLargeFiles("feedback/")) await deleteLargeFile(key);
  await transaction("feedback_tickets", "readwrite", async (tx) => {
    for (const key of await tx.getAllKeys("feedback_tickets")) await tx.delete("feedback_tickets", key);
  });
}

let next = 0;

/** A new ticket with the given files. */
export async function makeTicket(
  files: Record<string, string | Uint8Array<ArrayBuffer>> = {},
  texts: Record<string, string> = {},
  id = `LUM-200001-${(next++).toString(16).padStart(8, "0")}`,
): Promise<TicketDir> {
  const directory = ticketDirOf(id);
  await directory.create(new Date());
  if (Object.keys(texts).length > 0) await directory.writeText(texts);
  for (const [name, data] of Object.entries(files)) await directory.writeAttachment(name, new Blob([data]));
  return directory;
}

/** Names and text contents of all attachments. */
export async function attachmentTexts(directory: TicketDir): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  for (const name of await directory.listAttachments()) {
    result[name] = (await attachmentBytes(directory, name)).toString("utf8");
  }
  return result;
}
