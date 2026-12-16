// lib/arcade/pinball/sim/inputLog.ts
//
// A run is (table, seed, input log). The log records the button mask the sim consumed on every
// tick, as a list of changes: (ticks since previous change, new mask). Encoded as LEB128 varints,
// then base64url. A 10-minute game is a few KB. The decoder is strict and fails closed.

/** Button bits. The sim reads ONLY these. */
export const BTN = {
  LEFT: 1 << 0,      // left flipper(s)
  RIGHT: 1 << 1,     // right flipper(s)
  PLUNGER: 1 << 2,   // hold to pull the plunger back, release to launch
  NUDGE_L: 1 << 3,   // shove the cabinet (edge-triggered)
  NUDGE_R: 1 << 4,
  NUDGE_UP: 1 << 5,
  ACTION: 1 << 6,    // launch button (auto-plunger when lit), skip bonus count
} as const;
export const BTN_ALL = 0x7f;

export const LOG_VERSION = 1;
/** Hard ceiling on ticks a run may contain (60 min at 120 Hz). */
export const MAX_LOG_TICKS = 120 * 60 * 60;
/** Hard ceiling on the number of changes (an absurd 25 changes per second for the whole hour). */
export const MAX_LOG_CHANGES = 25 * 60 * 60;

export interface InputLog {
  /** Total ticks played. */
  ticks: number;
  /** Changes in tick order: at tick `t` (0-based) the mask becomes `mask`. */
  changes: { t: number; mask: number }[];
}

/** Records the mask per tick and emits the compact log. */
export class InputRecorder {
  private changes: { t: number; mask: number }[] = [];
  private last = 0;
  private ticks = 0;
  /** Call once per sim tick with the mask the sim is about to consume. */
  push(mask: number): void {
    const m = mask & BTN_ALL;
    if (m !== this.last) {
      this.changes.push({ t: this.ticks, mask: m });
      this.last = m;
    }
    this.ticks++;
  }
  get tickCount(): number {
    return this.ticks;
  }
  snapshot(): InputLog {
    return { ticks: this.ticks, changes: this.changes.slice() };
  }
}

function pushVarint(out: number[], v: number): void {
  let n = v;
  while (n >= 0x80) {
    out.push((n & 0x7f) | 0x80);
    n = Math.floor(n / 128);
  }
  out.push(n);
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const B64_INV: Record<string, number> = {};
for (let i = 0; i < B64.length; i++) B64_INV[B64[i]] = i;

function toB64url(bytes: number[]): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i], b1 = bytes[i + 1], b2 = bytes[i + 2];
    s += B64[b0 >> 2];
    s += B64[((b0 & 3) << 4) | ((b1 ?? 0) >> 4)];
    if (b1 !== undefined) s += B64[((b1 & 15) << 2) | ((b2 ?? 0) >> 6)];
    if (b2 !== undefined) s += B64[b2 & 63];
  }
  return s;
}

function fromB64url(s: string): number[] | null {
  if (s.length % 4 === 1) return null;
  const out: number[] = [];
  for (let i = 0; i < s.length; i += 4) {
    const c = [s[i], s[i + 1], s[i + 2], s[i + 3]].map((ch) => (ch === undefined ? -1 : (B64_INV[ch] ?? -2)));
    if (c.some((v) => v === -2)) return null;
    out.push((c[0] << 2) | (c[1] >> 4));
    if (c[2] >= 0) out.push(((c[1] & 15) << 4) | (c[2] >> 2));
    if (c[3] >= 0) out.push(((c[2] & 3) << 6) | c[3]);
  }
  return out;
}

export function encodeLog(log: InputLog): string {
  const out: number[] = [LOG_VERSION];
  pushVarint(out, log.ticks);
  pushVarint(out, log.changes.length);
  let prev = 0;
  for (const c of log.changes) {
    pushVarint(out, c.t - prev);
    out.push(c.mask & BTN_ALL);
    prev = c.t;
  }
  return toB64url(out);
}

export type DecodeResult = { ok: true; log: InputLog } | { ok: false; reason: string };

export interface LogLimits { maxChars: number; maxChanges: number }
/** Pinball v7's limits (the default). Replay-kit cabinets pass their own (lib/arcade/replay/kit/verifier.ts). */
export const PINBALL_LOG_LIMITS: LogLimits = { maxChars: 200_000, maxChanges: MAX_LOG_CHANGES };

/** Strict decoder: anything not exactly a well-formed log is refused. */
export function decodeLog(s: unknown, limits: LogLimits = PINBALL_LOG_LIMITS): DecodeResult {
  if (typeof s !== 'string' || s.length === 0 || s.length > limits.maxChars) return { ok: false, reason: 'bad_log' };
  if (!/^[A-Za-z0-9_-]+$/.test(s)) return { ok: false, reason: 'bad_log' };
  const bytes = fromB64url(s);
  if (!bytes || bytes.length < 3) return { ok: false, reason: 'bad_log' };
  let i = 0;
  const readVarint = (): number | null => {
    let v = 0, mul = 1;
    for (let k = 0; k < 5; k++) {
      if (i >= bytes.length) return null;
      const b = bytes[i++];
      v += (b & 0x7f) * mul;
      if ((b & 0x80) === 0) return v;
      mul *= 128;
    }
    return null;
  };
  if (bytes[i++] !== LOG_VERSION) return { ok: false, reason: 'bad_log_version' };
  const ticks = readVarint();
  const n = readVarint();
  if (ticks === null || n === null) return { ok: false, reason: 'bad_log' };
  if (ticks < 1 || ticks > MAX_LOG_TICKS) return { ok: false, reason: 'log_length' };
  if (n > limits.maxChanges) return { ok: false, reason: 'log_length' };
  const changes: { t: number; mask: number }[] = [];
  let t = 0, last = 0;
  for (let k = 0; k < n; k++) {
    const d = readVarint();
    if (d === null || i >= bytes.length) return { ok: false, reason: 'bad_log' };
    const mask = bytes[i++];
    if ((mask & ~BTN_ALL) !== 0) return { ok: false, reason: 'bad_log' };
    if (k > 0 && d === 0) return { ok: false, reason: 'bad_log' }; // two changes on one tick
    t += d;
    if (t >= ticks) return { ok: false, reason: 'bad_log' };
    if (mask === last) return { ok: false, reason: 'padded_log' }; // a "change" that changes nothing
    changes.push({ t, mask });
    last = mask;
  }
  if (i !== bytes.length) return { ok: false, reason: 'padded_log' };
  return { ok: true, log: { ticks, changes } };
}

/** Iterates the mask for each tick of a decoded log. */
export function maskAt(log: InputLog): (tick: number) => number {
  let idx = 0, mask = 0;
  return (tick: number) => {
    while (idx < log.changes.length && log.changes[idx].t <= tick) {
      mask = log.changes[idx].mask;
      idx++;
    }
    return mask;
  };
}
