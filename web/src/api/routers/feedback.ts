// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/routers/feedback.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

// Differences: `require_local_app_origin` is not needed, because only this page can reach the engine. The
// ticket location is fixed: a browser has no directories, so `LUMINA_FEEDBACK_DUMP_DIR` is not used.
import {
  JSONDecodeError, KeyError, NotImplementedError, OSError, PyTypeError, ValueError,
} from "../../engine/errors";
import { type EngineRequest, HTTPException, withCause } from "../../engine/http";
import { APIRouter, RequestValidationError } from "../../engine/router";
import * as t from "../../engine/schema";
import { deepcopyJson, pyBool, pyStrip } from "../../lib/py_builtins";
import { PyFloat, pyFloat, pyJsonDumps, pyJsonLoads } from "../../lib/python_json";
import { fileRegistry, sessionStore } from "../dependencies";
import {
  collectDirectOriginalUpload, collectSyncAttachments, emptyFinalArtifact, emptyLut, emptyOriginalImage,
  finalizeTicket, readTicket, resubmitTicket, writeTicket,
} from "../feedback_assembler";
import { MultiPartException, isMultipart, parseFeedbackForm } from "../feedback_files";
import { type SubmissionStatus, feedbackServerUrl } from "../feedback_hosted";
import { loadTemplate } from "../feedback_ports";
import { PY_SPACE, type PyDict, errorMessage, errorName, isDict, removeSpaces } from "../feedback_python";
import { collectBackendDiagnostics, collectSourceUploads } from "../feedback_sources";
import { reserveTicketId, ticketDirFor, ticketDirFromId } from "../feedback_ticket";
import { type TicketDir, withActiveTicket } from "../feedback_ticket_store";
import { formatReceivedCst, formatUtc } from "../feedback_time";
import { getLogger } from "../structured_logging";

export const router = new APIRouter("/api/feedback");
const log = getLogger("api.routers.feedback");

const EMAIL = new RegExp(`^[^@${PY_SPACE}]+@[^@${PY_SPACE}]+\\.[^@${PY_SPACE}]+$`);
// eslint-disable-next-line no-control-regex
const CONTACT_CONTROL = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/;

// The body is read with `pyJsonLoads`, which keeps the difference between 1 and 1.0 for the ticket. Number
// fields need plain numbers for validation. Afterwards, float fields become Python floats again.
const plainNumber = (value: unknown): unknown =>
  value instanceof PyFloat || typeof value === "bigint" ? Number(value) : value;
const asFloat = (value: number): number => pyFloat(value) as number;
const float = () => t.float().before(plainNumber);
const int = () => t.int().before(plainNumber);
const optionalStr = () => t.str().nullable().default(null);
const optionalBool = () => t.bool().before(plainNumber).nullable().default(null);

const BugReportSessionIds = t.model("BugReportSessionIds", {
  converter: optionalStr(),
  single_stage: optionalStr(),
}, { extra: "allow" });

const BugReportFinalArtifactRef = t.model("BugReportFinalArtifactRef", {
  session_id: optionalStr(),
  download_url: optionalStr(),
  artifact_type: t.literal("3mf", "zip", "share_card").nullable().default(null),
  disk_path: optionalStr(),
  source: t.literal("converter", "single_stage", "puzzle", "vector", "batch").nullable().default(null),
}, { extra: "allow" });

const BugReportOriginalImageRef = t.model("BugReportOriginalImageRef", {
  session_id: optionalStr(),
  filename: optionalStr(),
  source: t.literal("converter", "single_stage").nullable().default(null),
}, { extra: "allow" });

const BugReportWorkshopContext = t.model("BugReportWorkshopContext", {
  module_id: t.str().minLength(1),
  module_version: t.str().minLength(1),
  install_source: t.literal("registry", "github", "local", "seed", "unknown").default("unknown"),
  audit_status: t.literal("official", "verified", "deprecated", "blocked", "unreviewed", "unknown")
    .default("unknown"),
  runtime_mode: t.literal("desktop-secure", "browser-restricted", "unsafe-development", "unknown")
    .default("unknown"),
  error_code: optionalStr(),
}, { extra: "allow" });

const dictList = () => t.list(t.dict(t.any())).default(() => []);
const stringList = () => t.list(t.str()).default(() => []);

/** Trim LUT names, and remove duplicates and other values. */
function validateLutNames(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((item): item is string => typeof item === "string").map((item) => pyStrip(item)))]
    .filter((item) => item !== "");
}

const BugReportContext = t.model("BugReportContext", {
  url: t.str(),
  user_agent: t.str(),
  screen_width: int().ge(0).le(100_000),
  screen_height: int().ge(0).le(100_000),
  device_pixel_ratio: float().ge(0).le(10).after(asFloat),
  app_version: t.str(),
  language: t.literal("zh", "en"),
  theme: t.literal("light", "dark"),
  active_tab: t.str(),
  active_session_ids: BugReportSessionIds,
  printer_id: optionalStr(),
  slicer: optionalStr(),
  custom_3mf_template_id: optionalStr(),
  nozzle_size: optionalStr(),
  device_profile_id: optionalStr(),
  build_plate_id: optionalStr(),
  external_spool_material: optionalStr(),
  color_mode: optionalStr(),
  lut_name: optionalStr(),
  lut_names: stringList().before(validateLutNames),
  source_version: t.literal("legacy", "native", "material").nullable().default(null),
  selected_native_brand_key: optionalStr(),
  selected_native_db_names: stringList(),
  selected_material_dir_names: stringList(),
  material_layer_count: int().ge(0).le(1000).nullable().default(null),
  material_dynamic_layer_count_enabled: optionalBool(),
  material_min_layer_count: int().ge(5).le(30).nullable().default(null),
  material_max_layer_count: int().ge(5).le(30).nullable().default(null),
  material_delta_e00_tolerance: float().ge(0).le(5).after(asFloat).nullable().default(null),
  material_layer_height_mm: float().ge(0).le(10).after(asFloat).nullable().default(null),
  material_backing_material_dir_name: optionalStr(),
  preserve_upload_filename_for_3mf: optionalBool(),
  enable_wipe_tower_auto_placement: optionalBool(),
  enable_smooth_vector_preview: optionalBool(),
  vector_preview_renderer: t.literal("vector_analytic", "segmented").nullable().default(null),
  vector_preview_fallback_reason: t.str().maxLength(128).nullable().default(null),
  recent_client_logs: dictList(),
  action_history: dictList(),
  session_history: dictList(),
  active_original_image_ref: BugReportOriginalImageRef.nullable().default(null),
  active_final_artifact_ref: BugReportFinalArtifactRef.nullable().default(null),
  workshop: BugReportWorkshopContext.nullable().default(null),
  advanced_params: t.dict(t.any()).nullable().default(null),
}, { extra: "allow" });
type BugReportContext = t.Infer<typeof BugReportContext>;

export const BugReportRequest = t.model("BugReportRequest", {
  description: t.str().minLength(1).after((value) => {
    if (pyStrip(value) === "") throw new ValueError("Description must not be blank");
    return value;
  }),
  user_email: t.str().maxLength(320).nullable().after((value) => {
    if (value === null || value === "") return null;
    if (!EMAIL.test(value) || CONTACT_CONTROL.test(value)) throw new ValueError("Invalid email address");
    return value;
  }).default(null),
  user_contact: t.str().nullable().after((value) => {
    if (value === null) return null;
    const contact = pyStrip(value);
    if (
      CONTACT_CONTROL.test(value) ||
      (contact !== "" && ([...contact].length > 320 || [...removeSpaces(contact)].length < 3))
    ) {
      throw new ValueError(
        "Enter an email address, QQ number, or WeChat ID on one line " +
          "with 3 to 320 characters. / 请填写 3 至 320 个字符的邮箱、QQ 号或微信号。",
      );
    }
    return contact || null;
  }).default(null),
  needs_reply: t.bool().before(plainNumber).default(true),
  context: BugReportContext,
  screenshot_data_url: optionalStr(),
}).after((value) => {
  const fields = t.modelFieldsSet(value);
  // Older clients sent an optional email address without saying whether they want a reply.
  // Like `self.x = …` in Pydantic, every assignment adds the field to the fields set, even with the same value.
  if (!fields.has("needs_reply") && !fields.has("user_contact")) {
    value.needs_reply = value.user_email !== null;
    t.markFieldsSet(value, "needs_reply");
  }
  if (!value.needs_reply) {
    value.user_contact = null;
    value.user_email = null;
    t.markFieldsSet(value, "user_contact", "user_email");
    return value;
  }
  const contact = value.user_contact || value.user_email;
  if (contact === null) {
    throw new ValueError(
      "Enter an email address, QQ number, or WeChat ID to request a reply. " +
        "/ 需要回复时，请填写邮箱、QQ 号或微信号。",
    );
  }
  value.user_contact = contact;
  t.markFieldsSet(value, "user_contact");
  if (EMAIL.test(contact)) {
    value.user_email = contact;
    t.markFieldsSet(value, "user_email");
  }
  return value;
});
export type BugReportRequest = t.Infer<typeof BugReportRequest>;

const DYNAMIC_MATERIAL_CONTEXT_FIELDS = [
  "material_dynamic_layer_count_enabled",
  "material_min_layer_count",
  "material_max_layer_count",
  "material_delta_e00_tolerance",
] as const;

/** `model_dump(mode="json")` of the context, without dynamic material fields that the client did not send. */
function dumpContext(context: BugReportContext): PyDict {
  const fields = t.modelFieldsSet(context);
  const dump = deepcopyJson<PyDict>(context);
  for (const name of DYNAMIC_MATERIAL_CONTEXT_FIELDS) if (!fields.has(name)) delete dump[name];
  return dump;
}

/**
 * `_dump_bug_report_request`: serialize a report without inventing absent dynamic material fields.
 * `includeExistingDefaults` keeps the historical shape of local tickets; without it, only the fields that are set.
 */
export function dumpBugReportRequest(
  request: BugReportRequest,
  { includeExistingDefaults = true }: { includeExistingDefaults?: boolean } = {},
): PyDict {
  if (!includeExistingDefaults) return deepcopyJson<PyDict>(t.excludeUnset(request));
  return { ...deepcopyJson<PyDict>(request), context: dumpContext(request.context) };
}

/** Class names in Pydantic's message for a value that is not an object. */
const MODEL_NAMES: Record<string, string> = {
  context: "BugReportContext",
  active_session_ids: "BugReportSessionIds",
  active_original_image_ref: "BugReportOriginalImageRef",
  active_final_artifact_ref: "BugReportFinalArtifactRef",
  workshop: "BugReportWorkshopContext",
};

/** The errors of `BugReportRequest.model_validate`, which differ from those of a FastAPI body parameter. */
function bodyIssue(issue: t.ValidationIssue): t.ValidationIssue {
  const loc = issue.loc[0] === "body" ? issue.loc : ["body", ...issue.loc];
  if (issue.type !== "model_attributes_type") return { ...issue, loc };
  const name = MODEL_NAMES[String(issue.loc.at(-1))] ?? "BugReportRequest";
  return { type: "model_type", loc, msg: `Input should be a valid dictionary or instance of ${name}` };
}

interface Submission {
  report: BugReportRequest;
  original: File | null;
  omissionReason: string | null;
  sources: File[];
}

async function parseForm(request: EngineRequest): Promise<Omit<Submission, "report"> & { payload: unknown }> {
  let entries;
  try {
    entries = await parseFeedbackForm(request);
  } catch (error) {
    if (error instanceof MultiPartException) throw new HTTPException(400, error.message);
    throw error;
  }
  // As in Starlette, `get` returns the last value.
  const get = (name: string) => entries.findLast(([key]) => key === name)?.[1] ?? null;
  const text = get("request_payload");
  const upload = get("original_image");
  const omission = get("original_image_omission_reason");
  if (typeof text !== "string") throw new ValueError("request_payload must be a JSON string");
  const payload = pyJsonLoads(text);
  const original = upload instanceof File ? upload : null;
  if (entries.some(([key, value]) => value instanceof File && key !== "original_image" && key !== "source_files")) {
    throw new ValueError("File fields must be original_image or source_files");
  }
  if (omission !== null && omission !== "too_large") {
    throw new ValueError("original_image_omission_reason must be 'too_large'");
  }
  if (original !== null && omission !== null) {
    throw new ValueError("original_image and original_image_omission_reason are exclusive");
  }
  const sources = entries.flatMap(([key, value]) => (key === "source_files" && value instanceof File ? [value] : []));
  return { payload, original, omissionReason: omission, sources };
}

async function parseJsonBody(request: EngineRequest): Promise<unknown> {
  const { body } = request;
  const text = body === null || body.kind === "form" ? "" : body.kind === "text" ? body.text : await body.blob.text();
  // Like `json.loads(bytes)`, ignore a byte order mark.
  return pyJsonLoads(text.replace(/^\uFEFF/, ""));
}

/** Read a report from a JSON body, or from a form that also contains files. */
async function parseSubmission(request: EngineRequest): Promise<Submission> {
  const multipart = isMultipart(request);
  try {
    const { payload, ...files } = multipart
      ? await parseForm(request)
      : { payload: await parseJsonBody(request), original: null, omissionReason: null, sources: [] };
    return { report: BugReportRequest.parse(payload), ...files };
  } catch (error) {
    if (error instanceof t.ValidationError) throw new RequestValidationError(error.issues.map(bodyIssue));
    if (error instanceof JSONDecodeError) {
      const loc = multipart ? ["body", "request_payload", error.pos] : ["body", error.pos];
      throw new RequestValidationError([{ type: "json_invalid", loc, msg: "JSON decode error" }]);
    }
    if (error instanceof ValueError || error instanceof PyTypeError) {
      throw new RequestValidationError([{ type: "value_error", loc: ["body"], msg: error.message }]);
    }
    throw error;
  }
}

const SubmissionStatusSchema = t.literal("pending", "submitted", "failed", "disabled");

const BugReportResponse = t.model("BugReportResponse", {
  ticket_id: t.str(),
  dump_path: t.str(),
  submission_status: SubmissionStatusSchema,
  assembly_status: t.literal("in_progress", "done", "partial_failed").nullable().default(null),
  original_image_status: t.literal("attached", "session_fallback", "not_applicable", "too_large", "failed")
    .default("not_applicable"),
});

const BugReportHeldBackAttachment = t.model("BugReportHeldBackAttachment", {
  name: t.str(),
  size_bytes: t.int(),
  reason: t.literal("too_large", "unsupported_type", "empty", "rejected"),
});

const BugReportStatusResponse = t.model("BugReportStatusResponse", {
  ticket_id: t.str(),
  assembly_status: optionalStr(),
  submission_status: SubmissionStatusSchema,
  error_type: optionalStr(),
  uploaded_attachments: stringList(),
  held_back_attachments: t.list(BugReportHeldBackAttachment).default(() => []),
});

function originalImageResponseStatus(attachment: unknown, expected: boolean): string {
  const status = isDict(attachment) ? attachment.status : undefined;
  if (status === "attached") {
    return (attachment as PyDict).capture_source === "browser_upload" ? "attached" : "session_fallback";
  }
  if (status === "too_large") return "too_large";
  if ((status === "not_applicable" || !isDict(attachment)) && !expected) return "not_applicable";
  return "failed";
}

/** The most useful session ID for the log. */
function preferredSessionId(context: BugReportContext): string | null {
  return context.active_session_ids.converter || context.active_session_ids.single_stage;
}

const MIME_TO_EXTENSION: Record<string, string | undefined> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/bmp": ".bmp",
};

/** `base64.b64decode(text, validate=True)` (Python 3.12). */
export function decodeBase64(text: string): Uint8Array<ArrayBuffer> {
  // eslint-disable-next-line no-control-regex
  if (/[^\x00-\x7f]/.test(text)) throw new ValueError("string argument should contain only ASCII characters");
  const output = new Uint8Array(Math.ceil(text.length / 4) * 3);
  let size = 0;
  let dataCount = 0;
  let position = 0;
  let pads = 0;
  let left = 0;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code === 0x3d) {
      if (index === 0) throw new ValueError("Leading padding not allowed");
      if (position === 0) throw new ValueError("Excess padding not allowed");
      pads += 1;
      if (position >= 2 && position + pads >= 4) {
        if (index + 1 < text.length) throw new ValueError("Excess data after padding");
        return output.slice(0, size);
      }
      continue;
    }
    const value = code >= 0x41 && code <= 0x5a ? code - 0x41
      : code >= 0x61 && code <= 0x7a ? code - 0x47
        : code >= 0x30 && code <= 0x39 ? code + 4
          : code === 0x2b ? 62 : code === 0x2f ? 63 : -1;
    if (value < 0) throw new ValueError("Only base64 data is allowed");
    if (pads > 0) throw new ValueError("Discontinuous padding not allowed");
    dataCount += 1;
    if (position > 0) output[size++] = ((left << (position * 2)) | (value >> (6 - position * 2))) & 0xff;
    left = value;
    position = (position + 1) % 4;
  }
  if (position === 1) {
    throw new ValueError(
      `Invalid base64-encoded string: number of data characters (${dataCount}) cannot be 1 more than a multiple of 4`,
    );
  }
  if (position !== 0) throw new ValueError("Incorrect padding");
  return output.slice(0, size);
}

function invalidScreenshot(message: string, errorType: string, error: string, mime?: string): HTTPException {
  log.warning(message, {
    event: "feedback_screenshot_invalid", error_type: errorType, error_message: error, mime_type: mime,
  });
  return new HTTPException(400, "Invalid screenshot data URL");
}

/** Decode a `data:<image type>;base64,…` URL. Every problem is a 400 error. */
function decodeScreenshotDataUrl(dataUrl: string): { extension: string; bytes: Uint8Array<ArrayBuffer> } {
  const match = /^data:([^;,]+);base64,/.exec(dataUrl);
  if (match === null || match[0].length === dataUrl.length) {
    throw invalidScreenshot(
      "Screenshot data URL format invalid.", "InvalidDataUrlFormat",
      "data URL does not match data:<mime>;base64,<payload>",
    );
  }
  const mime = pyStrip(match[1]).toLowerCase();
  const extension = Object.hasOwn(MIME_TO_EXTENSION, mime) ? MIME_TO_EXTENSION[mime] : undefined;
  if (extension === undefined) {
    throw invalidScreenshot(
      "Screenshot MIME type not supported.", "UnsupportedMimeType",
      `MIME type '${mime}' is not in the allowed list`, mime,
    );
  }
  try {
    return { extension, bytes: decodeBase64(dataUrl.slice(match[0].length)) };
  } catch (error) {
    if (!(error instanceof ValueError)) throw error;
    throw invalidScreenshot("Screenshot base64 payload invalid.", "InvalidBase64", error.message, mime);
  }
}

async function captureCustom3mfTemplate(templateId: string): Promise<PyDict> {
  try {
    const settings = await loadTemplate(templateId);
    pyJsonDumps(settings);
    return { status: "captured", settings };
  } catch (error) {
    // `NotImplementedError`: the template module is not connected. The report must still be saved.
    if (
      error instanceof OSError || error instanceof ValueError || error instanceof KeyError ||
      error instanceof PyTypeError || error instanceof NotImplementedError
    ) return { status: "unavailable", error_type: error.name };
    throw error;
  }
}

function storageFailure(message: string, error: unknown, path: string, sessionId: string | null): HTTPException {
  log.error(message, {
    event: "feedback_dump_failed",
    error_type: errorName(error),
    error_message: errorMessage(error),
    path,
    session_id: sessionId,
  });
  return withCause(new HTTPException(500, "Internal error storing report"), error);
}

async function saveScreenshot(
  ticketDir: TicketDir,
  { extension, bytes }: { extension: string; bytes: Uint8Array<ArrayBuffer> },
): Promise<PyDict> {
  const filename = `screenshot${extension}`;
  try {
    return { status: "attached", filename, size_bytes: await ticketDir.writeAttachment(filename, bytes) };
  } catch (error) {
    if (!(error instanceof OSError)) throw error;
    log.warning("Screenshot write failed.", {
      event: "feedback_attachment_lookup_failed",
      error_type: error.name,
      error_message: error.message,
      path: `${ticketDir.path}/${filename}`,
      attachment_kind: "screenshot",
      ticket_id: ticketDir.name,
    });
    return {
      status: "failed",
      filename,
      size_bytes: null,
      error_type: error.name,
      error_message: "Screenshot could not be saved.",
    };
  }
}

/** Save the sources, sessions and logs. A failed attachment never stops the report. */
async function collectAttachments(
  ticketDir: TicketDir,
  payload: PyDict,
  attachments: PyDict,
  attachmentContext: PyDict,
  submission: Submission,
): Promise<void> {
  try {
    attachments.original_image = await collectDirectOriginalUpload(
      ticketDir,
      submission.original,
      submission.report.context.active_original_image_ref?.session_id ?? null,
      submission.omissionReason,
    );
    Object.assign(attachments, await collectSyncAttachments(
      ticketDir, { ...payload, context: attachmentContext }, fileRegistry, sessionStore,
    ));
  } catch (error) {
    log.error("Sync attachment collection raised.", {
      event: "feedback_attachment_lookup_failed",
      error_type: errorName(error),
      error_message: errorMessage(error),
      ticket_id: ticketDir.name,
    });
  }
  attachments.source_files = await collectSourceUploads(ticketDir, submission.sources);
  try {
    Object.assign(attachments, await collectBackendDiagnostics(
      ticketDir, payload.context as PyDict, fileRegistry, sessionStore,
    ));
  } catch (error) {
    attachments.backend_diagnostics = {
      status: "failed", error_type: errorName(error), error_message: errorMessage(error),
    };
    log.warning("Backend diagnostic collection failed.", {
      event: "feedback_attachment_collection_failed",
      attachment_kind: "backend_diagnostics",
      ticket_id: ticketDir.name,
      error_type: errorName(error),
      error_message: errorMessage(error),
    });
  }
}

/**
 * Save a report and everything needed to reproduce the problem. Packing the materials, rendering the index and
 * the upload continue after the response.
 */
async function saveReport(
  submission: Submission,
  requestId: string | null,
  ticketDir: TicketDir,
  now: Date,
  screenshot: { extension: string; bytes: Uint8Array<ArrayBuffer> } | null,
): Promise<t.Infer<typeof BugReportResponse>> {
  const { report } = submission;
  const ticketId = ticketDir.name;
  const sessionId = preferredSessionId(report.context);
  const requestDump = dumpBugReportRequest(report);
  const attachmentContext = deepcopyJson((requestDump.context as PyDict | undefined) ?? {});
  const context = deepcopyJson(attachmentContext);
  if (pyBool(context.custom_3mf_template_id)) {
    context.custom_3mf_template_snapshot = await captureCustom3mfTemplate(context.custom_3mf_template_id as string);
  }
  const receivedAtUtc = formatUtc(new Date());
  const submissionStatus: SubmissionStatus = feedbackServerUrl() ? "pending" : "disabled";
  const attachments: PyDict = {
    original_image: emptyOriginalImage(),
    final_artifact: emptyFinalArtifact(),
    lut: emptyLut(),
    materials_bundle: {
      status: "not_applicable",
      filename: null,
      compressed_size_bytes: null,
      entry_count: 0,
      included_dirs: [],
      excluded_cache_keys: [],
    },
    screenshot: { status: "not_applicable", filename: null, size_bytes: null },
  };
  const payload: PyDict = {
    schema_version: 3,
    ticket_id: ticketId,
    received_at_cst: formatReceivedCst(now),
    received_at_utc: receivedAtUtc,
    description: report.description,
    user_email: report.user_email,
    user_contact: report.user_contact,
    needs_reply: report.needs_reply,
    context,
    screenshot_attached: report.screenshot_data_url !== null,
    server: { schema_version: 3, request_id: requestId, received_at_utc: receivedAtUtc },
    attachments,
    submission: { status: submissionStatus },
    assembly_status: "in_progress",
  };

  try {
    await writeTicket(ticketDir, payload);
  } catch (error) {
    if (!(error instanceof OSError)) throw error;
    throw storageFailure("Bug report ticket.json write failed.", error, `${ticketDir.path}/ticket.json`, sessionId);
  }
  if (screenshot) attachments.screenshot = await saveScreenshot(ticketDir, screenshot);
  await collectAttachments(ticketDir, payload, attachments, attachmentContext, submission);
  try {
    await writeTicket(ticketDir, payload);
  } catch (error) {
    if (!(error instanceof OSError)) throw error;
    log.warning("Ticket manifest rewrite after sync collection failed.", {
      event: "feedback_dump_failed",
      error_type: error.name,
      error_message: error.message,
      path: `${ticketDir.path}/ticket.json`,
    });
  }

  const originalRef = report.context.active_original_image_ref;
  const originalImageStatus = originalImageResponseStatus(
    attachments.original_image,
    report.context.active_tab === "converter" && originalRef?.source === "converter" &&
      Boolean(originalRef.session_id || originalRef.filename),
  );
  log.info("Bug report submitted.", {
    event: "feedback_bug_report_submitted",
    ticket_id: ticketId,
    session_id: sessionId,
    session_id_converter: report.context.active_session_ids.converter,
    session_id_single_stage: report.context.active_session_ids.single_stage,
    description_length: [...report.description].length,
    has_screenshot: report.screenshot_data_url !== null,
    language: report.context.language,
    active_tab: report.context.active_tab,
    source_version: report.context.source_version,
    color_mode: report.context.color_mode,
    lut_name: report.context.lut_name,
    submission_status: submissionStatus,
    original_image_status: originalImageStatus,
    recent_client_log_count: report.context.recent_client_logs.length,
  });
  return {
    ticket_id: ticketId,
    dump_path: ticketDir.path,
    submission_status: submissionStatus,
    assembly_status: "in_progress",
    original_image_status: originalImageStatus as "attached",
  };
}

router.post("/bug-report", { response: BugReportResponse }, async ({ request }) => {
  const submission = await parseSubmission(request);
  const { context, screenshot_data_url: dataUrl } = submission.report;
  // Reject a wrong screenshot before creating a ticket.
  const screenshot = dataUrl ? decodeScreenshotDataUrl(dataUrl) : null;

  const now = new Date();
  let ticketId: string;
  try {
    ticketId = await reserveTicketId(now);
  } catch (error) {
    if (!(error instanceof OSError)) throw error;
    throw storageFailure(
      "Bug report ticket id generation failed.", error, "feedback", preferredSessionId(context),
    );
  }
  const ticketDir = ticketDirFor(ticketId, now);
  return new Promise((resolve, reject) => {
    // Like `BackgroundTasks`: respond first, then continue. The ticket stays active until all work is done.
    void withActiveTicket(ticketId, async () => {
      resolve(await saveReport(submission, request.headers.get("x-request-id"), ticketDir, now, screenshot));
      await finalizeTicket(ticketDir);
    }).catch(reject);
  });
});

async function loadTicket(ticketId: string): Promise<{ ticketDir: TicketDir; payload: PyDict }> {
  let ticketDir: TicketDir;
  let payload: unknown;
  try {
    ticketDir = ticketDirFromId(ticketId);
    payload = await readTicket(ticketDir);
  } catch (error) {
    if (!(error instanceof OSError || error instanceof ValueError)) throw error;
    throw new HTTPException(404, "Ticket not found");
  }
  if (!isDict(payload)) throw new HTTPException(404, "Ticket not found");
  return { ticketDir, payload };
}

function statusResponse(ticketId: string, payload: PyDict): Record<string, unknown> {
  // Tickets without this section were saved before uploads existed.
  const submission = isDict(payload.submission)
    ? payload.submission
    : { status: "failed", error_type: "LegacyTicket" };
  return {
    ticket_id: ticketId,
    assembly_status: payload.assembly_status ?? null,
    submission_status: submission.status === undefined ? "failed" : submission.status,
    error_type: submission.error_type ?? null,
    uploaded_attachments: pyBool(submission.uploaded_attachments) ? submission.uploaded_attachments : [],
    held_back_attachments: pyBool(submission.held_back_attachments) ? submission.held_back_attachments : [],
  };
}

/** Whether the official server has received a ticket. */
router.get("/bug-report/{ticket_id}/status", { response: BugReportStatusResponse }, async ({ path }) => {
  const { payload } = await loadTicket(path.ticket_id);
  return statusResponse(path.ticket_id, payload);
});

/** Try to upload a ticket again. */
router.post("/bug-report/{ticket_id}/resubmit", { response: BugReportStatusResponse }, async ({ path }) => {
  const { ticketDir } = await loadTicket(path.ticket_id);
  if (feedbackServerUrl() === null) {
    throw new HTTPException(503, "Feedback upload is disabled on this installation");
  }
  return statusResponse(path.ticket_id, await resubmitTicket(ticketDir) as PyDict);
});
