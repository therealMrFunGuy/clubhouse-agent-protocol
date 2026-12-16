// lib/arcade/replay/kit/verifier.ts — the generic replay verifier every kit cabinet shares.
//
// THE SCORE THAT COUNTS IS THE REPLAY'S. Same order and policy as v7 pinball, driven by the dispatcher
// in lib/arcade/replay/verify.ts:
//   precheck (pure, before the paid session is consumed) → consume → plausible (the log can't hold
//   more play than the session has existed) → replay (cooperative: yields to the event loop).
// Every check is "unless provably good, refuse".

import { decodeLog, type InputLog, maskAt } from '../../pinball/sim/inputLog.js';
import type { EventSpec, ReplayEngine } from './engine.js';
import { decodeEvents, type EventLog, eventsAt } from './eventLog.js';

/**
 * Longest encoded log (and event log) accepted. An hour of the busiest honest play (a lander pilot
 * feathering thrust, a pointer that never rests) stays well under this; the request is still far below
 * nginx's 50 MB body limit. The keepalive leave-page checkpoint is capped at 60 KB by browsers — a run
 * longer than that is recorded from its final GAME_SCORE instead.
 */
export const REPLAY_MAX_CHARS = 1_000_000;
/** Most button-mask changes one log may hold: one per tick for an hour at 60 Hz. */
export const KIT_MAX_LOG_CHANGES = 60 * 60 * 60;
const KIT_LOG_LIMITS = { maxChars: REPLAY_MAX_CHARS, maxChanges: KIT_MAX_LOG_CHANGES };
/** Real time the log may exceed the session's age by: load/handshake jitter. */
export const WALL_SLACK_SEC = 10;
/** Ticks per cooperative slice. */
export const SLICE_TICKS = 4800;

/** The engine's own slice (ReplayEngine.sliceTicks) when it is an integer in 1..SLICE_TICKS, else SLICE_TICKS. */
export function sliceTicksFor(engine: Pick<ReplayEngine, 'sliceTicks'>): number {
  const s = engine.sliceTicks;
  return typeof s === 'number' && Number.isInteger(s) && s >= 1 && s <= SLICE_TICKS ? s : SLICE_TICKS;
}

export interface BoardRef { day: string; seed: number }
/** Server-side: the true board seed for (slug, UTC day). */
export type BoardSeedFor = (slug: string, day: string) => number;

export type KitPrecheck =
  | { ok: true; seed: number; log: InputLog; events: EventLog | null; ticks: number; board: BoardRef | null }
  | { ok: false; reason: string };

export interface KitVerified {
  score: number; ticks: number; over: boolean; hash: string; cpuMs: number;
  summary: Record<string, number>;
}

/**
 * The cabinet's input pace (EventSpec.maxPerTick / minGap), if it declares one: unless every tick holds at
 * most maxPerTick events and every two events of a kind are at least minGap[kind] ticks apart, false.
 * Events arrive in tick order (the decoder only builds non-decreasing ticks).
 */
export function eventsPaced(spec: EventSpec, log: EventLog): boolean {
  const { maxPerTick, minGap } = spec;
  if (maxPerTick === undefined && minGap === undefined) return true;
  if (maxPerTick !== undefined && !(Number.isInteger(maxPerTick) && maxPerTick >= 1)) return false;
  const last = new Map<number, number>();
  let tick = -1, inTick = 0;
  for (const ev of log.events) {
    if (ev.t !== tick) { tick = ev.t; inTick = 0; }
    inTick++;
    if (maxPerTick !== undefined && inTick > maxPerTick) return false;
    if (minGap !== undefined) {
      const gap = minGap[ev.k] ?? 0;
      if (!(Number.isInteger(gap) && gap >= 0)) return false;
      const prev = last.get(ev.k);
      if (prev !== undefined && !(ev.t - prev >= gap)) return false;
      last.set(ev.k, ev.t);
    }
  }
  return true;
}

/** Pure request-shape checks. Never throws. */
export function precheckWith(engine: ReplayEngine, slug: unknown, replay: unknown, sessionId: unknown, boardSeedFor?: BoardSeedFor): KitPrecheck {
  try {
    if (slug !== engine.slug) return { ok: false, reason: 'not_replay_cabinet' };
    if (typeof sessionId !== 'string' || sessionId.length < 8 || sessionId.length > 128) return { ok: false, reason: 'bad_session' };
    if (!replay || typeof replay !== 'object' || Array.isArray(replay)) return { ok: false, reason: 'no_replay' };
    const r = replay as Record<string, unknown>;
    if (r.v !== engine.version) return { ok: false, reason: 'bad_version' };
    if (r.table !== engine.slug) return { ok: false, reason: 'table_mismatch' };
    const seed = engine.seed(sessionId);
    if (!Number.isInteger(seed) || r.seed !== seed) return { ok: false, reason: 'seed_mismatch' };
    if (typeof r.log !== 'string' || r.log.length === 0 || r.log.length > REPLAY_MAX_CHARS) return { ok: false, reason: 'bad_log' };
    const d = decodeLog(r.log, KIT_LOG_LIMITS);
    if (!d.ok) return { ok: false, reason: d.reason };
    if (!(d.log.ticks <= engine.maxLogTicks)) return { ok: false, reason: 'log_length' };
    // Only this cabinet's buttons: a bit the sim never reads would be a "change" that changes nothing.
    for (const c of d.log.changes) if ((c.mask & ~engine.buttonMask) !== 0) return { ok: false, reason: 'bad_log' };
    if (r.ticks !== d.log.ticks) return { ok: false, reason: 'tick_mismatch' };

    let events: EventLog | null = null;
    if (r.events !== undefined) {
      const spec = engine.events;
      if (!spec) return { ok: false, reason: 'unexpected_events' };
      if (typeof r.events !== 'string' || r.events.length > REPLAY_MAX_CHARS) return { ok: false, reason: 'bad_events' };
      const e = decodeEvents(r.events, spec.maxCount);
      if (!e.ok) return { ok: false, reason: e.reason };
      for (const ev of e.log.events) {
        if (!(ev.t < d.log.ticks)) return { ok: false, reason: 'bad_events' };
        if (!(ev.k < spec.kinds) || !(ev.a <= spec.maxArg) || !(ev.b <= spec.maxArg)) return { ok: false, reason: 'bad_events' };
        if (spec.maxArgB !== undefined && !(ev.b <= spec.maxArgB)) return { ok: false, reason: 'bad_events' };
      }
      if (!eventsPaced(spec, e.log)) return { ok: false, reason: 'events_rate' };
      events = e.log;
    }
    let board: BoardRef | null = null;
    if (engine.board) {
      const b = r.board as Record<string, unknown> | undefined;
      if (!b || typeof b !== 'object' || Array.isArray(b)) return { ok: false, reason: 'no_board' };
      if (typeof b.day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(b.day) || !Number.isInteger(b.seed)) return { ok: false, reason: 'bad_board' };
      // Only the server knows the true board seed; with no way to check it, refuse.
      if (!boardSeedFor) return { ok: false, reason: 'board_unverifiable' };
      if (boardSeedFor(engine.slug, b.day) !== b.seed) return { ok: false, reason: 'board_mismatch' };
      board = { day: b.day, seed: b.seed as number };
    } else if (r.board !== undefined) {
      return { ok: false, reason: 'unexpected_board' };
    }
    return { ok: true, seed, log: d.log, events, ticks: d.log.ticks, board };
  } catch {
    return { ok: false, reason: 'precheck_error' };
  }
}

/**
 * A daily-board run's board must be the one dealt between the buy-in and the submission: the UTC day of
 * the buy-in, or of now (a run bought just before midnight may load the next day's board). Unless provably
 * one of those, false. Runs without a board pass.
 */
export function boardDayOk(board: BoardRef | null | undefined, sessionAgeSec: number, nowMs: number = Date.now()): boolean {
  if (!board) return true;
  if (!Number.isFinite(sessionAgeSec) || !(sessionAgeSec >= 0) || !Number.isFinite(nowMs)) return false;
  const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  return board.day === day(nowMs - sessionAgeSec * 1000) || board.day === day(nowMs);
}

/** The log can't hold more play than real time since the buy-in. Unless provably within, false. */
export function plausibleWith(engine: ReplayEngine, ticks: number, sessionAgeSec: number): boolean {
  if (!Number.isFinite(ticks) || !Number.isFinite(sessionAgeSec)) return false;
  if (!(ticks > 0) || !(sessionAgeSec >= 0)) return false;
  return ticks / engine.tickHz <= sessionAgeSec + WALL_SLACK_SEC;
}

const yieldToLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Synchronous replay (tests, the page's self-check). Same loop as the server's. */
export function replaySync(engine: ReplayEngine, seed: number, log: InputLog, events: EventLog | null = null, boardSeed?: number): Omit<KitVerified, 'cpuMs'> {
  const sim = engine.create(seed, boardSeed);
  const at = maskAt(log);
  const ev = eventsAt(events);
  let t = 0;
  for (; t < log.ticks && !sim.isOver; t++) sim.step(at(t), ev(t));
  return finish(sim, t);
}

function finish(sim: ReturnType<ReplayEngine['create']>, t: number): Omit<KitVerified, 'cpuMs'> {
  const score = sim.score;
  if (!Number.isSafeInteger(score) || score < 0) throw new Error(`replay produced a non-integer score ${score}`);
  return { score, ticks: t, over: sim.isOver, hash: sim.hash(), summary: sim.summary() };
}

/** Replays the run, yielding to the event loop between slices. Throws only on an engine bug. */
export async function replayCooperativeWith(engine: ReplayEngine, seed: number, log: InputLog, events: EventLog | null, boardSeed?: number): Promise<KitVerified> {
  const t0all = Date.now();
  const sim = engine.create(seed, boardSeed);
  let cpu = Date.now() - t0all;
  const at = maskAt(log);
  const ev = eventsAt(events);
  const slice = sliceTicksFor(engine);
  let t = 0;
  while (t < log.ticks && !sim.isOver) {
    const t0 = Date.now();
    const end = Math.min(log.ticks, t + slice);
    for (; t < end && !sim.isOver; t++) sim.step(at(t), ev(t));
    cpu += Date.now() - t0;
    if (t < log.ticks && !sim.isOver) await yieldToLoop();
  }
  return { ...finish(sim, t), cpuMs: cpu };
}
