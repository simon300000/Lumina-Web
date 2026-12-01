// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/task_cancellation.py @ ec3df716
// https://github.com/lumina-layer-studio/Lumina-Layers

import { registerError } from "../engine/errors";

/** The task's result is no longer wanted; this is not a conversion failure. */
export class TaskCancelled extends Error {}
registerError("TaskCancelled", TaskCancelled);

// Python uses a ContextVar. A compute Worker runs one task at a time, so one variable is enough there.
// On the engine thread, only use the scope around synchronous code.
let currentTask: (() => boolean) | null = null;

export function checkTaskCancelled(): void {
  if (currentTask !== null && !currentTask()) throw new TaskCancelled();
}

/** Run `fn` with a cancellation predicate. A promise keeps the scope active until it settles. */
export function taskCancellationScope<T>(isCurrent: () => boolean, fn: () => T): T {
  const previous = currentTask;
  const restore = () => {
    currentTask = previous;
  };
  currentTask = isCurrent;
  let result: T;
  try {
    checkTaskCancelled();
    result = fn();
  } catch (error) {
    restore();
    throw error;
  }
  if (result instanceof Promise) return result.finally(restore) as T;
  restore();
  return result;
}
