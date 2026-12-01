// SPDX-License-Identifier: AGPL-3.0-only
// web/src/lib/csgraph.ts against SciPy 1.18.1 (macOS arm64 wheel); tools/oracle/gen_numerics_label.py.
//
// Limits, set before any result of the port had been written or seen. Nothing here may be loosened.
// - Component count and the label of every vertex (E), with directed=False. Self-loops, isolated
//   vertices and repeated edges are included; edges still connect when their uint8 weight wraps to 0.
import { describe, it } from 'vitest';

describe('connectedComponents', () => {
  it.todo('matches SciPy');
});
