// SPDX-License-Identifier: AGPL-3.0-only
// A mock of the feedback service on 127.0.0.1. It checks the proof of work and the bundle like a real server:
// the canonical hash of the document, and the size and hash of each attachment.
import { createHash } from "node:crypto";
import type { ServerResponse } from "node:http";
import { pyJsonDumps, pyJsonLoads } from "../../src/lib/python_json";
import { MockServer, type RecordedRequest, sendJson } from "./base";

export interface Part {
  name: string;
  filename: string | null;
  type: string | null;
  data: Buffer;
}

export interface ReceivedBundle {
  ticketId: string;
  report: Record<string, unknown>;
  attachments: Map<string, Buffer>;
}

/** Headers that upstream sends. Any other header fails the CORS preflight. */
export const FEEDBACK_HEADERS = [
  "content-type", "x-lumina-bundle-sha256", "x-lumina-challenge", "x-lumina-proof", "x-lumina-ticket",
];

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest();

function leadingZeroBits(digest: Buffer): number {
  const bits = [...digest].map((byte) => byte.toString(2).padStart(8, "0")).join("");
  const first = bits.indexOf("1");
  return first < 0 ? bits.length : first;
}

export function parseMultipart(request: RecordedRequest): Part[] {
  const boundary = /boundary=(.+)$/.exec(String(request.headers["content-type"]))![1];
  const sections = request.body.toString("latin1").split(`--${boundary}`);
  if (sections.at(-1) !== "--\r\n") throw new Error("The multipart body is incomplete");
  return sections.slice(1, -1).map((section) => {
    const split = section.indexOf("\r\n\r\n");
    const headers = Buffer.from(section.slice(2, split), "latin1").toString("utf8");
    return {
      name: /name="([^"]*)"/.exec(headers)![1],
      filename: /filename="([^"]*)"/.exec(headers)?.[1]
        .replace(/%([0-9A-F]{2})/g, (_match, code: string) => String.fromCharCode(parseInt(code, 16)))
        .replaceAll("\\\\", "\\") ?? null,
      type: /Content-Type: (.*)/.exec(headers)?.[1] ?? null,
      data: Buffer.from(section.slice(split + 4, -2), "latin1"),
    };
  });
}

export class FeedbackServer extends MockServer {
  /** Path before `/v2/feedback`. */
  prefix = "";
  challenge: { challenge: string; difficulty_bits: number; algorithm: string } = {
    challenge: "v1.mock-challenge", difficulty_bits: 8, algorithm: "sha256-leading-zero-bits",
  };
  receipt: unknown = { status: "received" };
  /** Replaces all answers. */
  override: ((path: string) => { status: number; body: string; headers?: Record<string, string> }) | null = null;
  /** Larger bundles are answered with 413. */
  maxBytes = Infinity;
  readonly bundles: ReceivedBundle[] = [];
  /** Problems with requests. Tests must check that this is empty. */
  readonly errors: string[] = [];

  constructor() {
    super();
    this.allowHeaders = FEEDBACK_HEADERS;
    this.allowMethods = ["POST"];
    this.route("POST", /\/v2\/feedback\/challenges$/, (request, response) => {
      if (this.override) return this.sendOverride(request, response);
      if (!this.hasPrefix(request, "challenges")) return sendJson(response, 404, {});
      sendJson(response, 200, this.challenge);
    });
    this.route("POST", /\/v2\/feedback\/bundles$/, (request, response) => {
      if (this.override) return this.sendOverride(request, response);
      if (!this.hasPrefix(request, "bundles")) return sendJson(response, 404, {});
      if (request.body.length > this.maxBytes) return sendJson(response, 413, { detail: "too large" });
      try {
        this.bundles.push(this.checkBundle(request));
      } catch (error) {
        this.errors.push((error as Error).message);
        return sendJson(response, 422, { detail: (error as Error).message });
      }
      sendJson(response, 201, this.receipt);
    });
  }

  private hasPrefix(request: RecordedRequest, name: string): boolean {
    return request.path === `${this.prefix}/v2/feedback/${name}`;
  }

  private sendOverride(request: RecordedRequest, response: ServerResponse): void {
    const { status, body, headers } = this.override!(request.path);
    response.writeHead(status, headers).end(body);
  }

  private checkBundle(request: RecordedRequest): ReceivedBundle {
    const header = (name: string) => String(request.headers[name]);
    const ticketId = header("x-lumina-ticket");
    const digest = sha256(`${header("x-lumina-challenge")}:${ticketId}:${header("x-lumina-proof")}`);
    if (header("x-lumina-challenge") !== this.challenge.challenge) throw new Error("wrong challenge");
    if (leadingZeroBits(digest) < this.challenge.difficulty_bits) throw new Error("wrong proof");
    const [reportPart, ...attachmentParts] = parseMultipart(request);
    if (reportPart.name !== "report" || reportPart.type !== "application/json" || reportPart.filename !== null) {
      throw new Error("wrong report part");
    }
    const document = pyJsonLoads(reportPart.data.toString("utf8")) as Record<string, unknown>;
    const canonical = pyJsonDumps(document, { sortKeys: true, ensureAscii: false, separators: [",", ":"] });
    if (sha256(canonical).toString("hex") !== header("x-lumina-bundle-sha256")) throw new Error("wrong bundle hash");
    if (document.ticket_id !== ticketId) throw new Error("wrong ticket ID");
    const listed = document.attachments as { name: string; size_bytes: number; sha256: string }[];
    const attachments = new Map<string, Buffer>();
    for (const part of attachmentParts) {
      const entry = listed.find(({ name }) => name === part.filename);
      if (part.name !== "attachment" || part.type !== "application/octet-stream" || !entry) {
        throw new Error(`unexpected part ${part.filename}`);
      }
      if (entry.size_bytes !== part.data.length || entry.sha256 !== sha256(part.data).toString("hex")) {
        throw new Error(`wrong contents of ${part.filename}`);
      }
      attachments.set(entry.name, part.data);
    }
    if (attachments.size !== listed.length) throw new Error("missing attachments");
    return { ticketId, report: document, attachments };
  }
}
