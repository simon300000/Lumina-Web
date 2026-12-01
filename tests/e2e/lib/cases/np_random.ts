// SPDX-License-Identifier: AGPL-3.0-only
// np_random.ts and python_random.ts. All calls of one sequence share one generator.
import { defaultRng, RandomState } from "../../../../web/src/lib/np_random.ts";
import { Random } from "../../../../web/src/lib/python_random.ts";
import { attempt } from "../attempt.ts";

interface Call {
  op: string;
  n?: number;
  widths?: BigInt64Array;
  p?: Float64Array;
  a?: number;
  b?: number;
  repeat?: number;
}

function create(kind: string, seed: number | bigint): (call: Call) => Float64Array {
  const repeat = (call: Call, draw: () => number) => Float64Array.from({ length: call.repeat! }, draw);
  if (kind === "default_rng") {
    const rng = defaultRng(seed);
    return (call) => (call.op === "random" ? rng.random(call.n!) : rng.integers(Float64Array.from(call.widths!, Number)));
  }
  if (kind === "RandomState") {
    const rng = new RandomState(Number(seed));
    return (call) => repeat(call, () => rng.choice(call.n!, call.p));
  }
  const rng = new Random(seed);
  return (call) => repeat(call, () => rng.uniform(call.a!, call.b!));
}

export const sequence = (kind: string, seed: number | bigint, calls: Call[]) => {
  let draw: ((call: Call) => Float64Array) | undefined;
  return calls.map((call) => attempt(() => (draw ??= create(kind, seed))(call)));
};
