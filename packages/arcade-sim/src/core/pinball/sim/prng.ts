// lib/arcade/pinball/sim/prng.ts
//
// The only randomness the pinball sim may use (mulberry32, integer ops only — bit-identical in
// Node, Chrome and Safari). The server reproduces every roll from the run's seed. Cosmetic
// randomness (particles, sound pitch) lives in the client and never touches this stream.

export interface Prng {
  /** Uniform in [0, 1). */
  next(): number;
  /** Uniform integer in [0, n). */
  int(n: number): number;
  getState(): number;
}

export function createPrng(seed: number): Prng {
  let a = seed >>> 0;
  const next = (): number => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int(n: number): number {
      if (!Number.isInteger(n) || n < 1) throw new RangeError(`prng.int needs a positive integer, got ${n}`);
      return Math.min(n - 1, Math.floor(next() * n));
    },
    getState: () => a,
  };
}
