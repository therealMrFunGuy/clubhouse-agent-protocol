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
 * What an agent may pay with on Incentiv over the x402 schemes. MUST equal the
 * origin's lib/agents/assets.ts incentiv rows: the origin's price check is an
 * equality, so a drift refuses every real payment — and the origin facilitator
 * refuses an unpriced amount BEFORE broadcasting, so a drift costs nobody money.
 *
 * Native CENT is not here: it is paid through the cashier (a quote, then a bare
 * transfer), not over these schemes.
 */
export const INCENTIV_ASSETS = [
  {
    symbol: 'USDC',
    // EIP-55 spelling. Incentiv's SPEC prints 0x16e43840D8D7…, which is NOT a valid
    // checksum — a strict client (viem getAddress) would refuse it in a 402.
    address: '0x16e43840d8D79896A389a3De85aB0B0210C05685',
    decimals: 6,
    seatBase: '500000', // 0.50
    tournamentBase: '5000000', // 5.00
  },
  {
    symbol: 'CRED',
    address: '0xFD1c03e25D061B0A810F129fb0C479f0A56942C6',
    decimals: 18,
    seatBase: '500000000000000000000', // 500 CRED = $0.50 at $0.001
    tournamentBase: '5000000000000000000000', // 5,000 CRED
  },
] as const;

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
  if (/^\/v1\/tournaments\/[^/]+\/join$/.test(path)) return 'tournament';
  return null;
}

/**
 * Every Incentiv requirement a 402 for `path` offers: each asset × each scheme.
 * `paymentFlow: upfront` tells x402 clients the seat is only served after the
 * payment settles (SPEC 2.4) — true here, and stricter: after 12 confirmations.
 */
export function incentivRequirements(path: string, payTo: string): IncentivRequirement[] {
  const kind = pricedKind(path);
  if (!kind || !/^0x[0-9a-fA-F]{40}$/.test(payTo)) return [];
  const out: IncentivRequirement[] = [];
  for (const a of INCENTIV_ASSETS) {
    for (const scheme of INCENTIV_SCHEMES) {
      out.push({
        scheme,
        network: INCENTIV_NETWORK,
        asset: a.address,
        amount: kind === 'seat' ? a.seatBase : a.tournamentBase,
        payTo,
        maxTimeoutSeconds: 120,
        extra: scheme === 'incentiv-userop'
          ? { entryPoint: INCENTIV_ENTRY_POINT, paymentFlow: 'upfront' }
          : { paymentFlow: 'upfront' },
      });
    }
  }
  return out;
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
