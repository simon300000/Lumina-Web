// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/feedback_ticket.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

import { FileExistsError, ValueError } from "../engine/errors";
import { TicketDir } from "./feedback_ticket_store";
import { formatTicketDate } from "./feedback_time";

const MAX_RESERVATION_ATTEMPTS = 16;

/** Ticket IDs: `LUM-`, the Beijing month, and eight random hexadecimal digits. */
export const TICKET_ID_PATTERN = /^LUM-[0-9]{6}-[0-9a-f]{8}$/;

/** `YYYY-MM` in Beijing time. */
export function monthPartition(date: Date): string {
  const day = formatTicketDate(date);
  return `${day.slice(0, 4)}-${day.slice(4, 6)}`;
}

export function ticketDirFor(ticketId: string, date: Date): TicketDir {
  return new TicketDir(monthPartition(date), ticketId);
}

export function ticketDirFromId(ticketId: string): TicketDir {
  if (!TICKET_ID_PATTERN.test(ticketId)) throw new ValueError("Invalid ticket id");
  return new TicketDir(`${ticketId.slice(4, 8)}-${ticketId.slice(8, 10)}`, ticketId);
}

/** `secrets.token_hex(4)`. */
function randomToken(): string {
  return [...crypto.getRandomValues(new Uint8Array(4))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Create an empty ticket with a new ID. An ID that is already used on this device is replaced. */
export async function reserveTicketId(now = new Date(), token = randomToken): Promise<string> {
  const month = formatTicketDate(now).slice(0, 6);
  let last: TicketDir | null = null;
  for (let attempt = 0; attempt < MAX_RESERVATION_ATTEMPTS; attempt++) {
    last = ticketDirFor(`LUM-${month}-${token()}`, now);
    try {
      await last.create(now);
    } catch (error) {
      if (error instanceof FileExistsError) continue;
      throw error;
    }
    return last.name;
  }
  throw new FileExistsError(
    `Could not reserve a unique bug-report ticket id after ${MAX_RESERVATION_ATTEMPTS} attempts: ${last!.path}`,
  );
}
