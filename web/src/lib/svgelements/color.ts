// SPDX-License-Identifier: AGPL-3.0-only
// Ported from svgelements 1.9.6 (MIT, see LICENSE.svgelements)
// https://github.com/meerk40t/svgelements

import { ValueError } from "../../engine/errors.ts";
import { pyFloatFromString, pyInt, pyLower, pyRoundInt, pyStrip } from "../py_builtins.ts";
import { TAU, requireFinite } from "../py_math.ts";
import { WS, angleFromDegrees } from "./geometry.ts";
import { PATTERN_FLOAT } from "./length.ts";

// The original tests a wrong value for aliceblue first.
const NAMED_COLORS = new Map(Object.entries({
  aliceblue: 0xfaf8ff, antiquewhite: 0xfaebd7, aqua: 0x00ffff, aquamarine: 0x7fffd4, azure: 0xf0ffff,
  beige: 0xf5f5dc, bisque: 0xffe4c4, black: 0x000000, blanchedalmond: 0xffebcd, blue: 0x0000ff,
  blueviolet: 0x8a2be2, brown: 0xa52a2a, burlywood: 0xdeb887, cadetblue: 0x5f9ea0, chartreuse: 0x7fff00,
  chocolate: 0xd2691e, coral: 0xff7f50, cornflowerblue: 0x6495ed, cornsilk: 0xfff8dc, crimson: 0xdc143c,
  cyan: 0x00ffff, darkblue: 0x00008b, darkcyan: 0x008b8b, darkgoldenrod: 0xb8860b, darkgray: 0xa9a9a9,
  darkgreen: 0x006400, darkgrey: 0xa9a9a9, darkkhaki: 0xbdb76b, darkmagenta: 0x8b008b,
  darkolivegreen: 0x556b2f, darkorange: 0xff8c00, darkorchid: 0x9932cc, darkred: 0x8b0000,
  darksalmon: 0xe9967a, darkseagreen: 0x8fbc8f, darkslateblue: 0x483d8b, darkslategray: 0x2f4f4f,
  darkslategrey: 0x2f4f4f, darkturquoise: 0x00ced1, darkviolet: 0x9400d3, deeppink: 0xff1493,
  deepskyblue: 0x00bfff, dimgray: 0x696969, dimgrey: 0x696969, dodgerblue: 0x1e90ff, firebrick: 0xb22222,
  floralwhite: 0xfffaf0, forestgreen: 0x228b22, fuchsia: 0xff00ff, gainsboro: 0xdcdcdc, ghostwhite: 0xf8f8ff,
  gold: 0xffd700, goldenrod: 0xdaa520, gray: 0x808080, grey: 0x808080, green: 0x008000, greenyellow: 0xadff2f,
  honeydew: 0xf0fff0, hotpink: 0xff69b4, indianred: 0xcd5c5c, indigo: 0x4b0082, ivory: 0xfffff0,
  khaki: 0xf0e68c, lavender: 0xe6e6fa, lavenderblush: 0xfff0f5, lawngreen: 0x7cfc00, lemonchiffon: 0xfffacd,
  lightblue: 0xadd8e6, lightcoral: 0xf08080, lightcyan: 0xe0ffff, lightgoldenrodyellow: 0xfafad2,
  lightgray: 0xd3d3d3, lightgreen: 0x90ee90, lightgrey: 0xd3d3d3, lightpink: 0xffb6c1, lightsalmon: 0xffa07a,
  lightseagreen: 0x20b2aa, lightskyblue: 0x87cefa, lightslategray: 0x778899, lightslategrey: 0x778899,
  lightsteelblue: 0xb0c4de, lightyellow: 0xffffe0, lime: 0x00ff00, limegreen: 0x32cd32, linen: 0xfaf0e6,
  magenta: 0xff00ff, maroon: 0x800000, mediumaquamarine: 0x66cdaa, mediumblue: 0x0000cd,
  mediumorchid: 0xba55d3, mediumpurple: 0x9370db, mediumseagreen: 0x3cb371, mediumslateblue: 0x7b68ee,
  mediumspringgreen: 0x00fa9a, mediumturquoise: 0x48d1cc, mediumvioletred: 0xc71585, midnightblue: 0x191970,
  mintcream: 0xf5fffa, mistyrose: 0xffe4e1, moccasin: 0xffe4b5, navajowhite: 0xffdead, navy: 0x000080,
  oldlace: 0xfdf5e6, olive: 0x808000, olivedrab: 0x6b8e23, orange: 0xffa500, orangered: 0xff4500,
  orchid: 0xda70d6, palegoldenrod: 0xeee8aa, palegreen: 0x98fb98, paleturquoise: 0xafeeee,
  palevioletred: 0xdb7093, papayawhip: 0xffefd5, peachpuff: 0xffdab9, peru: 0xcd853f, pink: 0xffc0cb,
  plum: 0xdda0dd, powderblue: 0xb0e0e6, purple: 0x800080, red: 0xff0000, rosybrown: 0xbc8f8f,
  royalblue: 0x4169e1, saddlebrown: 0x8b4513, salmon: 0xfa8072, sandybrown: 0xf4a460, seagreen: 0x2e8b57,
  seashell: 0xfff5ee, sienna: 0xa0522d, silver: 0xc0c0c0, skyblue: 0x87ceeb, slateblue: 0x6a5acd,
  slategray: 0x708090, slategrey: 0x708090, snow: 0xfffafa, springgreen: 0x00ff7f, steelblue: 0x4682b4,
  tan: 0xd2b48c, teal: 0x008080, thistle: 0xd8bfd8, tomato: 0xff6347, turquoise: 0x40e0d0, violet: 0xee82ee,
  wheat: 0xf5deb3, white: 0xffffff, whitesmoke: 0xf5f5f5, yellow: 0xffff00, yellowgreen: 0x9acd32,
}));

const F = PATTERN_FLOAT;
const S = `[${WS}]*`;
const ALPHA = `(?:,${S}(${F})${S})?\\)`;
const REGEX_HEX = /^#?[0-9A-Fa-f]{3,8}\n?$/;
const REGEX_RGB = new RegExp(`^rgba?\\(${S}(${F})${S},${S}(${F})${S},${S}(${F})${S}${ALPHA}`);
const REGEX_RGB_PERCENT = new RegExp(`^rgba?\\(${S}(${F})%${S},${S}(${F})%${S},${S}(${F})%${S}${ALPHA}`);
const REGEX_HSL = new RegExp(`^hsla?\\(${S}(${F})${S},${S}(${F})%${S},${S}(${F})%${S}${ALPHA}`);

/** An integer: a bigint only when a number cannot hold it exactly. */
type Int = number | bigint;

const toInt = (value: bigint): Int => {
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : value;
};

/** `int(text)`, including Python's limit on the number of digits. */
export function intFromString(text: string): Int {
  const digits = /^[+-]?([\p{Nd}_]*)/u.exec(pyStrip(text))![1]!.replaceAll("_", "");
  if (digits.length > 4300) {
    const count = Array.from(digits).length;
    if (count > 4300) {
      throw new ValueError(
        `Exceeds the limit (4300 digits) for integer string conversion: value has ${count} digits; ` +
          "use sys.set_int_max_str_digits() to increase the limit",
      );
    }
  }
  return toInt(pyInt(text));
}

function crimp(value: Int): number {
  if (value > 255) return 255;
  if (value < 0) return 0;
  return Math.trunc(requireFinite(Number(value)));
}

function rgbToInt(r: Int, g: Int, b: Int, opacity = 1): number {
  const limited = opacity > 1 ? 1 : opacity < 0 ? 0 : opacity;
  const red = crimp(r);
  const green = crimp(g);
  const blue = crimp(b);
  const alpha = crimp(pyRoundInt(requireFinite(limited * 255)));
  return red * 0x1000000 + (green << 16 | blue << 8 | alpha);
}

function hueToRgb(v1: number, v2: number, hue: number): number {
  let vh = hue;
  if (vh < 0) vh += 1;
  if (vh > 1) vh -= 1;
  if (6 * vh < 1) return v1 + (v2 - v1) * 6 * vh;
  if (2 * vh < 1) return v2;
  if (3 * vh < 2) return v1 + (v2 - v1) * (2 / 3 - vh) * 6;
  return v1;
}

function hslToInt(h: number, s: number, l: number, opacity: number): number {
  if (s === 0) return rgbToInt(255 * l, 255 * l, 255 * l, opacity);
  const v2 = l < 0.5 ? l * (1 + s) : l + s - s * l;
  const v1 = 2 * l - v2;
  return rgbToInt(
    255 * hueToRgb(v1, v2, h + 1 / 3),
    255 * hueToRgb(v1, v2, h),
    255 * hueToRgb(v1, v2, h - 1 / 3),
    opacity,
  );
}

const opacityOf = (text: string | undefined): number => text === undefined ? 1 : Number(text);
const fraction = (text: string): number => Math.min(Math.max(Number(text) / 100, 0), 1);

function parseHex(text: string): Int {
  const h = text.replace(/^#+/, "");
  switch (h.length) {
    case 8:
      return toInt(pyInt(h, 16));
    case 6:
      return toInt(pyInt(`${h}FF`, 16));
    case 4:
      return toInt(pyInt(Array.from(h, (digit) => digit + digit).join(""), 16));
    case 3:
      return toInt(pyInt(`${Array.from(h, (digit) => digit + digit).join("")}FF`, 16));
    default:
      return rgbToInt(0, 0, 0);
  }
}

/** `Color.parse(text)`. The result of a decimal number can be any integer. */
function parseColor(text: string | null): Int | null {
  if (text === null || text === "none") return null;
  if (REGEX_HEX.test(text)) return parseHex(text);
  let match = REGEX_RGB.exec(text);
  if (match) {
    const [r, g, b] = [intFromString(match[1]!), intFromString(match[2]!), intFromString(match[3]!)];
    return rgbToInt(r, g, b, opacityOf(match[4]));
  }
  match = REGEX_RGB_PERCENT.exec(text);
  if (match) {
    const channel = (value: string) => pyRoundInt(requireFinite(Number(value) * (255 / 100)));
    const [r, g, b] = [channel(match[1]!), channel(match[2]!), channel(match[3]!)];
    return rgbToInt(r, g, b, opacityOf(match[4]));
  }
  match = REGEX_HSL.exec(text);
  if (match) {
    const turns = angleFromDegrees(Number(match[1])) / TAU;
    return hslToInt(turns, fraction(match[2]!), fraction(match[3]!), opacityOf(match[4]));
  }

  const name = pyLower(text.replaceAll(" ", ""));
  if (name === "transparent") return 0;
  const rgb = NAMED_COLORS.get(name);
  if (rgb !== undefined) return rgb * 256 + 255;
  try {
    return intFromString(name);
  } catch (error) {
    if (error instanceof ValueError) return rgbToInt(0, 0, 0);
    throw error;
  }
}

export class Color {
  /** RGBA as an integer, which has more than 32 bits or is negative for some damaged colors. None is "none". */
  value: Int | null;

  constructor(source: Color | string | null) {
    this.value = source instanceof Color ? source.value : parseColor(source);
  }

  private channel(shift: number): number | null {
    const value = this.value;
    if (value === null) return null;
    const low = typeof value === "number" && value >= 0 && value <= 0xffffffff
      ? value
      : Number(BigInt.asUintN(32, BigInt(value)));
    return low >>> shift & 0xff;
  }

  get red(): number | null {
    return this.channel(24);
  }

  get green(): number | null {
    return this.channel(16);
  }

  get blue(): number | null {
    return this.channel(8);
  }

  get alpha(): number | null {
    return this.channel(0);
  }

  set opacity(opacity: number) {
    if (this.value === null) throw new ValueError("");
    const alpha = crimp(pyRoundInt(requireFinite(opacity * 255)));
    this.value = toInt(BigInt(this.value) & ~0xffn | BigInt(alpha));
  }
}
