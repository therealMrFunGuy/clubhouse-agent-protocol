// lib/arcade/replay/kit/detMath.ts — deterministic math for every kit cabinet's sim.
//
// ⚠️ The server replays every paid run. V8 (Chrome, Node), SpiderMonkey (Firefox) and JavaScriptCore
// (Safari) may disagree on the last bit of Math.sin/cos/tan/atan/atan2/hypot/pow/exp/log, so a sim
// never calls them. Use these instead. They are built from + - * / and Math.sqrt only, which IEEE-754
// requires to be correctly rounded, so every engine gets identical bits. Math.floor/ceil/round/trunc/
// abs/min/max/sign/imul/sqrt are exact everywhere and are fine to use directly.
// Banned in any sim/ folder (each cabinet's test greps for them): Math.sin, Math.cos, Math.tan,
// Math.asin, Math.acos, Math.atan, Math.atan2, Math.hypot, Math.pow, `**` with a non-integer exponent,
// Math.exp, Math.log*, Math.cbrt, Math.random, Date, performance.now.
export { PI, HALF_PI, TWO_PI, sinr, cosr, deg, clamp } from '../../pinball/sim/detMath.js';
export { createPrng, type Prng } from '../../pinball/sim/prng.js';
import { HALF_PI, PI } from '../../pinball/sim/detMath.js';

/** atan(x) for any x: fold to |x| <= 1, three argument-halvings, then the series (|x| <= ~0.1). */
export function atanr(x: number): number {
  if (x !== x) return NaN;
  if (x === Infinity) return HALF_PI;
  if (x === -Infinity) return -HALF_PI;
  const neg = x < 0;
  let v = neg ? -x : x;
  // Above 1, use atan(v) = π/2 − atan(1/v) (also keeps v² from overflowing).
  const flip = v > 1;
  if (flip) v = 1 / v;
  let k = 1;
  // atan(v) = 2·atan(v / (1 + sqrt(1 + v²))): three halvings bring any v into the series' fast range.
  for (let i = 0; i < 3; i++) { v = v / (1 + Math.sqrt(1 + v * v)); k *= 2; }
  const v2 = v * v;
  let term = v, sum = v;
  for (let n = 1; n <= 12; n++) { term = -term * v2; sum += term / (2 * n + 1); }
  const r = flip ? HALF_PI - sum * k : sum * k;
  return neg ? -r : r;
}

/** atan2(y, x), same quadrant rules as Math.atan2 for finite inputs (atan2(0, 0) = 0). */
export function atan2r(y: number, x: number): number {
  if (x > 0) return atanr(y / x);
  if (x < 0) return y >= 0 ? atanr(y / x) + PI : atanr(y / x) - PI;
  if (y > 0) return HALF_PI;
  if (y < 0) return -HALF_PI;
  return 0;
}

/** sqrt(x² + y²). (Math.hypot is not guaranteed correctly rounded; this is.) */
export function hypotr(x: number, y: number): number {
  return Math.sqrt(x * x + y * y);
}

/** b^n for an integer exponent n, by repeated multiplication (Math.pow and ** aren't exact). */
export function powi(b: number, n: number): number {
  if (!Number.isInteger(n)) throw new RangeError(`powi needs an integer exponent, got ${n}`);
  let r = 1, base = b, e = Math.abs(n);
  while (e > 0) { if (e & 1) r *= base; base *= base; e = Math.floor(e / 2); }
  return n < 0 ? 1 / r : r;
}
