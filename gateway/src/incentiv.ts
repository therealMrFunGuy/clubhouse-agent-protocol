/**
 * x402 on Incentiv (eip155:24101): USDC and $CRED over Incentiv's own schemes,
 * `incentiv-eoa-tx` and `incentiv-userop`.
 *
 * ## Why this does not go through @x402/core
 *
 * The library's paid flow is verify → (our origin hop) → settle, and its facilitator
 * interface carries only (payload, requirements). Incentiv needs one more thing on
 * every facilitator call: a BINDING of the payment to the request it pays for.
 *
 * An Incentiv payment is a signed transfer that WE broadcast. Once broadcast an EOA
 * payment is public — anyone can rebuild its signed bytes from the chain — and it is
 * only accepted ~12 blocks later, after the agent presents it again. Without a
 * binding, whoever presents it first at depth spends it, with their own body: the
 * agent's money buys a seat in a game it did not choose. So the origin facilitator
 * records `sha256(method, path?query, sha256(body))` at the first presentation and
 * refuses any other one — and a binding can only come from the gateway, which is the
 * only party that sees the request. The library has no channel for it, so this path
 * calls the origin facilitator itself: same envelope, same verify/settle, plus one
 * field.
 *
 * ## Upfront: present the same payment until it is accepted
 *
 * Nothing is granted before the payment is 12 blocks deep. The first presentation is
 * answered 402 `incentiv_retry_submitted`; later ones `incentiv_retry_pending` /
 * `incentiv_retry_shallow`; then the seat. Every `incentiv_retry_*` means "send the
 * SAME PAYMENT-SIGNATURE and the SAME request again"; anything else is final for that
 * payment.
 *
 * ## No relative value imports
 *
 * Deliberately, like x402.ts and pricedRoutes.ts: the tests import this file directly
 * under node's type stripping, where an extensionless relative import does not load.
 */

export const INCENTIV_NETWORK = 'eip155:24101';
export const INCENTIV_CHAIN_ID = 'incentiv';
export const INCENTIV_SCHEMES = ['incentiv-eoa-tx', 'incentiv-userop'] as const;
/** ERC-4337 v0.7 EntryPoint on Incentiv (SPEC §1). */
export const INCENTIV_ENTRY_POINT = '0x3eC61c5633BBD7Afa9144C6610930489736a72d4';

/**
 * What a 402 may offer on Incentiv — read from the ORIGIN, never hard-coded here
 * (review L-5). The origin facilitator's `supported` (chainId incentiv) lists, per
 * scheme it accepts, `extra: { payTo, assets: [{address, seatBase, tournamentBase}] }`
 * straight from its asset registry, so the gateway's prices and the origin's price
 * check are one number and cannot drift. Only the schemes the origin lists are
 * offered: today `incentiv-eoa-tx` alone (review H-2 — a smart-account seat could not
 * sign its moves).
 */
export interface IncentivOffer {
  payTo: string;
  schemes: Array<(typeof INCENTIV_SCHEMES)[number]>;
  assets: Array<{ address: string; seatBase: string; tournamentBase: string }>;
}

const AMOUNT = /^[1-9][0-9]{0,77}$/;
const ADDR = /^0x[0-9a-fA-F]{40}$/;

/** Read the origin's `supported` answer into an offer, or null when it offers nothing usable. */
export function offerFromSupported(supported: unknown): IncentivOffer | null {
  const kinds = (supported as any)?.kinds;
  if (!Array.isArray(kinds)) return null;
  let payTo: string | null = null;
  let assets: IncentivOffer['assets'] | null = null;
  const schemes: IncentivOffer['schemes'] = [];
  for (const k of kinds) {
    if (k?.network !== INCENTIV_NETWORK || !(INCENTIV_SCHEMES as readonly string[]).includes(k?.scheme)) continue;
    const p = k.extra?.payTo;
    const list = k.extra?.assets;
    if (typeof p !== 'string' || !ADDR.test(p) || !Array.isArray(list)) return null;
    const read = list.map((x: any) => ({ address: x?.address, seatBase: x?.seatBase, tournamentBase: x?.tournamentBase }));
    if (!read.length || read.some((x: any) => typeof x.address !== 'string' || !ADDR.test(x.address) || !AMOUNT.test(String(x.seatBase)) || !AMOUNT.test(String(x.tournamentBase)))) return null;
    // Every scheme must describe the SAME pot and prices; disagreement is refused, not merged.
    if (payTo !== null && (payTo !== p.toLowerCase() || JSON.stringify(assets) !== JSON.stringify(read))) return null;
    payTo = p.toLowerCase();
    assets = read;
    schemes.push(k.scheme);
  }
  return payTo && assets && schemes.length ? { payTo, schemes, assets } : null;
}

export interface IncentivRequirement {
  scheme: (typeof INCENTIV_SCHEMES)[number];
  network: string;
  asset: string;
  amount: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra: Record<string, unknown>;
}

/** Is Incentiv switched on at this gateway? Anything but exactly "1" is off. */
export function incentivEnabled(env: { INCENTIV_X402?: string }): boolean {
  return env.INCENTIV_X402 === '1';
}

/** Which price a paid path is sold at, or null for a path this rail does not sell. */
export function pricedKind(path: string): 'seat' | 'tournament' | null {
  if (path === '/v1/matchmaking/queue') return 'seat';
  // A plain positive integer id only: the gateway never prices an id that cannot exist.
  if (/^\/v1\/tournaments\/[1-9][0-9]{0,15}\/join$/.test(path)) return 'tournament';
  return null;
}

/**
 * Every Incentiv requirement a 402 for `path` offers: each admissible asset × each
 * scheme the origin accepts. `admissible` (addresses) comes from the origin's admission
 * dry-run for a tournament (only the buy-in token it really takes); a seat takes every
 * asset. `paymentFlow: upfront`: the seat is only served after the payment settles
 * (SPEC 2.4) — stricter here: 12 confirmations.
 */
export function incentivRequirements(path: string, offer: IncentivOffer | null, admissible?: string[]): IncentivRequirement[] {
  const kind = pricedKind(path);
  if (!kind || !offer) return [];
  const allow = admissible ? new Set(admissible.map((x) => x.toLowerCase())) : null;
  const out: IncentivRequirement[] = [];
  for (const a of offer.assets) {
    if (allow && !allow.has(a.address.toLowerCase())) continue;
    for (const scheme of offer.schemes) {
      out.push({
        scheme,
        network: INCENTIV_NETWORK,
        asset: a.address,
        amount: kind === 'seat' ? a.seatBase : a.tournamentBase,
        payTo: offer.payTo,
        maxTimeoutSeconds: 120,
        extra: scheme === 'incentiv-userop'
          ? { entryPoint: INCENTIV_ENTRY_POINT, paymentFlow: 'upfront' }
          : { paymentFlow: 'upfront' },
      });
    }
  }
  return out;
}

/**
 * Should a failed settle be REPORTED as failed? Only when the origin says so for good.
 * An `incentiv_retry_*` settle means "could not answer now" about a payment verify
 * already proved 12 deep: reporting it failed would void a paid seat (review M-1).
 */
export function settleIsFinalFailure(settled: unknown): boolean {
  const r = settled as Record<string, any> | null;
  if (r?.success === true) return false;
  const reason = typeof r?.errorReason === 'string' ? r.errorReason : '';
  return reason !== '' && !reason.startsWith('incentiv_retry_');
}

const lower = (v: unknown) => (typeof v === 'string' ? v.toLowerCase() : '');

/**
 * The requirement (OURS) that a client's `accepted` names, or null.
 *
 * Every money field is compared, and what is returned is our own object — never
 * the client's echo, which is attacker input (see receiptTerms in index.ts).
 */
export function matchRequirement(accepted: unknown, offered: IncentivRequirement[]): IncentivRequirement | null {
  const a = accepted as Record<string, any> | null;
  if (!a || typeof a !== 'object') return null;
  return offered.find((r) =>
    a.scheme === r.scheme &&
    a.network === r.network &&
    lower(a.asset) === lower(r.asset) &&
    lower(a.payTo) === lower(r.payTo) &&
    a.amount === r.amount &&
    a.maxTimeoutSeconds === r.maxTimeoutSeconds &&
    (r.scheme !== 'incentiv-userop' || lower(a.extra?.entryPoint) === lower(INCENTIV_ENTRY_POINT)),
  ) ?? null;
}

async function sha256Hex(s: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** What the origin facilitator binds a payment to: this exact request. */
export async function requestBinding(method: string, pathWithQuery: string, rawBody: string): Promise<string> {
  return sha256Hex(`incentiv-x402-binding-v1\n${method}\n${pathWithQuery}\n${await sha256Hex(rawBody)}`);
}

/** Decode the payment header as @x402/core does (standard base64, UTF-8). Null when it is not JSON. */
export function decodePaymentHeader(header: string): Record<string, any> | null {
  try {
    const binary = atob(header);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    const v = JSON.parse(new TextDecoder('utf-8').decode(bytes));
    return v && typeof v === 'object' ? v : null;
  } catch {
    return null;
  }
}

function encodeJsonBase64(value: unknown): string {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

/** Does this payment header pay on Incentiv? Decided by what the client accepted. */
export function paysOnIncentiv(decoded: Record<string, any> | null): boolean {
  return decoded?.accepted?.network === INCENTIV_NETWORK;
}

/**
 * Add Incentiv's requirements to a 402's PAYMENT-REQUIRED header (base64 JSON with an
 * `accepts` array). Anything unreadable is returned untouched: a challenge we cannot
 * parse is better passed on as is than rebuilt wrongly.
 */
export function withIncentivAccepts(header: string | undefined, extra: IncentivRequirement[], error?: string): string | undefined {
  if (!extra.length) return header;
  const decoded = header ? decodePaymentHeader(header) : null;
  if (header && (!decoded || !Array.isArray(decoded.accepts))) return header;
  const base = decoded ?? { x402Version: 2, accepts: [] };
  return encodeJsonBase64({ ...base, ...(error ? { error } : {}), accepts: [...base.accepts, ...extra] });
}

export type IncentivVerdict =
  | { kind: 'paid'; payer: string; nonce: string }
  | { kind: 'retry'; reason: string; message: string }
  | { kind: 'refused'; reason: string; message: string };

/**
 * Read the origin facilitator's verify answer. Paid ONLY on isValid === true with a
 * well-formed payer and an Incentiv nonce; anything else is not paid.
 */
export function interpretVerify(v: unknown): IncentivVerdict {
  const r = (v ?? {}) as Record<string, any>;
  const reason = typeof r.invalidReason === 'string' ? r.invalidReason : 'unverified';
  const message = typeof r.invalidMessage === 'string' ? r.invalidMessage.slice(0, 300) : '';
  if (r.isValid === true) {
    const payer = r.payer;
    const nonce = r.extra?.nonce;
    if (typeof payer === 'string' && /^0x[0-9a-fA-F]{40}$/.test(payer) &&
        typeof nonce === 'string' && /^incentiv-x402:24101:0x[0-9a-f]{64}$/.test(nonce)) {
      return { kind: 'paid', payer: payer.toLowerCase(), nonce };
    }
    return { kind: 'refused', reason: 'unattributable', message: 'the facilitator answered without a payer or nonce' };
  }
  if (reason.startsWith('incentiv_retry_')) return { kind: 'retry', reason, message };
  return { kind: 'refused', reason, message };
}

/**
 * The chain a SIGNED in-game call acts on.
 *
 * Matches live in their chain's own database, so an Incentiv match looked up on Base
 * is "not found". The agent names the chain with `?chain=` — inside the query it
 * signs — from an allowlist; absent, the gateway's own network. This is not a money
 * decision: the origin still checks the caller holds a seat in that match, in that
 * chain's database, and pays a claim from the chain its row lives on.
 */
const SIGNED_CHAINS: Record<string, string> = {
  'base-mainnet': 'eip155:8453',
  polygon: 'eip155:137',
  incentiv: INCENTIV_NETWORK,
};

export function networkForSignedCall(url: URL, fallbackNetwork: string): string | null {
  const asked = url.searchParams.get('chain');
  if (asked === null) return fallbackNetwork;
  return SIGNED_CHAINS[asked] ?? null;
}
