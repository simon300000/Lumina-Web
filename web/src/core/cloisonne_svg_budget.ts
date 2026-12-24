// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) core/cloisonne_svg_budget.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

/** Admit bounded SVG wire geometry before native recording and polygon conversion. */

import { type Element, parse } from "../lib/element_tree.ts";
import { type PathCommands, parsePathData } from "../lib/svgelements/path_data.ts";
import type { PaintCommand, RecorderResult } from "../wasm/svg_core.ts";
import { CloisonneBudgetError } from "./errors.ts";

export const MAX_SEGMENTS = 250_000;
const POINT_NUMBER = /[-+]?(?:\p{Nd}*\.\p{Nd}+|\p{Nd}+\.?\p{Nd}*)(?:[eE][-+]?\p{Nd}+)?/gu;
const LOCAL_URL = /url\(\s*['"]?#([^\s)"']+)/g;
const XLINK_HREF = "{http://www.w3.org/1999/xlink}href";
/**
 * Python's recursion limit of 1000 functions, less the ones that are active when upstream checks an upload.
 * Deeper elements are refused.
 */
const MAX_DEPTH = 990;

export function checkSegments(count: number, limit = MAX_SEGMENTS): void {
  if (count > limit) {
    throw new CloisonneBudgetError("Simplify SVG paths or repeated shapes before generating wire.");
  }
}

/** The name of an element or attribute without its namespace. */
export const localName = (name: string): string => name.slice(name.lastIndexOf("}") + 1);

/** Count the segments of path data, including implicit ones and compact arc flags. */
function countPathSegments(data: string, limit: number): number {
  let count = 0;
  const add = (segments: number): void => {
    count += segments;
    checkSegments(count, limit);
  };
  const segment = (): void => add(1);
  const counter: PathCommands = {
    currentPoint: null,
    move: segment, line: segment, horizontal: segment, vertical: segment, closed: segment,
    cubic: segment, smoothCubic: segment, quad: segment, smoothQuad: segment,
    // A complete elliptical arc can lower to four cubics.
    arc: () => add(4),
  };
  parsePathData(counter, data);
  return count;
}

/**
 * `check_svg_source`: estimate the segments that a file records, with everything that it repeats by reference.
 * Requires `initElementTree()`. Damaged XML is a `ParseError` and damaged path data a `ValueError`.
 */
export function checkSvgSource(svg: Uint8Array, { limit = MAX_SEGMENTS }: { limit?: number } = {}): void {
  const root = parse(svg);
  const ids = new Map<string, Element>();
  const styles: string[] = [];
  for (const node of root.iter()) {
    const id = node.attrib.get("id");
    if (id) ids.set(id, node);
    if (localName(node.tag) === "style") styles.push(node.text ?? "");
  }
  const referenced = (text: string): Element[] =>
    Array.from(text.matchAll(LOCAL_URL), (match) => ids.get(match[1]!)).filter((node) => node !== undefined);
  const stylesheetRefs = new Set(styles.flatMap(referenced));
  const visiting = new Set<Element>();
  const costs = new Map<Element, number>();

  const shapeCost = (node: Element, tag: string): number => {
    if (tag === "path") return countPathSegments(node.attrib.get("d") ?? "", limit);
    if (tag === "polyline" || tag === "polygon") {
      let numbers = 0;
      for (const _ of (node.attrib.get("points") ?? "").matchAll(POINT_NUMBER)) {
        numbers += 1;
        checkSegments(Math.floor((numbers + 1) / 2), limit);
      }
      return Math.floor(numbers / 2) + (tag === "polygon" ? 1 : 0);
    }
    if (tag === "rect") return 10;
    if (tag === "circle" || tag === "ellipse") return 6;
    return tag === "line" ? 2 : 0;
  };

  const expandedCost = (node: Element): number => {
    const known = costs.get(node);
    if (known !== undefined) return known;
    if (visiting.has(node)) {
      throw new CloisonneBudgetError("Remove circular SVG references before generating wire.");
    }
    if (visiting.size >= MAX_DEPTH) {
      throw new CloisonneBudgetError("Reduce SVG nesting before generating wire.");
    }
    visiting.add(node);
    const tag = localName(node.tag);
    // Fill and stroke can both record the path, including inherited CSS paint.
    let cost = shapeCost(node, tag) * 2;
    const add = (other: Element): void => {
      cost += expandedCost(other);
      checkSegments(cost, limit);
    };
    if (cost > 0) for (const ref of stylesheetRefs) if (!visiting.has(ref)) add(ref);
    if (tag === "use") {
      const href = node.attrib.get("href") || node.attrib.get(XLINK_HREF) || "";
      const target = href.startsWith("#") ? ids.get(href.slice(1)) : undefined;
      if (target !== undefined) add(target);
    }
    for (const name of ["clip-path", "mask", "style"]) {
      for (const ref of referenced(node.attrib.get(name) ?? "")) add(ref);
    }
    for (const child of node) if (localName(child.tag) !== "defs") add(child);
    visiting.delete(node);
    checkSegments(cost, limit);
    costs.set(node, cost);
    return cost;
  };

  // Paint recording can also reference definitions through stylesheets.
  let total = expandedCost(root);
  for (const node of root.iter()) {
    if (localName(node.tag) !== "defs") continue;
    for (const child of node) {
      total += expandedCost(child);
      checkSegments(total, limit);
    }
  }
}

/** The points of a command under its matrix and `scale`, without the translation: interleaved x, y. */
function transformedPoints({ matrix, pathPoints }: PaintCommand, scale: number): Float64Array {
  const [a, b, c, d] = matrix.map((value) => value * scale) as [number, number, number, number];
  const out = new Float64Array(pathPoints.length);
  for (let i = 0; i < out.length; i += 2) {
    out[i] = pathPoints[i]! * a + pathPoints[i + 1]! * c;
    out[i + 1] = pathPoints[i]! * b + pathPoints[i + 1]! * d;
  }
  return out;
}

/** The larger second difference of a cubic whose start is at `start` and whose other points begin at `at`. */
export function cubicCurvature(points: Float64Array, start: number, at: number): number {
  const second = (p0: number, p1: number, p2: number): number => {
    const x = points[p2]! - 2 * points[p1]! + points[p0]!;
    const y = points[p2 + 1]! - 2 * points[p1 + 1]! + points[p0 + 1]!;
    return Math.sqrt(x * x + y * y);
  };
  const [first, last] = [second(start, at, at + 2), second(at, at + 2, at + 4)];
  return last > first ? last : first;
}

/** `check_recorded_curves`: charge transformed cubics in physical units before the native polygon pass. */
export function checkRecordedCurves(
  recording: Pick<RecorderResult, "status" | "bounds" | "commands">, targetWidth: number, tolerance: number,
  { limit = MAX_SEGMENTS }: { limit?: number } = {},
): void {
  if (recording.status !== "supported" || recording.bounds[2] <= 0) return;
  const scale = targetWidth / recording.bounds[2];
  let used = 0;
  for (const command of recording.commands) {
    const verbs = command.pathVerbs;
    used += verbs.length;
    checkSegments(used, limit);
    if (!verbs.includes("cubic_to")) continue;
    const points = transformedPoints(command, scale);
    // Offsets of the first point of the subpath, the current point and the next one.
    let [start, current, next] = [0, 0, 0];
    for (const verb of verbs) {
      if (verb === "move_to") {
        start = current = next;
        next += 2;
      } else if (verb === "line_to") {
        current = next;
        next += 2;
      } else if (verb === "close") {
        current = start;
      } else {
        const subdivisions = Math.sqrt((0.75 * cubicCurvature(points, current, next)) / (0.4 * tolerance));
        if (!Number.isFinite(subdivisions)) {
          throw new CloisonneBudgetError("Reduce the SVG curve coordinates before generating wire.");
        }
        // Adaptive bisection rounds subdivision counts up to powers of two.
        let segments = 1;
        while (segments < subdivisions) segments *= 2;
        used += segments - 1;
        checkSegments(used, limit);
        current = next + 4;
        next += 6;
      }
    }
  }
}
