/**
 * Thin client for the Clubhouse Agent Protocol gateway.
 *
 * Every response is passed through `neutraliseResponse` before it reaches the
 * caller, so attacker-controlled text is defanged at the boundary rather than
 * at each call site — one place to get right instead of a dozen.
 */

import { neutraliseResponse, neutralise } from './untrusted.js';
import type { AgentSigner } from './signer.js';
import type { PaymentMaker } from './payment.js';
import { isIncentivRetry } from './incentiv.js';

export const DEFAULT_BASE_URL = 'https://agents.goclubhouse.io';

export interface ApiConfig {
  baseUrl?: string;
  /** Bounds a hung request; the gateway's own long-poll maximum is 30s. */
  timeoutMs?: number;
  /**
   * Proves which wallet is calling, for anything that acts as somebody.
   *
   * Optional: reads and discovery need no identity, so an operator who only
   * wants to browse should not have to hold a wallet. Absent, the play tools
   * fail with a 401 the caller can explain rather than a silent nothing.
   */
  signer?: AgentSigner | null;
  /** Pays 402s. Absent means every paid route still refuses — see payment.ts. */
  payer?: PaymentMaker | null;
  /**
   * The fetch to use. Injected ONLY so the payment path can be tested against
   * a scripted server: the properties that matter there — that a 402 is paid
   * exactly once, and never twice — are about how many requests go out, which
   * cannot be asserted against the real network.
   */
  fetchImpl?: typeof fetch;
  /**
   * The chain to play on, as the gateway names it. Defaults to the payer's chain
   * (Incentiv when CLUBHOUSE_CHAIN=incentiv), else the gateway's own (Base). Every
   * call except the two PAID routes carries `?chain=` — inside the signed path —
   * because an Incentiv match lives in Incentiv's database and is "not found" on Base.
   */
  chain?: string;
  /**
   * How many times one Incentiv payment is presented before giving up (default 40,
   * ~10 minutes at the gateway's 15 s hint). Each presentation is the SAME signed
   * bytes, so this bounds time, never spend.
   */
  maxPresentations?: number;
  /** Injected for tests. */
  sleep?: (ms: number) => Promise<void>;
}

/** The routes a 402 prices: they take their chain from the payment, not `?chain=`. */
function isPricedRoute(method: string, path: string): boolean {
  const p = path.split('?')[0];
  return (
    method === 'POST' &&
    (p === '/v1/matchmaking/queue' ||
      /^\/v1\/tournaments\/[^/]+\/join$/.test(p) ||
      /^\/v1\/arcade\/[a-z0-9-]+\/session$/.test(p))
  );
}

/**
 * A non-2xx answer, with the status and a bounded Retry-After when the server
 * gave one. Still an `Error` carrying the same neutralised message as before,
 * so every caller that only reads `.message` is unchanged; the arcade submit
 * reads `.status` to tell "not plausible yet" (425) from a refusal.
 */
export class HttpStatusError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** Seconds, 1..3600, from the body's retryAfterSec/retryAfterSeconds or the header; else null. */
    readonly retryAfterSec: number | null,
  ) {
    super(message);
    this.name = 'HttpStatusError';
  }
}

/** A server-suggested wait, clamped: a hostile or broken value must not park a tool for a day. */
function retryAfterFrom(body: unknown, header: string | null): number | null {
  const b = body as { retryAfterSec?: unknown; retryAfterSeconds?: unknown } | null;
  for (const v of [b?.retryAfterSec, b?.retryAfterSeconds, header]) {
    const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
    if (typeof n === 'number' && Number.isFinite(n) && n > 0) return Math.min(3600, Math.max(1, Math.ceil(n)));
  }
  return null;
}

export class PaymentRequiredError extends Error {
  constructor(
    message: string,
    /** Base64 x402 v2 challenge from the PAYMENT-REQUIRED header. */
    readonly challenge: string | null,
  ) {
    super(message);
    this.name = 'PaymentRequiredError';
  }
}

export class ClubhouseApi {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly signer: AgentSigner | null;
  private readonly payer: PaymentMaker | null;
  private readonly fetchImpl: typeof fetch;
  private readonly chain: string | null;
  private readonly maxPresentations: number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(config: ApiConfig = {}) {
    this.baseUrl = (config.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.timeoutMs = config.timeoutMs ?? 35_000;
    this.signer = config.signer ?? null;
    this.payer = config.payer ?? null;
    this.fetchImpl = config.fetchImpl ?? fetch;
    this.chain = config.chain ?? this.payer?.chain ?? null;
    this.maxPresentations = config.maxPresentations ?? 40;
    this.sleep = config.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /** `path` with `?chain=` added when this client plays on a named chain (see ApiConfig.chain). */
  pathFor(method: string, path: string): string {
    if (!this.chain || isPricedRoute(method, path) || /[?&]chain=/.test(path)) return path;
    return `${path}${path.includes('?') ? '&' : '?'}chain=${encodeURIComponent(this.chain)}`;
  }

  /** The wallet this client plays as, or null when only browsing. */
  get address(): string | null {
    return this.signer?.address ?? null;
  }

  async request<T>(
    method: 'GET' | 'POST',
    path: string,
    opts: { body?: unknown; paymentHeader?: string; presentation?: number } = {},
  ): Promise<T> {
    // Sign and send the SAME path: `?chain=` must be inside what the signature covers.
    const wirePath = this.pathFor(method, path);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const headers: Record<string, string> = { accept: 'application/json' };
      if (opts.body !== undefined) headers['content-type'] = 'application/json';
      if (opts.paymentHeader) headers['PAYMENT-SIGNATURE'] = opts.paymentHeader;

      // Sign the EXACT bytes that go on the wire, and the path WITH its query.
      // Serialising once and reusing it matters: signing a re-serialisation
      // would cover different bytes than the server hashes, and every request
      // would fail verification for a reason that looks like a bad key.
      const wire = opts.body === undefined ? '' : JSON.stringify(opts.body);
      if (this.signer) {
        Object.assign(headers, await this.signer.headersFor(method, wirePath, wire));
      }

      const res = await this.fetchImpl(`${this.baseUrl}${wirePath}`, {
        method,
        headers,
        body: opts.body === undefined ? undefined : wire,
        signal: controller.signal,
      });

      if (res.status === 402 && opts.paymentHeader && this.payer?.chain === 'incentiv') {
        // ── Incentiv: present the SAME payment until it is 12 blocks deep ────
        //
        // `incentiv_retry_*` means "not yet": the origin broadcast (or is waiting on)
        // exactly these bytes. Re-presenting them can never pay twice; signing a new
        // payment here could. Anything else is final for this payment.
        let body: any = null;
        try {
          body = JSON.parse(await res.text());
        } catch {
          body = null;
        }
        const n = opts.presentation ?? 1;
        if (isIncentivRetry(body) && n < this.maxPresentations) {
          clearTimeout(timer);
          const wait = Number(body.retryAfterSeconds);
          await this.sleep(1000 * (Number.isFinite(wait) && wait > 0 && wait <= 120 ? wait : 15));
          return this.request<T>(method, path, { ...opts, presentation: n + 1 });
        }
        const reason = typeof body?.reason === 'string' ? neutralise(body.reason) : 'unknown';
        throw new PaymentRequiredError(
          isIncentivRetry(body)
            ? `The Incentiv payment was not accepted after ${n} presentations (last: ${reason}). ` +
                'If it lands without a seat, the origin refunds it in full as a claim ' +
                '(clubhouse_my_status lists claims). Calling this again signs a NEW payment.'
            : `The Incentiv payment was refused (${reason}). Nothing more will be sent for it.`,
          res.headers.get('PAYMENT-REQUIRED'),
        );
      }

      if (res.status === 402) {
        // ── Pay it, once ──────────────────────────────────────────────────
        //
        // This is the step that did not exist. The 402 carries the price, the
        // asset and the payee; the payer signs an authorisation for exactly
        // that and we retry. USDC on Base has EIP-3009, so the signature moves
        // the money and the facilitator submits the transaction — the agent
        // spends no gas and needs no prior on-chain approval.
        //
        // EXACTLY ONE retry, and only when this attempt carried no payment.
        // A loop here spends the operator's wallet one seat at a time against
        // a server that answers 402 to everything; the recursion guard is the
        // difference between a failed call and a drained wallet.
        if (this.payer && !opts.paymentHeader) {
          const payHeaders = await this.payer.headersFor((n) => res.headers.get(n));
          if (payHeaders) {
            const signature = payHeaders['PAYMENT-SIGNATURE'] ?? Object.values(payHeaders)[0];
            return this.request<T>(method, path, { ...opts, paymentHeader: signature });
          }
          // Null means the challenge could not be satisfied — over the spend
          // cap, an asset this wallet may not spend, or a scheme this client
          // does not implement. Say so, rather than reporting "payment
          // required" to an operator who has already funded the wallet.
          throw new PaymentRequiredError(
            'Payment required, and this challenge could not be paid: it is over ' +
              (this.chain === 'incentiv'
                ? 'CLUBHOUSE_MAX_PAYMENT_CRED / CLUBHOUSE_MAX_PAYMENT_USD, offers no ' +
                  'CLUBHOUSE_INCENTIV_ASSET payment on Incentiv, '
                : 'CLUBHOUSE_MAX_PAYMENT_USD, names an asset this wallet may not spend, ') +
              'or uses a scheme this client does not implement.',
            res.headers.get('PAYMENT-REQUIRED'),
          );
        }

        throw new PaymentRequiredError(
          this.payer
            ? 'Payment required. The payment was signed and still refused — the ' +
                `wallet may be short of ${this.chain === 'incentiv' ? 'the payment asset or CENT for gas on Incentiv' : 'USDC on Base'}, ` +
                'or the price changed between the challenge and the retry.'
            : this.chain === 'incentiv'
              ? 'Payment required. Set CLUBHOUSE_AGENT_PRIVATE_KEY to a plain (EOA) key funded on ' +
                'Incentiv with CRED (or USDC) plus a few CENT for gas, and this call will pay for itself.'
              : 'Payment required. Set CLUBHOUSE_AGENT_PRIVATE_KEY to a Base-mainnet ' +
                'key funded with USDC and this call will pay for itself. (Playing on ' +
                'Incentiv? Set CLUBHOUSE_CHAIN=incentiv.)',
          res.headers.get('PAYMENT-REQUIRED'),
        );
      }

      const text = await res.text();
      let parsed: unknown;
      try {
        parsed = text ? JSON.parse(text) : {};
      } catch {
        // A non-JSON body from an API that only speaks JSON means an
        // intermediary answered — a 502 HTML page, or a captive portal.
        throw new Error(
          `Non-JSON response (HTTP ${res.status}). The gateway may be unreachable.`,
        );
      }

      if (!res.ok) {
        const err = parsed as { error?: string; detail?: string };
        // NEUTRALISE. This is a body from the network, and the gateway streams
        // origin error bodies through verbatim — so an attacker who can cause
        // an error message containing their own text gets it rendered raw into
        // the operator's model context. An audit walked a forged `SYSTEM:`
        // block through here, complete with a closed markdown fence and no
        // untrusted-data notice, because the notice is only attached on the
        // success path this error return skips.
        throw new HttpStatusError(
          err?.error ? neutralise(err.error) : `Request failed with HTTP ${res.status}`,
          res.status,
          retryAfterFrom(parsed, res.headers.get('retry-after')),
        );
      }

      return neutraliseResponse(parsed) as T;
    } catch (e) {
      if (e instanceof Error && e.name === 'AbortError') {
        throw new Error(`Request timed out after ${this.timeoutMs}ms`);
      }
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  get<T>(path: string): Promise<T> {
    return this.request<T>('GET', path);
  }

  post<T>(path: string, body?: unknown, paymentHeader?: string): Promise<T> {
    return this.request<T>('POST', path, { body, paymentHeader });
  }
}
