// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/feedback_config.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

import { ValueError } from "../engine/errors";
import { getEnv } from "./environ";
import { pyInt } from "../lib/py_builtins";
import { getLogger } from "./structured_logging";

const log = getLogger("api.feedback_config");

export const ENV_MATERIALS_BUNDLE_TIMEOUT_S = "LUMINA_FEEDBACK_MATERIALS_BUNDLE_TIMEOUT_S";
export const ENV_TICKET_TTL_DAYS = "LUMINA_FEEDBACK_TICKET_TTL_DAYS";
export const DEFAULT_MATERIALS_BUNDLE_TIMEOUT_S = 0;
export const DEFAULT_TICKET_TTL_DAYS = 30;

const RAW_VALUE_LOG_LIMIT = 80;

function truncateRaw(value: string): string {
  const characters = [...value];
  return characters.length <= RAW_VALUE_LOG_LIMIT ? value : `${characters.slice(0, RAW_VALUE_LOG_LIMIT).join("")}...`;
}

/** Invalid and negative values use the default and log a warning. Zero is valid. */
function parseNonnegativeInt(envName: string, defaultValue: number, purpose: string): number | bigint {
  const raw = getEnv(envName);
  if (raw === undefined) return defaultValue;
  let parsed: number | bigint;
  try {
    const value = pyInt(raw);
    parsed = Number.isSafeInteger(Number(value)) ? Number(value) : value;
  } catch (error) {
    if (!(error instanceof ValueError)) throw error;
    log.warning(`Invalid integer for ${envName}; falling back to default ${defaultValue}.`, {
      event: "feedback_config_invalid_env",
      env_name: envName,
      raw_value: truncateRaw(raw),
      default_value: defaultValue,
      error_type: "ValueError",
      error_message: error.message,
      purpose,
    });
    return defaultValue;
  }
  if (parsed < 0) {
    log.warning(`Negative value for ${envName}; falling back to default ${defaultValue}.`, {
      event: "feedback_config_negative_env",
      env_name: envName,
      raw_value: truncateRaw(raw),
      default_value: defaultValue,
      error_type: "NegativeValue",
      error_message: `value ${parsed} is negative; must be >= 0`,
      purpose,
    });
    return defaultValue;
  }
  return parsed;
}

/** Time limit for packing materials, in seconds. Zero means no limit. */
export function materialsBundleTimeoutS(): number | bigint {
  return parseNonnegativeInt(
    ENV_MATERIALS_BUNDLE_TIMEOUT_S, DEFAULT_MATERIALS_BUNDLE_TIMEOUT_S, "materials bundle timeout (s)",
  );
}

/**
 * How many days large attachments are kept. The ticket JSON, index and summary are always kept. Upstream's
 * comment says that zero disables the cleanup, but its code then removes the attachments of all earlier tickets.
 */
export function ticketAttachmentTtlDays(): number | bigint {
  return parseNonnegativeInt(ENV_TICKET_TTL_DAYS, DEFAULT_TICKET_TTL_DAYS, "ticket bulky attachment TTL (days)");
}
