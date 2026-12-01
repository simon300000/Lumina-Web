// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/feedback_hosted.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// Differences:
// - Upstream first connects directly. If that fails and proxy environment variables such as HTTPS_PROXY are
//   set, it tries again with them. A web page cannot read or choose a proxy: the browser decides. So there is
//   always exactly one mode, which is also what upstream does without these variables. No proxy or relay is
//   added, and these variables are not read.
// - `fetch` reports every network error, including a failed CORS check, as `ConnectError`, and every timeout as
//   `TimeoutException`. httpx has more specific names.
// - Time limits are NOT the same as upstream's: see `timeLimits`.
import { KeyError, OSError, OverflowError, PyTypeError, ValueError } from "../engine/errors";
import { PyFloat, pyJsonDumps, pyJsonLoads } from "../lib/python_json";
import { workerPool } from "./dependencies";
import { getEnv } from "./environ";
import { HostedSubmissionError } from "./feedback_errors";
import { multipartBody } from "./feedback_files";
import {
  type PyDict, asOSError, comparePaths, dictGet, isDict, parseFloatText, parseInteger, pathStem, pyStr, strip, truthy,
} from "./feedback_python";
import { sha256Hex } from "./feedback_sha256";
import type { TicketDir } from "./feedback_ticket_store";
import { formatUtc } from "./feedback_time";
import { HTTPError, type HttpxResponse, request } from "./httpx";
import { getLogger } from "./structured_logging";

export { HostedSubmissionError } from "./feedback_errors";

const log = getLogger("api.feedback_hosted");

export type SubmissionStatus = "pending" | "submitted" | "failed" | "disabled";

/** Official Lumina Distribution feedback service. */
export const DEFAULT_FEEDBACK_SERVER_URL = "https://launcher.luminastudio.com.cn";
/** Replaces the server address. `off` disables uploads. */
export const ENV_FEEDBACK_SERVER_URL = "LUMINA_FEEDBACK_SERVER_URL";
export const ENV_FEEDBACK_SERVER_TIMEOUT_S = "LUMINA_FEEDBACK_SERVER_TIMEOUT_S";
export const BUNDLE_SCHEMA = "lumina-feedback-bundle/1";
const DISABLED_VALUES = new Set(["off", "disabled", "false", "0", "none"]);
const TICKET_TEXT_FILES = ["ticket.json", "index.md", "summary.txt"];
const VOLATILE_TICKET_KEYS = new Set(["submission"]);
const ATTEMPTS = 2;
const RETRY_DELAY_MS = 2000;

export interface BundleFile {
  name: string;
  kind: string;
  data: Blob;
  sizeBytes: number;
  sha256: string;
}

/** A ticket that is ready to upload. */
export interface TicketBundle {
  ticketId: string;
  /** The JSON `report` part. */
  document: PyDict;
  files: BundleFile[];
  /** Always empty: every file is uploaded. */
  heldBack: PyDict[];
}

/** The server's base URL, or null if uploads are disabled. */
export function feedbackServerUrl(): string | null {
  const raw = getEnv(ENV_FEEDBACK_SERVER_URL);
  if (raw === undefined || strip(raw) === "") return DEFAULT_FEEDBACK_SERVER_URL;
  const value = strip(raw);
  if (DISABLED_VALUES.has(value.toLowerCase())) return null;
  return value.replace(/\/+$/, "");
}

/** The read, write and pool timeout of upstream. Its connect timeout is this value, but at most 15 seconds. */
export function serverTimeoutS(): number {
  let seconds: number;
  try {
    seconds = parseFloatText(getEnv(ENV_FEEDBACK_SERVER_TIMEOUT_S) ?? "180");
  } catch (error) {
    if (!(error instanceof ValueError)) throw error;
    seconds = 180;
  }
  return seconds > 0 ? seconds : 180;
}

/** Longer browser timers would end at once. This is 24 days, so there is no limit in practice. */
const MAX_TIMER_MS = 0x3fffffff;
/** Extra time for sending the body: this many bytes per millisecond (16 KiB/s). This is not a value of upstream. */
const UPLOAD_BYTES_PER_MS = (16 * 1024) / 1000;

/**
 * The time limits of one request. They are NOT the same as upstream's. Upstream separately limits connecting (15
 * seconds at most), each write, and each wait for response data. An upload can take any time while data is sent.
 *
 * - After the response headers, `idleTimeoutMs` limits each wait for data. This is upstream's read timeout.
 * - Until the headers, `fetch` shows neither the connection nor the upload progress. One timer covers connecting,
 *   the CORS preflight, sending and waiting. Without a body it is exactly the setting. With a body, the time for
 *   sending it at 16 KiB/s is added. This is an approximation and can stop earlier or later than upstream:
 *   earlier if the steps together take longer (for example a slower upload), and later if the connection, the
 *   upload or the server stops. In particular, the 15 second limit for connecting has no equivalent.
 */
export function timeLimits(bodySize: number): { idleTimeoutMs: number; uploadMs: number } {
  return {
    idleTimeoutMs: Math.min(serverTimeoutS() * 1000, MAX_TIMER_MS),
    uploadMs: Math.min(bodySize / UPLOAD_BYTES_PER_MS, MAX_TIMER_MS),
  };
}

function attachmentKind(name: string): string {
  const stem = pathStem(name);
  if (stem === "original") return "original_image";
  if (stem === "final") return "final_artifact";
  if (/^lut(_[0-9]+)?$/.test(stem)) return "lut";
  if (stem === "materials") return "materials_bundle";
  return stem === "screenshot" ? "screenshot" : "attachment";
}

async function readOptionalText(ticketDir: TicketDir, name: string): Promise<string | null> {
  try {
    return await ticketDir.readText(name);
  } catch (error) {
    if (asOSError(error) instanceof OSError) return null;
    throw error;
  }
}

/** Collect the document and all attachments of a ticket. */
export async function buildTicketBundle(
  ticketDir: TicketDir,
  payload: PyDict,
  signal?: AbortSignal,
): Promise<TicketBundle> {
  const ticket = Object.fromEntries(Object.entries(payload).filter(([key]) => !VOLATILE_TICKET_KEYS.has(key)));
  const found: { name: string; data: File }[] = [];
  for (const name of (await ticketDir.listAttachments()).sort(comparePaths)) {
    const data = TICKET_TEXT_FILES.includes(name) ? null : await ticketDir.attachment(name);
    if (data !== null) found.push({ name, data });
  }
  const digests = await workerPool.submit("feedback.hash", { files: found.map(({ data }) => data) }, { signal });
  const files = found.map(({ name, data }, index): BundleFile => ({
    name, kind: attachmentKind(name), data, sizeBytes: data.size, sha256: digests[index],
  }));
  const ticketId = pyStr(payload.ticket_id);
  return {
    ticketId,
    document: {
      schema: BUNDLE_SCHEMA,
      ticket_id: ticketId,
      ticket,
      index_md: await readOptionalText(ticketDir, "index.md"),
      summary_txt: await readOptionalText(ticketDir, "summary.txt"),
      attachments: files.map(({ name, kind, sizeBytes, sha256 }) => ({ name, kind, size_bytes: sizeBytes, sha256 })),
    },
    files,
    heldBack: [],
  };
}

/** Find a decimal nonce with the required number of leading zero bits. This runs in a compute Worker. */
export function solveProofOfWork(
  challenge: string,
  ticketId: string,
  bits: number,
  signal?: AbortSignal,
): Promise<string> {
  return workerPool.submit("feedback.proof_of_work", { challenge, ticketId, bits }, { signal });
}

/** httpx `Response.json()`. Throws ValueError. */
function responseJson(response: HttpxResponse): unknown {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(response.content);
  } catch (error) {
    throw new ValueError("Invalid UTF-8", { cause: error });
  }
  return pyJsonLoads(text);
}

/** `int(value)`. */
function toInteger(value: unknown): number {
  if (typeof value === "string") return Number(parseInteger(value));
  if (typeof value === "boolean") return Number(value);
  if (typeof value !== "number" && typeof value !== "bigint" && !(value instanceof PyFloat)) {
    throw new PyTypeError("int() argument must be a string, a bytes-like object or a real number");
  }
  const number = Number(value);
  if (Number.isNaN(number)) throw new ValueError("cannot convert float NaN to integer");
  if (!Number.isFinite(number)) throw new OverflowError("cannot convert float infinity to integer");
  return Math.trunc(number) + 0;
}

/** `value[key]`. */
function requireItem(value: unknown, key: string): unknown {
  if (!isDict(value)) throw new PyTypeError("object is not subscriptable with a string");
  if (!Object.hasOwn(value, key)) throw new KeyError(key);
  return value[key];
}

/**
 * Like httpx without `follow_redirects`: a redirect is returned and not followed. The browser hides its status
 * and body, so it then fails as an invalid answer, as upstream does.
 */
function post(
  url: string,
  options: { headers?: Record<string, string>; body?: Blob; signal?: AbortSignal } = {},
): Promise<HttpxResponse> {
  return request({
    method: "POST",
    url,
    ...options,
    ...timeLimits(options.body?.size ?? 0),
    redirect: "manual",
    // Responses to POST are not cached. The default adds no request headers.
    cache: "default",
  });
}

async function requestProof(
  baseUrl: string,
  ticketId: string,
  signal?: AbortSignal,
): Promise<Record<string, string>> {
  const response = await post(`${baseUrl}/v2/feedback/challenges`, { signal });
  raiseForStatus(response);
  let issued: unknown;
  let challenge: string;
  let bits: number;
  try {
    issued = responseJson(response);
    challenge = pyStr(requireItem(issued, "challenge"));
    bits = toInteger(requireItem(issued, "difficulty_bits"));
  } catch (error) {
    if (error instanceof ValueError || error instanceof KeyError || error instanceof PyTypeError) {
      throw new HostedSubmissionError("InvalidChallenge", "Server returned an invalid challenge.");
    }
    throw error;
  }
  // eslint-disable-next-line no-control-regex
  if (dictGet(issued, "algorithm") !== "sha256-leading-zero-bits" || !/^[\x00-\x7f]*$/.test(challenge)) {
    throw new HostedSubmissionError("InvalidChallenge", "Server returned an unsupported challenge.");
  }
  const nonce = await solveProofOfWork(challenge, ticketId, bits, signal);
  return { "X-Lumina-Ticket": ticketId, "X-Lumina-Challenge": challenge, "X-Lumina-Proof": nonce };
}

const STATUS_CATEGORIES: Record<number, string> = {
  403: "ProofRejected", 408: "UploadTimeout", 409: "TicketConflict",
  413: "BundleTooLarge", 422: "BundleRejected", 429: "RateLimited",
};

function raiseForStatus(response: HttpxResponse): void {
  const status = response.status_code;
  if (status < 400) return;
  throw new HostedSubmissionError(
    STATUS_CATEGORIES[status] ?? (status >= 500 ? "ServerUnavailable" : "ServerRejected"),
    `Feedback server returned HTTP ${status}.`,
    status,
  );
}

/** The SHA-256 that the server compares with its own canonical form of the document. */
export function bundleSha256(document: PyDict): string {
  return sha256Hex(pyJsonDumps(document, {
    sortKeys: true, ensureAscii: false, separators: [",", ":"], allowNan: false,
  }));
}

async function postBundle(
  baseUrl: string,
  bundle: TicketBundle,
  headers: Record<string, string>,
  signal?: AbortSignal,
): Promise<unknown> {
  const { body, contentType } = multipartBody([
    {
      name: "report",
      filename: null,
      contentType: "application/json",
      data: pyJsonDumps(bundle.document, { ensureAscii: false }),
    },
    ...bundle.files.map((file) => ({
      name: "attachment", filename: file.name, contentType: "application/octet-stream", data: file.data,
    })),
  ]);
  const response = await post(`${baseUrl}/v2/feedback/bundles`, {
    headers: { ...headers, "X-Lumina-Bundle-SHA256": bundleSha256(bundle.document), "Content-Type": contentType },
    body,
    signal,
  });
  raiseForStatus(response);
  try {
    return responseJson(response);
  } catch (error) {
    if (!(error instanceof ValueError)) throw error;
    throw new HostedSubmissionError("InvalidReceipt", "Server returned an invalid receipt.");
  }
}

function delay(milliseconds: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason as Error);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, milliseconds);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

const RETRYABLE = new Set(["ProofRejected", "ServerUnavailable", "UploadTimeout"]);

/** Upload a bundle and return the receipt. Temporary errors are tried again with a new proof of work. */
export async function submitTicketBundle(
  bundle: TicketBundle,
  baseUrl: string,
  signal?: AbortSignal,
): Promise<unknown> {
  for (let attempt = 1; ; attempt++) {
    let failure: HostedSubmissionError;
    let retryable: boolean;
    try {
      const headers = await requestProof(baseUrl, bundle.ticketId, signal);
      return await postBundle(baseUrl, bundle, headers, signal);
    } catch (error) {
      if (error instanceof HostedSubmissionError) {
        failure = error;
        retryable = RETRYABLE.has(error.error_type);
      } else if (error instanceof HTTPError) {
        failure = new HostedSubmissionError(error.name, `Feedback server unreachable: ${error.message}`);
        retryable = true;
      } else throw error;
    }
    if (!retryable || attempt >= ATTEMPTS) throw failure;
    await delay(RETRY_DELAY_MS, signal);
  }
}

/**
 * Upload a ticket and return its new `submission` section, which the caller saves in `ticket.json`. A failed
 * upload returns `status: "failed"`. A cancelled upload throws, and nothing is saved.
 */
export async function submitTicketDirectory(
  ticketDir: TicketDir,
  payload: PyDict,
  signal?: AbortSignal,
): Promise<PyDict> {
  const previous = isDict(payload.submission) ? payload.submission : {};
  const ticketId = pyStr(payload.ticket_id);
  const section: PyDict = {
    status: "disabled",
    server_status: null,
    attempts: truthy(previous.attempts) ? toInteger(previous.attempts) : 0,
    last_attempt_at_utc: previous.last_attempt_at_utc ?? null,
    submitted_at_utc: null,
    error_type: null,
    http_status: null,
    uploaded_attachments: [],
    held_back_attachments: [],
  };
  const baseUrl = feedbackServerUrl();
  if (baseUrl === null) return section;
  section.attempts = (section.attempts as number) + 1;
  section.last_attempt_at_utc = formatUtc(new Date());
  let bundle: TicketBundle;
  let receipt: unknown;
  try {
    bundle = await buildTicketBundle(ticketDir, payload, signal);
    section.held_back_attachments = bundle.heldBack;
    receipt = await submitTicketBundle(bundle, baseUrl, signal);
  } catch (caught) {
    if (signal?.aborted) throw caught;
    const error = asOSError(caught);
    if (!(error instanceof HostedSubmissionError || error instanceof OSError)) throw error;
    const errorType = error instanceof HostedSubmissionError ? error.error_type : error.name;
    const httpStatus = error instanceof HostedSubmissionError ? error.http_status : null;
    Object.assign(section, { status: "failed", error_type: errorType, http_status: httpStatus });
    log.warning("Bug report upload to the feedback server failed.", {
      event: "feedback_hosted_submission_failed",
      ticket_id: ticketId,
      error_type: errorType,
      error_message: error.message,
      http_status: httpStatus,
      attempt: section.attempts,
      dependency: "fetch",
    });
    return section;
  }
  Object.assign(section, {
    status: "submitted",
    server_status: pyStr(dictGet(receipt, "status")),
    submitted_at_utc: formatUtc(new Date()),
    uploaded_attachments: bundle.files.map((file) => file.name),
  });
  log.info("Bug report uploaded to the feedback server.", {
    event: "feedback_hosted_submission_done",
    ticket_id: ticketId,
    server_status: section.server_status,
    uploaded_attachment_count: bundle.files.length,
    held_back_attachment_count: bundle.heldBack.length,
    attempt: section.attempts,
  });
  return section;
}
