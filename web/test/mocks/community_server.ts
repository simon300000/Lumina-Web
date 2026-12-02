// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Mock of the community server: device login, history, uploads, likes and reports. It behaves like the parts
 * of the real service that upstream uses, and only listens on 127.0.0.1.
 */
import type { ServerResponse } from "node:http";
import { MockServer, type RecordedRequest, sendJson } from "./base";

export const COMMUNITY_PATH = "/api/material-registry/v1";

interface Submission extends Record<string, unknown> {
  revision_id: string;
  status: string;
}

export class CommunityServer extends MockServer {
  /** Included in the access token, so that tests can search for it. */
  tokenMarker = "SENTINEL";
  emailVerified = true;
  subject = "maker";
  /** Every token that was issued, with its state. */
  readonly tokens = new Map<string, "pending" | "connected">();
  readonly codes = new Map<string, string>();
  readonly materials: Submission[] = [];
  readonly luts: Submission[] = [];
  readonly uploads: { kind: "materials" | "luts"; body: Buffer }[] = [];
  readonly activity = new Map<string, Record<string, unknown>>();
  readonly reports: Record<string, unknown>[] = [];

  constructor() {
    super();
    // Exactly the headers that upstream sends and that need permission.
    this.allowHeaders = ["authorization", "x-csrf-token", "content-type"];
    const path = (suffix: string) => new RegExp(`^${COMMUNITY_PATH}${suffix}$`);

    // The page where the user confirms the login. The code is in the part of the URL after "#".
    this.route("GET", "/", (_request, response) => {
      response.writeHead(200, { "Content-Type": "text/html" }).end(`<button>Approve</button><script>
        document.querySelector("button").onclick = async () => {
          const code = new URLSearchParams(location.hash.split("?")[1]).get("code");
          await fetch("/approve?code=" + code, { method: "POST" });
          document.body.textContent = "Approved";
        };</script>`);
    });
    this.route("POST", "/approve", (request, response) => {
      this.approve(new URL(request.path, this.url).searchParams.get("code")!);
      sendJson(response, 200, {});
    });

    this.route("POST", path("/auth/studio/start"), (_request, response) => {
      const token = `studio_${this.tokenMarker}_${this.tokens.size + 1}`;
      const code = `CODE${this.tokens.size + 1}`;
      this.tokens.set(token, "pending");
      this.codes.set(code, token);
      sendJson(response, 200, { token, code });
    });
    this.route("GET", path("/auth/studio/status"), this.account((_request, response, state) =>
      sendJson(response, 200, state === "pending" ? { state } : {
        state, subject: this.subject, display_name: "Maker", email_verified: this.emailVerified,
      }), true));
    this.route("POST", path("/auth/studio/disconnect"), this.account((request, response) => {
      this.tokens.delete(this.tokenOf(request));
      sendJson(response, 200, { state: "disconnected" });
    }, true));

    this.route("GET", path("/me/material-submissions"), this.account((_request, response) =>
      sendJson(response, 200, this.materials)));
    this.route("GET", path("/me/lut-submissions"), this.account((_request, response) =>
      sendJson(response, 200, { items: this.luts })));
    this.route("POST", path("/me/material-submissions"), this.account((request, response) => {
      const item = { ...this.readPackage("materials", request.body), submission_id: `sub-${this.materials.length + 1}`, status: "draft" };
      this.materials.push(item);
      sendJson(response, 200, item);
    }));
    this.route("POST", path("/me/lut-submissions"), this.account((request, response) => {
      const item = { ...this.readPackage("luts", request.body), status: "pending" };
      this.luts.push(item);
      sendJson(response, 200, item);
    }));
    this.route("POST", path("/me/material-submissions/[^/]+/(submit|withdraw)"), this.account((request, response) => {
      const [id, action] = request.path.split("/").slice(-2);
      const item = this.materials.find((entry) => entry.submission_id === decodeURIComponent(id!));
      if (!item) return sendJson(response, 404, { detail: "Not Found" });
      item.status = action === "submit" ? "pending" : "withdrawn";
      sendJson(response, 200, item);
    }));

    this.route("GET", path("/me/resources/(materials|luts)/activity"), this.account((_request, response) =>
      sendJson(response, 200, { items: [...this.activity.values()], has_more: false, subject: this.subject })));
    this.route("PUT", path("/me/resources/(materials|luts)/activity"), this.account((request, response) => {
      const body = JSON.parse(request.body.toString()) as Record<string, string>;
      const item = {
        liked: false, saved: false, downloaded: false, ...this.activity.get(body.resource_id!),
        resource_id: body.resource_id, [body.action!]: body.enabled,
      };
      this.activity.set(body.resource_id!, item);
      sendJson(response, 200, { item: { ...item, likes: Number(item.liked) }, subject: this.subject });
    }));
    this.route("GET", path("/resources/(materials|luts)/contributor"), (_request, response) =>
      sendJson(response, 200, { contributor: { id: this.subject, display_name: "Maker" } }));
    this.route("POST", path("/me/resources/(materials|luts)/reports"), this.account((request, response) => {
      const item = { ...JSON.parse(request.body.toString()) as object, report_id: `r${this.reports.length + 1}`, status: "open" };
      this.reports.push(item);
      sendJson(response, 200, { item, subject: this.subject });
    }));
    this.route("GET", path("/me/resource-reports"), this.account((_request, response) =>
      sendJson(response, 200, { items: this.reports, subject: this.subject, has_more: false })));
  }

  get baseUrl(): string {
    return this.url + COMMUNITY_PATH;
  }

  /** The user confirms the login in the other window. */
  approve(code: string): void {
    this.tokens.set(this.codes.get(code)!, "connected");
  }

  /** All tokens stop working. */
  expire(): void {
    this.tokens.clear();
  }

  private tokenOf(request: RecordedRequest): string {
    return String(request.headers.authorization ?? "").replace(/^Bearer /, "");
  }

  private account(
    handler: (request: RecordedRequest, response: ServerResponse, state: "pending" | "connected") => void,
    allowPending = false,
  ) {
    return (request: RecordedRequest, response: ServerResponse) => {
      const state = this.tokens.get(this.tokenOf(request));
      if (!state || (state === "pending" && !allowPending) || request.headers["x-csrf-token"] !== this.tokenOf(request)) {
        return sendJson(response, 401, { detail: "Not authenticated" });
      }
      handler(request, response, state);
    };
  }

  /** The package is not compressed, so its manifest can be found in the request. */
  private readPackage(kind: "materials" | "luts", body: Buffer): Submission {
    this.uploads.push({ kind, body });
    const text = body.toString("latin1");
    const field = kind === "materials" ? "material_id" : "lut_id";
    return {
      [field]: new RegExp(`"${field}": "([^"]+)"`).exec(text)![1]!,
      revision_id: /"revision_id": "([^"]+)"/.exec(text)![1]!,
      status: "",
    };
  }
}
