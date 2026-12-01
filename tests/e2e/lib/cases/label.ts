// SPDX-License-Identifier: AGPL-3.0-only
import { distanceTransformIndices, findObjects, label, type Shape3 } from "../../../../web/src/lib/label.ts";
import { attempt, caller } from "../attempt.ts";

/** label(), then find_objects() of its result if `bounds` is true. */
export const components = (items: [mask: Uint8Array, shape: Shape3, bounds: boolean][]) =>
  items.map(([mask, shape, bounds]) =>
    attempt(() => {
      const { labels, count } = label(mask, shape);
      return { labels, count, bounds: bounds ? findObjects(labels, shape) : null };
    }));

export const calls = caller({ distanceTransformIndices, findObjects });
