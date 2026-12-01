// SPDX-License-Identifier: AGPL-3.0-only
// Module Worker of the library tests. Every file in cases/ is one module; its exported functions are the
// cases. A case takes structured-cloneable arguments and returns a structured-cloneable value. To test another
// library module, add cases/<name>.ts and a <name>.spec.ts that calls `run("<name>", ...)`.
// Nothing here may rely on Node: no polyfills are added to the Worker.
type CaseFunction = (...args: any[]) => unknown;
const modules = import.meta.glob("./cases/*.ts", { eager: true }) as Record<string, Record<string, CaseFunction>>;

self.onmessage = async (event: MessageEvent<{ id: number; module: string; name: string; args: unknown[] }>) => {
  const { id, module, name, args } = event.data;
  try {
    const fn = modules[`./cases/${module}.ts`]?.[name];
    if (!fn) throw new Error(`no case ${module}.${name}`);
    self.postMessage({ id, value: await fn(...args) });
  } catch (error) {
    self.postMessage({ id, failure: String(error) });
  }
};
