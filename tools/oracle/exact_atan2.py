# SPDX-License-Identifier: AGPL-3.0-only
"""Correctly rounded atan2 for float64 and float32, with integers only (for gen_numerics_atan2.py and others).

It is independent of web/src/lib/atan2.ts: it uses Euler's series
    atan(q) = sum_n 2^(2n) (n!)^2 / (2n + 1)! * q^(2n+1) / (1 + q^2)^(n+1)
and raises the precision until the whole error interval rounds to one value. This always ends for finite y and x
that are not zero: q = y/x is then a nonzero rational number, so tan(result) is a nonzero algebraic number, and the
result cannot be algebraic (Lindemann-Weierstrass). In particular, it is never a representable number or the
midpoint of two of them, so its distance to every midpoint is greater than zero.
"""
from __future__ import annotations

import math
from functools import lru_cache

import numpy as np

# precision in bits, exponent of the smallest subnormal
FORMATS = {"float64": (53, -1074), "float32": (24, -149)}


def _atan(num: int, den: int, bits: int) -> int:
    """atan(num/den) * 2**bits for 0 < num <= den. It is too small by less than _error(bits)."""
    one = 1 << bits
    square = num * num
    total = den * den + square
    ratio = (square << bits) // total  # q^2 / (1 + q^2) <= 1/2
    term = ((num * den) << bits) // total  # q / (1 + q^2)
    result, n = 0, 0
    while term:
        result += term
        n += 1
        term = term * ratio * (2 * n) // ((2 * n + 1) * one)
    return result


def _error(bits: int) -> int:
    # In units of 2**-bits: `ratio` and the first term are less than 1 too small. If a term is less than e too
    # small, the next one is less than e/2 (ratio <= 1/2) + 1/2 (error of ratio, as each term is below 1/2) + 1
    # (division) too small, so every term is less than 4 too small. Each term is at most half the previous one,
    # so there are at most bits + 1 of them. The first omitted term is below 4, and all omitted terms together
    # are below 8. The sum is therefore less than 4 * (bits + 1) + 8 too small, which is below this bound.
    return 8 * (bits + 2) + 8


@lru_cache(maxsize=64)
def _pi(bits: int) -> int:
    return 4 * _atan(1, 1, bits)


def _round(value: int, bits: int, format_name: str) -> tuple[int, int]:
    """value * 2**-bits rounded to nearest, ties to even, as (integer, exponent)."""
    precision, smallest = FORMATS[format_name]
    exponent = max(value.bit_length() - bits - precision, smallest)
    shift = bits + exponent
    if shift <= 0:
        return value << -shift, exponent
    result, rest = value >> shift, value & ((1 << shift) - 1)
    half = 1 << (shift - 1)
    if rest > half or (rest == half and result & 1):
        result += 1
    if result.bit_length() > precision:
        result, exponent = result >> 1, exponent + 1
    return result, exponent


def _magnitude(y: float, x: float, format_name: str) -> float:
    yn, yd = abs(y).as_integer_ratio()
    xn, xd = abs(x).as_integer_ratio()
    a, b = yn * xd, xn * yd
    steep = a > b
    num, den = (b, a) if steep else (a, b)
    # A very small result needs more bits before it has any significant bits. With pi, it is not small.
    bits = 160 + (0 if steep or x < 0 else max(0, den.bit_length() - num.bit_length()))
    while True:
        angle, error = _atan(num, den, bits), _error(bits)
        if steep or x < 0:
            # (pi or pi/2) plus or minus the angle
            angle = (_pi(bits) // 2 + (angle if x < 0 else -angle)) if steep else _pi(bits) - angle
            error += 4 * _error(bits) + 1
        low, high = _round(max(angle - error, 0), bits, format_name), _round(angle + error, bits, format_name)
        if low == high:
            return math.ldexp(low[0], low[1])
        bits *= 2


def exact_atan2(y: float, x: float, format_name: str = "float64") -> float:
    """atan2(y, x) with the special values of IEEE 754, rounded once from the exact value."""
    y, x = float(y), float(x)
    if math.isnan(y) or math.isnan(x):
        return math.nan
    if y == 0:
        if math.copysign(1.0, x) > 0:
            return y
        return math.copysign(_constant(1, 1, format_name), y)
    if x == 0 or math.isinf(y) or math.isinf(x):
        if x == 0 or not math.isinf(x):
            return math.copysign(_constant(1, 2, format_name), y)
        if math.isinf(y):
            return math.copysign(_constant(1 if x > 0 else 3, 4, format_name), y)
        return math.copysign(0.0 if x > 0 else _constant(1, 1, format_name), y)
    return math.copysign(_magnitude(y, x, format_name), y)


@lru_cache(maxsize=16)
def _constant(numerator: int, denominator: int, format_name: str) -> float:
    """pi * numerator / denominator, correctly rounded."""
    bits = 200
    value, error = _pi(bits) * numerator // denominator, 4 * _error(bits) * numerator + 1
    low, high = _round(value - error, bits, format_name), _round(value + error, bits, format_name)
    assert low == high
    return math.ldexp(*low)


def distance_to_midpoint(y: float, x: float, format_name: str) -> float:
    """How far the exact value is from a rounding midpoint, in units in the last place (0 to 0.5). Approximate."""
    bits = 220
    yn, yd = abs(y).as_integer_ratio()
    xn, xd = abs(x).as_integer_ratio()
    a, b = yn * xd, xn * yd
    angle = _atan(a, b, bits) if a <= b else _pi(bits) // 2 - _atan(b, a, bits)
    if x < 0:
        angle = _pi(bits) - angle
    shift = angle.bit_length() - FORMATS[format_name][0]
    rest = angle & ((1 << shift) - 1)
    return float(abs(rest - (1 << (shift - 1)))) / float(1 << shift)


def exact_array(y: np.ndarray, x: np.ndarray) -> np.ndarray:
    assert y.dtype == x.dtype and y.dtype.name in FORMATS
    name = y.dtype.name
    return np.array([exact_atan2(a, b, name) for a, b in zip(y.tolist(), x.tolist())], y.dtype)
