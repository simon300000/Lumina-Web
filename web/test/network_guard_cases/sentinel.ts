// SPDX-License-Identifier: AGPL-3.0-only
// Safety net for the tests of the network guard. It is installed before the guard, so it is below it: a call
// that the guard lets through by mistake is recorded and stopped here, before any connection or DNS query.
import dgram from "node:dgram";
import dns from "node:dns";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";

/** Calls that the guard should have refused. */
export const leaked: string[] = [];

const LOCAL = [undefined, null, "", "127.0.0.1", "::1", "localhost"] as unknown[];

function stop(name: string, host: unknown): void {
  if (LOCAL.includes(host)) return;
  leaked.push(`${name} ${String(host)}`);
  console.error(`SENTINEL: ${name} ${String(host)} reached the system`);
  throw new Error("sentinel");
}

type AnyFunction = (this: unknown, ...args: unknown[]) => unknown;
function below(target: object, name: string, hosts: (args: unknown[]) => unknown[]): void {
  const functions = target as Record<string, AnyFunction>;
  const original = functions[name];
  functions[name] = function (this: unknown, ...args) {
    for (const host of hosts(args)) stop(name, host);
    return original.apply(this, args);
  };
}

below(net.Socket.prototype, "connect", (args) => {
  const first = (Array.isArray(args[0]) ? (args[0] as unknown[])[0] : args[0]) as Record<string, unknown> | number;
  if (typeof first !== "object") return [args[1]];
  return [first.host, ...(first.lookup === undefined ? [] : ["custom lookup"])];
});
below(dgram.Socket.prototype, "send", (args) => [args.slice(1).find((arg) => typeof arg === "string")]);
below(dgram.Socket.prototype, "connect", (args) => [typeof args[1] === "string" ? args[1] : undefined]);
for (const target of [dns, dns.promises]) {
  for (const object of [target, target.Resolver.prototype]) {
    for (const name of Object.getOwnPropertyNames(object)) {
      if (name === "lookup") below(object, name, (args) => [args[0]]);
      else if (/^(resolve|reverse|lookupService)/.test(name)) below(object, name, (args) => [`(query) ${String(args[0])}`]);
    }
  }
}
syncBuiltinESMExports();
