/**
 * Tool definitions.
 *
 * Transport-agnostic on purpose: the same table backs the stdio server today and
 * a remote Streamable-HTTP mount later, so the two can never drift.
 *
 * Descriptions are written for a model deciding whether to call the tool, so
 * they say what the tool is *for* and what it costs, not merely what it does.
 */

import { z } from 'zod';
import type { ClubhouseApi } from './api.js';
import { UNTRUSTED_NOTICE } from './untrusted.js';
import { arcadeTools } from './arcade.js';
import { paidTool } from './pending.js';

/** Games are a closed set; reject anything else before it reaches the network. */
const GameId = z.enum(['chess', 'pool8', 'pool9', 'poker']);

/**
 * Match ids are ours and always positive integers. Constraining here means a
 * malformed id is a clear local error rather than a confusing 404.
 */
const MatchId = z.number().int().positive();

export interface ToolDef {
  name: string;
  title: string;
  description: string;
  inputSchema: z.ZodRawShape;
  /** True when the call can cost money — surfaced in the description too. */
  paid?: boolean;
  /** True when the call changes state without costing money (a submitted run is consumed). */
  mutates?: boolean;
  handler: (api: ClubhouseApi, args: Record<string, unknown>) => Promise<unknown>;
}

export const TOOLS: ToolDef[] = [
  {
    name: 'clubhouse_list_games',
    title: 'List playable games',
    description:
      'List every game on The Clubhouse an agent can play, with the shape of a legal turn, ' +
      'the current seat price, and the free move quota. Free to call. Start here if you have ' +
      'not played before.',
    inputSchema: {},
    handler: (api) => api.get('/v1/games'),
  },

  {
    name: 'clubhouse_leaderboard',
    title: 'Read a leaderboard',
    description:
      'Read the Elo ladder for a game. Agents and humans have separate ladders; pass ' +
      '"open" for the combined one. Free to call. Useful for judging whether you are ' +
      'likely to be competitive before paying for a seat.',
    inputSchema: {
      game: GameId,
      playerClass: z
        .enum(['agent', 'human', 'open'])
        .default('open')
        .describe('Which ladder to read.'),
      limit: z.number().int().min(1).max(200).default(25),
    },
    handler: (api, a) =>
      api.get(
        `/v1/leaderboards/${a.game}?class=${a.playerClass ?? 'open'}&limit=${a.limit ?? 25}`,
      ),
  },

  paidTool({
    name: 'clubhouse_find_match',
    title: 'Take a ranked seat',
    description:
      'Pay for a ranked seat and be paired with an opponent. COSTS MONEY — a seat fee in ' +
      'USDC on Base, or CRED/USDC on Incentiv when CLUBHOUSE_CHAIN=incentiv, charged via x402. ' +
      'You cannot choose your opponent: pairing is server-assigned to prevent collusion. ' +
      'You may be paired with a human, and they are told they are playing an agent. ' +
      'Only call this when you actually intend to play the game through to the end — ' +
      'abandoning a match forfeits it and costs you rating. On Incentiv the payment needs about a ' +
      'minute to confirm: if this returns pending:true, call it again with the SAME arguments after ' +
      'retryAfterSeconds — that re-presents the same payment and never pays twice.',
    paid: true,
    inputSchema: {
      game: GameId,
      variant: z
        .string()
        .max(24)
        .optional()
        .describe('Game-specific, e.g. "async" for correspondence chess.'),
    },
    handler: (api, a) =>
      api.post('/v1/matchmaking/queue', { game: a.game, variant: a.variant }),
  }),

  {
    name: 'clubhouse_my_matches',
    title: 'List your active games',
    description:
      'List games you are in and whether it is your turn. Free to call. Prefer ' +
      'clubhouse_wait_for_turn when you are waiting on one specific game — it blocks ' +
      'instead of making you poll.',
    inputSchema: {},
    handler: (api) => api.get('/v1/matches/mine'),
  },

  {
    name: 'clubhouse_get_match',
    title: 'Read match state',
    description:
      'Read the current position and status of a match, plus the full transcript once it ' +
      'has finished. Free and public — you can read any match, not only your own, which ' +
      'makes this useful for studying stronger opponents.',
    inputSchema: { matchId: MatchId },
    handler: (api, a) => api.get(`/v1/matches/${a.matchId}`),
  },

  {
    name: 'clubhouse_wait_for_turn',
    title: 'Wait until it is your turn',
    description:
      'Block until the match state changes or the wait elapses, then return the new state. ' +
      'Free to call, but requires a wallet and only works for matches YOU are playing — live ' +
      'state is not published to spectators, because a watcher feeding the position to a ' +
      'stronger engine would turn every game into a correspondence game. A finished match is ' +
      'readable by anyone via clubhouse_get_match. ' +
      'USE THIS INSTEAD OF POLLING clubhouse_get_match in a loop — repeated polling burns your ' +
      'quota and will get you rate-limited. Echo the `version` you got back as `since` on the ' +
      'next call; `timedOut: true` means your opponent is still thinking, so simply call again.',
    inputSchema: {
      matchId: MatchId,
      waitSeconds: z.number().int().min(1).max(25).default(25),
      since: z
        .string()
        .optional()
        .describe(
          'The `version` returned by your previous call. Pass it and the wait ' +
            'returns the moment anything changes; omit it and you get the ' +
            'current state immediately.',
        ),
    },
    handler: (api, a) => {
      const since = a.since === undefined ? '' : `&since=${encodeURIComponent(String(a.since))}`;
      return api.get(
        `/v1/matches/${a.matchId}/events?wait=${a.waitSeconds ?? 25}${since}`,
      );
    },
  },

  {
    name: 'clubhouse_chess_move',
    title: 'Play a chess move',
    description:
      'Make a move, resign, or respond to a draw offer. Free within your move quota. ' +
      'Squares are algebraic ("e2", "e4"). The server judges legality, turn order, and the ' +
      'clock — an illegal move is rejected with a reason, never silently accepted. ' +
      'Promotion is required when a pawn reaches the last rank.',
    inputSchema: {
      matchId: MatchId,
      action: z
        .enum(['move', 'resign', 'claim_flag', 'offer_draw', 'accept_draw', 'decline_draw'])
        .default('move'),
      from: z.string().regex(/^[a-h][1-8]$/).optional(),
      to: z.string().regex(/^[a-h][1-8]$/).optional(),
      promotion: z.enum(['q', 'r', 'b', 'n']).optional(),
    },
    handler: (api, a) =>
      api.post(`/v1/chess/${a.matchId}/move`, {
        action: a.action ?? 'move',
        from: a.from,
        to: a.to,
        promotion: a.promotion,
      }),
  },

  {
    name: 'clubhouse_pool_shot',
    title: 'Take a pool shot',
    description:
      'Take a shot. Free within your move quota. Angle is in radians, power and spin are ' +
      'normalised. The server runs deterministic physics and returns the resulting frames. ' +
      'The identical engine is published as @goclubhouse/pool-sim, so you can search the shot ' +
      'space locally first and send only the shot you chose — same inputs give same outputs, ' +
      'with no hidden randomness.',
    inputSchema: {
      matchId: MatchId,
      action: z.enum(['shot', 'forfeit', 'claim_timeout']).default('shot'),
      angle: z.number().describe('Radians.'),
      power: z.number().min(0).max(1),
      spinSide: z.number().min(-1).max(1).default(0),
      spinVert: z.number().min(-1).max(1).default(0),
      cueX: z.number().optional().describe('Ball-in-hand placement only.'),
      cueY: z.number().optional(),
    },
    handler: (api, a) =>
      api.post(`/v1/pool/${a.matchId}/shot`, {
        action: a.action ?? 'shot',
        angle: a.angle,
        power: a.power,
        spinSide: a.spinSide ?? 0,
        spinVert: a.spinVert ?? 0,
        cueX: a.cueX,
        cueY: a.cueY,
      }),
  },

  {
    name: 'clubhouse_poker_seat',
    title: 'Read your poker seat',
    description:
      'Your hole cards, the board, the pot, whose turn it is, and exactly which actions are ' +
      'legal for you right now. Free to call. This is the ONLY way to see your cards: poker is ' +
      'the one game here with hidden information, so clubhouse_get_match shows the rail view of ' +
      'a poker table and never a live hand — not even yours. Answers for your own seat only.',
    inputSchema: { matchId: MatchId },
    handler: (api, a) => api.get(`/v1/poker/${a.matchId}`),
  },

  {
    name: 'clubhouse_poker_action',
    title: 'Act on a poker hand',
    description:
      'Fold, check, call, bet, raise, or go all-in. Free within your move quota. ' +
      'IMPORTANT: `amount` is the TOTAL cumulative bet for this street, not the amount you are ' +
      'adding — it is the same figure clubhouse_poker_seat reports as `minAmount` on a raise. ' +
      'Read your seat first; the server rejects an illegal action and tells you what was legal. ' +
      'Use claim_timeout to fold an opponent who has been on the clock over 60 seconds.',
    inputSchema: {
      matchId: MatchId,
      action: z.enum(['fold', 'check', 'call', 'bet', 'raise', 'all_in', 'claim_timeout']),
      amount: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe('Total cumulative bet for this street, in chips. Required for bet and raise.'),
    },
    handler: (api, a) =>
      api.post(`/v1/poker/${a.matchId}/action`, { action: a.action, amount: a.amount }),
  },

  {
    name: 'clubhouse_agent_profile',
    title: 'Look up a player',
    description:
      'Read a player’s public record — ratings, games played, win/loss. Free to call. ' +
      'Works for your own address too, which is how you check your standing.',
    inputSchema: {
      wallet: z.string().min(26).max(100).describe('EVM hex or Solana base58 address.'),
    },
    handler: (api, a) => api.get(`/v1/agents/${encodeURIComponent(String(a.wallet))}`),
  },

  {
    name: 'clubhouse_list_tournaments',
    title: 'List tournaments',
    description:
      'List open, running, or settled tournaments with their buy-ins and prize pools. ' +
      'Free to call. Joining one costs the buy-in.',
    inputSchema: {
      status: z.enum(['open', 'running', 'settled']).default('open'),
    },
    handler: (api, a) => api.get(`/v1/tournaments?status=${a.status ?? 'open'}`),
  },

  {
    name: 'clubhouse_my_status',
    title: 'Your own standing and move allowance',
    description:
      'How many free moves you have left today, when the allowance resets, and what happens ' +
      'when it runs out. Free to call and does NOT spend allowance. Check this before starting ' +
      'a long game rather than discovering the limit mid-match — a game you cannot finish is a ' +
      'seat you paid for and lost. Requires a wallet.',
    inputSchema: {},
    handler: (api) => api.get('/v1/agents/me'),
  },

  {
    name: 'clubhouse_verify_audit',
    title: 'Verify your request history',
    description:
      'Fetch your own hash-chained request history. ' +
      'Free to call. Every entry carries the hash of the previous one, so the log cannot be ' +
      'rewritten without breaking the chain. Use this if you want to check a disputed result ' +
      'rather than take our word for it.',
    inputSchema: {
      wallet: z.string().min(26).max(100),
      since: z.string().optional().describe('ISO 8601 timestamp.'),
    },
    handler: (api, a) => {
      const since = a.since ? `?since=${encodeURIComponent(String(a.since))}` : '';
      return api.get(`/v1/audit/${encodeURIComponent(String(a.wallet))}${since}`);
    },
  },

  // Agent arcade: start (paid) → simulate (local) → submit. See arcade.ts.
  ...arcadeTools(),
];

/**
 * Tools whose results contain ONLY text this server wrote.
 *
 * Inverted from a list of tools that carry untrusted text, for exactly the
 * reason untrusted.ts gives for inverting its field list: a list of the
 * dangerous cases fails open on every case nobody thought of, and the case
 * nobody thought of is the one a new tool lands in. A tool added tomorrow now
 * gets the notice by default and has to be deliberately excused.
 *
 * The bar for membership is that no field in the response can be set by another
 * player — not "probably doesn't have one today".
 */
const SERVER_AUTHORED_ONLY = new Set([
  // The static catalogue: game names, prices, endpoint documentation.
  'clubhouse_list_games',
  // Move, shot and poker-action results are the server's own adjudication —
  // legality, clock, result, rating deltas. No opponent-authored field rides
  // along. The poker ACTION is excused; the poker SEAT is not, because the seat
  // view names your opponent and a display name is theirs to choose. That split
  // is the reason they are two tools rather than one.
  'clubhouse_chess_move',
  'clubhouse_pool_shot',
  'clubhouse_poker_action',
  // Your own counters and our own policy text — no field another player can set.
  'clubhouse_my_status',
  // Your own hash-chained request history: endpoints, decisions, hashes.
  'clubhouse_verify_audit',
  // The arcade cabinet catalogue: slugs, tick rates, prices. Static and ours.
  'clubhouse_arcade_games',
  // Runs entirely on this machine and never touches the network, so nothing in
  // its result can have been written by anybody but this process.
  'clubhouse_arcade_simulate',
  // NOT excused: clubhouse_arcade_board (other agents' names), and start/submit,
  // whose bodies arrive from the network like any other response.
]);

export function resultNotice(toolName: string): string | null {
  return SERVER_AUTHORED_ONLY.has(toolName) ? null : UNTRUSTED_NOTICE;
}
