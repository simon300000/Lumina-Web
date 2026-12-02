// SPDX-License-Identifier: AGPL-3.0-only
// Ported from svgelements 1.9.6 (MIT, see LICENSE.svgelements)
// https://github.com/meerk40t/svgelements

import { ValueError } from "../../engine/errors.ts";
import { type Num, PATTERN_FLOAT, add } from "./length.ts";
import type { Point } from "./geometry.ts";

/** A pair of numbers, or a close command in the place of the last coordinates. */
export type Coordinate = readonly [Num, Num] | "z" | "Z";

/** What the parser calls for each command. */
export interface PathCommands {
  readonly currentPoint: Point | null;
  move(end: Coordinate, relative: boolean): void;
  line(end: Coordinate, relative: boolean): void;
  horizontal(x: number | null, relative: boolean): void;
  vertical(y: number | null, relative: boolean): void;
  smoothQuad(end: Coordinate, relative: boolean): void;
  quad(control: Coordinate, end: Coordinate, relative: boolean): void;
  smoothCubic(control2: Coordinate, end: Coordinate, relative: boolean): void;
  cubic(control1: Coordinate, control2: Coordinate, end: Coordinate, relative: boolean): void;
  arc(
    rx: number | null,
    ry: number | null,
    rotation: number | null,
    largeArc: boolean | null,
    sweep: boolean | null,
    end: Coordinate,
    relative: boolean,
  ): void;
  closed(relative: boolean): void;
}

const SKIP = "[ ,\\t\\n\\f\\r]+";
const REGEX_COMMAND = new RegExp(`([MmZzLlHhVvCcSsQqTtAa])|${SKIP}`, "y");
const REGEX_NUMBER = new RegExp(`(${PATTERN_FLOAT})|([Zz])|${SKIP}`, "y");
const REGEX_FLAG = new RegExp(`([01])|${SKIP}`, "y");

class PathLexer {
  private position = 0;
  private inlineClose: "z" | "Z" | null = null;

  constructor(private readonly path: PathCommands, private readonly text: string) {}

  private match(pattern: RegExp): RegExpExecArray | null {
    pattern.lastIndex = this.position;
    return pattern.exec(this.text);
  }

  private command(): string | null {
    while (this.position < this.text.length) {
      const match = this.match(REGEX_COMMAND);
      if (match === null) return null;
      this.position += match[0].length;
      if (match[1] !== undefined) return match[1];
    }
    return null;
  }

  /** Whether a number follows. Remembers a close command that follows instead. */
  private more(): boolean {
    while (this.position < this.text.length) {
      const match = this.match(REGEX_NUMBER);
      if (match === null) return false;
      if (match[1] !== undefined) return true;
      if (match[2] !== undefined) {
        this.inlineClose = match[2] as "z" | "Z";
        return false;
      }
      this.position += match[0].length;
    }
    return false;
  }

  private number(): number | null {
    while (this.position < this.text.length) {
      const match = this.match(REGEX_NUMBER);
      if (match === null) return null;
      if (match[2] !== undefined) {
        this.inlineClose = match[2] as "z" | "Z";
        return null;
      }
      this.position += match[0].length;
      if (match[1] !== undefined) return Number(match[1]);
    }
    return null;
  }

  private flag(): boolean | null {
    while (this.position < this.text.length) {
      const match = this.match(REGEX_FLAG);
      if (match === null) return null;
      this.position += match[0].length;
      if (match[1] !== undefined) return match[1] === "1";
    }
    return null;
  }

  private pair(relative: boolean): readonly [Num, Num] | null {
    const x = this.number();
    if (x === null) return null;
    const y = this.number();
    if (y === null) throw new ValueError("");
    const current = relative ? this.path.currentPoint : null;
    return current === null ? [x, y] : [add(x, current.x), add(y, current.y)];
  }

  private orClose(pair: readonly [Num, Num] | null): Coordinate {
    const coordinate = pair ?? this.inlineClose;
    if (coordinate === null) throw new ValueError("");
    return coordinate;
  }

  parse(): void {
    for (let command = this.command(); command !== null; command = this.command()) {
      const upper = command.toUpperCase();
      const relative = command !== upper;
      switch (upper) {
        case "Z":
          if (this.more()) throw new ValueError("");
          this.path.closed(relative);
          this.inlineClose = null;
          break;
        case "M":
          if (!this.more()) throw new ValueError("");
          this.path.move(this.pair(relative)!, relative);
          while (this.more()) this.path.line(this.pair(relative)!, relative);
          break;
        case "L":
          do this.path.line(this.orClose(this.pair(relative)), relative);
          while (this.more());
          break;
        case "T":
          do this.path.smoothQuad(this.orClose(this.pair(relative)), relative);
          while (this.more());
          break;
        case "H":
          do this.path.horizontal(this.number(), relative);
          while (this.more());
          break;
        case "V":
          // The original does not read `v` and `V` in the same way.
          if (relative) {
            do this.path.vertical(this.number(), relative);
            while (this.more());
          } else {
            while (this.more()) this.path.vertical(this.number(), relative);
          }
          break;
        case "C":
          do {
            const [first, second, third] = [this.pair(relative), this.pair(relative), this.pair(relative)];
            this.path.cubic(this.orClose(first), this.orClose(second), this.orClose(third), relative);
          } while (this.more());
          break;
        case "Q":
        case "S":
          do {
            const [first, second] = [this.pair(relative), this.pair(relative)];
            if (upper === "Q") this.path.quad(this.orClose(first), this.orClose(second), relative);
            else this.path.smoothCubic(this.orClose(first), this.orClose(second), relative);
          } while (this.more());
          break;
        default:
          while (this.more()) {
            const rx = this.number();
            const ry = this.number();
            const rotation = this.number();
            const largeArc = this.flag();
            const sweep = this.flag();
            const end = this.pair(relative);
            // Only the original's `a` checks the flag.
            if (relative && sweep === null) throw new ValueError("");
            this.path.arc(rx, ry, rotation, largeArc, sweep, this.orClose(end), relative);
          }
          break;
      }
    }
  }
}

/** Calls the methods of `path` for each command in the path data. */
export function parsePathData(path: PathCommands, text: string): void {
  new PathLexer(path, text).parse();
}
