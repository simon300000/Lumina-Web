// SPDX-License-Identifier: AGPL-3.0-only
// msgpack.ts. Values travel in the typed form of web/test/lib/msgpack_typed.ts, as in the Node test.
import { ExtraData, packb, unpackb } from "../../../../web/src/lib/msgpack.ts";
import { floats, fromHex, fromTyped, hex, toTyped, type Typed } from "../../../../web/test/lib/msgpack_typed.ts";
import { attempt } from "../attempt.ts";

/** Like attempt(). For ExtraData, the decoded value and the extra bytes are also sent as text in `detail`. */
function outcome(call: () => unknown) {
  let thrown: unknown;
  const result = attempt(() => {
    try {
      return call();
    } catch (error) {
      thrown = error;
      throw error;
    }
  });
  if (!("error" in result) || !(thrown instanceof ExtraData)) return result;
  // The decoded value can be very deep, so it is not cloned as it is.
  result.error.fields.unpacked = null;
  return { ...result, detail: { unpacked: JSON.stringify(toTyped(thrown.unpacked)), extra: hex(thrown.extra) } };
}

export const environment = () => ({ buffer: typeof Buffer, process: typeof process, require: typeof require });

/** unpackb of each hex string: the typed JSON text of the result. */
export const decode = (inputs: string[]) =>
  inputs.map((h) => outcome(() => JSON.stringify(toTyped(unpackb(fromHex(h), { floats })))));

/** packb(unpackb(data)) of each hex string, as hex. */
export const repack = (inputs: string[]) =>
  inputs.map((h) => outcome(() => hex(packb(unpackb(fromHex(h), { floats }), { floats }))));

/** packb of each typed value, as hex. */
export const encode = (inputs: Typed[]) => inputs.map((t) => outcome(() => hex(packb(fromTyped(t), { floats }))));
