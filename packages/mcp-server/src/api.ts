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
import {
  DEFAULT_PAYMENT_WAIT_SECONDS,
  PaymentPendingError,
  PendingPaymentStore,
  paymentRefOf,
  sha256Hex,
  type PendingRecord,
} from './pending.js';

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
  /**
   * Where Incentiv payments still confirming are kept, so a repeat call (or a restarted
   * process) re-presents one instead of paying twice. Default: memory only; the server
   * passes a file store under CLUBHOUSE_STATE_DIR.
   */
  pendingStore?: PendingPaymentStore;
  /**
   * The longest a paid Incentiv call blocks before returning `pending` (default 45 s,
   * CLUBHOUSE_PAYMENT_WAIT_SECONDS): under the 60 s many MCP clients time a call out at.
   */
  paymentWaitMs?: number;
  /** Injected for tests: the timer that bounds that wait. */
  budgetTimer?: BudgetTimer;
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

/** Who is calling, for one tool call. Set by the MCP layer and by paidTool(); see withContext. */
export interface CallContext {
  /** The tool name, part of a pending payment's key. */
  tool?: string;
  /**
   * Called while a paid Incentiv call waits on confirmations, so the MCP layer can send
   * progress notifications (hosts that reset their timeout on progress keep waiting).
   */
  onProgress?: (p: { progress: number; message: string }) => void;
}

/** A budget timer that can be cancelled, so a finished call leaves no timer behind. */
export type BudgetTimer = (ms: number) => { done: Promise<void>; cancel: () => void };

const realBudgetTimer: BudgetTimer = (ms) => {
  let handle: ReturnType<typeof setTimeout> | undefined;
  const done = new Promise<void>((r) => {
    handle = setTimeout(r, ms);
    // Never the reason the process stays up.
    (handle as { unref?: () => void }).unref?.();
  });
  return { done, cancel: () => clearTimeout(handle) };
};

/** One response, body already read inside the request timeout. */
interface Reply {
  status: number;
  ok: boolean;
  headers: { get(name: string): string | null };
  text: string;
}

type Outcome = { ok: true; value: unknown } | { ok: false; error: unknown };

/** One Incentiv payment being presented, shared by every call with the same key. */
interface Flight {
  key: string;
  /** Settles (never rejects) when the flight ends; `outcome` is set first. */
  done: Promise<void>;
  outcome?: Outcome;
  paymentRef: string | null;
  presentations: number;
  lastReason: string | null;
  retryAfterSeconds: number;
  listeners: Set<NonNullable<CallContext['onProgress']>>;
}

/** Answers after a presentation that say nothing final about the payment: present again. */
function isTransient(status: number): boolean {
  return status >= 500 || status === 408 || status === 429;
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
  private readonly pending: PendingPaymentStore;
  private readonly paymentWaitMs: number;
  private readonly budgetTimer: BudgetTimer;
  /** Shared by every view withContext() makes: one flight per payment key, process-wide. */
  private readonly flights: Map<string, Flight>;
  /** This view's caller. Empty on the root client. */
  readonly context: CallContext = {};

  constructor(config: ApiConfig = {}) {
    this.baseUrl = (config.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.timeoutMs = config.timeoutMs ?? 35_000;
    this.signer = config.signer ?? null;
    this.payer = config.payer ?? null;
    this.fetchImpl = config.fetchImpl ?? fetch;
    this.chain = config.chain ?? this.payer?.chain ?? null;
    this.maxPresentations = config.maxPresentations ?? 40;
    this.sleep = config.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.pending = config.pendingStore ?? new PendingPaymentStore(null);
    this.paymentWaitMs = config.paymentWaitMs ?? DEFAULT_PAYMENT_WAIT_SECONDS * 1000;
    this.budgetTimer = config.budgetTimer ?? realBudgetTimer;
    this.flights = new Map();
  }

  /**
   * The same client for one caller: shares the connection settings, the payer and every
   * pending payment, and adds who is calling (merged over this view's own context).
   */
  withContext(ctx: CallContext): ClubhouseApi {
    const view = Object.create(this) as ClubhouseApi;
    Object.defineProperty(view, 'context', { value: { ...this.context, ...ctx }, enumerable: true });
    return view;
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

  /**
   * One request on the wire, its body read within the timeout.
   *
   * Signs the EXACT bytes that go on the wire, and the path WITH its query.
   * Serialising once and reusing it matters: signing a re-serialisation would
   * cover different bytes than the server hashes, and every request would fail
   * verification for a reason that looks like a bad key. `?chain=` must be inside
   * what the signature covers.
   */
  private async send(method: 'GET' | 'POST', path: string, wire: string | undefined, paymentHeader?: string): Promise<Reply> {
    const wirePath = this.pathFor(method, path);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const headers: Record<string, string> = { accept: 'application/json' };
      if (wire !== undefined) headers['content-type'] = 'application/json';
      if (paymentHeader) headers['PAYMENT-SIGNATURE'] = paymentHeader;
      if (this.signer) {
        Object.assign(headers, await this.signer.headersFor(method, wirePath, wire ?? ''));
      }
      const res = await this.fetchImpl(`${this.baseUrl}${wirePath}`, {
        method,
        headers,
        body: wire,
        signal: controller.signal,
      });
      const text = await res.text();
      return { status: res.status, ok: res.ok, headers: res.headers, text };
    } catch (e) {
      if (e instanceof Error && e.name === 'AbortError') {
        throw new Error(`Request timed out after ${this.timeoutMs}ms`);
      }
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  /** A non-402 answer, read: the neutralised body, or the error it carries. */
  private finish<T>(res: Reply): T {
    let parsed: unknown;
    try {
      parsed = res.text ? JSON.parse(res.text) : {};
    } catch {
      // A non-JSON body from an API that only speaks JSON means an
      // intermediary answered — a 502 HTML page, or a captive portal.
      throw new Error(`Non-JSON response (HTTP ${res.status}). The gateway may be unreachable.`);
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
  }

  async request<T>(
    method: 'GET' | 'POST',
    path: string,
    opts: { body?: unknown; paymentHeader?: string } = {},
  ): Promise<T> {
    const wire = opts.body === undefined ? undefined : JSON.stringify(opts.body);

    // Incentiv's priced routes go straight to the pending-payment path, BEFORE anything
    // is sent: a call that repeats one still confirming must re-present that payment,
    // and two concurrent calls must share one payment rather than each sign their own.
    if (this.payer?.chain === 'incentiv' && !opts.paymentHeader && isPricedRoute(method, path)) {
      return this.payOnIncentiv<T>(method, path, wire);
    }

    const res = await this.send(method, path, wire, opts.paymentHeader);

    if (res.status === 402 && this.payer?.chain === 'incentiv' && !opts.paymentHeader) {
      // A 402 on a route not listed as priced: the same path, with the challenge in hand.
      return this.payOnIncentiv<T>(method, path, wire, res);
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
        throw this.unpayable(res);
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

    return this.finish<T>(res);
  }

  /**
   * Null from the payer means the challenge could not be satisfied — over the spend
   * cap, an asset this wallet may not spend, or a scheme this client does not
   * implement. Say so, rather than reporting "payment required" to an operator who
   * has already funded the wallet.
   */
  private unpayable(res: Reply): PaymentRequiredError {
    return new PaymentRequiredError(
      'Payment required, and this challenge could not be paid: it is over ' +
        (this.chain === 'incentiv'
          ? 'CLUBHOUSE_MAX_PAYMENT_CRED / CLUBHOUSE_MAX_PAYMENT_USD, offers no ' +
            'CLUBHOUSE_INCENTIV_ASSET payment on Incentiv, '
          : 'CLUBHOUSE_MAX_PAYMENT_USD, names an asset this wallet may not spend, ') +
        'or uses a scheme this client does not implement.',
      res.headers.get('PAYMENT-REQUIRED'),
    );
  }

  // ── Incentiv: one payment per request, presented until it is 12 blocks deep ──
  //
  // The gateway binds an Incentiv payment to sha256(method, path?query, sha256(body)),
  // so the key holds exactly that, plus who pays, where, and through which tool.

  private payKey(method: string, path: string, wire: string | undefined): string {
    return [
      this.context.tool ?? '-',
      this.payer?.chain ?? '-',
      (this.payer?.address ?? '-').toLowerCase(),
      this.baseUrl,
      method,
      path,
      sha256Hex(wire ?? ''),
    ].join(' ');
  }

  private async payOnIncentiv<T>(method: 'GET' | 'POST', path: string, wire: string | undefined, probe?: Reply): Promise<T> {
    const key = this.payKey(method, path, wire);
    let flight = this.flights.get(key);
    if (!flight) {
      // Throws on an unreadable state file: fail closed, before anything is signed.
      const saved = this.pending.get(key);
      flight = this.launch(key, method, path, wire, saved, probe);
    }
    return this.waitFor<T>(flight);
  }

  private launch(
    key: string,
    method: 'GET' | 'POST',
    path: string,
    wire: string | undefined,
    saved: PendingRecord | null,
    probe?: Reply,
  ): Flight {
    const flight: Flight = {
      key,
      done: Promise.resolve(),
      paymentRef: saved?.paymentRef ?? null,
      presentations: 0,
      lastReason: null,
      retryAfterSeconds: 15,
      listeners: new Set(),
    };
    flight.done = this.present(flight, method, path, wire, saved, probe).then(
      (value) => {
        flight.outcome = { ok: true, value };
      },
      (error) => {
        flight.outcome = { ok: false, error };
        // Paused at the presentation bound: the entry is still stored, so the NEXT call
        // should resume presenting it, not collect this pause.
        if (error instanceof PaymentPendingError && this.flights.get(key) === flight) this.flights.delete(key);
      },
    );
    this.flights.set(key, flight);
    return flight;
  }

  /**
   * Wait for the flight, at most the payment budget. A flight that outlives the wait keeps
   * running; its outcome is held for the next call with the same key.
   */
  private async waitFor<T>(flight: Flight): Promise<T> {
    const listener = this.context.onProgress;
    if (listener) flight.listeners.add(listener);
    const budget = this.budgetTimer(this.paymentWaitMs);
    try {
      const finished = await Promise.race([flight.done.then(() => true), budget.done.then(() => false)]);
      if (!finished || !flight.outcome) {
        throw new PaymentPendingError(flight.paymentRef, flight.retryAfterSeconds, flight.presentations, flight.lastReason, false);
      }
      // Collected: the next call with this key is a new purchase.
      if (this.flights.get(flight.key) === flight) this.flights.delete(flight.key);
      if (flight.outcome.ok) return flight.outcome.value as T;
      throw flight.outcome.error;
    } finally {
      budget.cancel();
      if (listener) flight.listeners.delete(listener);
    }
  }

  private progress(flight: Flight, message: string): void {
    for (const l of flight.listeners) {
      try {
        l({ progress: flight.presentations, message });
      } catch {
        // A listener that fails must not stop the payment.
      }
    }
  }

  /**
   * Sign once (or take the saved payment), then present the SAME bytes until the gateway
   * says something final.
   *
   * `incentiv_retry_*` means "not yet": the origin broadcast (or is waiting on) exactly
   * these bytes. Re-presenting them can never pay twice; signing a new payment here could.
   * A transport failure, a 5xx, 408 or 429 says nothing final either, so it is presented
   * again too. Anything else is final for this payment, and clears its entry.
   */
  private async present(
    flight: Flight,
    method: 'GET' | 'POST',
    path: string,
    wire: string | undefined,
    saved: PendingRecord | null,
    probe?: Reply,
  ): Promise<unknown> {
    const payer = this.payer!;
    let header = saved?.paymentSignature ?? null;

    if (!header) {
      const res = probe ?? (await this.send(method, path, wire));
      if (res.status !== 402) return this.finish(res);
      const payHeaders = await payer.headersFor((n) => res.headers.get(n));
      if (!payHeaders) throw this.unpayable(res);
      header = payHeaders['PAYMENT-SIGNATURE'] ?? Object.values(payHeaders)[0];
      flight.paymentRef = paymentRefOf(header);
      // Recorded BEFORE it is presented: the first presentation is what broadcasts it.
      // If it cannot be recorded, nothing is sent and no money moves.
      try {
        this.pending.put({
          key: flight.key,
          tool: this.context.tool ?? null,
          chain: payer.chain ?? 'incentiv',
          method,
          path,
          paymentSignature: header,
          paymentRef: flight.paymentRef,
          savedAt: new Date().toISOString(),
        });
      } catch (e) {
        throw new Error(
          `The signed payment could not be recorded (${e instanceof Error ? e.message : String(e)}), ` +
            'so it was NOT sent and nothing was paid. Fix CLUBHOUSE_STATE_DIR and call again.',
        );
      }
    }

    for (let n = 1; ; n++) {
      let res: Reply | null = null;
      let reason: string;
      let waitSec = 15;
      try {
        res = await this.send(method, path, wire, header);
      } catch {
        res = null;
      }

      if (res && res.status === 402) {
        let body: any = null;
        try {
          body = JSON.parse(res.text);
        } catch {
          body = null;
        }
        if (!isIncentivRetry(body)) {
          // Final for this payment: refused before it was sent (refundless, nothing moved),
          // or refused after (the origin refunds it as a claim). Either way, done with it.
          this.pending.remove(flight.key);
          const why = typeof body?.reason === 'string' ? neutralise(body.reason) : 'unknown';
          throw new PaymentRequiredError(
            `The Incentiv payment was refused (${why}). Nothing more will be sent for it.` +
              (why === 'incentiv_already_used'
                ? ' "already used" on a payment this server was still presenting usually means an ' +
                  'earlier presentation was accepted (for example just before a restart): what it ' +
                  'bought exists. Check clubhouse_my_matches / clubhouse_my_status before paying again.'
                : ''),
            res.headers.get('PAYMENT-REQUIRED'),
          );
        }
        reason = neutralise(String(body.reason));
        const w = Number(body.retryAfterSeconds);
        waitSec = Number.isFinite(w) && w > 0 && w <= 120 ? w : 15;
      } else if (res && !isTransient(res.status)) {
        // Granted (2xx), or a final answer about this request: the payment is settled
        // one way or the other, and presenting it again could only be "already used".
        this.pending.remove(flight.key);
        return this.finish(res);
      } else {
        reason = res ? `http_${res.status}` : 'unreachable';
      }

      flight.presentations = n;
      flight.lastReason = reason;
      flight.retryAfterSeconds = Math.ceil(waitSec);
      if (n >= this.maxPresentations) {
        // Not refused, so it may still land: keep the entry and hand back "pending".
        // The next call resumes presenting the same bytes. Signing anew could pay twice.
        throw new PaymentPendingError(flight.paymentRef, flight.retryAfterSeconds, n, reason, true);
      }
      this.progress(flight, `Incentiv payment presented ${n}x, not yet accepted (${reason}); next in ${Math.ceil(waitSec)} s.`);
      await this.sleep(1000 * waitSec);
    }
  }

  get<T>(path: string): Promise<T> {
    return this.request<T>('GET', path);
  }

  post<T>(path: string, body?: unknown, paymentHeader?: string): Promise<T> {
    return this.request<T>('POST', path, { body, paymentHeader });
  }
}
