// SPDX-License-Identifier: AGPL-3.0-only
// The browsers of the tests use this proxy from the moment they start, except for WebKit's connections to this
// machine (see `withLocalProxy`). It only connects to this machine, and only to the ports of the test servers.
// It refuses and records every other request. It never looks up a host name: the address it connects to always
// comes from `LOCAL_ADDRESSES`, never from the request.
import { Agent, createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { connect, type AddressInfo, type Socket } from "node:net";
import { pipeline, type Duplex } from "node:stream";
import type { LaunchOptions } from "@playwright/test";

const LOCAL_ADDRESSES = new Map([["127.0.0.1", "127.0.0.1"], ["localhost", "127.0.0.1"], ["[::1]", "::1"]]);
const HOP_HEADERS = ["connection", "keep-alive", "proxy-authorization", "proxy-connection", "upgrade"];

interface Target {
  address: string;
  port: number;
}

/** Returns null unless the host is exactly one of the local names. */
export function localTarget(authority: string, defaultPort?: number): Target | null {
  const match = /^(\[[0-9a-f:]+\]|[^:@/?#[\]\s]+)(?::(\d{1,5}))?$/i.exec(authority);
  const address = match && LOCAL_ADDRESSES.get(match[1]!.toLowerCase());
  const port = match?.[2] === undefined ? defaultPort : Number(match[2]);
  return address && port !== undefined && port > 0 && port < 65536 ? { address, port } : null;
}

export class LocalProxy {
  /** More ports that the proxy may connect to. */
  readonly allowedPorts = new Set<number>();
  /** Forwarded requests, for example `GET http://localhost:1234/` or `CONNECT 127.0.0.1:1234`. */
  readonly forwarded: string[] = [];
  /** The client ports of all connections this proxy opened. Other connections did not come through the proxy. */
  readonly clientPorts = new Set<number>();
  private refused: string[] = [];
  private server: Server | null = null;
  private readonly sockets = new Set<Duplex>();
  // An explicit agent ignores the proxy variables of the environment. Each request uses a new connection.
  private readonly agent = new Agent({ keepAlive: false });
  port = 0;

  /** `isTestPort` tells which other ports belong to the test servers. */
  constructor(private readonly isTestPort: (port: number) => boolean = () => false) {}

  get url(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  async start(): Promise<void> {
    const server = createServer((request, response) => this.handleRequest(request, response));
    server.on("connect", (request: IncomingMessage, client: Duplex, head: Buffer) => this.handleConnect(request, client, head));
    server.on("connection", (socket: Socket) => this.track(socket));
    server.on("clientError", (error: NodeJS.ErrnoException, socket: Duplex) => {
      // A request that cannot be read is refused as well. Closed connections are normal.
      if (error.code?.startsWith("HPE_")) this.refused.push(`unreadable request (${error.code})`);
      socket.destroy();
    });
    await new Promise<void>((done, fail) => server.once("error", fail).listen(0, "127.0.0.1", done));
    this.server = server;
    this.port = (server.address() as AddressInfo).port;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    for (const socket of this.sockets) socket.destroy();
    this.agent.destroy();
    await new Promise((done) => (server ? server.close(done) : done(null)));
  }

  /** The address to connect to, or null if the request must be refused. */
  target(authority: string, defaultPort?: number): Target | null {
    const target = localTarget(authority, defaultPort);
    return target && (this.allowedPorts.has(target.port) || this.isTestPort(target.port)) ? target : null;
  }

  /** The requests refused since the last call. */
  takeRefused(): string[] {
    return this.refused.splice(0);
  }

  private track(socket: Duplex): void {
    this.sockets.add(socket);
    socket.on("error", () => socket.destroy());
    socket.on("close", () => this.sockets.delete(socket));
  }

  private trackUpstream(socket: Socket): void {
    this.track(socket);
    socket.on("connect", () => this.clientPorts.add(socket.localPort!));
  }

  private handleRequest(request: IncomingMessage, response: ServerResponse): void {
    const description = `${request.method!} ${request.url!}`;
    const url = /^http:\/\/([^/?#]*)(.*)$/i.exec(request.url!);
    const target = url && this.target(url[1]!, 80);
    if (!target) {
      this.refused.push(description);
      response.writeHead(403, { "Connection": "close" }).end("Refused by the local test proxy");
      return;
    }
    this.forwarded.push(description);
    const headers = { ...request.headers };
    for (const name of HOP_HEADERS) delete headers[name];
    const path = url[2]!.startsWith("/") ? url[2]! : `/${url[2]!}`;
    const upstream = httpRequest({
      host: target.address, port: target.port, method: request.method, path, headers, setHost: false, agent: this.agent,
    });
    upstream.on("socket", (socket) => this.trackUpstream(socket));
    // Pass failures on: close the connection, so that the browser sees a network error.
    upstream.on("error", () => response.destroy());
    response.on("close", () => upstream.destroy());
    request.on("error", () => upstream.destroy());
    upstream.on("response", (reply) => {
      const replyHeaders = { ...reply.headers };
      for (const name of HOP_HEADERS) delete replyHeaders[name];
      response.writeHead(reply.statusCode!, reply.statusMessage, replyHeaders);
      response.flushHeaders();
      pipeline(reply, response, (error) => {
        if (error) response.destroy();
      });
    });
    request.pipe(upstream);
  }

  private handleConnect(request: IncomingMessage, client: Duplex, head: Buffer): void {
    const description = `CONNECT ${request.url!}`;
    const target = this.target(request.url!);
    if (!target) {
      this.refused.push(description);
      client.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
      return;
    }
    this.forwarded.push(description);
    const upstream = connect({ host: target.address, port: target.port });
    this.trackUpstream(upstream);
    upstream.on("connect", () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    upstream.on("error", () => client.destroy());
    client.on("close", () => upstream.destroy());
  }
}

/**
 * Makes a browser use the proxy for all other hosts, and Chromium and Firefox also for this machine. These
 * settings do not depend on Playwright's defaults. They also turn off features that could work without a proxy.
 *
 * WebKit on macOS cannot use a proxy for this machine. It opens a direct connection as well, and then also sends
 * requests for other hosts over it: those end up at the local server, and the proxy never sees them. So WebKit
 * always connects directly to this machine, and that connection is not shared.
 */
export function withLocalProxy(browserName: string, options: LaunchOptions, server: string): LaunchOptions {
  const result: LaunchOptions = { ...options, proxy: { server } };
  if (browserName === "chromium") {
    result.args = [
      ...(options.args ?? []),
      "--proxy-bypass-list=<-loopback>",
      // Never look up a name or connect to another address, even if something ignores the proxy.
      "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1",
      "--disable-quic",
      "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
    ];
  } else if (browserName === "firefox") {
    result.firefoxUserPrefs = {
      ...options.firefoxUserPrefs,
      "network.proxy.allow_hijacking_localhost": true,
      // Do not connect directly when the proxy fails, or when a browser component asks for it.
      "network.proxy.failover_direct": false,
      "network.proxy.allow_bypass": false,
      "network.trr.mode": 5, // No DNS over HTTPS.
      "network.dns.disablePrefetch": true,
      "network.dns.disablePrefetchFromHTTPS": true,
      "network.predictor.enabled": false,
      "network.http.speculative-parallel-limit": 0,
      "network.http.http3.enable": false,
      "media.peerconnection.enabled": false,
    };
  } else {
    result.proxy = { server, bypass: [...LOCAL_ADDRESSES.keys(), "::1"].join(",") };
  }
  return result;
}
