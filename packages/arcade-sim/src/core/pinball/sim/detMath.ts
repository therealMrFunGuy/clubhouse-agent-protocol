// lib/arcade/pinball/sim/detMath.ts
//
// Trig for the pinball simulation, built so every JS engine produces the same bits.
//
// ⚠️ THE SERVER REPLAYS EVERY PAID RUN. V8 (Chrome, Node) and JavaScriptCore (Safari, every
// iPhone browser) do not agree on the last bit of the built-in sin/cos/atan2/hypot/pow — the spec
// lets each engine choose its approximation. Pinball is chaotic: one flipped bit in a flipper
// angle becomes a different bounce a few bumpers later, and an honest run replays to a different
// game. So the sim never calls them. It uses:
//   - sinr/cosr below: range reduction + a Taylor series in `+ - * /` only (IEEE-754 requires those
//     to be correctly rounded, so every engine gets identical results);
//   - Math.sqrt (also correctly rounded), Math.floor/round/abs/min/max/imul — exact everywhere.
// Banned in sim/: Math.sin, Math.cos, Math.tan, Math.atan, Math.atan2, Math.hypot, Math.pow, `**`
// with a non-integer exponent, Math.exp, Math.log, Math.random, Date, performance.now.
// A test greps sim/ and tables/ for them.

export const PI = 3.141592653589793;
export const HALF_PI = 1.5707963267948966;
export const TWO_PI = 6.283185307179586;
const INV_HALF_PI = 0.6366197723675814;

/** sin(r) for |r| <= pi/4, Taylor to r^17: error far below one ulp of the result. */
function sinPoly(r: number): number {
  const r2 = r * r;
  let term = r;
  let sum = r;
  for (let k = 1; k <= 8; k++) {
    term = (-term * r2) / ((2 * k) * (2 * k + 1));
    sum += term;
  }
  return sum;
}

/** cos(r) for |r| <= pi/4, Taylor to r^16. */
function cosPoly(r: number): number {
  const r2 = r * r;
  let term = 1;
  let sum = 1;
  for (let k = 1; k <= 8; k++) {
    term = (-term * r2) / ((2 * k - 1) * (2 * k));
    sum += term;
  }
  return sum;
}

/** Deterministic sine of an angle in radians. Accurate for |x| < 1e4 (the sim stays within ±20). */
export function sinr(x: number): number {
  const k = Math.floor(x * INV_HALF_PI + 0.5);
  const r = x - k * HALF_PI;
  switch (k & 3) {
    case 0: return sinPoly(r);
    case 1: return cosPoly(r);
    case 2: return 0 - sinPoly(r);
    default: return 0 - cosPoly(r);
  }
}

/** Deterministic cosine of an angle in radians. */
export function cosr(x: number): number {
  const k = Math.floor(x * INV_HALF_PI + 0.5);
  const r = x - k * HALF_PI;
  switch (k & 3) {
    case 0: return cosPoly(r);
    case 1: return 0 - sinPoly(r);
    case 2: return 0 - cosPoly(r);
    default: return sinPoly(r);
  }
}

/** Degrees → radians with a literal factor (authoring helper). */
export function deg(d: number): number {
  return d * 0.017453292519943295;
}

export function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}
