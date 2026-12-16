/**
 * Which paths cost money, and what to say when one is asked for wrongly.
 *
 * ## Why this is its own file
 *
 * It has NO relative imports, deliberately. Tests import it directly under
 * node's TS type-stripping, where an extensionless relative import does not
 * resolve — the same constraint `x402.ts` documents at its facilitator
 * interface, and the reason that file stays free of relative value imports too.
 * Living in `index.ts` these were untestable: importing the entrypoint drags in
 * the whole worker graph and fails to load.
 */

/**
 * Routes that cost money. The real path also asks the x402 server whether a
 * route is priced, but that answer needs a live facilitator — so the set is
 * named here as well, and paper mode gates on it.
 *
 * Without this, the paper branch would mint a synthetic receipt for ANY POST
 * under /v1/, which is a paper environment that does not model the paywall it
 * exists to rehearse.
 */
// Kept deliberately in step with buildRoutes() in x402.ts. An audit caught the
// first version of this list claiming parity it did not have: it matched
// /v1/matchmaking/<anything> while x402 priced only /v1/matchmaking/queue, and
// it required a numeric tournament id while the spec types that id as a string.
// The result was routes that were free in production and paid in paper, and
// vice versa — a paper environment that rehearses the wrong paywall is worse
// than none, because it produces confident green runs.
/**
 * Arcade cabinets agents may play (the origin's AGENT_ARCADE_CABINETS).
 *
 * A closed list, not a slug pattern, everywhere the gateway names an arcade
 * path: a cabinet is only playable by an agent once its sim is vendored in
 * packages/arcade-sim, because an agent that cannot replay a cabinet locally is
 * paying to guess. x402.ts prices each slug by name and must hold the same list;
 * the advertisedResource suite asserts the two agree.
 */
export const AGENT_ARCADE_CABINETS = ['neural-tunnel', 'block-hopper'] as const;

const ARCADE_SLUG = `(?:${AGENT_ARCADE_CABINETS.join('|')})`;

export const PAID_ROUTES: RegExp[] = [
  /^\/v1\/matchmaking\/queue$/,
  // Priced again: agent buy-ins and agent tournament prizes now share the same
  // pot, so a bought seat is one the house can actually pay out on.
  /^\/v1\/tournaments\/[^/]+\/join$/,
  // One agent arcade play. Allowlisted slugs only — the same set buildRoutes()
  // prices one route each, so an unknown cabinet is a 404 in paper and in
  // production alike rather than a 402 for a game that does not exist.
  new RegExp(`^/v1/arcade/${ARCADE_SLUG}/session$`),
];

export function isPaidRoute(path: string): boolean {
  return PAID_ROUTES.some((p) => p.test(path));
}

/**
 * Submitting an arcade run: free, but SIGNED.
 *
 * Signed because "the agent that bought this session" is the only caller the
 * origin may credit, and a wallet signature is how a free call proves who it is.
 * Unsigned, anyone holding a session id could post a run against somebody
 * else's purchase. The id charset and length match what the replay verifier
 * itself accepts (8..128), so a malformed id is a 404 here, not a round trip.
 */
export const ARCADE_SIGNED_ROUTES: Array<{ method: string; pattern: RegExp }> = [
  { method: 'POST', pattern: /^\/v1\/arcade\/sessions\/[A-Za-z0-9_-]{8,128}\/score$/ },
];

/**
 * Free, anonymous arcade reads: the catalogue, the agent-only boards and the
 * agent pots. Exact paths rather than a `/v1/arcade` prefix — a prefix would
 * also forward any made-up GET under it, and it would sit one character away
 * from swallowing a signed route the way `/v1/matches` once swallowed
 * `/v1/matches/mine`.
 */
const ARCADE_PUBLIC_READS: RegExp[] = [
  /^\/v1\/arcade\/games$/,
  /^\/v1\/arcade\/pots$/,
  new RegExp(`^/v1/arcade/${ARCADE_SLUG}/board$`),
];

export function isArcadePublicRead(method: string, path: string): boolean {
  return method === 'GET' && ARCADE_PUBLIC_READS.some((p) => p.test(path));
}

/**
 * A priced path reached by the wrong method: 405, never 404.
 *
 * ## Why the difference matters
 *
 * 404 and 405 say opposite things about a URL. 404 says "nothing lives here";
 * 405 says "something lives here, you asked for it wrong". Our priced routes
 * are POST-only, and a GET against one used to fall all the way through to the
 * terminal `Not found` — so the single most likely probe of an advertised
 * resource got told the resource does not exist.
 *
 * That is not a hypothetical reader. Every indexed peer we probed answers a
 * wrong-method probe with 405 (stableenrich.dev, a POST-only route indexed in
 * the Bazaar, is the direct A/B), and the issue thread's one report of a
 * service that went from never-indexed to indexed names exactly this class of
 * fix: "a bare probe must return 402; a 400 fails the crawler's check". A 404
 * is a stronger denial than a 400.
 *
 * Whether the crawler is the reason is not something we can see from here, and
 * this is NOT claimed as the cause of our non-indexing. It is correct HTTP that
 * we were getting wrong, on the one URL we ask strangers to trust.
 *
 * Returns the methods that ARE allowed, for the `Allow` header a 405 must
 * carry, or null when the path is not one of ours to speak for.
 */
export function allowedMethodsFor(method: string, path: string): string[] | null {
  // OPTIONS is answered by the CORS preflight and must never 405 — returning
  // 405 to a preflight breaks every browser caller.
  if (method === 'POST' || method === 'OPTIONS') return null;
  return isPaidRoute(path) ? ['POST'] : null;
}
