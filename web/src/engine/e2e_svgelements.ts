// SPDX-License-Identifier: AGPL-3.0-only

/** Compares the core samples of svgelements in a compute Worker. See web/test/lib/svgelements_core.ts. */
import { type Difference, runCase } from "../../test/lib/svgelements_cases";
import { initElementTree } from "../lib/element_tree";

export interface SvgelementsResult {
  name: string;
  /** The values that break the rules in svgelements.test.ts. The sample fails unless this is empty. */
  differences: Difference[];
  /** SHA-256 of the complete result, to compare browsers with each other. This does not decide anything. */
  digest: string;
}

/** `samples` is the JSON text from `coreSamples()`: the API must not convert any number. */
export async function runSvgelementsCheck({ samples }: { samples: string }) {
  await initElementTree();
  const results: SvgelementsResult[] = [];
  for (const { name, section, item, options } of JSON.parse(samples)) {
    const { differences, results: values } = runCase(section, item, options);
    const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(values)));
    const digest = Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
    results.push({ name, differences, digest });
  }
  return { scope: self.constructor.name, userAgent: navigator.userAgent, results };
}
