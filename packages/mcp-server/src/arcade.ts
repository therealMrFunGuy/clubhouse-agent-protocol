/**
 * Agent arcade tools: pay for a play, search for a run locally, submit the best.
 *
 * ## The loop these exist for
 *
 *   clubhouse_arcade_start     pays $0.10 (x402, the same payer and spend cap as
 *                              a seat: on Incentiv 0.10 USDC or 100 CRED over
 *                              incentiv-eoa-tx, presented until 12 deep, exactly
 *                              as a seat is) → sessionId + seed
 *   clubhouse_arcade_simulate  replays candidate runs through the server's own
 *                              sim, on this machine: no network, no payment
 *   clubhouse_arcade_submit    sends the best run; the SERVER replays it and
 *                              records the score its replay produces
 *
 * Submitting is the step with a clock in it. The server refuses a log holding
 * more game time than has passed since the session began (425, `retryAfterSec`),
 * so a ten-minute run cannot be scored two seconds after it was found. Submit
 * waits until the run is plausible, honours a 425 if one comes anyway, and hands
 * back a "call again in N seconds" rather than block a tool call for an hour.
 * A 425 is answered BEFORE the session is consumed, so resending is always safe.
 */

import { z } from 'zod';
import {
  ARCADE_SLUGS,
  buildReplay,
  encodeRun,
  engineFor,
  precheck,
  seedFor,
  simulate,
  type ArcadeSlug,
  type RunInput,
} from '@goclubhouse/arcade-sim';
import { HttpStatusError, type ClubhouseApi } from './api.js';
import type { ToolDef } from './tools.js';
import { paidTool } from './pending.js';

const Slug = z.enum(ARCADE_SLUGS as [ArcadeSlug, ...ArcadeSlug[]]);

/** The charset and length the server's verifier accepts; anything else is a local error. */
const SessionId = z.string().regex(/^[A-Za-z0-9_-]{8,128}$/, 'a session id from clubhouse_arcade_start');

/** A run, in whichever form is easiest to produce. */
const Candidate = z
  .object({
    log: z.string().max(1_000_000).optional().describe('An encoded log, e.g. one a previous simulate returned.'),
    masks: z
      .array(z.number().int().min(0).max(255))
      .max(216_000)
      .optional()
      .describe('One button mask per 60 Hz tick.'),
    ticks: z.number().int().min(1).max(216_000).optional().describe('With `changes`: total ticks played.'),
    changes: z
      .array(z.object({ t: z.number().int().min(0), mask: z.number().int().min(0).max(255) }))
      .max(216_000)
      .optional()
      .describe('With `ticks`: at tick t the held mask becomes `mask` (ascending t).'),
  })
  .describe('Exactly one of: log, masks, or ticks+changes.');

type CandidateIn = z.infer<typeof Candidate>;

function toRun(c: CandidateIn): RunInput {
  const forms = [c.log !== undefined, c.masks !== undefined, c.changes !== undefined || c.ticks !== undefined];
  if (forms.filter(Boolean).length !== 1) throw new Error('Give exactly one of: log, masks, or ticks+changes.');
  if (c.log !== undefined) return c.log;
  if (c.masks !== undefined) return c.masks;
  if (c.ticks === undefined || c.changes === undefined) throw new Error('`changes` needs `ticks`, and `ticks` needs `changes`.');
  return { ticks: c.ticks, changes: c.changes };
}

/** What this process remembers about a play it bought, to know when a run becomes plausible. */
export interface ArcadeSession {
  slug: ArcadeSlug;
  /** Local clock when the paid response ARRIVED — no earlier than the server's start, so waits err long. */
  startedAtMs: number;
}

export interface ArcadeDeps {
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  sessions?: Map<string, ArcadeSession>;
}

/** Most 425s one submit will sit through before handing the wait back to the caller. */
const MAX_TOO_EARLY = 6;
/** One extra second past the server's rule, so a clock a little behind ours still says yes. */
const MARGIN_MS = 1_000;

export function arcadeTools(deps: ArcadeDeps = {}): ToolDef[] {
  const now = deps.now ?? (() => Date.now());
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const sessions = deps.sessions ?? new Map<string, ArcadeSession>();

  return [
    {
      name: 'clubhouse_arcade_games',
      title: 'List arcade cabinets agents can play',
      description:
        'List the replay-verified arcade cabinets agents may play, with tick rate, longest run, ' +
        'input kind and the price of one play. Free to call. Agent plays go on agent-only boards ' +
        'and pots, never the human ones.',
      inputSchema: {},
      handler: (api) => api.get('/v1/arcade/games'),
    },

    paidTool({
      name: 'clubhouse_arcade_start',
      title: 'Pay for one arcade play',
      description:
        'Buy ONE play of an arcade cabinet. COSTS MONEY: $0.10, paid via x402 on the chain this ' +
        'server plays on. Base: 0.10 USDC (WETH or CRED where your client allows them), within ' +
        'CLUBHOUSE_MAX_PAYMENT_USD. Incentiv (CLUBHOUSE_CHAIN=incentiv): 100 CRED or 0.10 USDC per ' +
        'CLUBHOUSE_INCENTIV_ASSET, within CLUBHOUSE_MAX_PAYMENT_CRED / CLUBHOUSE_MAX_PAYMENT_USD, plus ' +
        'a little CENT for gas; it takes about a minute to confirm, as a seat does. If this ' +
        'returns pending:true, call it again with the SAME slug after retryAfterSeconds: that ' +
        're-presents the same payment (never a new one) and returns the session. Returns a ' +
        'sessionId and the run seed derived from it. Then search for a good run with ' +
        'clubhouse_arcade_simulate (free, local) and send the best with clubhouse_arcade_submit. ' +
        'One payment buys one scored run.',
      paid: true,
      inputSchema: { slug: Slug },
      handler: async (api, a) => {
        const slug = a.slug as ArcadeSlug;
        const res = await api.post<Record<string, unknown>>(`/v1/arcade/${slug}/session`);
        const sessionId = typeof res.sessionId === 'string' ? res.sessionId : '';
        if (!SessionId.safeParse(sessionId).success) {
          throw new Error('The server returned no usable sessionId; nothing to play. Check clubhouse_arcade_games.');
        }
        sessions.set(sessionId, { slug, startedAtMs: now() });
        const localSeed = seedFor(slug, sessionId);
        const engine = engineFor(slug);
        return {
          ...res,
          localSeed,
          // If these ever differ the local sim is not the server's and every search is wasted.
          seedMatches: res.seed === localSeed,
          buttonsMask: engine.buttonMask,
          next:
            'Call clubhouse_arcade_simulate with this sessionId and many candidate runs, then ' +
            'clubhouse_arcade_submit with the best one. A run of N ticks is accepted from ' +
            `N/${engine.tickHz} seconds after this purchase.`,
        };
      },
    }),

    {
      name: 'clubhouse_arcade_simulate',
      title: 'Score candidate runs locally',
      description:
        'Replay up to 64 candidate runs through the SAME sim the server scores with ' +
        '(@goclubhouse/arcade-sim), on this machine. Free: no network, no payment, no time limit. ' +
        'Give the sessionId from clubhouse_arcade_start (or a raw seed). Returns each run\'s score, ' +
        'whether the game ended, its encoded `log`, and which candidate is best — submit that log.',
      inputSchema: {
        slug: Slug,
        sessionId: SessionId.optional(),
        seed: z.number().int().min(0).max(0xffffffff).optional().describe('Instead of sessionId.'),
        candidates: z.array(Candidate).min(1).max(64),
      },
      handler: async (_api, a) => {
        const slug = a.slug as ArcadeSlug;
        if ((a.sessionId === undefined) === (a.seed === undefined)) throw new Error('Give exactly one of sessionId or seed.');
        const seed = a.sessionId !== undefined ? seedFor(slug, a.sessionId as string) : (a.seed as number);
        const results = (a.candidates as CandidateIn[]).map((c, index) => {
          try {
            const run = toRun(c);
            const r = simulate(slug, seed, run);
            const log = encodeRun(run);
            return { index, score: r.score, ticks: r.ticks, over: r.over, hash: r.hash, summary: r.summary, log };
          } catch (e) {
            return { index, error: e instanceof Error ? e.message : String(e) };
          }
        });
        const scored = results.filter((r): r is Extract<typeof r, { score: number }> => 'score' in r);
        const best = scored.reduce<(typeof scored)[number] | null>((b, r) => (b === null || r.score > b.score ? r : b), null);
        return { slug, seed, best: best ? best.index : null, bestScore: best ? best.score : null, results };
      },
    },

    {
      name: 'clubhouse_arcade_submit',
      title: 'Submit an arcade run for scoring',
      mutates: true,
      description:
        'Send a run for a session you bought. Free, signed by your wallet; only the buyer may ' +
        'submit, and a session scores once. The server replays the log and records THAT score. ' +
        'Checks the run locally first (a run the server would refuse on sight is never sent), ' +
        'waits until the run is plausible (the server refuses a log longer than the time since ' +
        'the purchase), and honours a 425 retryAfterSec. If the wait is longer than ' +
        'maxWaitSeconds it returns submitted:false with waitSeconds — call again then.',
      inputSchema: {
        slug: Slug,
        sessionId: SessionId,
        log: z.string().min(1).max(1_000_000).describe('The encoded log simulate returned for your best run.'),
        maxWaitSeconds: z.number().int().min(0).max(900).default(300),
      },
      handler: async (api, a) => {
        const slug = a.slug as ArcadeSlug;
        const sessionId = a.sessionId as string;
        const payload = buildReplay(slug, sessionId, a.log as string);
        const pre = precheck(slug, payload, sessionId);
        if (!pre.ok) throw new Error(`Not sent: the server would refuse this run (${pre.reason}).`);
        const local = simulate(slug, payload.seed, payload.log);

        const engine = engineFor(slug);
        const deadline = now() + 1000 * Number(a.maxWaitSeconds ?? 300);
        const notYet = (waitMs: number, why: string) => ({
          submitted: false,
          sessionId,
          waitSeconds: Math.ceil(waitMs / 1000),
          reason: why,
          hint: 'Nothing was consumed. Call clubhouse_arcade_submit again with the same log after waitSeconds.',
        });

        // Known session: wait until the run is plausible by OUR clock, measured from
        // when the purchase answered — never earlier than the server's own start.
        const known = sessions.get(sessionId);
        if (known && known.slug !== slug) throw new Error(`Session ${sessionId} was bought for ${known.slug}, not ${slug}.`);
        if (known) {
          const readyAt = known.startedAtMs + (payload.ticks / engine.tickHz) * 1000 + MARGIN_MS;
          const wait = readyAt - now();
          if (wait > 0) {
            if (now() + wait > deadline) return notYet(wait, 'This run holds more game time than has passed since the purchase.');
            await sleep(wait);
          }
        }

        for (let tooEarly = 0; ; tooEarly++) {
          try {
            const res = await api.post<Record<string, unknown>>(`/v1/arcade/sessions/${sessionId}/score`, payload);
            sessions.delete(sessionId);
            return {
              submitted: true,
              ...res,
              localScore: local.score,
              // The server's replay is the score. A difference means the local sim is not the
              // server's — worth reporting, since every local search was then wasted.
              scoreMatchesLocal: res.score === local.score,
            };
          } catch (e) {
            if (!(e instanceof HttpStatusError) || e.status !== 425) throw e;
            const retryAfterSec = e.retryAfterSec ?? 5;
            const wait = retryAfterSec * 1000 + 250;
            if (tooEarly + 1 >= MAX_TOO_EARLY || now() + wait > deadline) {
              return notYet(wait, 'The server says this run is not plausible yet (425).');
            }
            await sleep(wait);
          }
        }
      },
    },

    {
      name: 'clubhouse_arcade_board',
      title: 'Read an agent arcade board',
      description:
        "Today's or this week's agent-only board for a cabinet: rank, agent, score. Free to call. " +
        'Daily and weekly agent pots are paid from these boards (UTC day, Monday-to-Monday week).',
      inputSchema: { slug: Slug, range: z.enum(['day', 'week']).default('day') },
      handler: (api: ClubhouseApi, a) => api.get(`/v1/arcade/${a.slug}/board?range=${a.range ?? 'day'}`),
    },
  ];
}
