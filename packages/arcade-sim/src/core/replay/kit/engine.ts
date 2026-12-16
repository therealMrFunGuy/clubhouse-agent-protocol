// lib/arcade/replay/kit/engine.ts — what a cabinet must provide to have its scores proved by replay.
//
// A cabinet's game logic lives in lib/arcade/<cabinet>/sim as a fixed-tick, seeded, deterministic
// simulation. The page runs it and draws it; the server runs the very same code over the recorded
// inputs and records the score IT produces. This file is the contract between the two and the
// generic verifier (./verifier.ts). Everything in a sim must produce identical bits in Node, Chrome,
// Firefox and Safari — see lib/arcade/pinball/sim/detMath.ts for the rules (no Math.sin/cos/tan/
// atan2/hypot/pow/exp/log/random, no Date/performance.now; use detMath + createPrng).

import type { ReplayEvent } from './eventLog.js';

export type { ReplayEvent };

/** One run of a cabinet's game, advanced one fixed tick at a time. */
export interface ReplaySim {
  /**
   * Advance one tick. `mask` is the button mask held this tick (only the cabinet's buttonMask bits);
   * `events` are the discrete events applied on this tick, in log order (empty for most ticks and for
   * cabinets without events).
   */
  step(mask: number, events: readonly ReplayEvent[]): void;
  /** The run has reached its natural end (no further input can change the score). */
  readonly isOver: boolean;
  /** The score so far: a non-negative safe integer. */
  readonly score: number;
  /** Short fingerprint of the run's state (cross-engine determinism checks and support). */
  hash(): string;
  /** Small numeric stats the replay proves (written with the score; replaces the client's own). */
  summary(): Record<string, number>;
}

export interface EventSpec {
  /** Kinds are 0..kinds-1. */
  kinds: number;
  /** Largest `a`/`b` value any event may carry. */
  maxArg: number;
  /**
   * Optional: a tighter limit for `b` alone (default maxArg). For cabinets whose two event fields have different
   * ranges (Full Heist: a = heading 0..1023, b = stick magnitude 0..15), so a `b` no real input makes is refused
   * at precheck rather than replayed.
   */
  maxArgB?: number;
  /** Most events one run may contain. */
  maxCount: number;
  /** Optional: most events one tick may carry (the verifier refuses a log with more: 'events_rate'). */
  maxPerTick?: number;
  /**
   * Optional, by kind: fewest ticks between two events of that kind (the verifier refuses a log with two
   * closer together: 'events_rate'). For cabinets whose sim only accepts input at a human pace, so a log
   * an honest page could never record is refused rather than replayed.
   */
  minGap?: readonly number[];
}

export interface ReplayEngine {
  /** The cabinet slug (game_slug in arcade_scores, `table` in the replay payload). */
  slug: string;
  /** Integer version of the sim; bump it whenever a change would re-score an old log. */
  version: number;
  /** Ticks per second of game time. */
  tickHz: number;
  /** The button bits the sim reads; any other bit in the log is refused. */
  buttonMask: number;
  /** No honest run's log is longer than this (ticks). */
  maxLogTicks: number;
  /** The run's seed for a paid session (see seedFromSession below). */
  seed(sessionId: string): number;
  /** Present only for cabinets that record discrete events (taps, drags). */
  events?: EventSpec;
  /**
   * Daily-board cabinets: the layout is the cabinet's shared board for a UTC day (GET
   * /api/arcade/daily-seed, lib/arcade/dailySeed.ts) and only the run's own randomness comes from the
   * session. The replay carries `board: { day, seed }`; the server recomputes the seed for that day and
   * requires the day to be the buy-in's or the submission's UTC day.
   */
  board?: true;
  /**
   * Optional: ticks the server replays between yields to the event loop (default: the verifier's SLICE_TICKS).
   * A sim whose tick is expensive sets fewer, so no slice holds the loop long (Briefcase Run: Full Heist steps
   * the 3D Briefcase Run sim, up to ~58 us a tick). Unless an integer in 1..SLICE_TICKS, the default.
   */
  sliceTicks?: number;
  /**
   * Optional: a PESSIMISTIC replay cost per tick in microseconds, headroom included, for the scores route's
   * replay budget (lib/arcade/replay/replayBudget.ts). Default DEFAULT_REPLAY_US_PER_TICK (cheap 2D sims).
   */
  replayCostUsPerTick?: number;
  /** A fresh run for `seed` (and, for a daily-board cabinet, that day's `boardSeed`). */
  create(seed: number, boardSeed?: number): ReplaySim;
}

/** `slug-vN`: written to arcade_scores.replay_engine for every row this engine proved. */
export function engineLabel(e: Pick<ReplayEngine, 'slug' | 'version'>): string {
  return `${e.slug}-v${e.version}`;
}

/**
 * A run's seed comes from the paid session: the wrapper hands the game its session id (RUN_SESSION),
 * the game seeds itself with this, and the server recomputes it from the session it consumes — the
 * player can't pick a seed. FNV-1a over UTF-16 code units, integer ops only. The per-cabinet prefix
 * (use `<slug>-v1:`) keeps cabinets' seeds independent for the same session id.
 */
export function seedFromSession(prefix: string, sessionId: string): number {
  const s = `${prefix}${sessionId}`;
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** 32-bit FNV-1a over a list of numbers (each folded as its int32 and its fractional bits). For sims' hash(). */
export function hashNumbers(values: readonly number[]): string {
  let h = 0x811c9dc5;
  const mix = (n: number) => { h ^= n & 0xff; h = Math.imul(h, 0x01000193) >>> 0; h ^= (n >>> 8) & 0xff; h = Math.imul(h, 0x01000193) >>> 0; h ^= (n >>> 16) & 0xff; h = Math.imul(h, 0x01000193) >>> 0; h ^= (n >>> 24) & 0xff; h = Math.imul(h, 0x01000193) >>> 0; };
  for (const v of values) {
    const x = Number.isFinite(v) ? v : 0;
    const whole = Math.floor(x);
    mix(whole | 0);
    mix(Math.floor((x - whole) * 4294967296) | 0);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}
