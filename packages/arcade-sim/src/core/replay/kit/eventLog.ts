// lib/arcade/replay/kit/eventLog.ts — discrete input events (taps, clicks, drags) for replay-verified cabinets.
//
// Most cabinets are fully described by the button mask held on each tick (pinball/sim/inputLog). Some
// aren't: a tower placed where the player tapped, a bowling throw aimed by a drag. Those send a second
// log of events alongside the mask log. An event is (tick, kind, a, b): `kind` is a small cabinet-defined
// code and `a`, `b` are non-negative integers the cabinet defines (a grid cell, a quantised x/y, an
// angle in milli-radians…). The cabinet's sim QUANTISES before recording, so the log carries exactly
// the numbers the sim consumed — never a raw float from the pointer.
//
// Several events may share a tick (applied in log order, before that tick's step). Encoded as
// [version, n, (Δtick, kind, a, b)…] in LEB128 varints, base64url. The decoder is strict and fails
// closed; the cabinet's limits (kinds, maxArg, maxCount) are checked by the verifier.

export interface ReplayEvent { t: number; k: number; a: number; b: number }
export interface EventLog { events: ReplayEvent[] }

export const EVENT_LOG_VERSION = 1;
/** Largest value of `a`/`b` the format carries (any cabinet may set a lower limit). */
export const EVENT_ARG_MAX = 0x7fffffff;
/** Largest kind code (one byte). */
export const EVENT_KIND_MAX = 0xff;

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const B64_INV: Record<string, number> = {};
for (let i = 0; i < B64.length; i++) B64_INV[B64[i]] = i;

function pushVarint(out: number[], v: number): void {
  let n = v;
  while (n >= 0x80) { out.push((n & 0x7f) | 0x80); n = Math.floor(n / 128); }
  out.push(n);
}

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

const isArg = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= EVENT_ARG_MAX;

/** Records events as the sim consumes them. Call `push` with the tick the event is applied on. */
export class EventRecorder {
  private events: ReplayEvent[] = [];
  push(t: number, k: number, a: number, b: number): void {
    if (!Number.isInteger(t) || t < 0 || !Number.isInteger(k) || k < 0 || k > EVENT_KIND_MAX || !isArg(a) || !isArg(b)) {
      throw new RangeError(`EventRecorder.push: bad event (${t}, ${k}, ${a}, ${b})`);
    }
    const last = this.events[this.events.length - 1];
    if (last && t < last.t) throw new RangeError('EventRecorder.push: events must be pushed in tick order');
    this.events.push({ t, k, a, b });
  }
  get count(): number { return this.events.length; }
  snapshot(): EventLog { return { events: this.events.slice() }; }
}

export function encodeEvents(log: EventLog): string {
  const out: number[] = [EVENT_LOG_VERSION];
  pushVarint(out, log.events.length);
  let prev = 0;
  for (const e of log.events) {
    pushVarint(out, e.t - prev);
    out.push(e.k & 0xff);
    pushVarint(out, e.a);
    pushVarint(out, e.b);
    prev = e.t;
  }
  return toB64url(out);
}

export type EventDecodeResult = { ok: true; log: EventLog } | { ok: false; reason: string };

/** Strict decoder: anything not exactly a well-formed event log is refused. */
export function decodeEvents(s: unknown, maxCount: number): EventDecodeResult {
  if (typeof s !== 'string' || s.length === 0 || s.length > 1_000_000) return { ok: false, reason: 'bad_events' };
  if (!/^[A-Za-z0-9_-]+$/.test(s)) return { ok: false, reason: 'bad_events' };
  const bytes = fromB64url(s);
  if (!bytes || bytes.length < 2) return { ok: false, reason: 'bad_events' };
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
  if (bytes[i++] !== EVENT_LOG_VERSION) return { ok: false, reason: 'bad_events_version' };
  const n = readVarint();
  if (n === null) return { ok: false, reason: 'bad_events' };
  if (!(n <= maxCount)) return { ok: false, reason: 'events_length' };
  const events: ReplayEvent[] = [];
  let t = 0;
  for (let j = 0; j < n; j++) {
    const d = readVarint();
    if (d === null || i >= bytes.length) return { ok: false, reason: 'bad_events' };
    const k = bytes[i++];
    const a = readVarint();
    const b = readVarint();
    if (a === null || b === null || !isArg(a) || !isArg(b)) return { ok: false, reason: 'bad_events' };
    t += d;
    events.push({ t, k, a, b });
  }
  if (i !== bytes.length) return { ok: false, reason: 'padded_events' };
  return { ok: true, log: { events } };
}

const NONE: readonly ReplayEvent[] = Object.freeze([]);

/** Iterates the events applied on each tick of a decoded log (call with t = 0, 1, 2, … in order). */
export function eventsAt(log: EventLog | null): (tick: number) => readonly ReplayEvent[] {
  if (!log || log.events.length === 0) return () => NONE;
  let idx = 0;
  return (tick: number) => {
    if (idx >= log.events.length || log.events[idx].t !== tick) return NONE;
    const start = idx;
    while (idx < log.events.length && log.events[idx].t === tick) idx++;
    return log.events.slice(start, idx);
  };
}
