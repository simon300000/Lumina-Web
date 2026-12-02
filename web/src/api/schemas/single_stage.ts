// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/schemas/single_stage.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

import { pyStrip } from "../../core/single_stage/python_support";
import { ValueError } from "../../engine/errors";
import * as t from "../../engine/schema";

const nonEmpty = () =>
  t.str().after((value) => {
    const cleaned = pyStrip(value);
    if (!cleaned) throw new ValueError("value cannot be blank");
    return cleaned;
  });

export const MaterialSyncRollbackRequest = t.model("MaterialSyncRollbackRequest", {
  material_id: nonEmpty(),
  revision_id: nonEmpty(),
});
export type MaterialSyncRollbackRequest = t.Infer<typeof MaterialSyncRollbackRequest>;

export const MaterialRegistryInstallRequest = t.model("MaterialRegistryInstallRequest", {
  package_url: nonEmpty(),
  package_sha256: nonEmpty(),
  material_id: nonEmpty(),
  revision_id: nonEmpty(),
  account_id: t.str().maxLength(200).nullable().default(null),
});
export type MaterialRegistryInstallRequest = t.Infer<typeof MaterialRegistryInstallRequest>;
