// SPDX-License-Identifier: AGPL-3.0-only
// Ported from svgelements 1.9.6 (MIT, see LICENSE.svgelements)
// https://github.com/meerk40t/svgelements

/**
 * `Length`, and Python arithmetic on the values svgelements calculates with.
 *
 * A coordinate is normally a float. A length that cannot be resolved (such as `2em`) stays a Length, and a
 * damaged path can produce None. Both take part in the same expressions as floats, with the results and the
 * errors of Python.
 */

import { AttributeError, PyTypeError, ValueError } from "../../engine/errors.ts";
import { formatFixed } from "../py_builtins.ts";
import { floatRepr } from "../python_json.ts";
import { floatDiv } from "../py_math.ts";

export type Num = number | Length | null;

export const ERROR = 1e-12;

export const PATTERN_FLOAT = "[-+]?[0-9]*\\.?[0-9]+(?:[eE][-+]?[0-9]+)?";
const REGEX_LENGTH = new RegExp(`(${PATTERN_FLOAT})([A-Za-z%]*)`);

export interface LengthOptions {
  ppi?: number | null;
  relative_length?: Num;
  font_size?: number | null;
  font_height?: number | null;
  viewbox?: { width: Num; height: Num } | null;
}

export class Length {
  amount: number | null;
  units: string | null;

  constructor(value: string | Num);
  constructor(amount: number | null, units: string | null);
  constructor(value: string | Num, units?: string | null) {
    if (units !== undefined) {
      this.amount = value as number | null;
      this.units = units;
    } else if (value === null) {
      this.amount = null;
      this.units = null;
    } else if (typeof value === "number") {
      // str() and the number pattern keep a finite float unchanged, but not "inf" and "nan".
      this.amount = Number.isFinite(value) ? value : 0;
      this.units = "";
    } else {
      const match = REGEX_LENGTH.exec(String(value));
      this.amount = match ? Number(match[1]) : 0;
      this.units = match ? match[2]! : "";
    }
  }

  /** `__float__`. */
  toFloat(): number {
    if (this.amount === null) throw new PyTypeError("Length.__float__ returned non-float (type NoneType)");
    if (this.units === "pt") return this.amount * 4 / 3;
    if (this.units === "pc") return this.amount * 16;
    return this.amount;
  }

  private copy(): Length {
    return new Length(this.amount, this.units);
  }

  /** The amount as an operand. Only `Length(None)` has none, and nothing calculates with it. */
  get known(): number {
    if (this.amount === null) throw new PyTypeError("unsupported operand type(s) for a Length without an amount");
    return this.amount;
  }

  /** `self *= other`. Returns the new value of the variable. */
  imul(other: Num): number | Length {
    if (typeof other === "number") {
      this.amount = this.known * other;
      return this;
    }
    if (this.amount === 0) return 0;
    if (other instanceof Length) {
      if (other.amount === 0) {
        this.amount = 0;
        return this;
      }
      if (this.units === other.units) {
        this.amount = this.known * other.known;
        return this;
      }
      if (this.units === "%") {
        this.units = other.units;
        this.amount = this.known * other.known / 100;
        return this;
      }
      if (other.units === "%") {
        this.amount = this.known * other.known / 100;
        return this;
      }
    }
    throw new ValueError("");
  }

  /** `self += other`. */
  iadd(value: string | Num): Length {
    const other = value instanceof Length ? value : new Length(value);
    const units = this.units;
    const otherUnits = other.units;
    if (units === otherUnits) {
      this.amount = this.known + other.known;
      return this;
    }
    if (this.amount === 0) {
      this.amount = other.amount;
      this.units = other.units;
      return this;
    }
    if (other.amount === 0) return this;
    const pixels = otherUnits === "px" || otherUnits === "";
    let add: (amount: number) => number;
    if (units === "px" || units === "") {
      if (pixels) add = (amount) => amount;
      else if (otherUnits === "pt") add = (amount) => amount * 4 / 3;
      else if (otherUnits === "pc") add = (amount) => amount * 16;
      else throw new ValueError("");
    } else if (units === "pt") {
      if (pixels) add = (amount) => amount / 4 / 3;
      else if (otherUnits === "pc") add = (amount) => amount * 12;
      else throw new ValueError("");
    } else if (units === "pc") {
      if (pixels) add = (amount) => amount / 16;
      else if (otherUnits === "pt") add = (amount) => amount / 12;
      else throw new ValueError("");
    } else if (units === "cm") {
      if (otherUnits === "mm") add = (amount) => amount / 10;
      else if (otherUnits === "in") add = (amount) => amount / 0.393701;
      else throw new ValueError("");
    } else if (units === "mm") {
      if (otherUnits === "cm") add = (amount) => amount * 10;
      else if (otherUnits === "in") add = (amount) => amount / 0.0393701;
      else throw new ValueError("");
    } else if (units === "in") {
      if (otherUnits === "cm") add = (amount) => amount * 0.393701;
      else if (otherUnits === "mm") add = (amount) => amount * 0.0393701;
      else throw new ValueError("");
    } else {
      throw new ValueError(`${units} units were not determined.`);
    }
    this.amount = this.known + add(other.known);
    return this;
  }

  /** `self + other`, and `other + self`. */
  add(other: string | Num): Length {
    return this.copy().iadd(other);
  }

  /** `self - other`. */
  sub(other: Num): Length {
    if (other === null) throw new PyTypeError("bad operand type for unary -: 'NoneType'");
    return this.copy().iadd((other instanceof Length ? other : new Length(other)).neg());
  }

  /** `other - self`. */
  rsub(other: Num): Length {
    return this.neg().add(other);
  }

  /** `self * other`, and `other * self`. */
  mul(other: Num): number | Length {
    return this.copy().imul(other);
  }

  neg(): Length {
    return new Length(-this.known, this.units);
  }

  abs(): Length {
    return new Length(Math.abs(this.known), this.units);
  }

  /** `self / other`. */
  div(other: Num): number | Length {
    if (typeof other === "number") return new Length(floatDiv(this.known, other), this.units);
    if (this.amount === 0) return 0;
    const amount = this.known;
    const units = this.units;
    if (other !== null && units === other.units) return floatDiv(amount, other.known);
    const convertible = units === "px" || units === "" || units === "pt" || units === "pc" ||
      units === "cm" || units === "mm" || units === "in";
    if (!convertible) throw new ValueError("");
    if (other === null) throw noAttribute("units");
    const otherUnits = other.units;
    const divisor = other.known;
    const pixels = otherUnits === "px" || otherUnits === "";
    if (units === "px" || units === "") {
      if (pixels) return floatDiv(amount, divisor);
      if (otherUnits === "pt") return floatDiv(amount, divisor * 4 / 3);
      if (otherUnits === "pc") return floatDiv(amount, divisor * 16);
    } else if (units === "pt") {
      if (pixels) return floatDiv(amount, divisor * 3 / 4);
      if (otherUnits === "pc") return floatDiv(amount, divisor * 12);
    } else if (units === "pc") {
      if (pixels) return floatDiv(amount, divisor / 16);
      if (otherUnits === "pt") return floatDiv(amount, divisor / 12);
    } else if (units === "cm") {
      if (otherUnits === "mm") return floatDiv(amount, divisor / 10);
      if (otherUnits === "in") return floatDiv(amount, divisor / 0.393701);
    } else if (units === "mm") {
      if (otherUnits === "cm") return floatDiv(amount, divisor * 10);
      if (otherUnits === "in") return floatDiv(amount, divisor / 0.0393701);
    } else {
      if (otherUnits === "cm") return floatDiv(amount, divisor * 0.393701);
      if (otherUnits === "mm") return floatDiv(amount, divisor * 0.0393701);
    }
    throw new ValueError("");
  }

  equals(other: Num): boolean {
    if (other === null) return false;
    let own = this.inPixels();
    if (typeof other === "number") {
      return own !== null ? Math.abs(own - other) <= ERROR : other === 0 && this.amount === 0;
    }
    if (this.amount === other.amount && this.units === other.units) return true;
    if (own !== null) {
      const theirs = other.inPixels();
      if (theirs !== null && Math.abs(own - theirs) <= ERROR) return true;
    }
    own = this.inInches();
    if (own !== null) {
      const theirs = other.inInches();
      if (theirs !== null && Math.abs(own - theirs) <= ERROR) return true;
    }
    return false;
  }

  private inPixels(): number | null {
    if (this.units === "px" || this.units === "") return this.amount;
    if (this.units === "pt") return this.known * 3 / 4;
    if (this.units === "pc") return this.known / 16;
    return null;
  }

  private inInches(): number | null {
    if (this.units === "mm") return this.known * 0.0393701;
    if (this.units === "cm") return this.known * 0.393701;
    if (this.units === "in") return this.amount;
    return null;
  }

  /** The length in pixels, or the Length itself when the options do not say enough to resolve it. */
  value(options: LengthOptions = {}): Num {
    const { ppi = null, relative_length = null, font_size = null, font_height = null, viewbox = null } = options;
    const amount = this.amount;
    if (amount === null) return null;
    switch (this.units) {
      case "%": {
        if (relative_length === null) return this;
        const fraction = amount / 100;
        if (typeof relative_length === "number") return fraction * relative_length;
        const length = relative_length.mul(this);
        return length instanceof Length ? length.value({ ppi, font_size, font_height, viewbox }) : length;
      }
      case "mm":
        return ppi === null ? this : amount * ppi * 0.0393701;
      case "cm":
        return ppi === null ? this : amount * ppi * 0.393701;
      case "in":
        return ppi === null ? this : amount * ppi;
      case "px":
      case "":
        return amount;
      case "pt":
        return amount * 4 / 3;
      case "pc":
        return amount * 16;
      case "em":
        return font_size === null ? this : amount * font_size;
      case "ex":
        return font_height === null ? this : amount * font_height;
      case "vw":
        return viewbox === null ? this : div(mul(amount, viewbox.width), 100);
      case "vh":
        return viewbox === null ? this : div(mul(amount, viewbox.height), 100);
      case "vmin":
        return viewbox === null ? this : div(mul(amount, min(viewbox.height, viewbox.height)), 100);
      case "vmax":
        return viewbox === null ? this : div(mul(amount, max(viewbox.height, viewbox.height)), 100);
      default:
        return this.toFloat();
    }
  }

  /** `Length.str(value)`. */
  static str(value: Num): string {
    if (value === null) return "n/a";
    if (typeof value === "number") return trimmed(value);
    return value.units === "" ? trimmed(value.known) : `'${trimmed(value.known)}${value.units}'`;
  }

  toString(): string {
    return this.amount === null ? "none" : `${trimmed(this.amount)}${this.units}`;
  }
}

/** `"%.12f" % value` without trailing zeros. */
function trimmed(value: number): string {
  const text = formatFixed(value, 12);
  return text.includes(".") ? text.replace(/0+$/, "").replace(/\.+$/, "") : text;
}

function typeName(value: Num): string {
  if (value === null) return "NoneType";
  return typeof value === "number" ? "float" : "Length";
}

export function unsupported(operator: string, left: Num, right: Num): PyTypeError {
  return new PyTypeError(
    `unsupported operand type(s) for ${operator}: '${typeName(left)}' and '${typeName(right)}'`,
  );
}

/** The error of reading an attribute of None. */
export function noAttribute(name: string): AttributeError {
  return new AttributeError(`'NoneType' object has no attribute '${name}'`);
}

export function add(a: number, b: number): number;
export function add(a: Num, b: Num): Num;
export function add(a: Num, b: Num): Num {
  if (typeof a === "number" && typeof b === "number") return a + b;
  if (a instanceof Length) return a.add(b);
  if (b instanceof Length) return b.add(a);
  throw unsupported("+", a, b);
}

export function sub(a: number, b: number): number;
export function sub(a: Num, b: Num): Num;
export function sub(a: Num, b: Num): Num {
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (a instanceof Length) return a.sub(b);
  if (b instanceof Length) return b.rsub(a);
  throw unsupported("-", a, b);
}

export function mul(a: number, b: number): number;
export function mul(a: Num, b: Num): Num;
export function mul(a: Num, b: Num): Num {
  if (typeof a === "number" && typeof b === "number") return a * b;
  if (a instanceof Length) return a.mul(b);
  if (b instanceof Length) return b.mul(a);
  throw unsupported("*", a, b);
}

export function div(a: number, b: number): number;
export function div(a: Num, b: Num): Num;
export function div(a: Num, b: Num): Num {
  if (typeof a === "number" && typeof b === "number") return floatDiv(a, b);
  if (a instanceof Length) return a.div(b);
  throw unsupported("/", a, b);
}

/** `a += b`: changes a Length in place and returns the new value of the variable. */
export function iadd(a: Num, b: Num): Num {
  return a instanceof Length ? a.iadd(b) : add(a, b);
}

/** `a *= b`: changes a Length in place and returns the new value of the variable. */
export function imul(a: Num, b: Num): Num {
  return a instanceof Length ? a.imul(b) : mul(a, b);
}

export function neg(value: Num): Num {
  if (typeof value === "number") return -value;
  if (value === null) throw new PyTypeError("bad operand type for unary -: 'NoneType'");
  return value.neg();
}

export function abs(value: Num): Num {
  if (typeof value === "number") return Math.abs(value);
  if (value === null) throw new PyTypeError("bad operand type for abs(): 'NoneType'");
  return value.abs();
}

function notOrdered(operator: string, a: Num, b: Num): PyTypeError {
  return new PyTypeError(
    `'${operator}' not supported between instances of '${typeName(a)}' and '${typeName(b)}'`,
  );
}

/** `a < b`. Python asks the left operand first, then the right one for `b > a`. */
export function lt(a: Num, b: Num): boolean {
  if (typeof a === "number" && typeof b === "number") return a < b;
  if (a instanceof Length) return a.sub(b).known < 0;
  if (b instanceof Length) return b.sub(a).known > 0;
  throw notOrdered("<", a, b);
}

/** `a > b`. */
export function gt(a: Num, b: Num): boolean {
  if (typeof a === "number" && typeof b === "number") return a > b;
  if (a instanceof Length) return a.sub(b).known > 0;
  if (b instanceof Length) return b.sub(a).known < 0;
  throw notOrdered(">", a, b);
}

/** `a <= b`. */
export function le(a: Num, b: Num): boolean {
  if (typeof a === "number" && typeof b === "number") return a <= b;
  if (a instanceof Length) return a.sub(b).known <= 0;
  if (b instanceof Length) return b.sub(a).known >= 0;
  throw notOrdered("<=", a, b);
}

/** `a == b`. */
export function eq(a: Num, b: Num): boolean {
  if (a instanceof Length) return a.equals(b);
  if (b instanceof Length) return b.equals(a);
  return a === b;
}

/** `min(a, b)`. */
export function min(a: number, b: number): number;
export function min(a: Num, b: Num): Num;
export function min(a: Num, b: Num): Num {
  return lt(b, a) ? b : a;
}

/** `max(a, b)`. */
export function max(a: number, b: number): number;
export function max(a: Num, b: Num): Num;
export function max(a: Num, b: Num): Num {
  return gt(b, a) ? b : a;
}

/** The conversion of an argument of a `math` function. */
export function toReal(value: Num): number {
  if (typeof value === "number") return value;
  if (value === null) throw new PyTypeError("must be real number, not NoneType");
  return value.toFloat();
}

/** `float(value)`. */
export function pyFloat(value: Num): number {
  if (typeof value === "number") return value;
  if (value === null) {
    throw new PyTypeError("float() argument must be a string or a real number, not 'NoneType'");
  }
  return value.toFloat();
}

/** `str(value)` for a float, a Length or None. */
export function pyStr(value: Num): string {
  if (value === null) return "None";
  return typeof value === "number" ? floatRepr(value) : value.toString();
}
