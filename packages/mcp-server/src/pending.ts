/**
 * Incentiv payments that are still confirming: what a tool call returns while it waits,
 * and the record that stops a repeat call from paying twice.
 *
 * ## The bug this exists for (live test, 2026-12-16)
 *
 * An Incentiv payment is granted only once it is 12 blocks deep, and the gateway answers
 * `incentiv_retry_*` 402s until then. Presenting it took over 60 s. The MCP TypeScript
 * client, like many hosts, times a tool call out at 60 s, so the call failed with
 * -32001 while this process kept presenting — and the session WAS created server-side.
 * The agent never learned its sessionId, and an agent that called again signed a NEW
 * payment and paid twice.
 *
 * ## The fix, in three parts
 *
 * 1. A paid Incentiv call never blocks past a budget (CLUBHOUSE_PAYMENT_WAIT_SECONDS,
 *    default 45). Still confirming then, it returns `{ pending: true, retryAfterSeconds,
 *    paymentRef }` and says: call the same tool again.
 * 2. The signed payment is kept, keyed by (tool, chain, payer, gateway, request). A
 *    repeat call joins the presentation already running, or RE-PRESENTS the same bytes;
 *    it never signs a new payment while one is pending. A grant that arrives with nobody
 *    waiting is held until the next call collects it.
 * 3. The pending payment is written to a small file (mode 0600) under the state dir, so a
 *    restarted process resumes instead of re-paying. Only the signed payment and what
 *    identifies its request are written — never the private key, which this module never
 *    sees. The entry is removed once the payment is granted or definitively refused.
 *
 * Base `exact` payments settle in one round trip and never come here.
 */

import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { keccak256, type Hex } from 'viem';
import type { ClubhouseApi } from './api.js';
import type { ToolDef } from './tools.js';

/** Default wait before a paid call hands back `pending` — under the common 60 s client timeout. */
export const DEFAULT_PAYMENT_WAIT_SECONDS = 45;
export const PENDING_FILE = 'pending-payments.json';

/** What is written per pending payment. Nothing else is, and never a key. */
export interface PendingRecord {
  key: string;
  tool: string | null;
  chain: string;
  method: string;
  path: string;
  /** The signed payment, exactly as presented (the PAYMENT-SIGNATURE header). */
  paymentSignature: string;
  paymentRef: string;
  savedAt: string;
}

const RECORD_FIELDS = ['key', 'tool', 'chain', 'method', 'path', 'paymentSignature', 'paymentRef', 'savedAt'] as const;

function isRecord(v: unknown): v is PendingRecord {
  const r = v as Record<string, unknown> | null;
  return (
    !!r &&
    typeof r === 'object' &&
    typeof r.key === 'string' &&
    (r.tool === null || typeof r.tool === 'string') &&
    typeof r.chain === 'string' &&
    typeof r.method === 'string' &&
    typeof r.path === 'string' &&
    typeof r.paymentSignature === 'string' &&
    r.paymentSignature.length > 0 &&
    typeof r.paymentRef === 'string' &&
    typeof r.savedAt === 'string'
  );
}

/**
 * Pending payments, in memory or in a file.
 *
 * The file is re-read on every access rather than cached, so two server processes
 * sharing a state dir see each other's entries. It is read FAIL-CLOSED: a file that
 * exists and cannot be read may hold a payment that is still confirming, so it stops
 * every new Incentiv payment until an operator looks, rather than being treated as empty.
 */
export class PendingPaymentStore {
  private readonly memory = new Map<string, PendingRecord>();

  /** `file` null keeps entries in memory only (tests, and any embedder that wants that). */
  constructor(readonly file: string | null = null) {}

  static inDir(dir: string): PendingPaymentStore {
    return new PendingPaymentStore(join(dir, PENDING_FILE));
  }

  private read(): Map<string, PendingRecord> {
    if (!this.file) return this.memory;
    let text: string;
    try {
      text = readFileSync(this.file, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return new Map();
      throw this.unreadable((e as Error).message);
    }
    let parsed: any;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw this.unreadable('not JSON');
    }
    if (!parsed || parsed.version !== 1 || !parsed.pending || typeof parsed.pending !== 'object') {
      throw this.unreadable('unknown format');
    }
    const out = new Map<string, PendingRecord>();
    for (const [k, v] of Object.entries(parsed.pending)) {
      if (!isRecord(v) || v.key !== k) throw this.unreadable('a malformed entry');
      out.set(k, v);
    }
    return out;
  }

  private unreadable(why: string): Error {
    return new Error(
      `The pending-payment file ${this.file} cannot be read (${why}). It may hold an Incentiv ` +
        'payment that is still confirming, so no new payment will be signed until it is fixed or ' +
        'removed. Remove it only once you are sure no payment in it is still pending.',
    );
  }

  private write(entries: Map<string, PendingRecord>): void {
    if (!this.file) return;
    if (entries.size === 0) {
      try {
        unlinkSync(this.file);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      }
      return;
    }
    const dir = dirname(this.file);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const pending: Record<string, Partial<PendingRecord>> = {};
    // Field by field from a fixed list: nothing that was not meant to be written can ride along.
    for (const [k, r] of entries) {
      const clean: Record<string, unknown> = {};
      for (const f of RECORD_FIELDS) clean[f] = r[f];
      pending[k] = clean as Partial<PendingRecord>;
    }
    const tmp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ version: 1, pending }, null, 2), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.file);
  }

  get(key: string): PendingRecord | null {
    return this.read().get(key) ?? null;
  }

  put(record: PendingRecord): void {
    if (!this.file) {
      this.memory.set(record.key, record);
      return;
    }
    const all = this.read();
    all.set(record.key, record);
    this.write(all);
  }

  remove(key: string): void {
    if (!this.file) {
      this.memory.delete(key);
      return;
    }
    const all = this.read();
    if (!all.delete(key)) return;
    this.write(all);
  }
}

/** The state dir: CLUBHOUSE_STATE_DIR, else ~/.clubhouse-mcp. */
export function stateDirFromEnv(env: NodeJS.ProcessEnv = process.env): string {
  const raw = (env.CLUBHOUSE_STATE_DIR ?? '').trim();
  if (!raw) return join(homedir(), '.clubhouse-mcp');
  if (raw === '~' || raw.startsWith('~/')) return join(homedir(), raw.slice(1));
  return raw;
}

/** CLUBHOUSE_PAYMENT_WAIT_SECONDS (1..600, default 45), in ms. Bad values stop startup. */
export function paymentWaitMsFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = (env.CLUBHOUSE_PAYMENT_WAIT_SECONDS ?? '').trim();
  if (!raw) return DEFAULT_PAYMENT_WAIT_SECONDS * 1000;
  if (!/^[0-9]{1,3}$/.test(raw) || Number(raw) < 1 || Number(raw) > 600) {
    throw new Error('CLUBHOUSE_PAYMENT_WAIT_SECONDS must be a whole number of seconds from 1 to 600.');
  }
  return Number(raw) * 1000;
}

/**
 * A public handle on a payment: the Incentiv transaction hash when the header carries a
 * signed transaction (look it up on the explorer), else a short digest of the header.
 */
export function paymentRefOf(paymentSignature: string): string {
  try {
    const p = JSON.parse(Buffer.from(paymentSignature, 'base64').toString('utf8'));
    const tx = p?.payload?.signedTransaction;
    if (typeof tx === 'string' && /^0x[0-9a-fA-F]+$/.test(tx)) return keccak256(tx as Hex);
  } catch {
    // not an x402 JSON header: fall through
  }
  return `sha256:${createHash('sha256').update(paymentSignature).digest('hex').slice(0, 32)}`;
}

export function sha256Hex(s: string): string {
  return createHash('sha256').update(s).digest('hex');
}

/**
 * Thrown by the API client when a paid Incentiv call is still confirming at the end of
 * its wait. NOT a failure: the payment is kept and the next identical call collects it.
 */
/**
 * Pending results THIS server built (toResult). Only these may lead a tool's text with their own
 * `message`, ahead of the untrusted-data notice. A gateway or origin answer that happens to say
 * `pending: true` is a plain object, never in this set, so it stays inside the framed body.
 */
const LOCAL_PENDING = new WeakSet<object>();

/** Whether `x` is a pending result this process built (not one read off the network). */
export function isLocalPendingResult(x: unknown): x is { pending: true; message: string } {
  return typeof x === 'object' && x !== null && LOCAL_PENDING.has(x);
}

export class PaymentPendingError extends Error {
  constructor(
    readonly paymentRef: string | null,
    readonly retryAfterSeconds: number,
    readonly presentations: number,
    readonly lastReason: string | null,
    /** True when this process stopped presenting (the presentation bound); the next call resumes. */
    readonly paused: boolean,
  ) {
    super(
      `The Incentiv payment is still confirming after ${presentations} presentation${presentations === 1 ? '' : 's'}. ` +
        'Call again with the same arguments: the same payment is presented again, never a new one.',
    );
    this.name = 'PaymentPendingError';
  }

  /** The structured result a paid tool returns instead of blocking. */
  toResult(tool: string): Record<string, unknown> {
    const result: Record<string, unknown> = {
      pending: true,
      retryAfterSeconds: this.retryAfterSeconds,
      paymentRef: this.paymentRef,
      presentations: this.presentations,
      lastReason: this.lastReason,
      message:
        'The Incentiv payment for this call is signed and still confirming (it must be 12 blocks ' +
        `deep, about a minute). Nothing new was signed. Call ${tool} again with the SAME arguments ` +
        `in about ${this.retryAfterSeconds} s: that presents this same payment again and returns the ` +
        'result once it is accepted, so it cannot pay twice. ' +
        (this.paused
          ? 'This server has paused presenting it; the next call resumes.'
          : 'This server keeps presenting it meanwhile; a grant that arrives first is held for your next call.'),
    };
    LOCAL_PENDING.add(result);
    return result;
  }
}

/**
 * Wrap a paid tool so its calls are keyed by tool name and a still-confirming payment
 * comes back as a `pending` RESULT (not an error) the model can act on.
 */
export function paidTool(def: ToolDef): ToolDef {
  return {
    ...def,
    paid: true,
    handler: async (api: ClubhouseApi, args) => {
      try {
        return await def.handler(api.withContext({ tool: def.name }), args);
      } catch (e) {
        if (e instanceof PaymentPendingError) return e.toResult(def.name);
        throw e;
      }
    },
  };
}
