// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/contribution_queue.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * Durable calibration snapshots, shared budgets and workspace-bound consent.
 *
 * The SQLite file is now the `contributions` store of the `lumina-web` database:
 *   `version`                     the same number as SQLite's `user_version`; the queue exists once it is set
 *   `grant/["workspace","server"]` one row of `contribution_grants`
 *   `job/<id>`                    one row of `contribution_jobs`, with the snapshot size in `snapshot_bytes`
 *   `snapshot/<id>`               the snapshot itself, so that listing jobs does not read up to 512 MiB
 * Each SQLite transaction is one IndexedDB transaction.
 */
import { type Transaction, prefixRange, transaction } from "../engine/db";
import { OSError, ValueError, registerError } from "../engine/errors";
import { compareCodePoints, pyJsonDumps } from "../lib/python_json";
import { ZipReader } from "../lib/zip";
import { type Dict, dictGet, getItem, isDict, pyStr, truthy } from "./python_dict";
import {
  type Bytes, PreparedContribution, type ResourceKind, jsonBytes, jsonLoads, sha, storedZip,
  withContributionLicense, withZipErrors,
} from "./resource_contribution";

export const CONSENT_VERSION = "lumina-data-v1";
export const MAX_PENDING = 100;
export const MAX_BYTES = 512 * 1024 * 1024;

const STORE = "contributions";
const SCHEMA_VERSION = 1;

/** Takes the place of `sqlite3.Error`. */
export class ContributionStorageError extends Error {}
registerError("ContributionStorageError", ContributionStorageError);

export interface ContributionGrant {
  workspace: string;
  server: string;
  account: string;
  enabled: number;
  consent_version: string;
  confirmed_at: number;
}

export type JobState = "queued" | "sending" | "needs_review" | "paused" | "received" | "cancelled";

export interface ContributionJob {
  id: string;
  workspace: string;
  server: string;
  account: string;
  kind: ResourceKind;
  resource_key: string;
  fingerprint: string;
  name: string;
  state: JobState;
  reason: string;
  reviewed: number;
  original: number;
  digest: string;
  attempts: number;
  next_attempt: number;
  created_at: number;
  receipt: string | null;
}

type JobRecord = ContributionJob & { key: string; snapshot_bytes: number | null };
type GrantRecord = ContributionGrant & { key: string };

const LISTED = [
  "id", "account", "kind", "resource_key", "name", "state", "reason", "reviewed", "original", "attempts",
  "next_attempt", "created_at", "receipt",
] as const;
export type ListedJob = Pick<ContributionJob, (typeof LISTED)[number]>;

const now = () => Date.now() / 1000;
const jobKey = (id: string) => `job/${id}`;
const snapshotKey = (id: string) => `snapshot/${id}`;

/** For equal times, SQLite returns rows in the order of its unique index. */
function compareIndex(left: ContributionJob, right: ContributionJob): number {
  for (const field of ["account", "kind", "resource_key", "fingerprint"] as const) {
    const order = compareCodePoints(left[field], right[field]);
    if (order !== 0) return order;
  }
  return 0;
}

async function storage<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (!(error instanceof OSError || error instanceof DOMException)) throw error;
    throw new ContributionStorageError(error.message, { cause: error });
  }
}

/** One transaction, with the queries that the queue needs. */
class QueueTransaction {
  constructor(private readonly tx: Transaction, private readonly workspace: string) {}

  grant(server: string): Promise<GrantRecord | undefined> {
    return this.tx.get(STORE, this.grantKey(server));
  }

  grantKey(server: string): string {
    return `grant/${JSON.stringify([this.workspace, server])}`;
  }

  /** Jobs of all workspaces. */
  allJobs(): Promise<JobRecord[]> {
    return this.tx.getAll(STORE, prefixRange("job/"));
  }

  async jobs(server: string, account?: string): Promise<JobRecord[]> {
    return (await this.allJobs()).filter((job) => job.workspace === this.workspace && job.server === server &&
      (account === undefined || job.account === account));
  }

  anyJob(id: string): Promise<JobRecord | undefined> {
    return this.tx.get(STORE, jobKey(id));
  }

  async job(server: string, id: string): Promise<JobRecord | undefined> {
    const job = await this.anyJob(id);
    return job?.workspace === this.workspace && job.server === server ? job : undefined;
  }

  put(record: JobRecord | GrantRecord): Promise<unknown> {
    return this.tx.put(STORE, record);
  }

  async setState(jobs: JobRecord[], state: JobState): Promise<void> {
    for (const job of jobs) await this.put({ ...job, state });
  }

  async snapshot(id: string): Promise<Blob | undefined> {
    return (await this.tx.get<{ snapshot: Blob }>(STORE, snapshotKey(id)))?.snapshot;
  }

  putSnapshot(id: string, snapshot: Blob): Promise<unknown> {
    return this.tx.put(STORE, { key: snapshotKey(id), snapshot });
  }

  deleteSnapshot(id: string): Promise<unknown> {
    return this.tx.delete(STORE, snapshotKey(id));
  }
}

export class ContributionQueue {
  constructor(readonly workspace: string) {}

  /** `queue.path.exists()` */
  exists(): Promise<boolean> {
    return storage(() => transaction(STORE, "readonly", async (tx) => await tx.get(STORE, "version") !== undefined));
  }

  private async transaction<T>(mode: "read" | "write", fn: (db: QueueTransaction) => Promise<T>): Promise<T> {
    const result = await storage(() =>
      transaction(STORE, mode === "write" ? "readwrite" : "readonly", async (tx) => {
        const version = (await tx.get<{ value: number }>(STORE, "version"))?.value ?? 0;
        // A future schema must never be rewritten by an older runtime.
        if (version !== 0 && version !== SCHEMA_VERSION) {
          throw new ValueError("This contribution queue needs a newer Lumina version.");
        }
        if (version === 0) {
          if (mode === "read") return null;
          await tx.put(STORE, { key: "version", value: SCHEMA_VERSION });
        }
        return { value: await fn(new QueueTransaction(tx, this.workspace)) };
      }));
    // As in Python, the first use creates the queue, even for reading.
    return result === null ? this.transaction("write", fn) : result.value;
  }

  configure(server: string, account: string, enabled: boolean): Promise<void> {
    return this.transaction("write", async (db) => {
      // Re-enabling never resumes older jobs implicitly.
      const previous = await db.grant(server);
      const changedTerms = previous !== undefined && previous.consent_version !== CONSENT_VERSION;
      const queued = (await db.jobs(server)).filter((job) => job.state === "queued");
      await db.setState(queued.filter((job) => job.account !== account || !enabled || changedTerms), "paused");
      await db.put({
        key: db.grantKey(server), workspace: this.workspace, server, account, enabled: Number(enabled),
        consent_version: CONSENT_VERSION, confirmed_at: now(),
      });
    });
  }

  pause(server: string): Promise<void> {
    return this.transaction("write", async (db) => {
      const grant = await db.grant(server);
      if (grant) await db.put({ ...grant, enabled: 0 });
      await db.setState((await db.jobs(server)).filter((job) => job.state === "queued"), "paused");
    });
  }

  async grant(server: string): Promise<ContributionGrant | null> {
    const row = await this.transaction("read", (db) => db.grant(server));
    if (!row) return null;
    const { key: _key, ...grant } = row;
    return { ...grant, enabled: Number(grant.enabled && grant.consent_version === CONSENT_VERSION) };
  }

  ownsSnapshot(server: string, account: string, prepared: PreparedContribution): Promise<boolean> {
    return this.transaction("read", async (db) => (await db.jobs(server, account)).some((job) =>
      job.kind === prepared.kind && job.resource_key === prepared.key &&
      job.fingerprint === prepared.fingerprint && job.original === 1));
  }

  static encode(prepared: PreparedContribution, display: Dict, origin: unknown, printImages: unknown[] | null = null): Bytes {
    return storedZip([
      ["snapshot.json", jsonBytes({
        kind: prepared.kind, key: prepared.key, fingerprint: prepared.fingerprint,
        display: withContributionLicense(prepared, display),
        compatibility: prepared.compatibility, origin,
        print_images: printImages ?? [],
        consent_version: CONSENT_VERSION,
      })],
      ...[...prepared.files].map(([name, payload]): [string, Bytes] => [`files/${name}`, payload]),
    ]);
  }

  private static async open(payload: Bytes, digest: string): Promise<ZipReader> {
    if (await sha(payload) !== digest) throw new ValueError("The saved contribution snapshot is damaged.");
    return withZipErrors(() => new ZipReader(payload));
  }

  static async decode(payload: Bytes, digest: string): Promise<{ prepared: PreparedContribution; origin: unknown }> {
    const archive = await ContributionQueue.open(payload, digest);
    const read = (name: string) => withZipErrors(() => archive.read(name)).slice();
    const meta = jsonLoads(read("snapshot.json"));
    const display = getItem(meta, "display");
    // Earlier snapshots were confirmed under CC BY 4.0, even when the
    // license was only added later by the upload packager.
    if (!truthy(dictGet(display, "license")) && dictGet(meta, "consent_version") === "public-calibration-v1") {
      (display as Dict).license = "CC-BY-4.0";
    }
    const prepared = new PreparedContribution(
      getItem(meta, "kind") as ResourceKind, getItem(meta, "key") as string, getItem(meta, "fingerprint") as string,
      display as Dict, getItem(meta, "compatibility") as Dict,
      new Map(archive.names.filter((name) => name.startsWith("files/")).map((name) => [name.slice(6), read(name)])),
    );
    return { prepared, origin: getItem(meta, "origin") };
  }

  async add(
    server: string, account: string, prepared: PreparedContribution, display: Dict, origin: unknown,
    options: { ready: boolean; reason?: string; printImages?: unknown[] | null },
  ): Promise<string | null> {
    const payload = ContributionQueue.encode(prepared, display, origin, options.printImages);
    const digest = await sha(payload);
    const name = [dictGet(display, "material_name"), dictGet(display, "name"), prepared.key].find(truthy) ?? "";
    const original = Number(dictGet(dictGet(display, "attribution", {}), "relationship") === "original");
    return this.transaction("write", async (db) => {
      const grant = await db.grant(server);
      if (!grant || grant.account !== account || !grant.enabled || grant.consent_version !== CONSENT_VERSION) return null;
      const jobs = await db.allJobs();
      const existing = jobs.find((job) => job.workspace === this.workspace && job.server === server &&
        job.account === account && job.kind === prepared.kind && job.resource_key === prepared.key &&
        job.fingerprint === prepared.fingerprint);
      if (existing) return existing.id;
      // Every workspace using this shared data root shares one budget.
      const pending = jobs.filter((job) => job.snapshot_bytes !== null);
      const usage = pending.reduce((total, job) => total + job.snapshot_bytes!, 0);
      if (pending.length >= MAX_PENDING || usage + payload.length > MAX_BYTES) {
        throw new ValueError("The contribution queue is full. Manage pending items in My submissions.");
      }
      const id = crypto.randomUUID().replaceAll("-", "");
      await db.putSnapshot(id, new Blob([payload]));
      await db.put({
        key: jobKey(id), id, workspace: this.workspace, server, account,
        kind: prepared.kind, resource_key: prepared.key, fingerprint: prepared.fingerprint,
        name: pyStr(name), state: options.ready ? "queued" : "needs_review", reason: options.reason ?? "",
        reviewed: Number(options.ready), original, snapshot_bytes: payload.length, digest,
        attempts: 0, next_attempt: 0, created_at: now(), receipt: null,
      });
      return id;
    });
  }

  async items(server: string): Promise<ListedJob[]> {
    const jobs = await this.transaction("read", (db) => db.jobs(server));
    const ended = (job: ContributionJob) => Number(job.state === "received" || job.state === "cancelled");
    return jobs
      .sort((a, b) => ended(a) - ended(b) || b.created_at - a.created_at || compareIndex(a, b))
      .slice(0, 200)
      .map((job) => Object.fromEntries(LISTED.map((field) => [field, job[field]])) as ListedJob);
  }

  private async load(server: string, id: string): Promise<{ row: JobRecord; payload: Bytes }> {
    const found = await this.transaction("read", async (db) => {
      const row = await db.job(server, id);
      return { row, snapshot: row && row.snapshot_bytes !== null ? await db.snapshot(id) : undefined };
    });
    if (!found.row || !found.snapshot) throw new ValueError("The pending contribution no longer exists.");
    const snapshot = found.snapshot;
    return { row: found.row, payload: new Uint8Array(await storage(() => snapshot.arrayBuffer())) };
  }

  async snapshot(
    server: string, id: string,
  ): Promise<{ row: ContributionJob; prepared: PreparedContribution; origin: unknown }> {
    const { row, payload } = await this.load(server, id);
    return { row, ...await ContributionQueue.decode(payload, row.digest) };
  }

  async printImages(server: string, id: string): Promise<unknown[]> {
    const { row, payload } = await this.load(server, id);
    const archive = await ContributionQueue.open(payload, row.digest);
    const images = dictGet(jsonLoads(withZipErrors(() => archive.read("snapshot.json"))), "print_images");
    if (!Array.isArray(images)) return [];
    return (images as unknown[]).flatMap((entry): unknown[] => {
      if (isDict(entry) && typeof entry.role === "string" && typeof entry.data === "string") {
        return [{ role: entry.role, data: entry.data }];
      }
      return typeof entry === "string" ? [entry] : [];
    });
  }

  async review(
    server: string, id: string, account: string, display: Dict, printImages: unknown[] | null = null,
  ): Promise<void> {
    const { row, prepared, origin } = await this.snapshot(server, id);
    if (row.account !== account) throw new ValueError("Reconnect the account that created this contribution.");
    const payload = ContributionQueue.encode(
      prepared, display, origin, printImages ?? await this.printImages(server, id));
    const digest = await sha(payload);
    const original = Number(dictGet(dictGet(display, "attribution", {}), "relationship") === "original");
    await this.transaction("write", async (db) => {
      const jobs = await db.allJobs();
      const usage = jobs.reduce((total, job) => total + (job.id === id ? 0 : job.snapshot_bytes ?? 0), 0);
      if (usage + payload.length > MAX_BYTES) throw new ValueError("The contribution queue is full.");
      const job = jobs.find((entry) => entry.id === id);
      if (!job || ["sending", "received", "cancelled"].includes(job.state)) {
        throw new ValueError("This contribution is already being processed. Refresh its status.");
      }
      await db.putSnapshot(id, new Blob([payload]));
      await db.put({
        ...job, snapshot_bytes: payload.length, digest, state: "queued", reason: "", reviewed: 1, original,
        next_attempt: 0,
      });
    });
  }

  action(server: string, id: string, action: "retry" | "pause" | "cancel"): Promise<void> {
    return this.transaction("write", async (db) => {
      const job = await db.job(server, id);
      if (!job || ["sending", "received", "cancelled"].includes(job.state)) {
        throw new ValueError("This contribution cannot be changed. Refresh its status.");
      }
      if (action === "retry" && !job.reviewed) throw new ValueError("Complete the contribution details first.");
      const state = ({ retry: "queued", pause: "paused", cancel: "cancelled" } as const)[action];
      if (action === "cancel") await db.deleteSnapshot(id);
      await db.put({
        ...job, state, next_attempt: 0, snapshot_bytes: action === "cancel" ? null : job.snapshot_bytes,
      });
    });
  }

  /** The caller holds the worker lock of all tabs until the receipt is saved. */
  claim(server: string, account: string): Promise<string | null> {
    return this.transaction("write", async (db) => {
      // Acquiring that lock proves no previous worker is still sending.
      const grant = await db.grant(server);
      const resumed = grant !== undefined && grant.enabled === 1 && grant.account === account &&
        grant.consent_version === CONSENT_VERSION;
      const jobs = await db.jobs(server, account);
      const interrupted = jobs.filter((job) => job.state === "sending");
      const queued = jobs.filter((job) => job.state === "queued");
      if (!resumed) {
        await db.setState([...interrupted, ...queued], "paused");
        return null;
      }
      await db.setState(interrupted, "queued");
      const [next] = [...interrupted, ...queued]
        .filter((job) => job.reviewed === 1 && job.next_attempt <= now())
        .sort((a, b) => a.created_at - b.created_at || compareIndex(a, b));
      if (!next) return null;
      await db.put({ ...next, state: "sending", attempts: next.attempts + 1 });
      return next.id;
    });
  }

  finish(
    id: string, options: { receipt?: unknown; reason?: string; retryable?: boolean } = {},
  ): Promise<void> {
    return this.transaction("write", async (db) => {
      const job = await db.anyJob(id);
      if (!job || job.workspace !== this.workspace) return;
      const grant = await db.grant(job.server);
      const enabled = grant !== undefined && grant.enabled === 1 && grant.account === job.account &&
        grant.consent_version === CONSENT_VERSION;
      const receipt = truthy(options.receipt) ? pyJsonDumps(options.receipt) : null;
      const state = receipt !== null ? "received"
        : options.retryable ? (enabled ? "queued" : "paused") : "needs_review";
      if (receipt !== null) await db.deleteSnapshot(id);
      await db.put({
        ...job, state, reason: [...(options.reason ?? "")].slice(0, 500).join(""),
        next_attempt: now() + Math.min(3600, 30 * 2 ** Math.min(job.attempts, 7)),
        receipt, snapshot_bytes: receipt !== null ? null : job.snapshot_bytes,
      });
    });
  }
}
