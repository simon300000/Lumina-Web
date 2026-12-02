// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Entry of a compute Worker. Each Worker has a different URL (see `startComputeWorker`), but other files
 * import shared code by a URL without that difference. This file must not contain shared code, because it
 * would then run twice in one Worker. It only keeps early messages and loads the real code.
 */
const scope = self as unknown as DedicatedWorkerGlobalScope;
const early: MessageEvent[] = [];
scope.onmessage = (event) => early.push(event);

import("./compute_worker").then(
  ({ startWorker }) => startWorker(early),
  (error: unknown) => {
    // Report it as an uncaught error. An unhandled rejection would not reach the Worker's creator.
    setTimeout(() => {
      throw error;
    });
  },
);
