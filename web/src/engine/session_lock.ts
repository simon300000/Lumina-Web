// SPDX-License-Identifier: AGPL-3.0-only

/** Proof that the current code holds a lock. Pass it on to use the lock again without waiting. */
export class LockToken {
  active = true;

  constructor(readonly lock: SessionLock) {}
}

/**
 * A lock for code with `await`, in place of Python's `threading.RLock`. Waiting code runs in order.
 * JavaScript cannot tell which async call holds the lock, so nested calls must pass the token:
 *
 *   await replacementHistoryLock(sessionId).run(async (held) => {
 *     await helper(sessionId, held); // → replacementHistoryLock(sessionId).run(fn, held)
 *   });
 */
export class SessionLock {
  private tail: Promise<unknown> = Promise.resolve();
  pending = 0;

  async run<T>(fn: (held: LockToken) => T | Promise<T>, held?: LockToken): Promise<T> {
    if (held?.lock === this && held.active) return fn(held);
    this.pending += 1;
    const token = new LockToken(this);
    const result = this.tail.then(() => fn(token));
    this.tail = result
      .catch(() => undefined)
      .finally(() => {
        token.active = false;
        this.pending -= 1;
      });
    return result;
  }
}

/** Create a function that returns the lock for a session, such as `replacement_history_lock`. */
export function sessionLocks(): (sessionId: string) => SessionLock {
  const locks = new Map<string, SessionLock>();
  return (sessionId) => {
    let lock = locks.get(sessionId);
    if (!lock) {
      for (const [id, other] of locks) if (other.pending === 0) locks.delete(id);
      lock = new SessionLock();
      locks.set(sessionId, lock);
    }
    return lock;
  };
}
