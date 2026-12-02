// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Ticket directories. They replace `feedback/<YYYY-MM>/<ticket id>/` on disk.
 *
 * The small text files (`ticket.json`, `index.md` and `summary.txt`) are in the `feedback_tickets` store, one
 * record per ticket, so they can be listed and read without OPFS. Attachments are large files in OPFS. Every
 * write is atomic: readers see either the old or the new complete file.
 */
import { transaction, withLock } from "../engine/db";
import { FileExistsError, FileNotFoundError } from "../engine/errors";
import { type LargeFileRecord, deleteLargeFile, listLargeFiles, publishLargeFile, readLargeFile } from "../engine/large_files";
import { removeFile, writeFile } from "../engine/storage";
import { asOSError } from "./feedback_python";

interface TicketRecord {
  /** `<YYYY-MM>/<ticket id>`. */
  key: string;
  /** Seconds since the epoch. */
  created_at: number;
  /** Text files by name. */
  files: Record<string, string>;
}

export class TicketDir {
  constructor(readonly month: string, readonly name: string) {}

  private get key(): string {
    return `${this.month}/${this.name}`;
  }

  /** The logical location, such as `feedback/2026-05/LUM-202605-0123abcd`. */
  get path(): string {
    return `feedback/${this.key}`;
  }

  private attachmentKey(name: string): string {
    return `${this.path}/${name}`;
  }

  /** `mkdir(exist_ok=False)`. */
  async create(now: Date): Promise<void> {
    await transaction("feedback_tickets", "readwrite", async (tx) => {
      if (await tx.get("feedback_tickets", this.key)) throw new FileExistsError(17, "File exists", this.path);
      await tx.put("feedback_tickets", {
        key: this.key, created_at: now.getTime() / 1000, files: {},
      } satisfies TicketRecord);
    }).catch((error: unknown) => { throw asOSError(error); });
  }

  async readText(name: string): Promise<string> {
    const record = await transaction("feedback_tickets", "readonly", (tx) =>
      tx.get<TicketRecord>("feedback_tickets", this.key));
    if (!record || !Object.hasOwn(record.files, name)) {
      throw new FileNotFoundError(2, "No such file or directory", this.attachmentKey(name));
    }
    return record.files[name];
  }

  /** Write text files together. */
  async writeText(files: Record<string, string>): Promise<void> {
    await transaction("feedback_tickets", "readwrite", async (tx) => {
      const record = await tx.get<TicketRecord>("feedback_tickets", this.key);
      if (!record) throw new FileNotFoundError(2, "No such file or directory", this.path);
      await tx.put("feedback_tickets", { ...record, files: { ...record.files, ...files } } satisfies TicketRecord);
    }).catch((error: unknown) => { throw asOSError(error); });
  }

  /** Save an attachment and return its size. */
  async writeAttachment(name: string, data: Blob | Uint8Array<ArrayBuffer>): Promise<number> {
    try {
      return await this.publish(name, await writeFile(data));
    } catch (error) {
      throw asOSError(error);
    }
  }

  /** Move a finished temporary file into the ticket and return its size. */
  async publish(name: string, path: string): Promise<number> {
    try {
      return (await publishLargeFile(this.attachmentKey(name), path)).size;
    } catch (error) {
      await removeFile(path);
      throw asOSError(error);
    }
  }

  /** The attachment, or null if it is missing or incomplete. */
  async attachment(name: string): Promise<File | null> {
    return (await readLargeFile(this.attachmentKey(name)))?.file ?? null;
  }

  /** Names of all attachments. */
  async listAttachments(): Promise<string[]> {
    const prefix = this.attachmentKey("");
    return (await listLargeFiles(prefix)).map((record: LargeFileRecord) => record.key.slice(prefix.length));
  }

  /** Returns false if there was no such attachment. */
  removeAttachment(name: string): Promise<boolean> {
    return deleteLargeFile(this.attachmentKey(name));
  }
}

/** Every `LUM-*` ticket. */
export async function listTicketDirs(): Promise<TicketDir[]> {
  const keys = await transaction("feedback_tickets", "readonly", (tx) => tx.getAllKeys("feedback_tickets"));
  return keys.map((key) => String(key).split("/")).filter((parts) => parts.length === 2 && parts[1].startsWith("LUM-"))
    .map(([month, name]) => new TicketDir(month, name));
}

/** Only one upload or `ticket.json` update of a ticket runs at a time, in all tabs. */
export function withTicketLock<T>(ticketId: string, fn: () => Promise<T>): Promise<T> {
  return withLock(`feedback-ticket:${ticketId}`, fn);
}

const ACTIVE_PREFIX = "lumina-web:feedback-active:";

/**
 * Upstream runs one server, so at startup no ticket is in use. Here, another tab can still be collecting or
 * uploading one. Run that work inside this function, so that the startup cleanup leaves the ticket alone.
 */
export function withActiveTicket<T>(ticketId: string, fn: () => Promise<T>): Promise<T> {
  return withLock(`feedback-active:${ticketId}`, fn, { mode: "shared" });
}

/** Tickets that any tab is working on. */
export async function activeTicketIds(): Promise<Set<string>> {
  const { held = [] } = await navigator.locks.query();
  return new Set(held.filter((lock) => lock.name?.startsWith(ACTIVE_PREFIX))
    .map((lock) => lock.name!.slice(ACTIVE_PREFIX.length)));
}
