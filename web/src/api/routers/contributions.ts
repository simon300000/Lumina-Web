// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/routers/contributions.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Prepare, confirm and follow up manual public resource contributions.
 *
 * There is no local server that other sites could reach, so the check of the page's origin
 * (`LUMINA_CONTRIBUTION_ALLOWED_ORIGINS`) is gone. The header check and `Cache-Control` stay.
 */
import {
  BadZipFile, BinasciiError, DecompressionBombError, DecompressionBombWarning, FileNotFoundError, KeyError,
  OSError, PySyntaxError, PyTypeError, ValueError,
} from "../../engine/errors";
import { type EngineRequest, HTTPException, type HttpResponse, jsonResponse, withCause } from "../../engine/http";
import { APIRouter } from "../../engine/router";
import * as t from "../../engine/schema";
import { ContributionStorageError } from "../../core/contribution_queue";
import { type Dict, isDict, toPlain } from "../../core/python_dict";
import { pyBool, pyGet, pyIterate, pyStrip } from "../../lib/py_builtins";
import { urlsplit } from "../../lib/python_url";
import { normalizeAttribution } from "../../core/resource_attribution";
import { type PreparedContribution, type ResourceKind, prepareContribution } from "../../core/resource_contribution";
import { getPrintPhotoCodec, initPrintPhotoCodec } from "../print_photo_codec";
import { queueStore } from "../services/contribution_queue";
import { localResourceOrigin, preserveOriginLicense } from "../services/resource_activity";
import { ContributionError, configuredContributionServer, connection } from "../services/resource_contribution";

export function localClient(request: EngineRequest): void {
  if (request.headers.get("x-lumina-contribution") !== "1") {
    throw new HTTPException(403, "Open the contribution dialog in Lumina Studio.");
  }
}

/** Run a handler that returns a `dict[str, Any]`, with the errors and headers of `contribution_errors`. */
export async function respond(
  handler: () => unknown, cacheControl = "no-store",
): Promise<HttpResponse> {
  let result: unknown;
  try {
    result = await handler();
  } catch (error) {
    if (error instanceof ContributionError) throw new HTTPException(error.status, error.message);
    if (error instanceof FileNotFoundError) {
      throw new HTTPException(404, "The selected local resource no longer exists. Refresh your library.");
    }
    if (error instanceof ContributionStorageError) {
      throw withCause(new HTTPException(503, "The contribution queue is unavailable. Check local storage and retry."), error);
    }
    if ([ValueError, KeyError, PyTypeError, OSError, BadZipFile].some((type) => error instanceof type)) {
      throw new HTTPException(422, "Check the selected calibration data and contribution fields.");
    }
    throw error;
  }
  if (!isDict(result)) throw new Error("The response must be an object");
  return jsonResponse(toPlain(result), { headers: { "Cache-Control": cacheControl } });
}

export const router = new APIRouter("/api/contributions");
const dependencies = [localClient];

const STRICT = { extra: "forbid", stripStrings: true } as const;

function publicUrl(value: string): string {
  const parsed = urlsplit(value);
  void parsed.port; // Invalid ports are an error.
  if (!["http", "https"].includes(parsed.scheme) || !parsed.hostname || parsed.username || parsed.password) {
    throw new ValueError("Use a public HTTP(S) product link without credentials.");
  }
  return value;
}

const PurchaseLink = t.model("PurchaseLink", {
  url: t.str().minLength(1).maxLength(2048).after(publicUrl),
  market: t.literal("CN", "INTL", "ALL").default("ALL"),
  label: t.str().maxLength(100).default(""),
}, STRICT);

const shortText = () => t.str().maxLength(200).default("");

const Product = t.model("Product", {
  brand: shortText(),
  material_type: shortText(),
  series: shortText(),
  color_name: shortText(),
  color_code: shortText(),
  sku: shortText(),
  material_id: shortText(),
  revision_id: shortText(),
  purchase_url: t.str().maxLength(2048).after((value) => (value ? publicUrl(value) : value)).default(""),
  market: t.literal("", "CN", "INTL", "ALL").default("ALL"),
  purchase_links: t.list(PurchaseLink).maxLength(7).default(() => []),
  market_names: t.dict(t.str(), t.literal("CN", "INTL")).after((value) => {
    if (Object.values(value).some((name) => [...name].length > 200)) {
      throw new ValueError("Regional product names must contain at most 200 characters.");
    }
    return Object.fromEntries(
      Object.entries(value).map(([key, name]) => [key, pyStrip(name)]).filter(([, name]) => name !== ""));
  }).default(() => ({})),
}, STRICT);
type Product = t.Infer<typeof Product>;

function productDisplay(product: Product): Dict {
  const { purchase_url, market, purchase_links, market_names, ...fields } = product;
  const result: Dict = fields;
  if (!product.material_id || !product.revision_id) {
    delete result.material_id;
    delete result.revision_id;
  }
  const links = [...(purchase_url ? [{ url: purchase_url, market }] : []), ...purchase_links];
  if (links.length > 0) result.purchase_links = links;
  if (Object.keys(market_names).length > 0) result.market_names = market_names;
  return result;
}

const Kind = t.literal("materials", "luts");

const ResourceSelection = t.model("ResourceSelection", {
  kind: Kind,
  key: t.str().minLength(1).maxLength(1024),
}, STRICT);

const OwnedRevision = t.model("OwnedRevision", {
  kind: Kind,
  resource_id: t.str().minLength(1).maxLength(200),
  revision_id: t.str().minLength(1).maxLength(200),
}, STRICT);

const photoData = () => t.str().minLength(1).maxLength(1_500_000);

const PrintImagePayload = t.model("PrintImagePayload", {
  role: t.literal("white_card", "black_card", "calibration_board", "finished_print"),
  data: photoData(),
}, STRICT);
type PrintImagePayload = t.Infer<typeof PrintImagePayload>;

/** `base64.b64decode(text, validate=True)` */
function decodeBase64(text: string): Uint8Array<ArrayBuffer> {
  // eslint-disable-next-line no-control-regex
  if (/[^\0-\x7f]/.test(text)) throw new ValueError("string argument should contain only ASCII characters");
  const data = text.replace(/={1,2}$/, "");
  if (/[^A-Za-z0-9+/]/.test(data) || text.length % 4 !== 0) throw new BinasciiError("Invalid base64");
  return Uint8Array.from(atob(text), (char) => char.charCodeAt(0));
}

/** `_clean_and_verify_print_photo` (exported for the tests). */
export function cleanAndVerifyPrintPhoto(value: string): string {
  const unreadable = () => new ValueError("Could not read this print photo. Use JPG, PNG or WebP.");
  const comma = value.indexOf(",");
  const cleaned = value.startsWith("data:image/") && comma >= 0 ? value.slice(comma + 1) : value;
  let decoded: Uint8Array<ArrayBuffer>;
  try {
    decoded = decodeBase64(cleaned);
  } catch (error) {
    if (error instanceof BinasciiError) throw unreadable();
    throw error;
  }
  if (decoded.length === 0 || decoded.length > 1024 * 1024) {
    throw new ValueError("Each print photo must be under 1 MB.");
  }
  const codec = getPrintPhotoCodec();
  try {
    codec.withBombWarningAsError(() => {
      const image = codec.open(decoded);
      if (!["JPEG", "PNG", "WEBP"].includes(image.format ?? "") || image.isAnimated ||
          image.width * image.height > 16_000_000) {
        throw new ValueError("Use a static JPG, PNG or WebP print photo.");
      }
      image.load();
    });
  } catch (error) {
    if (error instanceof ValueError) throw error;
    if ([OSError, PySyntaxError, DecompressionBombError, DecompressionBombWarning].some((type) => error instanceof type)) {
      throw unreadable();
    }
    throw error;
  }
  return cleaned;
}

const ALLOWED_PRINT_ROLES: Record<ResourceKind, string[]> = {
  materials: ["white_card", "black_card", "finished_print"],
  luts: ["calibration_board", "finished_print"],
};
const REQUIRED_PRINT_ROLES = ALLOWED_PRINT_ROLES;
const MAX_PRINT_ROLE_COUNTS: Record<string, number> = {
  white_card: 1, black_card: 1, calibration_board: 2, finished_print: 2,
};

function validateContributionPrintImages(kind: ResourceKind, photos: unknown[], requirePresent: boolean): void {
  if (photos.length === 0) {
    if (requirePresent) throw new HTTPException(422, "Attach at least one actual print photo for review.");
    return;
  }
  if (photos.every((entry) => typeof entry === "string")) return;
  if (!photos.every(isDict)) throw new HTTPException(422, "Use a consistent print photo format.");
  const counts = new Map<string, number>();
  for (const entry of photos as Dict[]) {
    const role = String(entry.role || "");
    if (!ALLOWED_PRINT_ROLES[kind].includes(role)) {
      throw new HTTPException(422, "Print photo slot does not match this resource kind.");
    }
    const count = (counts.get(role) ?? 0) + 1;
    counts.set(role, count);
    if (count > (MAX_PRINT_ROLE_COUNTS[role] ?? 4)) {
      throw new HTTPException(422, "Too many print photos in a single slot.");
    }
  }
  if (REQUIRED_PRINT_ROLES[kind].some((role) => !counts.has(role))) {
    throw new HTTPException(422, kind === "materials"
      ? "Attach photos of the white-backing gradient card, black-backing gradient card, and at least one finished print."
      : "Attach at least one calibration board photo and at least one finished print photo.");
  }
}

const ContributionRequest = ResourceSelection.extend("ContributionRequest", {
  queue_id: t.str().pattern(/^[a-f0-9]{32}$/).nullable().default(null),
  fingerprint: t.str().pattern(/^[a-f0-9]{64}$/),
  name: t.str().minLength(1).maxLength(200),
  description: t.str().maxLength(2000).default(""),
  product: Product,
  filaments: t.list(Product).maxLength(16).default(() => []),
  // In Python, 1 == True.
  consent: t.literal(true).before((value) => (value === 1 ? true : value)),
  account_id: t.str().minLength(1).maxLength(200),
  attribution: t.dict(t.any()).after((value) => {
    // The original installed reference is attached by the backend below.
    // Validate fields after that attachment so it can replace a source URL.
    const relationship = pyGet(value, "relationship");
    if (typeof relationship !== "string" || !["original", "adapted", "redistributed"].includes(relationship)) {
      throw new ValueError("Choose the origin of this calibration.");
    }
    const allowed = ["relationship", "original_author", "source_url", "rights_basis"];
    if (Object.keys(value).some((field) => !allowed.includes(field))) {
      throw new ValueError("Source identities are resolved from the installed resource.");
    }
    return value;
  }),
  revision: OwnedRevision.nullable().default(null),
  updates_resource_id: t.str().minLength(1).maxLength(200).nullable().default(null),
  print_images: t.list(t.union<[string, PrintImagePayload]>(photoData(), PrintImagePayload)).maxLength(4)
    .after((values) => {
      if (values.every((item) => typeof item === "string")) return values.map(cleanAndVerifyPrintPhoto);
      if (values.every((item) => typeof item !== "string")) {
        return values.map((item) => ({ role: item.role, data: cleanAndVerifyPrintPhoto(item.data) }));
      }
      throw new ValueError("Use a consistent print photo format.");
    }).default(() => []),
});
type ContributionRequest = t.Infer<typeof ContributionRequest>;

router.get("/connection", { dependencies }, () => respond(() => connection.status()));

router.get("/connection/server", { dependencies }, () => respond(() => ({ server: configuredContributionServer() })));

router.post("/connection", { dependencies }, () => respond(() => connection.start()));

router.delete("/connection", { dependencies }, () => respond(async () => {
  const queue = queueStore();
  if (await queue.exists()) await queue.pause(connection.source());
  return connection.disconnect();
}));

router.post("/prepare", { dependencies, body: ResourceSelection }, ({ body }) => respond(async () => {
  const prepared = await prepareContribution(body.kind, body.key);
  const origin = await localResourceOrigin(body.kind, body.key);
  prepared.display = preserveOriginLicense(prepared.display, origin);
  return { ...prepared.summary(), origin };
}));

router.get("/history", { dependencies }, () => respond(async () => ({ items: await connection.history() })));

const PrepareRevisionRequest = OwnedRevision.extend("PrepareRevisionRequest", {
  account_id: t.str().minLength(1).maxLength(200),
});

const OriginalSourceRequest = PrepareRevisionRequest.extend("OriginalSourceRequest", {
  content_hash: t.str().pattern(/^(sha256:)?[a-f0-9]{64}$/),
});

router.post("/original-source", { dependencies, body: OriginalSourceRequest }, ({ body }) =>
  respond(async () => ({ eligible: await connection.ownsOriginalSource(body) })));

router.post("/prepare-revision", { dependencies, body: PrepareRevisionRequest }, ({ body }) => respond(async () => {
  const prepared = await connection.prepareRevision(body.kind, body.resource_id, body.revision_id, body.account_id);
  return { ...prepared.summary(), origin: revisionOrigin(prepared.display) };
}));

function revisionOrigin(display: Dict): Dict | null {
  const prior = pyGet(display, "attribution");
  if (!pyBool(prior) || pyGet(prior, "relationship") === "original") return null;
  return {
    reference: pyGet(prior, "source"), modified: pyGet(prior, "relationship") === "adapted",
    original_author: pyGet(prior, "original_author", ""), rights_basis: pyGet(prior, "rights_basis", ""),
  };
}

const ReviewActionRequest = PrepareRevisionRequest.extend("ReviewActionRequest", {
  action: t.literal("withdraw", "submit"),
});

router.post("/review-action", { dependencies, body: ReviewActionRequest }, ({ body }) => respond(() =>
  connection.reviewAction(body.kind, body.resource_id, body.revision_id, body.action, body.account_id)));

/** Prepare the revision, queued snapshot or local resource that the request selects. */
async function selectContribution(
  request: ContributionRequest,
): Promise<{ prepared: PreparedContribution; origin: Dict | null }> {
  if (request.revision) {
    if (request.queue_id || request.revision.kind !== request.kind) {
      throw new HTTPException(422, "Choose a single contribution revision.");
    }
    const prepared = await connection.prepareRevision(
      request.kind, request.revision.resource_id, request.revision.revision_id, request.account_id);
    if (request.key !== prepared.key) {
      throw new HTTPException(409, "The revision changed. Reopen the contribution form.");
    }
    return { prepared, origin: revisionOrigin(prepared.display) };
  }
  if (request.queue_id) {
    const { row, prepared, origin } = await queueStore().snapshot(connection.source(), request.queue_id);
    if (row.account !== request.account_id || prepared.kind !== request.kind || prepared.key !== request.key) {
      throw new HTTPException(409, "Reconnect the account that created this contribution.");
    }
    return { prepared, origin: origin as Dict | null };
  }
  const prepared = await prepareContribution(request.kind, request.key);
  return { prepared, origin: await localResourceOrigin(request.kind, request.key) };
}

function lutDisplay(request: ContributionRequest, prepared: PreparedContribution): Dict {
  const slots = pyIterate(pyGet(prepared.display, "filaments", [])) as Dict[];
  if (slots.length === 0 || request.filaments.length !== slots.length) {
    throw new HTTPException(422, "Keep every LUT filament channel in its original order.");
  }
  if (request.filaments.some((row) => !row.brand || !row.material_type || !row.color_name)) {
    throw new HTTPException(422, "Confirm the brand, material and color of each LUT channel.");
  }
  const shared = (field: "brand" | "material_type") => {
    const values = new Set(request.filaments.map((row) => row[field]));
    return values.size === 1 ? [...values][0] : "";
  };
  return {
    name: request.name,
    filaments: slots.map((slot, index) => ({ ...slot, ...productDisplay(request.filaments[index]!) })),
    brand: shared("brand"),
    material_type: shared("material_type"),
  };
}

async function submit(request: ContributionRequest): Promise<Dict> {
  const { kind } = request;
  if (request.queue_id && request.updates_resource_id) {
    throw new HTTPException(422, "Review queued calibrations before linking a different resource.");
  }
  const { prepared, origin } = await selectContribution(request);
  prepared.display = preserveOriginLicense(prepared.display, origin);
  if (prepared.fingerprint !== request.fingerprint) {
    throw new HTTPException(409, "The local resource changed. Reopen the contribution form.");
  }
  let attribution: Dict = { ...request.attribution };
  if (origin && pyBool(origin)) {
    const reference = origin.reference as { kind: ResourceKind; resource_id: string; revision_id: string; content_hash: string };
    if (attribution.relationship === "original") {
      if (request.revision || request.queue_id || !pyBool(reference) ||
          !await connection.ownsOriginalSource({ ...reference, account_id: request.account_id })) {
        throw new HTTPException(422, "This resource has a public source. Preserve its original attribution.");
      }
      if (request.updates_resource_id && request.updates_resource_id !== reference.resource_id) {
        throw new HTTPException(422, "An original public contribution can only update its own resource.");
      }
      prepared.resource_id = reference.resource_id;
    } else if (pyBool(reference)) {
      attribution.source = reference;
    }
  }
  attribution = normalizeAttribution(attribution);
  if (kind === "materials" && (!request.product.brand || !request.product.material_type)) {
    throw new HTTPException(422, "Brand and material type are required.");
  }
  let display: Dict = { ...productDisplay(request.product), description: request.description, attribution };
  delete display.material_id;
  delete display.revision_id;
  if (kind === "materials") {
    display.material_name = request.name;
    for (const field of ["estimated_rgb", "preview_swatches"]) {
      if (Object.hasOwn(prepared.display, field)) display[field] = prepared.display[field];
    }
  } else {
    display = { ...display, ...lutDisplay(request, prepared) };
  }
  if (request.queue_id) {
    const queue = queueStore();
    const status = await connection.status();
    if (status.state !== "connected" || status.subject !== request.account_id) {
      throw new HTTPException(409, "Reconnect the account that created this contribution.");
    }
    requireVerifiedEmail(status);
    const photos = request.print_images.length > 0
      ? request.print_images : await queue.printImages(connection.source(), request.queue_id);
    validateContributionPrintImages(kind, photos, true);
    await queue.review(connection.source(), request.queue_id, request.account_id, display, photos);
    return { kind, status: "queued", queue_id: request.queue_id };
  }
  if (request.updates_resource_id && request.revision) {
    throw new HTTPException(422, "The correction is already bound to its original resource.");
  }
  if (request.updates_resource_id && prepared.resource_id === null) {
    await connection.lock.run(async (held) => {
      const field = kind === "materials" ? "material_id" : "lut_id";
      const target = (await connection.history(held)).find((row) =>
        row.kind === kind && pyGet(row, field) === request.updates_resource_id);
      if (!target) throw new HTTPException(404, "The selected resource does not belong to the connected account.");
      if (!Object.hasOwn(target, "revision_id")) throw new KeyError("revision_id");
      await connection.ownedRevision(kind, target[field], target.revision_id, request.account_id, held);
      prepared.resource_id = target[field] as string;
    });
  }
  const isExistingOwned = request.revision !== null || Boolean(prepared.resource_id);
  validateContributionPrintImages(kind, request.print_images, !isExistingOwned);
  return connection.submit(prepared, display, request.account_id, request.print_images);
}

function requireVerifiedEmail(status: Dict): void {
  if (!pyBool(pyGet(status, "email_verified"))) {
    throw new HTTPException(403, "Verify your email in the material library first.");
  }
}

// Photos are decoded while the body is checked, so the decoder must be ready before that.
router.post("/submit", { dependencies: [localClient, initPrintPhotoCodec], body: ContributionRequest }, ({ body }) =>
  respond(() => submit(body)));

async function pendingContributions(): Promise<Dict> {
  const queue = queueStore();
  if (!await queue.exists()) return { enabled: false, account_id: null, items: [] };
  const server = connection.source();
  const grant = await queue.grant(server);
  return {
    enabled: Boolean(grant?.enabled),
    account_id: grant ? grant.account : null,
    items: await queue.items(server),
  };
}

router.get("/queue", { dependencies }, () => respond(pendingContributions));

const AutomaticContributionRequest = t.model("AutomaticContributionRequest", {
  account_id: t.str().minLength(1).maxLength(200),
  enabled: t.bool(),
  consent: t.bool().default(false),
}, { extra: "forbid" });

router.put("/automatic", { dependencies, body: AutomaticContributionRequest }, ({ body }) => respond(async () => {
  const queue = queueStore();
  const server = connection.source();
  if (body.enabled) {
    const status = await connection.status();
    if (status.state !== "connected" || status.subject !== body.account_id) {
      throw new HTTPException(409, "Connect the account that will submit your calibrations.");
    }
    requireVerifiedEmail(status);
    if (!body.consent) {
      throw new HTTPException(422, "Confirm public sharing before enabling automatic contributions.");
    }
    await queue.configure(server, body.account_id, true);
  } else if (await queue.exists()) {
    await queue.pause(server);
  }
  return pendingContributions();
}));

router.get("/queue/{job_id}/prepare", { dependencies }, ({ path }) => respond(async () => {
  const { prepared, origin } = await queueStore().snapshot(connection.source(), path.job_id);
  return { ...prepared.summary(), origin };
}));

const QueueAction = t.model("QueueAction", {
  action: t.literal("retry", "pause", "cancel"),
  account_id: t.str().nullable().default(null),
}, { extra: "forbid" });

router.post("/queue/{job_id}", { dependencies, body: QueueAction }, ({ body, path }) => respond(async () => {
  const queue = queueStore();
  const server = connection.source();
  if (body.action === "retry") {
    const { row } = await queue.snapshot(server, path.job_id);
    const status = await connection.status();
    if (status.state !== "connected" || !pyBool(pyGet(status, "email_verified")) ||
        status.subject !== row.account || body.account_id !== row.account) {
      throw new HTTPException(409, "Reconnect and verify the original contribution account.");
    }
  }
  await queue.action(server, path.job_id, body.action);
  return pendingContributions();
}));
