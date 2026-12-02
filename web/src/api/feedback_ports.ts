// SPDX-License-Identifier: AGPL-3.0-only

/** Functions of other modules that the feedback code needs. Each module registers its own implementation. */
import { NotImplementedError } from "../engine/errors";

/** `LUTManager.get_lut_path(display_name)`: a path in the user's library, such as `lut-preset/Custom/a.npy`. */
export type LutPathResolver = (displayName: string) => Promise<string | null>;
/** `core.custom_3mf_templates.load_template(template_id)`. */
export type TemplateLoader = (templateId: string) => Promise<unknown>;

let lutPathResolver: LutPathResolver | null = null;
let templateLoader: TemplateLoader | null = null;

export function setFeedbackLutPathResolver(resolver: LutPathResolver | null): void {
  lutPathResolver = resolver;
}

export function setFeedbackTemplateLoader(loader: TemplateLoader | null): void {
  templateLoader = loader;
}

export function getLutPath(displayName: string): Promise<string | null> {
  if (lutPathResolver === null) throw new NotImplementedError("utils.lut_manager must provide LUTManager.get_lut_path");
  return lutPathResolver(displayName);
}

export function loadTemplate(templateId: string): Promise<unknown> {
  if (templateLoader === null) throw new NotImplementedError("core.custom_3mf_templates must provide load_template");
  return templateLoader(templateId);
}
