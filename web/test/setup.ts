// SPDX-License-Identifier: AGPL-3.0-only
// Use an in-memory IndexedDB. Files are also kept in memory, and tasks run in the test thread.
import "fake-indexeddb/auto";
import { installNetworkGuard } from "./network_guard";

installNetworkGuard();
