// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/routers/resource_activity.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

/** Community activity using the account connection of this tab. */
import { APIRouter } from "../../engine/router";
import * as t from "../../engine/schema";
import { localResourceReferences } from "../services/resource_activity";
import { connection } from "../services/resource_contribution";
import { localClient, respond } from "./contributions";

export const router = new APIRouter("/api/community");
const dependencies = [localClient];
const path = { kind: t.literal("materials", "luts") };

router.get("/reports", {
  dependencies, query: { offset: t.int().ge(0).le(2 ** 31 - 1).default(0) },
}, ({ query }) => respond(() => connection.feedbackHistory(query.offset)));

const id = () => t.str().minLength(1).maxLength(200);

const ActivityUpdate = t.model("ActivityUpdate", {
  resource_id: id(),
  revision_id: id(),
  content_hash: id(),
  action: t.literal("liked", "saved"),
  enabled: t.bool(),
  account_id: id(),
}, { extra: "forbid" });

const FeedbackReference = t.model("FeedbackReference", {
  resource_id: id(),
  revision_id: id(),
  content_hash: t.str().pattern(/^(sha256:)?[a-f0-9]{64}$/),
}, { extra: "forbid", stripStrings: true });

const FeedbackReport = FeedbackReference.extend("FeedbackReport", {
  account_id: id(),
  request_id: t.str().pattern(/^[a-f0-9]{32}$/),
  category: t.literal("attribution", "incorrect_data", "unsafe_link", "other"),
  message: t.str().minLength(10).maxLength(2000),
  evidence_url: t.str().maxLength(2048).default(""),
  images: t.list(t.str().maxLength(1_398_104)).maxLength(3).default(() => []),
});

const FeedbackImageRequest = t.model("FeedbackImageRequest", {
  account_id: id(),
  image_id: t.str().pattern(/^[a-f0-9]{32}$/),
}, { extra: "forbid" });

router.post("/{kind}/contributor", { dependencies, path, body: FeedbackReference }, ({ path: { kind }, body }) =>
  respond(() => connection.resourceFeedback(kind, body, "contributor")));

router.post("/{kind}/reports/mine", { dependencies, path, body: FeedbackReference }, ({ path: { kind }, body }) =>
  respond(() => connection.resourceFeedback(kind, body, "mine")));

router.post("/{kind}/reports", { dependencies, path, body: FeedbackReport }, ({ path: { kind }, body }) =>
  respond(() => connection.resourceFeedback(kind, t.excludeUnset(body), "submit")));

router.post("/reports/{report_id}/image", { dependencies, body: FeedbackImageRequest }, ({ path: { report_id }, body }) =>
  respond(() => connection.feedbackImage(report_id, body.image_id, body.account_id), "no-store, private"));

router.get("/{kind}/activity", {
  dependencies, path, query: { resource_id: t.list(t.str()).minLength(1).maxLength(100) },
}, ({ path: { kind }, query }) => respond(() => connection.activity(kind, query.resource_id)));

router.get("/{kind}/mine", { dependencies, path }, ({ path: { kind } }) => respond(() => connection.myActivity(kind)));

router.put("/{kind}/activity", { dependencies, path, body: ActivityUpdate }, ({ path: { kind }, body }) =>
  respond(() => connection.updateActivity(kind, body)));

// Without `contribution_errors`, as upstream: unexpected errors are internal errors.
router.get("/{kind}/local-references", { dependencies, path }, async ({ path: { kind } }) => {
  const references = await localResourceReferences(kind);
  return respond(() => references);
});
