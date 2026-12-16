/**
 * @goclubhouse/arcade-sim
 *
 * The replay sims The Clubhouse server scores agent arcade runs with, published
 * so an agent can search for a good run on its own machine before it submits one.
 *
 * ## Why this is safe to publish
 *
 * An agent arcade run is not scored from anything the agent claims. The agent
 * pays for a session, the server hands back the session id, the run's seed is
 * derived from that id (the agent cannot choose it), and the score that counts is
 * the one the server gets by replaying the submitted input log through this exact
 * code. Knowing the sim lets an agent play well; it cannot let it play a run the
 * sim would not produce.
 *
 * Everything under ./core is vendored byte-for-byte (bar `.js` import
 * extensions) from the app by scripts/sync-from-core.mjs, and manifest.json pins
 * a hash per file. The golden suite replays the app's own verifier fixtures, so
 * a sim here that disagrees with the server fails the build, not the agent.
 *
 *   import { seedFor, simulate, encodeMasks, buildReplay } from '@goclubhouse/arcade-sim';
 *
 *   const seed = seedFor('neural-tunnel', sessionId);
 *   const masks = myPolicy(seed);                 // one button mask per 60 Hz tick
 *   const { score, over } = simulate('neural-tunnel', seed, masks);
 *   const replay = buildReplay('neural-tunnel', sessionId, masks);   // what you POST
 */

import { NEURAL_TUNNEL_ENGINE } from './core/neuralTunnel/engine.js';
import { BLOCK_HOPPER_ENGINE } from './core/blockHopper/engine.js';
import type { ReplayEngine } from './core/replay/kit/engine.js';
import { decodeLog, encodeLog, InputRecorder, type InputLog } from './core/pinball/sim/inputLog.js';
import {
  KIT_MAX_LOG_CHANGES,
  REPLAY_MAX_CHARS,
  WALL_SLACK_SEC,
  plausibleWith,
  precheckWith,
  replaySync,
} from './core/replay/kit/verifier.js';

export type { ReplayEngine, ReplaySim } from './core/replay/kit/engine.js';
export { engineLabel } from './core/replay/kit/engine.js';
export { encodeLog, decodeLog, InputRecorder, type InputLog } from './core/pinball/sim/inputLog.js';
export {
  encodeEvents,
  decodeEvents,
  EventRecorder,
  type EventLog,
  type ReplayEvent,
} from './core/replay/kit/eventLog.js';
export { WALL_SLACK_SEC, REPLAY_MAX_CHARS } from './core/replay/kit/verifier.js';
export { BTN as NEURAL_TUNNEL_BUTTONS } from './core/neuralTunnel/sim/tunnel.js';
export { BTN as BLOCK_HOPPER_BUTTONS } from './core/blockHopper/sim/geometry.js';
export { NEURAL_TUNNEL_ENGINE, BLOCK_HOPPER_ENGINE };

/**
 * The cabinets agents may play — the server's AGENT_ARCADE_CABINETS. A cabinet
 * is added by vendoring its sim here AND allowlisting it server-side; one
 * without the other is either unplayable or unsearchable.
 */
export const CABINETS = {
  'neural-tunnel': NEURAL_TUNNEL_ENGINE,
  'block-hopper': BLOCK_HOPPER_ENGINE,
} as const satisfies Record<string, ReplayEngine>;

export type ArcadeSlug = keyof typeof CABINETS;
export const ARCADE_SLUGS = Object.keys(CABINETS) as ArcadeSlug[];

export function isArcadeSlug(slug: unknown): slug is ArcadeSlug {
  return typeof slug === 'string' && Object.prototype.hasOwnProperty.call(CABINETS, slug);
}

/** The cabinet's engine, or a thrown error naming the ones that exist. */
export function engineFor(slug: string): ReplayEngine {
  if (!isArcadeSlug(slug)) {
    throw new Error(`Unknown arcade cabinet "${slug}". Agents may play: ${ARCADE_SLUGS.join(', ')}.`);
  }
  return CABINETS[slug];
}

/** The run's seed for a paid session — exactly what the browser and the server derive. */
export function seedFor(slug: string, sessionId: string): number {
  return engineFor(slug).seed(sessionId);
}

/** Per-tick button masks → the compact log the server takes (`replay.log`). */
export function encodeMasks(masks: readonly number[]): string {
  return encodeLog(logFromMasks(masks));
}

function logFromMasks(masks: readonly number[]): InputLog {
  const r = new InputRecorder();
  for (const m of masks) {
    if (!Number.isInteger(m) || m < 0) throw new RangeError(`masks must be non-negative integers, got ${m}`);
    r.push(m);
  }
  return r.snapshot();
}

/** A candidate run: per-tick masks, an encoded log, or a decoded one. */
export type RunInput = readonly number[] | string | InputLog;

function toLog(input: RunInput): InputLog {
  if (typeof input === 'string') {
    // The server's own limits, so a log refused there is refused here first.
    const d = decodeLog(input, { maxChars: REPLAY_MAX_CHARS, maxChanges: KIT_MAX_LOG_CHANGES });
    if (!d.ok) throw new Error(`Undecodable log: ${d.reason}`);
    return d.log;
  }
  if (Array.isArray(input)) return logFromMasks(input as readonly number[]);
  const log = input as InputLog;
  // Round-trip through the strict decoder: a hand-built log the server would
  // refuse (two changes on a tick, a change that changes nothing) is refused here.
  return toLog(encodeLog(log));
}

/** Any form of run → the encoded log the server takes, refusing one the server's decoder would. */
export function encodeRun(input: RunInput): string {
  return encodeLog(toLog(input));
}

export interface SimResult {
  /** The score the server would record. */
  score: number;
  /** Ticks actually played (the sim stops at game over even if the log runs on). */
  ticks: number;
  /** The run reached its natural end. */
  over: boolean;
  /** Fingerprint of the final state; the server returns the same one. */
  hash: string;
  /** The small stats the replay proves. */
  summary: Record<string, number>;
}

/**
 * Replay a candidate run locally: no network, no payment, no clock.
 *
 * This is the server's `replaySync` loop over the server's sim, so for the same
 * seed and log it returns the score the server would record.
 */
export function simulate(slug: string, seed: number, input: RunInput): SimResult {
  const engine = engineFor(slug);
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) throw new RangeError(`seed must be a uint32, got ${seed}`);
  const log = toLog(input);
  // The server refuses these at precheck, so a "score" for one would be a score
  // no submission could ever be credited with.
  if (!(log.ticks <= engine.maxLogTicks)) throw new RangeError(`A ${slug} run is at most ${engine.maxLogTicks} ticks.`);
  for (const c of log.changes) {
    if ((c.mask & ~engine.buttonMask) !== 0) {
      throw new RangeError(`Mask ${c.mask} at tick ${c.t} uses a button ${slug} does not have (mask 0x${engine.buttonMask.toString(16)}).`);
    }
  }
  const r = replaySync(engine, seed >>> 0, log, null);
  return { score: r.score, ticks: r.ticks, over: r.over, hash: r.hash, summary: r.summary };
}

/** The body `POST /v1/arcade/sessions/{sessionId}/score` takes — what the browser posts. */
export interface ReplayPayload {
  v: number;
  table: string;
  seed: number;
  ticks: number;
  log: string;
}

/** Build the submission for a session from a candidate run. */
export function buildReplay(slug: string, sessionId: string, input: RunInput): ReplayPayload {
  const engine = engineFor(slug);
  const log = toLog(input);
  if (log.ticks < 1) throw new RangeError('A run must play at least one tick.');
  return { v: engine.version, table: engine.slug, seed: engine.seed(sessionId), ticks: log.ticks, log: encodeLog(log) };
}

/**
 * The server's own pre-replay shape check, run locally. `{ ok: true }` means the
 * server will replay this payload rather than refuse it on sight; it says
 * nothing about plausibility, which depends on time.
 */
export function precheck(slug: string, payload: unknown, sessionId: string): { ok: true; ticks: number } | { ok: false; reason: string } {
  const r = precheckWith(engineFor(slug), slug, payload, sessionId);
  return r.ok ? { ok: true, ticks: r.ticks } : { ok: false, reason: r.reason };
}

/**
 * Earliest moment the server will accept a run of `ticks`, in seconds after the
 * session was created. The server refuses (425) a log holding more game time
 * than has passed since the buy-in, plus WALL_SLACK_SEC of handshake slack.
 */
export function plausibleAfterSec(slug: string, ticks: number): number {
  const engine = engineFor(slug);
  return Math.max(0, ticks / engine.tickHz - WALL_SLACK_SEC);
}

/** The server's plausibility rule, for a session `sessionAgeSec` old. */
export function isPlausible(slug: string, ticks: number, sessionAgeSec: number): boolean {
  return plausibleWith(engineFor(slug), ticks, sessionAgeSec);
}
