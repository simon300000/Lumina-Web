// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/feedback_files.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// Upstream streams uploads to temporary files and reopens them for each read. Browser `File` objects already
// do this: they are read on demand, do not need to be closed, and have no size limit here. `multipartBody`
// replaces `FeedbackFile` as the body of an httpx upload.
import type { EngineRequest, FormEntry } from "../engine/http";
import { registerError } from "../engine/errors";

/** `starlette.formparsers.MultiPartException`. */
export class MultiPartException extends Error {}
registerError("MultiPartException", MultiPartException);

/** Whether the request is a form. The interface passes form fields to the engine directly. */
export function isMultipart(request: EngineRequest): boolean {
  return request.body?.kind === "form" ||
    (request.headers.get("content-type") ?? "").toLowerCase().startsWith("multipart/form-data");
}

/** Read every field and file, without limits on their number or size. */
export async function parseFeedbackForm(request: EngineRequest): Promise<FormEntry[]> {
  if (request.body?.kind === "form") return request.body.entries;
  const contentType = request.headers.get("content-type") ?? "";
  if (!/;\s*boundary=/i.test(contentType)) throw new MultiPartException("Missing boundary in multipart.");
  const body = request.body === null ? "" : request.body.kind === "text" ? request.body.text : request.body.blob;
  try {
    return [...(await new Response(body, { headers: { "Content-Type": contentType } }).formData()).entries()];
  } catch (error) {
    throw new MultiPartException("Invalid multipart body.", { cause: error });
  }
}

export interface MultipartPart {
  name: string;
  filename: string | null;
  contentType: string;
  data: Blob | string;
}

/** httpx `_format_form_param`. */
function formatParam(name: string, value: string): string {
  const escaped = value.replace(/["\\\x00-\x1a\x1c-\x1f]/g, (char) => {
    if (char === '"') return "%22";
    if (char === "\\") return "\\\\";
    return `%${char.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`;
  });
  return `${name}="${escaped}"`;
}

/**
 * The body that httpx sends for `files=[…]`. `FormData` cannot be used, because it cannot give the report a
 * content type without also giving it a file name. File contents are not read into memory.
 */
export function multipartBody(
  parts: readonly MultipartPart[],
  boundary: string = crypto.randomUUID().replaceAll("-", ""),
): { body: Blob; contentType: string } {
  const chunks: (string | Blob)[] = [];
  for (const part of parts) {
    const filename = part.filename ? `; ${formatParam("filename", part.filename)}` : "";
    chunks.push(
      `--${boundary}\r\nContent-Disposition: form-data; ${formatParam("name", part.name)}${filename}\r\n` +
        `Content-Type: ${part.contentType}\r\n\r\n`,
      part.data,
      "\r\n",
    );
  }
  chunks.push(`--${boundary}--\r\n`);
  return { body: new Blob(chunks), contentType: `multipart/form-data; boundary=${boundary}` };
}
