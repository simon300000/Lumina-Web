// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/services/resource_contribution.py and
// api/services/community_vault.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Community connections using the existing Registry identity and owner workflows.
 *
 * The access token only exists in the fields of `connection`, in the memory of this tab's engine Worker. It
 * must never be saved, logged, returned or added to an error. After a reload, the user connects again.
 *
 * Electron's protected account storage (`CommunityVault`) does not exist in a browser, where upstream also
 * reports it as unavailable. Without it, upstream never asks for device credentials, so that code and
 * `/auth/studio/device` and `/auth/studio/refresh` are not needed. `persistent` and `can_remember` are false.
 */
import { PyTypeError, ValueError, registerError } from "../../engine/errors";
import { type LockToken, SessionLock } from "../../engine/session_lock";
import { pyBool, pyGet, pyGetItem, pyIterate, pyStrip } from "../../lib/py_builtins";
import { pyJsonDumps } from "../../lib/python_json";
import { type Dict, isDict, unpack } from "../../core/python_dict";
import { quote, urlsplit } from "../../lib/python_url";
import {
  type Bytes, MAX_FILE_BYTES, type PreparedContribution, type ResourceKind, contributionPackage, jsonLoads,
  prepareOwnedRevision,
} from "../../core/resource_contribution";
import { contributionDeps as catalog } from "../../core/resource_contribution_deps";
import { getEnv } from "../environ";
import { HTTPError, HTTPStatusError, ResponseTooLarge, request as httpRequest } from "../httpx";

/**
 * This is not the original rule. httpx limits connecting (8 seconds), each write, and each read (12 or 45
 * seconds). `fetch` does not tell when a connection is ready or how much of the body was sent, so one timer runs
 * until the headers of the reply: the read limit plus, only for requests with a body, the upload time at 16 kB/s.
 * - A slower upload can stop although it still makes progress.
 * - After a faster or stopped upload, or without a connection, the error comes later.
 * - Connecting slowly leaves less time for the reply.
 * After the headers, each read has exactly the original limit. Nothing is added to it.
 * `XMLHttpRequest` shows progress, but it always follows redirects, which could send the token elsewhere.
 */
const MIN_UPLOAD_BYTES_PER_MS = 16;

export class ContributionError extends ValueError {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}
registerError("ContributionError", ContributionError);

export function configuredContributionServer(): string {
  // The public-read mirror has no account API. Account requests use this
  // server only, without read tokens or fallback mirrors.
  const value = pyStrip(getEnv("LUMINA_CONTRIBUTION_REGISTRY_URL") ?? "https://dan5.shmx.top/api/material-registry/v1")
    .replace(/\/+$/, "");
  if (!value) return "";
  const parsed = urlsplit(value);
  if (!["http", "https"].includes(parsed.scheme) || !parsed.hostname ||
      parsed.username || parsed.password || parsed.query || parsed.fragment ||
      !parsed.path.endsWith("/api/material-registry/v1") ||
      (parsed.scheme !== "https" && !["127.0.0.1", "localhost", "::1"].includes(parsed.hostname))) {
    throw new ContributionError(503, "The contribution server URL is invalid.");
  }
  if (parsed.hostname.replace(/\.$/, "") === "materials.luminastudio.com.cn") {
    throw new ContributionError(
      503, "The configured contribution server is a read-only mirror. Use a writable registry.",
    );
  }
  return value;
}

interface RequestOptions {
  archive?: boolean;
  preserveResourceErrors?: boolean;
  params?: Record<string, unknown>;
  json?: unknown;
  form?: FormData;
}

/** The number of bytes to send, without the small multipart headers. */
function bodySize(body: string | FormData | undefined): number {
  if (body === undefined) return 0;
  if (typeof body === "string") return new Blob([body]).size;
  return [...body.values()].reduce((total, value) => total + new Blob([value]).size, 0);
}

/** `dict.update(value)` for parsed JSON. */
function updateDict(target: Dict, value: unknown): void {
  if (isDict(value)) Object.assign(target, value);
  else if (pyIterate(value).length > 0) {
    throw new ValueError("dictionary update sequence element #0 has the wrong length");
  }
}

/** The forms in which a server could repeat the token: URL-encoded, in JSON, or Base64, also inside other data. */
function tokenForms(token: string): string[] {
  const urlForms = [
    encodeURIComponent(token), quote(token, ""), new URLSearchParams([["", token]]).toString().slice(1),
  ];
  const forms = [
    token, JSON.stringify(token).slice(1, -1), ...urlForms,
    ...urlForms.map((form) => form.replace(/%../g, (code) => code.toLowerCase())),
  ];
  // Data before the token moves it to one of three positions. Only use the characters that depend on nothing else.
  for (const before of [0, 1, 2]) {
    const base64 = btoa("\0".repeat(before) + token)
      .slice(before && before + 1, Math.floor((before + token.length) * 4 / 3));
    if (base64.length < 12) continue; // Too short to be sure. Real tokens are longer.
    forms.push(base64, encodeURIComponent(base64), base64.replaceAll("+", "-").replaceAll("/", "_"));
  }
  return [...new Set(forms)];
}

/** Replace the token in all texts of a reply, because replies can be shown, logged and saved. */
function hideToken<T>(value: T, forms: string[]): T {
  if (typeof value === "string") return forms.reduce((text, form) => text.replaceAll(form, "***"), value as string) as T;
  if (Array.isArray(value)) return value.map((item: unknown) => hideToken(item, forms)) as T;
  if (!isDict(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([name, item]) => [hideToken(name, forms), hideToken(item, forms)])) as T;
}

function idField(kind: ResourceKind): "material_id" | "lut_id" {
  return kind === "materials" ? "material_id" : "lut_id";
}

/**
 * Each tab has its own connection. Methods use `lock` like Python's `RLock`. To call one while holding the
 * lock, pass on the token.
 */
export class ContributionConnection {
  readonly lock = new SessionLock();
  subject = "";
  #source = "";
  #token = "";
  #code = "";

  source(): string {
    const value = configuredContributionServer();
    if (!value || value !== this.#source) this.#forget();
    this.#source = value;
    return value;
  }

  /** `_forget_device` without the saved device. */
  #forget(): void {
    this.subject = "";
    this.#token = "";
    this.#code = "";
  }

  async #request(method: string, path: string, options: RequestOptions = {}): Promise<unknown> {
    const source = this.source();
    if (!source) throw new ContributionError(503, "The contribution server has not been configured.");
    const token = this.#token;
    const query = options.params
      ? `?${new URLSearchParams(Object.entries(options.params).map(([name, value]) => [name, String(value)])).toString()}`
      : "";
    const body = options.form ?? (options.json === undefined ? undefined : JSON.stringify(options.json));
    let response;
    try {
      response = await httpRequest({
        method,
        url: source + path + query,
        headers: {
          ...(token ? { Authorization: `Bearer ${token}`, "X-CSRF-Token": token } : {}),
          ...(typeof body === "string" ? { "Content-Type": "application/json" } : {}),
        },
        body,
        idleTimeoutMs: path.includes("/activity") || path === "/auth/studio/status" ? 12_000 : 45_000,
        uploadMs: bodySize(body) / MIN_UPLOAD_BYTES_PER_MS,
        maxBytes: options.archive ? MAX_FILE_BYTES : undefined,
      });
    } catch (error) {
      if (error instanceof ResponseTooLarge) {
        throw new ContributionError(413, "The revision archive exceeds the contribution limit.");
      }
      if (!(error instanceof HTTPError)) throw error;
      throw new ContributionError(502, "The material server could not be reached. Please retry.");
    }
    const status = response.status_code;
    if (status === 401 || (status === 403 && !options.preserveResourceErrors)) {
      this.#token = "";
      this.#code = "";
      throw new ContributionError(401, "Reconnect your material account and try again.");
    }
    const parse = () => hideToken(jsonLoads(response.content as Bytes), token ? tokenForms(token) : []);
    if (status >= 300) {
      if (status === 404 && !options.preserveResourceErrors) {
        throw new ContributionError(503, "This material server needs the Studio community update.");
      }
      let detail: unknown = null;
      try {
        const value = parse();
        detail = isDict(value) ? pyGet(value, "detail") : null;
      } catch (error) {
        if (!(error instanceof ValueError)) throw error;
      }
      throw new ContributionError(status < 500 ? status : 502, typeof detail !== "string"
        ? "The material server could not complete the request."
        : [...detail].slice(0, 500).join(""));
    }
    if (options.archive) return response.content;
    try {
      return parse();
    } catch (error) {
      if (!(error instanceof ValueError)) throw error;
      throw new ContributionError(502, "The contribution server returned an invalid response.");
    }
  }

  status(held?: LockToken): Promise<Dict> {
    return this.lock.run(async () => {
      const source = this.source();
      const result: Dict = {
        state: source ? "disconnected" : "unavailable",
        server: source, web_url: source.replace(/\/api\/material-registry\/v1$/, ""),
        persistent: false, can_remember: false,
      };
      if (source && this.#token) {
        updateDict(result, await this.#request("GET", "/auth/studio/status"));
        if (result.state === "disconnected") this.#forget();
        if (result.state === "pending") {
          const code = this.#code;
          if (typeof result.web_url !== "string") throw new PyTypeError("can only concatenate str to str");
          result.code = code;
          result.connect_url = `${result.web_url}/#/studio-connect?code=${code}`;
        }
        if (result.state === "connected") {
          this.subject = pyGetItem(result, "subject") as string;
          result.persistent = false;
          result.can_remember = false;
        }
      }
      return result;
    }, held);
  }

  start(): Promise<Dict> {
    return this.lock.run(async (held) => {
      const current = await this.status(held);
      if (current.state === "connected" || current.state === "pending") return current;
      const result = await this.#request("POST", "/auth/studio/start");
      const [token, code] = [pyGetItem(result, "token"), pyGetItem(result, "code")];
      if (typeof token !== "string" || typeof code !== "string") throw new PyTypeError("Invalid connection");
      this.#token = token;
      this.#code = code;
      return this.status(held);
    });
  }

  disconnect(): Promise<Dict> {
    return this.lock.run(async (held) => {
      this.source();
      let incomplete = false;
      try {
        if (this.#token) await this.#request("POST", "/auth/studio/disconnect");
      } catch (error) {
        if (!(error instanceof ContributionError)) throw error;
        incomplete = true;
      } finally {
        this.#forget();
      }
      return { ...await this.status(held), disconnect_incomplete: incomplete };
    });
  }

  async #requireConnected(held: LockToken, message = "Connect your community account."): Promise<Dict> {
    const status = await this.status(held);
    if (status.state !== "connected") throw new ContributionError(401, message);
    return status;
  }

  history(outer?: LockToken): Promise<Dict[]> {
    return this.lock.run(async (held) => {
      await this.#requireConnected(held, "Connect your existing material account first.");
      const materials = await this.#request("GET", "/me/material-submissions");
      const luts = pyGetItem(await this.#request("GET", "/me/lut-submissions"), "items");
      return [
        ...pyIterate(materials).map((row) => ({ ...unpack(row), kind: "materials" })),
        ...pyIterate(luts).map((row) => ({ ...unpack(row), kind: "luts" })),
      ];
    }, outer);
  }

  /** The caller holds `lock`. */
  async ownedRevision(
    kind: ResourceKind, resourceId: unknown, revisionId: unknown, expectedSubject: string, held: LockToken,
  ): Promise<Dict> {
    const status = await this.status(held);
    if (status.state !== "connected" || (expectedSubject && status.subject !== expectedSubject)) {
      throw new ContributionError(409, "Reconnect the original contribution account and reopen the form.");
    }
    const row = (await this.history(held)).find((entry) => entry.kind === kind &&
      pyGet(entry, idField(kind)) === resourceId && pyGet(entry, "revision_id") === revisionId);
    if (!row) throw new ContributionError(404, "This revision does not belong to the connected account.");
    return row;
  }

  ownsOriginalSource(source: {
    kind: ResourceKind; resource_id: string; revision_id: string; content_hash: string; account_id: string;
  }): Promise<boolean> {
    const { kind, resource_id, revision_id, content_hash, account_id } = source;
    return this.lock.run(async (held) => {
      try {
        const row = await this.ownedRevision(kind, resource_id, revision_id, account_id, held);
        const display = pyGet(row, "display");
        const attribution = pyBool(display) ? pyGet(display, "attribution") : null;
        if (pyBool(attribution) && (!isDict(attribution) || pyGet(attribution, "relationship") !== "original")) {
          return false;
        }
        // The public lookup verifies the revision's hash on the same
        // Registry. Ownership comes from the owner's record above.
        await this.resourceFeedback(kind, { resource_id, revision_id, content_hash }, "contributor", held);
      } catch (error) {
        if (error instanceof ContributionError && [401, 403, 404, 409].includes(error.status)) return false;
        throw error;
      }
      return true;
    });
  }

  static #revisionPath(kind: ResourceKind, row: Dict): string {
    const part = (field: string) => {
      const value = pyGetItem(row, field);
      if (typeof value !== "string") throw new PyTypeError("quote_from_bytes() expected bytes");
      return quote(value, "");
    };
    return kind === "materials"
      ? `/me/material-submissions/${part("submission_id")}`
      : `/me/lut-submissions/${part("lut_id")}/${part("revision_id")}`;
  }

  prepareRevision(
    kind: ResourceKind, resourceId: string, revisionId: string, expectedSubject: string,
  ): Promise<PreparedContribution> {
    return this.lock.run(async (held) => {
      const row = await this.ownedRevision(kind, resourceId, revisionId, expectedSubject, held);
      const path = `${ContributionConnection.#revisionPath(kind, row)}/archive`;
      const payload = await this.#request("GET", path, { archive: true }) as Bytes;
      const display = pyGet(row, "display");
      return prepareOwnedRevision(kind, resourceId, revisionId, payload, pyBool(display) ? display : {});
    });
  }

  reviewAction(
    kind: ResourceKind, resourceId: string, revisionId: string, action: "withdraw" | "submit", expectedSubject: string,
  ): Promise<Dict> {
    return this.lock.run(async (held) => {
      const row = await this.ownedRevision(kind, resourceId, revisionId, expectedSubject, held);
      const result = await this.#request("POST", `${ContributionConnection.#revisionPath(kind, row)}/${action}`);
      return { ...unpack(result), kind };
    });
  }

  async activity(kind: ResourceKind, ids: string[]): Promise<Dict> {
    const source = await catalog.registryUrl(kind);
    // Counts are public; only capture the local identity under the account lock.
    // Personal flags are loaded separately through /mine.
    const [accountServer, subject] = await this.lock.run(() => {
      const server = this.source();
      return [server, this.#token && this.subject ? this.subject : null] as const;
    });
    const isStatic = await catalog.isStaticCatalog(source);
    if (!isStatic && !accountServer) {
      throw new ContributionError(503, "The contribution server has not been configured.");
    }
    let result: unknown;
    try {
      if (isStatic) {
        result = await catalog.snapshotActivity({ base: source, kind, ids });
      } else {
        const query = new URLSearchParams(ids.map((id) => ["resource_id", id])).toString();
        const response = await httpRequest({
          method: "GET", url: `${accountServer}/resources/${kind}/activity?${query}`, idleTimeoutMs: 12_000,
        });
        if (!response.is_success) throw new HTTPStatusError(`HTTP status ${response.status_code}`, response);
        result = jsonLoads(response.content);
      }
    } catch (error) {
      if (!(error instanceof HTTPError || error instanceof ValueError)) throw error;
      throw new ContributionError(502, "The public activity snapshot could not be loaded.");
    }
    if (!isDict(result)) throw new PyTypeError("list indices must be integers or slices, not str");
    return { ...result, subject };
  }

  myActivity(kind: ResourceKind): Promise<Dict> {
    return this.lock.run(async (held) => {
      await this.#requireConnected(held);
      const rows: unknown[] = [];
      for (;;) {
        const page = await this.#request("GET", `/me/resources/${kind}/activity`, {
          params: { offset: rows.length, limit: 500 },
        });
        rows.push(...pyIterate(pyGetItem(page, "items")));
        if (!pyBool(pyGetItem(page, "has_more"))) return { items: rows, subject: pyGetItem(page, "subject") };
        if (!pyBool(pyGetItem(page, "items"))) {
          throw new ContributionError(502, "Account activity could not be loaded.");
        }
      }
    });
  }

  updateActivity(kind: ResourceKind, payload: Dict): Promise<unknown> {
    return this.lock.run(async (held) => {
      const status = await this.#requireConnected(held);
      if (pyGetItem(status, "subject") !== payload.account_id) {
        throw new ContributionError(409, "The connected account changed. Try again.");
      }
      return this.#request("PUT", `/me/resources/${kind}/activity`, { json: payload });
    });
  }

  resourceFeedback(
    kind: ResourceKind, payload: Dict, action: "contributor" | "mine" | "submit", outer?: LockToken,
  ): Promise<unknown> {
    return this.lock.run(async (held) => {
      const preserveResourceErrors = true;
      if (action === "contributor") {
        const result = await this.#request("GET", `/resources/${kind}/contributor`, {
          params: payload, preserveResourceErrors,
        });
        const profile = pyGet(result, "contributor");
        // Older Registry versions may still include retired contact fields.
        return {
          contributor: profile === null ? null
            : { id: pyGetItem(profile, "id"), display_name: pyGetItem(profile, "display_name") },
        };
      }
      const status = await this.#requireConnected(held);
      if (action === "mine") {
        return this.#request("GET", `/me/resources/${kind}/reports`, { params: payload, preserveResourceErrors });
      }
      if (payload.account_id !== pyGetItem(status, "subject")) {
        throw new ContributionError(409, "The connected account changed. Reopen the report.");
      }
      // Email verification may be required; that permission error does not
      // invalidate an otherwise healthy community connection.
      return this.#request("POST", `/me/resources/${kind}/reports`, { json: payload, preserveResourceErrors });
    }, outer);
  }

  feedbackHistory(offset: number): Promise<unknown> {
    return this.lock.run(async (held) => {
      await this.#requireConnected(held);
      return this.#request("GET", "/me/resource-reports", { params: { offset, limit: 50 } });
    });
  }

  feedbackImage(reportId: string, imageId: string, expectedSubject: string): Promise<unknown> {
    return this.lock.run(async (held) => {
      const changed = () => new ContributionError(409, "The connected account changed. Reopen the report.");
      const status = await this.#requireConnected(held);
      if (pyGetItem(status, "subject") !== expectedSubject) throw changed();
      const result = await this.#request(
        "GET", `/me/resource-reports/${quote(reportId, "")}/images/${quote(imageId, "")}`,
        { preserveResourceErrors: true });
      if (pyGet(result, "subject") !== expectedSubject) throw changed();
      return result;
    });
  }

  /** Record only after a verified install; never fail a completed download. */
  async recordDownload(kind: ResourceKind, entry: Dict, accountId: string | null): Promise<boolean | null> {
    if (!accountId) return null;
    const payload = {
      resource_id: pyGetItem(entry, idField(kind)),
      revision_id: pyGetItem(entry, "revision_id"), content_hash: pyGetItem(entry, "content_hash"),
      action: "downloaded", enabled: true, account_id: accountId,
    };
    try {
      await this.updateActivity(kind, payload);
      return true;
    } catch (error) {
      if (error instanceof ContributionError) return false;
      throw error;
    }
  }

  submit(
    prepared: PreparedContribution, display: Dict, expectedSubject: string, printImages: unknown[] = [],
    outer?: LockToken,
  ): Promise<Dict> {
    // Serialize submissions and account switching. A retry checks server receipts
    // first, including after a connection loss between upload and acknowledgement.
    return this.lock.run(async (held) => {
      const status = await this.#requireConnected(held, "Connect your existing material account first.");
      const subject = pyGetItem(status, "subject") as string;
      if (subject !== expectedSubject) {
        throw new ContributionError(409, "The connected account changed. Reopen the form and confirm attribution.");
      }
      const { kind } = prepared;
      const { payload, resource_id, revision_id } = await contributionPackage(prepared, display, subject);
      const existing = (await this.history(held)).find((row) => row.kind === kind &&
        pyGet(row, idField(kind)) === resource_id && pyGet(row, "revision_id") === revision_id);
      const photos = printImages.length > 0 ? { json: { print_images: printImages } } : {};
      if (existing) {
        const state = pyGet(existing, "status") as string;
        if (["draft", "withdrawn"].includes(state)) {
          const path = `${ContributionConnection.#revisionPath(kind, existing)}/submit`;
          return { ...unpack(await this.#request("POST", path, kind === "materials" ? photos : {})), kind };
        }
        if (["needs_changes", "rejected", "unpublished"].includes(state)) {
          throw new ContributionError(409, "Revise the submission before sending it for review again.");
        }
        return existing;
      }
      const form = new FormData();
      const archive = (name: string) =>
        form.append("archive", new File([payload], name, { type: "application/zip" }), name);
      if (kind === "materials") {
        form.append("visibility", "private");
        form.append("calibration_method", "gradient_card");
        form.append("publish_calibrator_name", "true");
        archive("material.zip");
        const receipt = await this.#request("POST", "/me/material-submissions", { form });
        const id = String(pyGetItem(receipt, "submission_id"));
        return { ...unpack(await this.#request("POST", `/me/material-submissions/${id}/submit`, photos)), kind };
      }
      if (printImages.length > 0) form.append("print_images", pyJsonDumps(printImages));
      archive("lut.zip");
      return { ...unpack(await this.#request("POST", "/me/lut-submissions", { form })), kind };
    }, outer);
  }
}

export const connection = new ContributionConnection();
