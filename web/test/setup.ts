// SPDX-License-Identifier: AGPL-3.0-only
// Refuse all external requests. This must be the first import, so that it is active while the others load.
import { takeNewRefusals } from "./network_guard";
// Use an in-memory IndexedDB. Files are also kept in memory, and tasks run in the test thread.
import "fake-indexeddb/auto";
import { afterAll, afterEach } from "vitest";

function failAfterRefusals(): void {
  const refusals = takeNewRefusals();
  if (refusals.length === 0) return;
  throw new Error(`Refused external requests: ${refusals.map(({ kind, target }) => `${kind} ${target}`).join(", ")}`);
}

afterEach(failAfterRefusals);
afterAll(failAfterRefusals);
