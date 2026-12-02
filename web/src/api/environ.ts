// SPDX-License-Identifier: AGPL-3.0-only
// Replaces Python's `os.environ` for the settings that the original read from the environment.
// A browser has no process environment. Values come from the build (`VITE_<NAME>`), and tests can set them.

const overrides = new Map<string, string | null>();

/** Read a setting like `os.environ.get(name)`. Returns undefined when it is not set. */
export function getEnv(name: string): string | undefined {
  if (overrides.has(name)) return overrides.get(name) ?? undefined;
  const built = (import.meta.env as Record<string, string | undefined> | undefined)?.[`VITE_${name}`];
  return typeof built === "string" ? built : undefined;
}

/** Set (or, with null, remove) a value. Used by tests; the setting is kept for this thread only. */
export function setEnv(name: string, value: string | null): void {
  overrides.set(name, value);
}

/** Forget all values set with `setEnv`. */
export function resetEnv(): void {
  overrides.clear();
}
