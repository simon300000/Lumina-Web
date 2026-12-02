// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/schemas/slicer.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

import * as t from "../../engine/schema";
import { ValueError } from "../../engine/errors";

/** Information about a detected slicer application. */
export const SlicerInfo = t.model("SlicerInfo", {
  id: t.str().minLength(1),
  display_name: t.str(),
  exe_path: t.str().nullable().default(null),
  source: t.str().default("auto"),
});
export type SlicerInfo = t.Infer<typeof SlicerInfo>;

export const SlicerDetectResponse = t.model("SlicerDetectResponse", {
  slicers: t.list(SlicerInfo).default(() => []),
});

export const SlicerLaunchRequest = t.model("SlicerLaunchRequest", {
  slicer_id: t.str(),
  file_path: t.str().minLength(1).nullable().default(null),
  download_url: t.str().minLength(1).nullable().default(null),
  slicer_path: t.str().nullable().default(null),
}).after((value) => {
  if (!value.file_path && !value.download_url) throw new ValueError("Either file_path or download_url is required");
  return value;
});
export type SlicerLaunchRequest = t.Infer<typeof SlicerLaunchRequest>;

export const SlicerCustomPathRequest = t.model("SlicerCustomPathRequest", {
  path: t.str().minLength(1),
});

export const SlicerCustomPathResponse = t.model("SlicerCustomPathResponse", {
  status: t.str(),
  message: t.str(),
  slicer: SlicerInfo.nullable().default(null),
});
export type SlicerCustomPathResponse = t.Infer<typeof SlicerCustomPathResponse>;

export const SlicerLaunchResponse = t.model("SlicerLaunchResponse", {
  status: t.str(),
  message: t.str(),
});
export type SlicerLaunchResponse = t.Infer<typeof SlicerLaunchResponse>;
