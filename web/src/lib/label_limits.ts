// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a web port of Lumina-Layers (Lumina Studio) — https://github.com/lumina-layer-studio/Lumina-Layers
// The array types of label.ts. They are in their own module only so that tests can replace them.

/** Holds labels and coordinates up to NARROW_MAX. */
export const NarrowArray = Int32Array;
export const NARROW_MAX = 2 ** 31 - 1;
/** Holds larger values exactly, up to 2**53. */
export const WideArray = Float64Array;
