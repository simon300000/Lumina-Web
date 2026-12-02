// SPDX-License-Identifier: AGPL-3.0-only
// A mock server that listens on 127.0.0.1 only. It behaves like a browser-facing service: it answers CORS
// preflights strictly (only the origin, methods and headers it was told about) and can inject failures.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface RecordedRequest {
  method: string;
  path: string;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

export type Fault =
  | { kind: "status"; status: number; body?: string; headers?: Record<string, string> }
  | { kind: "drop" }              // close the socket without a response
  | { kind: "hang" }              // never answer
  | { kind: "delay"; ms: number } // answer after a delay
  | { kind: "truncate" }          // send part of the body, then close
  // Send the headers and then the parts of the body, with a pause before each. Without `end`, never finish.
  | { kind: "drip"; parts: string[]; ms: number; end: boolean };

export type Handler = (request: RecordedRequest, response: ServerResponse) => void | Promise<void>;

export class MockServer {
  /** The ports of all mock servers of this process. The browser tests allow them in `LocalProxy`. */
  static readonly ports = new Set<number>();
  readonly requests: RecordedRequest[] = [];
  readonly preflights: RecordedRequest[] = [];
  /** Origin allowed by CORS; "*" for any. null disables CORS headers. */
  allowOrigin: string | null = "*";
  allowHeaders = ["content-type"];
  allowMethods = ["GET", "POST", "PUT", "DELETE", "PATCH"];
  private faults: { match: (r: RecordedRequest) => boolean; fault: Fault; times: number }[] = [];
  private routes: { method: string; path: RegExp; handler: Handler }[] = [];
  private server: Server | null = null;
  port = 0;

  get url(): string { return `http://127.0.0.1:${this.port}`; }

  route(method: string, path: string | RegExp, handler: Handler): this {
    this.routes.push({ method, path: typeof path === "string" ? new RegExp(`^${path}$`) : path, handler });
    return this;
  }

  /** Make the next `times` matching requests fail in the given way. */
  inject(fault: Fault, match: (r: RecordedRequest) => boolean = () => true, times = 1): this {
    this.faults.push({ match, fault, times });
    return this;
  }

  async start(port = 0): Promise<void> {
    this.server = createServer((request, response) => void this.handle(request, response));
    await new Promise<void>((done) => this.server!.listen(port, "127.0.0.1", done));
    this.port = (this.server.address() as AddressInfo).port;
    MockServer.ports.add(this.port);
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    server?.closeAllConnections();
    await new Promise((done) => (server ? server.close(done) : done(null)));
  }

  private cors(request: IncomingMessage, response: ServerResponse): void {
    if (this.allowOrigin === null) return;
    response.setHeader("Access-Control-Allow-Origin", this.allowOrigin);
    response.setHeader("Vary", "Origin");
    response.setHeader("Access-Control-Expose-Headers", "*");
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    request.on("error", () => undefined);
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const recorded: RecordedRequest = {
      method: request.method ?? "GET",
      path: new URL(request.url ?? "/", "http://x").pathname + new URL(request.url ?? "/", "http://x").search,
      headers: request.headers,
      body: Buffer.concat(chunks),
    };
    if (recorded.method === "OPTIONS") {
      this.preflights.push(recorded);
      const wanted = String(request.headers["access-control-request-headers"] ?? "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);
      const method = String(request.headers["access-control-request-method"] ?? "").toUpperCase();
      const ok = this.allowOrigin !== null && this.allowMethods.includes(method) && wanted.every((h) => this.allowHeaders.includes(h));
      if (ok) {
        this.cors(request, response);
        response.setHeader("Access-Control-Allow-Methods", this.allowMethods.join(", "));
        response.setHeader("Access-Control-Allow-Headers", this.allowHeaders.join(", "));
        response.writeHead(204).end();
      } else {
        response.writeHead(403).end();
      }
      return;
    }
    this.requests.push(recorded);
    this.cors(request, response);
    const index = this.faults.findIndex((entry) => entry.times > 0 && entry.match(recorded));
    if (index >= 0) {
      const entry = this.faults[index]!;
      entry.times -= 1;
      const fault = entry.fault;
      if (fault.kind === "drop") { request.socket.destroy(); return; }
      if (fault.kind === "hang") return;
      if (fault.kind === "status") { response.writeHead(fault.status, fault.headers).end(fault.body ?? ""); return; }
      if (fault.kind === "truncate") { response.writeHead(200, { "Content-Length": "1000" }); response.write("{\"par"); setTimeout(() => request.socket.destroy(), 20); return; }
      if (fault.kind === "drip") {
        response.writeHead(200, { "Content-Type": "application/json" }).flushHeaders();
        for (const part of fault.parts) {
          await new Promise((done) => setTimeout(done, fault.ms));
          response.write(part);
        }
        if (fault.end) response.end();
        return;
      }
      await new Promise((done) => setTimeout(done, fault.ms));
    }
    const route = this.routes.find((r) => r.method === recorded.method && r.path.test(recorded.path.split("?")[0]!));
    if (!route) { response.writeHead(404, { "Content-Type": "application/json" }).end(JSON.stringify({ detail: "Not Found" })); return; }
    await route.handler(recorded, response);
  }
}

export function sendJson(response: ServerResponse, status: number, value: unknown, headers: Record<string, string> = {}): void {
  response.writeHead(status, { "Content-Type": "application/json", ...headers }).end(JSON.stringify(value));
}
