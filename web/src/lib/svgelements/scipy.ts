// SPDX-License-Identifier: AGPL-3.0-only
// Ported from SciPy 1.18.1 (BSD-3-Clause, see LICENSE.scipy): scipy/integrate/__quadpack.c, and xsf f7b85f50
// include/xsf/cephes/{ellie,ellpe,ellpk,unity}.h (Cephes Math Library, Copyright 1984-1989 Stephen L. Moshier)
// https://github.com/scipy/scipy https://github.com/scipy/xsf

/**
 * The two SciPy functions that svgelements uses for lengths when SciPy is installed, as it is in the original
 * application: `scipy.integrate.quad` (QUADPACK dqagse) and `scipy.special.ellipeinc`.
 */

const EPMACH = 2.220446049250313e-16;
const UFLOW = 2.2250738585072014e-308;
const OFLOW = 1.7976931348623157e308;

/** C `fmax`, which ignores NaN. */
const fmax = (a: number, b: number): number => Number.isNaN(a) ? b : Number.isNaN(b) ? a : Math.max(a, b);

const WG = [
  0.06667134430868814, 0.1494513491505806, 0.21908636251598204, 0.26926671930999635, 0.29552422471475287,
];
const XGK = [
  0.9956571630258081, 0.9739065285171717, 0.9301574913557082, 0.8650633666889845, 0.7808177265864169,
  0.6794095682990244, 0.5627571346686047, 0.4333953941292472, 0.2943928627014602, 0.14887433898163122, 0,
];
const WGK = [
  0.011694638867371874278, 0.032558162307964727479, 0.054755896574351996031, 0.075039674810919952767,
  0.093125454583697605535, 0.1093871588022976419, 0.12349197626206585108, 0.13470921731147332593,
  0.14277593857706008080, 0.14773910490133849137, 0.14944555400291690566,
];

interface Estimate {
  result: number;
  error: number;
  /** Integral of |f|. */
  resabs: number;
  /** Integral of |f - mean|. */
  resasc: number;
}

/** Gauss-Kronrod rule with 21 points (dqk21). */
function dqk21(f: (x: number) => number, a: number, b: number): Estimate {
  const center = 0.5 * (a + b);
  const halfLength = 0.5 * (b - a);
  const absoluteHalfLength = Math.abs(halfLength);
  const left = new Float64Array(10);
  const right = new Float64Array(10);
  const fc = f(center);
  let resg = 0;
  let resk = WGK[10]! * fc;
  let resabs = Math.abs(resk);
  const sample = (j: number): number => {
    const offset = halfLength * XGK[j]!;
    const value1 = f(center - offset);
    const value2 = f(center + offset);
    left[j] = value1;
    right[j] = value2;
    const sum = value1 + value2;
    resk += WGK[j]! * sum;
    resabs += WGK[j]! * (Math.abs(value1) + Math.abs(value2));
    return sum;
  };
  for (let j = 0; j < 5; j += 1) resg += WG[j]! * sample(2 * j + 1);
  for (let j = 0; j < 5; j += 1) sample(2 * j);

  const mean = resk * 0.5;
  let resasc = WGK[10]! * Math.abs(fc - mean);
  for (let j = 0; j < 10; j += 1) resasc += WGK[j]! * (Math.abs(left[j]! - mean) + Math.abs(right[j]! - mean));
  resabs *= absoluteHalfLength;
  resasc *= absoluteHalfLength;
  let error = Math.abs((resk - resg) * halfLength);
  if (resasc !== 0 && error !== 0) {
    const ratio = (200 * error / resasc) ** 1.5;
    error = resasc * (ratio < 1 ? ratio : 1);
  }
  if (resabs > UFLOW / (50 * EPMACH)) error = fmax(EPMACH * 50 * resabs, error);
  return { result: resk * halfLength, error, resabs, resasc };
}

/** Epsilon algorithm (dqelg). */
class EpsilonTable {
  /** Index of the newest element. */
  n: number;
  readonly table = new Float64Array(52);
  private readonly last3 = [0, 0, 0];
  private calls = 0;

  constructor(first: number) {
    this.n = 0;
    this.table[0] = first;
  }

  extrapolate(): { result: number; error: number } {
    const table = this.table;
    const startingN = this.n;
    this.calls += 1;
    let error = OFLOW;
    let result = table[startingN]!;
    if (startingN < 2) return { result, error: fmax(error, 5 * EPMACH * Math.abs(result)) };

    table[startingN + 2] = table[startingN]!;
    const newElements = startingN >> 1;
    table[startingN] = OFLOW;
    let k1 = startingN;
    for (let i = 0; i < newElements; i += 1) {
      let value = table[k1 + 2]!;
      const e0 = table[k1 - 2]!;
      const e1 = table[k1 - 1]!;
      const e2 = value;
      const e1abs = Math.abs(e1);
      const delta2 = e2 - e1;
      const err2 = Math.abs(delta2);
      const tol2 = fmax(Math.abs(e2), e1abs) * EPMACH;
      const delta3 = e1 - e0;
      const err3 = Math.abs(delta3);
      const tol3 = fmax(e1abs, Math.abs(e0)) * EPMACH;
      if (!(err2 > tol2 || err3 > tol3)) {
        // e0, e1 and e2 are equal to machine accuracy.
        return { result: value, error: fmax(err2 + err3, 5 * EPMACH * Math.abs(value)) };
      }
      const e3 = table[k1]!;
      table[k1] = e1;
      const delta1 = e1 - e3;
      const err1 = Math.abs(delta1);
      const tol1 = fmax(e1abs, Math.abs(e3)) * EPMACH;
      if (err1 <= tol1 || err2 <= tol2 || err3 <= tol3) {
        this.n = i + i;
        break;
      }
      const ss = 1 / delta1 + 1 / delta2 - 1 / delta3;
      if (!(Math.abs(ss * e1) > 1e-4)) {
        this.n = i + i;
        break;
      }
      value = e1 + 1 / ss;
      table[k1] = value;
      k1 -= 2;
      const newError = err2 + Math.abs(value - e2) + err3;
      if (!(newError > error)) {
        error = newError;
        result = value;
      }
    }

    const limit = 49;
    if (this.n === limit) this.n = 2 * (limit >> 1);
    const parity = startingN % 2;
    for (let i = 0; i <= newElements; i += 1) table[2 * i + parity] = table[2 * i + 2 + parity]!;
    if (this.n !== startingN) {
      const shift = startingN - this.n;
      for (let i = 0; i <= this.n; i += 1) table[i] = table[shift + i]!;
    }
    const last3 = this.last3;
    if (this.calls < 4) {
      last3[this.calls - 1] = result;
      error = OFLOW;
    } else {
      error = Math.abs(result - last3[2]!) + Math.abs(result - last3[1]!) + Math.abs(result - last3[0]!);
      last3.shift();
      last3.push(result);
    }
    return { result, error: fmax(error, 5 * EPMACH * Math.abs(result)) };
  }
}

/**
 * `scipy.integrate.quad(f, a, b, epsabs=epsabs, limit=limit)[0]` (dqagse). The original application only logs
 * the warnings that come with an inaccurate result, so the error flags are kept only where they matter here.
 */
export function quad(f: (x: number) => number, a: number, b: number, epsabs: number, limit: number): number {
  const epsrel = 1.49e-8;
  const first = dqk21(f, a, b);
  let result = first.result;
  let abserr = first.error;
  const defabs = first.resabs;
  const dres = Math.abs(result);
  let errbnd = fmax(epsabs, epsrel * dres);
  if (
    abserr <= 100 * EPMACH * defabs && abserr > errbnd || limit === 1 ||
    abserr <= errbnd && abserr !== first.resasc || abserr === 0
  ) return result;

  const alist = [a];
  const blist = [b];
  const rlist = [result];
  const elist = [abserr];
  const iord = [0];
  const epsilon = new EpsilonTable(result);
  let errmax = abserr;
  let maxerr = 0;
  let area = result;
  let errsum = abserr;
  abserr = OFLOW;
  let nrmax = 0;
  let ktmin = 0;
  let extrap = false;
  let noext = false;
  let iroff1 = 0;
  let iroff2 = 0;
  let iroff3 = 0;
  const ksgn = dres >= (1 - 50 * EPMACH) * defabs ? 1 : -1;
  let ier = 0;
  let ierror = 0;
  let small = 0;
  let erlarg = 0;
  let ertest = 0;
  let correc = 0;

  /** Keeps the error estimates in descending order and selects the next interval (dqpsrt). */
  const sort = (last: number): void => {
    if (last <= 2) {
      iord[0] = 0;
      iord[1] = 1;
    } else {
      const error = elist[maxerr]!;
      while (nrmax > 0 && error > elist[iord[nrmax - 1]!]!) {
        iord[nrmax] = iord[nrmax - 1]!;
        nrmax -= 1;
      }
      const upper = last > (limit >> 1) + 2 ? limit - last + 2 : last - 1;
      const newError = elist[last - 1]!;
      const end = upper - 1;
      let i = nrmax + 1;
      while (i <= end && !(error >= elist[iord[i]!]!)) {
        iord[i - 1] = iord[i]!;
        i += 1;
      }
      if (i > end) {
        iord[end] = maxerr;
        iord[upper] = last - 1;
      } else {
        iord[i - 1] = maxerr;
        let k = end;
        for (let j = i; j <= end && !(newError < elist[iord[k]!]!); j += 1) {
          iord[k + 1] = iord[k]!;
          k -= 1;
        }
        iord[newError < elist[iord[k]!]! ? k + 1 : i] = last - 1;
      }
    }
    maxerr = iord[nrmax]!;
    errmax = elist[maxerr]!;
  };
  const sumOfIntervals = (): number => rlist.reduce((sum, value) => sum + value, 0);

  for (let index = 1; index < limit; index += 1) {
    const last = index + 1;
    const a1 = alist[maxerr]!;
    const b1 = 0.5 * (alist[maxerr]! + blist[maxerr]!);
    const a2 = b1;
    const b2 = blist[maxerr]!;
    const erlast = errmax;
    const { result: area1, error: error1, resasc: defab1 } = dqk21(f, a1, b1);
    const { result: area2, error: error2, resasc: defab2 } = dqk21(f, a2, b2);

    const area12 = area1 + area2;
    const error12 = error1 + error2;
    errsum = errsum + error12 - errmax;
    area = area + area12 - rlist[maxerr]!;
    if (defab1 !== error1 && defab2 !== error2) {
      if (!(Math.abs(rlist[maxerr]! - area12) > 1e-5 * Math.abs(area12) || error12 < 0.99 * errmax)) {
        if (extrap) iroff2 += 1;
        else iroff1 += 1;
      }
      if (index > 9 && error12 > errmax) iroff3 += 1;
    }
    rlist[maxerr] = area1;
    rlist[index] = area2;
    errbnd = fmax(epsabs, epsrel * Math.abs(area));

    if (iroff1 + iroff2 >= 10 || iroff3 >= 20) ier = 2;
    if (iroff2 >= 5) ierror = 3;
    if (last === limit) ier = 1;
    if (fmax(Math.abs(a1), Math.abs(b2)) <= (1 + 100 * EPMACH) * (Math.abs(a2) + 1000 * UFLOW)) ier = 4;

    if (!(error2 > error1)) {
      alist[index] = a2;
      blist[maxerr] = b1;
      blist[index] = b2;
      elist[maxerr] = error1;
      elist[index] = error2;
    } else {
      alist[maxerr] = a2;
      alist[index] = a1;
      blist[index] = b1;
      rlist[maxerr] = area2;
      rlist[index] = area1;
      elist[maxerr] = error2;
      elist[index] = error1;
    }
    sort(last);

    if (errsum <= errbnd) return sumOfIntervals();
    if (ier !== 0) break;
    if (index === 1) {
      small = Math.abs(b - a) * 0.375;
      erlarg = errsum;
      ertest = errbnd;
      epsilon.table[1] = area;
      epsilon.n = 1;
      continue;
    }
    if (noext) continue;
    erlarg -= erlast;
    if (Math.abs(b1 - a1) > small) erlarg += error12;
    if (!extrap) {
      // Extrapolate only when the next interval is the smallest one.
      if (Math.abs(blist[maxerr]! - alist[maxerr]!) > small) continue;
      extrap = true;
      nrmax = 1;
    }
    if (!(ierror === 3 || erlarg <= ertest)) {
      // First reduce the error over the larger intervals.
      const upper = last > 2 + (limit >> 1) ? limit + 3 - last : last;
      let larger = false;
      for (let k = nrmax; k < upper; k += 1) {
        maxerr = iord[nrmax]!;
        errmax = elist[maxerr]!;
        if (Math.abs(blist[maxerr]! - alist[maxerr]!) > small) {
          larger = true;
          break;
        }
        nrmax += 1;
      }
      if (larger) continue;
    }
    epsilon.n += 1;
    epsilon.table[epsilon.n] = area;
    const { result: reseps, error: abseps } = epsilon.extrapolate();
    ktmin += 1;
    if (ktmin > 5 && abserr < 1e-3 * errsum) ier = 5;
    if (!(abseps >= abserr)) {
      ktmin = 0;
      abserr = abseps;
      result = reseps;
      correc = erlarg;
      ertest = fmax(epsabs, epsrel * Math.abs(reseps));
      if (abserr <= ertest) break;
    }
    if (epsilon.n === 0) noext = true;
    if (ier === 5) break;
    maxerr = iord[0]!;
    errmax = elist[maxerr]!;
    nrmax = 0;
    extrap = false;
    small *= 0.5;
    erlarg = errsum;
  }

  // Choose between the extrapolated result and the sum over the intervals.
  if (abserr === OFLOW) return sumOfIntervals();
  if (ier + ierror !== 0) {
    if (ierror === 3) abserr += correc;
    if (result !== 0 && area !== 0) {
      if (abserr / Math.abs(result) > errsum / Math.abs(area)) return sumOfIntervals();
    } else if (abserr > errsum) {
      return sumOfIntervals();
    }
  }
  return result;
}

const MACHEP = 1.11022302462515654042e-16;
const HALF_PI = Math.PI / 2;

const ELLPE_P = [
  1.53552577301013293365e-4, 2.50888492163602060990e-3, 8.68786816565889628429e-3, 1.07350949056076193403e-2,
  7.77395492516787092951e-3, 7.58395289413514708519e-3, 1.15688436810574127319e-2, 2.18317996015557253103e-2,
  5.68051945617860553470e-2, 4.43147180560990850618e-1, 1,
];
const ELLPE_Q = [
  3.27954898576485872656e-5, 1.00962792679356715133e-3, 6.50609489976927491433e-3, 1.68862163993311317300e-2,
  2.61769742454493659583e-2, 3.34833904888224918614e-2, 4.27180926518931511717e-2, 5.85936634471101055642e-2,
  9.37499997197644278445e-2, 2.49999999999888314361e-1,
];
const ELLPK_P = [
  1.37982864606273237150e-4, 2.28025724005875567385e-3, 7.97404013220415179367e-3, 9.85821379021226008714e-3,
  6.87489687449949877925e-3, 6.18901033637687613229e-3, 8.79078273952743772254e-3, 1.49380448916805252718e-2,
  3.08851465246711995998e-2, 9.65735902811690126535e-2, 1.38629436111989062502,
];
const ELLPK_Q = [
  2.94078955048598507511e-5, 9.14184723865917226571e-4, 5.94058303753167793257e-3, 1.54850516649762399335e-2,
  2.39089602715924892727e-2, 3.01204715227604046988e-2, 3.73774314173823228969e-2, 4.88280347570998239232e-2,
  7.03124996963957469739e-2, 1.24999999999870820058e-1, 0.5,
];
const COSM1 = [
  4.7377507964246204691685e-14, -1.1470284843425359765671e-11, 2.0876754287081521758361e-9,
  -2.7557319214999787979814e-7, 2.4801587301570552304991e-5, -1.3888888888888872993737e-3,
  4.1666666666666666609054e-2,
];

const polevl = (x: number, coefficients: readonly number[]): number =>
  coefficients.reduce((sum, coefficient) => sum * x + coefficient, 0);

/** Complete elliptic integral of the second kind. */
function ellpe(m: number): number {
  const x = 1 - m;
  if (x <= 0) return x === 0 ? 1 : NaN;
  if (x > 1) return ellpe(1 - 1 / x) * Math.sqrt(x);
  return polevl(x, ELLPE_P) - Math.log(x) * (x * polevl(x, ELLPE_Q));
}

/** Complete elliptic integral of the first kind, for `x = 1 - m` in [0, 1]. */
function ellpk(x: number): number {
  if (x > MACHEP) return polevl(x, ELLPK_P) - Math.log(x) * polevl(x, ELLPK_Q);
  return x === 0 ? Infinity : 1.3862943611198906188 - 0.5 * Math.log(x);
}

function cosm1(x: number): number {
  if (x < -Math.PI / 4 || x > Math.PI / 4) return Math.cos(x) - 1;
  const xx = x * x;
  return -0.5 * xx + xx * xx * polevl(xx, COSM1);
}

/** For m < 0 and 0 <= phi <= pi/2, with Carlson's symmetric integrals. */
function ellieNegativeM(phi: number, m: number): number {
  const mpp = m * phi * phi;
  if (-mpp < 1e-6 && phi < -m) {
    return phi + (mpp * phi * phi / 30 - mpp * mpp / 40 - mpp / 6) * phi;
  }
  if (-mpp > 1e6) {
    const sm = Math.sqrt(-m);
    const sp = Math.sin(phi);
    const cp = Math.cos(phi);
    const a = -cosm1(phi);
    const b1 = Math.log(4 * sp * sm / (1 + cp));
    const b = -(0.5 + b1) / 2 / m;
    const c = (0.75 + cp / sp / sp - b1) / 16 / m / m;
    return (a + b + c) * sm;
  }

  let scalef: number;
  let scaled: number;
  let x: number;
  let y: number;
  let z: number;
  if (phi > 1e-153 && m > -1e200) {
    const s = Math.sin(phi);
    const csc2 = 1 / s / s;
    scalef = 1;
    scaled = m / 3;
    x = 1 / Math.tan(phi) / Math.tan(phi);
    y = csc2 - m;
    z = csc2;
  } else {
    scalef = phi;
    scaled = mpp * phi / 3;
    x = 1;
    y = 1 - mpp;
    z = 1;
  }
  if (x === y && x === z) return (scalef + scaled / x) / Math.sqrt(x);

  const a0f = (x + y + z) / 3;
  let af = a0f;
  const a0d = (x + y + 3 * z) / 5;
  let ad = a0d;
  let x1 = x;
  let y1 = y;
  let z1 = z;
  let seriesD = 0;
  let seriesN = 1;
  let q = 400 * fmax(Math.abs(a0f - x), fmax(Math.abs(a0f - y), Math.abs(a0f - z)));
  let n = 0;
  while (q > Math.abs(af) && q > Math.abs(ad) && n <= 100) {
    const sx = Math.sqrt(x1);
    const sy = Math.sqrt(y1);
    const sz = Math.sqrt(z1);
    const lam = sx * sy + sx * sz + sy * sz;
    seriesD += seriesN / (sz * (z1 + lam));
    x1 = (x1 + lam) / 4;
    y1 = (y1 + lam) / 4;
    z1 = (z1 + lam) / 4;
    af = (x1 + y1 + z1) / 3;
    ad = (ad + lam) / 4;
    n += 1;
    q /= 4;
    seriesN /= 4;
  }

  const scale = 4 ** n;
  const xf = (a0f - x) / af / scale;
  const yf = (a0f - y) / af / scale;
  const zf = -(xf + yf);
  const e2f = xf * yf - zf * zf;
  const e3f = xf * yf * zf;
  let result = scalef * (1 - e2f / 10 + e3f / 14 + e2f * e2f / 24 - 3 * e2f * e3f / 44) / Math.sqrt(af);

  const xd = (a0d - x) / ad / scale;
  const yd = (a0d - y) / ad / scale;
  const zd = -(xd + yd) / 3;
  const e2d = xd * yd - 6 * zd * zd;
  const e3d = (3 * xd * yd - 8 * zd * zd) * zd;
  const e4d = 3 * (xd * yd - zd * zd) * zd * zd;
  const e5d = xd * yd * zd * zd * zd;
  result -= scaled *
    (1 - 3 * e2d / 14 + e3d / 6 + 9 * e2d * e2d / 88 - 3 * e4d / 22 - 9 * e2d * e3d / 52 + 3 * e5d / 26) /
    scale / ad / Math.sqrt(ad);
  return result - 3 * scaled * seriesD;
}

/** `scipy.special.ellipeinc(phi, m)`: incomplete elliptic integral of the second kind. */
export function ellipeinc(phi: number, m: number): number {
  if (Number.isNaN(phi) || Number.isNaN(m) || m > 1) return NaN;
  if (!Number.isFinite(phi)) return phi;
  if (!Number.isFinite(m)) return -m;
  if (m === 0) return phi;
  let npio2 = Math.floor(phi / HALF_PI);
  if (Math.abs(npio2) % 2 === 1) npio2 += 1;
  let lphi = phi - npio2 * HALF_PI;
  const negative = lphi < 0;
  if (negative) lphi = -lphi;
  const complete = ellpe(m);
  const value = ellieReduced(lphi, m, complete);
  return (negative ? -value : value) + npio2 * complete;
}

function ellieReduced(phi: number, m: number, complete: number): number {
  let lphi = phi;
  let a = 1 - m;
  if (a === 0) return Math.sin(lphi);
  if (a > 1) return ellieNegativeM(lphi, m);
  if (lphi < 0.135) {
    const m11 = (((((-7 / 2816) * m + 5 / 1056) * m - 7 / 2640) * m + 17 / 41580) * m - 1 / 155925) * m;
    const m9 = ((((-5 / 1152) * m + 1 / 144) * m - 1 / 360) * m + 1 / 5670) * m;
    const m7 = ((-m / 112 + 1 / 84) * m - 1 / 315) * m;
    const m5 = (-m / 40 + 1 / 30) * m;
    const m3 = -m / 6;
    const p2 = lphi * lphi;
    return ((((m11 * p2 + m9) * p2 + m7) * p2 + m5) * p2 + m3) * p2 * lphi + lphi;
  }
  let t = Math.tan(lphi);
  let b = Math.sqrt(a);
  // Near odd multiples of pi/2, transform the amplitude.
  if (Math.abs(t) > 10) {
    const e = 1 / (b * t);
    if (Math.abs(e) < 10) {
      const angle = Math.atan(e);
      return complete + m * Math.sin(lphi) * Math.sin(angle) - ellipeinc(angle, m);
    }
  }
  let c = Math.sqrt(m);
  a = 1;
  let d = 1;
  let e = 0;
  let mod = 0;
  while (Math.abs(c / a) > MACHEP) {
    const ratio = b / a;
    lphi = lphi + Math.atan(t * ratio) + mod * Math.PI;
    const denominator = 1 - ratio * t * t;
    if (Math.abs(denominator) > 10 * MACHEP) {
      t = t * (1 + ratio) / denominator;
      mod = Math.trunc((lphi + HALF_PI) / Math.PI);
    } else {
      t = Math.tan(lphi);
      mod = Math.floor((lphi - Math.atan(t)) / Math.PI);
    }
    c = (a - b) / 2;
    const mean = Math.sqrt(a * b);
    a = (a + b) / 2;
    b = mean;
    d += d;
    e += c * Math.sin(lphi);
  }
  return complete / ellpk(1 - m) * ((Math.atan(t) + mod * Math.PI) / (d * a)) + e;
}
