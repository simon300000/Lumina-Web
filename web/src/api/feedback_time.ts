// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/feedback_time.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

/** Beijing time (UTC+8, without daylight saving time). A `Date` has milliseconds where Python has microseconds. */
const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;

/** `datetime.isoformat()` without the offset. Like Python, it omits a zero fraction. */
function isoformat(time: number): string {
  const text = new Date(time).toISOString().slice(0, -1);
  return text.endsWith(".000") ? text.slice(0, -4) : `${text}000`;
}

/** `YYYYMMDD` in Beijing time. */
export function formatTicketDate(date: Date): string {
  return isoformat(date.getTime() + BEIJING_OFFSET_MS).slice(0, 10).replaceAll("-", "");
}

/** ISO 8601 with the `+08:00` offset. */
export function formatReceivedCst(date: Date): string {
  return `${isoformat(date.getTime() + BEIJING_OFFSET_MS)}+08:00`;
}

/** `datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")`. */
export function formatUtc(date: Date): string {
  return `${isoformat(date.getTime())}Z`;
}
