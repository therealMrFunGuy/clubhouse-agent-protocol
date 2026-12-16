/**
 * A paid Incentiv call never blocks past its budget, and never pays twice.
 *
 * The live failure (2026-12-16): clubhouse_arcade_start on Incentiv blocked while the
 * payment got 12 confirmations, the MCP client timed the call out at 60 s (-32001), the
 * session was created server-side anyway, and an agent that called again signed a NEW
 * payment.
 *
 * Everything here drives the REAL tool handlers through the REAL Incentiv payer (a real
 * viem key signing a real incentiv-eoa-tx) and the real API client. Only the clock, the
 * Incentiv RPC and the gateway are fakes. The gateway is scripted the way the origin
 * behaves: a payment is answered `incentiv_retry_*` until its Nth presentation, then
 * granted; presenting it after the grant is `incentiv_already_used`.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, statSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { keccak256 } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { seedFor } from '@goclubhouse/arcade-sim';

import { ClubhouseApi, PaymentRequiredError } from '../dist/api.js';
import { arcadeTools } from '../dist/arcade.js';
import { TOOLS } from '../dist/tools.js';
import { INCENTIV_ASSETS } from '../dist/incentiv.js';
import { incentivPaymentMaker } from '../dist/payment.js';
import { PendingPaymentStore, PENDING_FILE, paymentWaitMsFromEnv, stateDirFromEnv } from '../dist/pending.js';

// A fresh key per run: never funded, and nothing for a secret scan to find.
const PRIVATE_KEY = generatePrivateKey();
const account = privateKeyToAccount(PRIVATE_KEY);
const E18 = 10n ** 18n;
const SLUG = 'neural-tunnel';
const SESSION = 'c1a55c00-0000-4000-8000-1bc8afb9c6a6';
const sessionBody = { sessionId: SESSION, seed: seedFor(SLUG, SESSION), slug: SLUG, engine: 'neural-tunnel-v1', version: 1, tickHz: 60, maxTicks: 216000 };
const BUDGET_MS = 45_000;

const b64 = (v) => Buffer.from(JSON.stringify(v), 'utf8').toString('base64');
const unb64 = (s) => JSON.parse(Buffer.from(s, 'base64').toString('utf8'));
const CRED_REQ = {
  scheme: 'incentiv-eoa-tx', network: 'eip155:24101', asset: INCENTIV_ASSETS.CRED.address,
  amount: (100n * E18).toString(), payTo: '0x7d9b82ad6967ca8c8fda6586718f76391c612d99',
  maxTimeoutSeconds: 120, extra: { paymentFlow: 'upfront' },
};
const CHALLENGE = { 'payment-required': b64({ x402Version: 2, accepts: [CRED_REQ] }) };

// ── A fake clock: time moves only when every pending promise is idle ─────────────

function fakeClock(start = 1_000_000) {
  let t = start;
  let seq = 0;
  const timers = [];
  const add = (ms) => {
    let resolve;
    const done = new Promise((r) => { resolve = r; });
    const timer = { at: t + ms, seq: seq++, resolve };
    timers.push(timer);
    return { timer, done };
  };
  const remove = (timer) => {
    const i = timers.indexOf(timer);
    if (i >= 0) timers.splice(i, 1);
  };
  const idle = () => new Promise((r) => setImmediate(() => setImmediate(r)));
  return {
    now: () => t,
    sleep: (ms) => add(ms).done,
    budgetTimer: (ms) => {
      const { timer, done } = add(ms);
      return { done, cancel: () => remove(timer) };
    },
    pendingTimers: () => timers.length,
    /** Run every scheduled timer (and whatever they schedule) until nothing is left. */
    async runAll() {
      for (;;) {
        await idle();
        if (!timers.length) return;
        timers.sort((a, b) => a.at - b.at || a.seq - b.seq);
        const next = timers.shift();
        t = next.at;
        next.resolve();
      }
    },
    /** Run fake time forward, timer by timer, until `promise` settles. */
    async drive(promise) {
      let settled = false;
      promise.then(() => { settled = true; }, () => { settled = true; });
      for (;;) {
        await idle();
        if (settled) return promise;
        if (!timers.length) throw new Error('stuck: nothing scheduled and the call has not settled');
        timers.sort((a, b) => a.at - b.at || a.seq - b.seq);
        const next = timers.shift();
        t = next.at;
        next.resolve();
      }
    },
  };
}

// ── A scripted gateway, keyed by the payment it is shown ────────────────────────

/**
 * `grantOn`: the presentation number of a payment that is granted (default 4, i.e. the
 * payment is still confirming at presentations 1-3, which span 45 s at 15 s apart).
 * `refuseOn`: { n, reason } — a definitive refusal at that presentation instead.
 */
function fakeGateway({ grantOn = 4, refuseOn = null, body = sessionBody } = {}) {
  const seen = new Map(); // payment header -> presentations
  const granted = new Set();
  const calls = [];
  const reply = (status, b, headers = {}) => ({
    status, ok: status >= 200 && status < 300,
    headers: { get: (n) => headers[n.toLowerCase()] ?? null },
    text: async () => JSON.stringify(b ?? {}),
  });
  const fetchImpl = async (url, init) => {
    const pay = init?.headers?.['PAYMENT-SIGNATURE'];
    calls.push({ url, method: init?.method, body: init?.body, payment: pay ?? null });
    if (!pay) return reply(402, { error: 'Payment required' }, CHALLENGE);
    if (granted.has(pay)) return reply(402, { error: 'refused', reason: 'incentiv_already_used', retry: false }, CHALLENGE);
    const n = (seen.get(pay) ?? 0) + 1;
    seen.set(pay, n);
    if (refuseOn && n === refuseOn.n) return reply(402, { error: 'refused', reason: refuseOn.reason, retry: false }, CHALLENGE);
    if (n >= grantOn) {
      granted.add(pay);
      return reply(200, body);
    }
    const reason = n === 1 ? 'incentiv_retry_submitted' : n === 2 ? 'incentiv_retry_pending' : 'incentiv_retry_shallow';
    return reply(402, { error: 'not yet', reason, retry: true, retryAfterSeconds: 15 }, CHALLENGE);
  };
  return {
    fetchImpl,
    calls,
    presented: () => calls.filter((c) => c.payment).map((c) => c.payment),
    payments: () => [...seen.keys()],
  };
}

/** A scripted Incentiv RPC (chain 24101, base fee ~37k gwei). */
function fakeRpc() {
  // The pending nonce moves on per payment, as it does on chain once one is broadcast, so
  // two payments are never the same bytes.
  let nonce = 3;
  const answers = {
    eth_chainId: '0x5e25',
    get eth_getTransactionCount() { return '0x' + (nonce++).toString(16); },
    eth_getBlockByNumber: { baseFeePerGas: '0x' + (37_001n * 10n ** 9n).toString(16) },
    eth_estimateGas: '0x' + (52_000).toString(16),
  };
  return async (method) => {
    if (answers[method] === undefined) throw new Error(`unscripted ${method}`);
    return answers[method];
  };
}

/** One server PROCESS: its own payer, clock, client and tools. Share `gateway` and `stateDir` to restart. */
function serverProcess({ gateway, stateDir = null, maxPresentations, payer: givenPayer } = {}) {
  const clock = fakeClock();
  const signer = { signs: 0 };
  const counted = {
    address: account.address,
    signTransaction: async (tx) => { signer.signs += 1; return account.signTransaction(tx); },
  };
  const payer = givenPayer ?? incentivPaymentMaker({}, counted, { rpc: fakeRpc(), now: () => 1_800_000_000 });
  const pendingStore = stateDir ? PendingPaymentStore.inDir(stateDir) : undefined;
  const api = new ClubhouseApi({
    baseUrl: 'https://gw.invalid',
    fetchImpl: gateway.fetchImpl,
    payer,
    pendingStore,
    paymentWaitMs: BUDGET_MS,
    sleep: clock.sleep,
    budgetTimer: clock.budgetTimer,
    maxPresentations,
  });
  const arcade = Object.fromEntries(arcadeTools({ now: clock.now, sleep: clock.sleep }).map((x) => [x.name, x]));
  const all = { ...Object.fromEntries(TOOLS.map((x) => [x.name, x])), ...arcade };
  return {
    clock, signer, api,
    /** Call a tool through its real handler, driving fake time until it returns. */
    call: (name, args, view = api) => clock.drive(all[name].handler(view, args)),
    start: (view = api) => clock.drive(arcade.clubhouse_arcade_start.handler(view, { slug: SLUG })),
  };
}

const tempDir = () => mkdtempSync(join(tmpdir(), 'clubhouse-mcp-pending-'));
const stateFile = (dir) => join(dir, PENDING_FILE);

test('a slow confirmation returns pending WITHIN the budget, not a hung call', async () => {
  const gateway = fakeGateway({ grantOn: 6 });
  const p = serverProcess({ gateway });
  const t0 = p.clock.now();
  const out = await p.start();

  assert.equal(out.pending, true);
  assert.ok(p.clock.now() - t0 <= BUDGET_MS, `returned after ${p.clock.now() - t0} ms`);
  assert.equal(out.retryAfterSeconds, 15);
  assert.equal(out.presentations, 3);
  assert.equal(out.lastReason, 'incentiv_retry_shallow');
  // The reference is the Incentiv transaction hash of the ONE payment signed.
  const tx = unb64(gateway.presented()[0]).payload.signedTransaction;
  assert.equal(out.paymentRef, keccak256(tx));
  assert.match(out.message, /Call clubhouse_arcade_start again with the SAME arguments/);
  assert.match(out.message, /cannot pay twice/);
  assert.equal(p.signer.signs, 1);
});

test('the second call re-presents byte-identical payment headers and gets the session', async () => {
  const gateway = fakeGateway({ grantOn: 4 });
  const p = serverProcess({ gateway });

  const first = await p.start();
  assert.equal(first.pending, true);
  assert.equal(gateway.presented().length, 3);

  const second = await p.start();
  assert.equal(second.pending, undefined);
  assert.equal(second.sessionId, SESSION);
  assert.equal(second.seedMatches, true);

  const presented = gateway.presented();
  assert.equal(presented.length, 4);
  assert.ok(presented.every((h) => h === presented[0]), 'every presentation carries the same bytes');
  assert.equal(gateway.payments().length, 1, 'one payment ever reached the gateway');
  assert.equal(p.signer.signs, 1, 'signed once');
  assert.equal(gateway.calls.filter((c) => !c.payment).length, 1, 'only the first call probed for a price');

  // Collected: a THIRD call is a new purchase, and pays for a new play.
  const third = await p.start();
  assert.equal(third.pending, true);
  assert.equal(p.signer.signs, 2);
  assert.notEqual(gateway.presented().at(-1), presented[0]);
});

test('a grant that arrives while nobody is waiting is held for the next call, not re-bought', async () => {
  const gateway = fakeGateway({ grantOn: 4 });
  const p = serverProcess({ gateway });
  assert.equal((await p.start()).pending, true);
  // Nobody calls; the server keeps presenting in the background and the play is granted.
  await p.clock.runAll();
  assert.equal(gateway.presented().length, 4);
  const presentedBefore = gateway.presented().length;
  const out = await p.start();
  assert.equal(out.sessionId, SESSION);
  assert.equal(gateway.presented().length, presentedBefore, 'collected without presenting again');
  assert.equal(p.signer.signs, 1);
});

test('a process restart resumes from the state file: same payment, no new signature', async () => {
  const dir = tempDir();
  try {
    const gateway = fakeGateway({ grantOn: 4 });
    const before = serverProcess({ gateway, stateDir: dir });
    const first = await before.start();
    assert.equal(first.pending, true);
    assert.ok(existsSync(stateFile(dir)), 'the pending payment is on disk');
    const header = gateway.presented()[0];

    // The first process is gone (its clock never runs again). A new one starts with the
    // same state dir, and the agent calls again.
    const after = serverProcess({ gateway, stateDir: dir });
    const out = await after.start();

    assert.equal(out.sessionId, SESSION);
    assert.equal(after.signer.signs, 0, 'the restarted process signed nothing');
    assert.equal(gateway.presented().at(-1), header, 'it presented the saved bytes');
    assert.equal(gateway.payments().length, 1);
    assert.equal(gateway.calls.filter((c) => !c.payment).length, 1, 'and did not even ask for a price');
    assert.equal(existsSync(stateFile(dir)), false, 'granted: the entry is gone');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('no second signature is ever made while a payment is pending: repeats, concurrency, the presentation bound', async () => {
  const dir = tempDir();
  try {
    const gateway = fakeGateway({ grantOn: 12 });
    const p = serverProcess({ gateway, stateDir: dir, maxPresentations: 5 });

    assert.equal((await p.start()).pending, true); // presentations 1-3
    // Three concurrent calls while it is pending: one flight, no new payment.
    const many = await p.clock.drive(Promise.all([
      arcadeTools().find((t) => t.name === 'clubhouse_arcade_start').handler(p.api, { slug: SLUG }),
      arcadeTools().find((t) => t.name === 'clubhouse_arcade_start').handler(p.api, { slug: SLUG }),
      arcadeTools().find((t) => t.name === 'clubhouse_arcade_start').handler(p.api, { slug: SLUG }),
    ]));
    // The flight hit maxPresentations (5) and paused: every waiter hears "pending", and the
    // entry is kept rather than cleared.
    for (const r of many) assert.equal(r.pending, true);
    assert.ok(existsSync(stateFile(dir)), 'paused, not forgotten');

    // Resumes the same payment after the pause, through to the grant.
    let out;
    for (let i = 0; i < 4 && !(out && out.sessionId); i++) out = await p.start();
    assert.equal(out.sessionId, SESSION);

    assert.equal(p.signer.signs, 1, 'one signature across every call');
    const presented = gateway.presented();
    assert.equal(presented.length, 12);
    assert.ok(presented.every((h) => h === presented[0]));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a definitive refusal clears the entry; only then may a new call sign a new payment', async () => {
  const dir = tempDir();
  try {
    const gateway = fakeGateway({ grantOn: 99, refuseOn: { n: 4, reason: 'incentiv_payment_reverted' } });
    const p = serverProcess({ gateway, stateDir: dir });
    assert.equal((await p.start()).pending, true);
    assert.ok(existsSync(stateFile(dir)));

    await assert.rejects(p.start(), (e) => e instanceof PaymentRequiredError && /refused \(incentiv_payment_reverted\)/.test(e.message));
    assert.equal(existsSync(stateFile(dir)), false, 'refused: the entry is gone');
    assert.equal(p.signer.signs, 1);

    // Next call: a new purchase, so a new payment is signed — exactly one.
    assert.equal((await p.start()).pending, true);
    assert.equal(p.signer.signs, 2);
    assert.equal(gateway.payments().length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('"already used" on a resumed payment says what it means', async () => {
  const dir = tempDir();
  try {
    const gateway = fakeGateway({ grantOn: 4 });
    const before = serverProcess({ gateway, stateDir: dir });
    assert.equal((await before.start()).pending, true);
    // The payment is accepted at a presentation whose answer this process never read
    // (it died first): the gateway now holds it as used.
    const header = gateway.presented()[0];
    await gateway.fetchImpl('https://gw.invalid/x', { headers: { 'PAYMENT-SIGNATURE': header } });

    const after = serverProcess({ gateway, stateDir: dir });
    await assert.rejects(after.start(), /incentiv_already_used.*what it bought exists/s);
    assert.equal(after.signer.signs, 0);
    assert.equal(existsSync(stateFile(dir)), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the state file holds the signed payment, 0600 in a 0700 dir, and NEVER the key', async () => {
  const root = tempDir();
  const dir = join(root, 'state');
  try {
    const gateway = fakeGateway({ grantOn: 99 });
    const p = serverProcess({ gateway, stateDir: dir });
    assert.equal((await p.start()).pending, true);

    const raw = readFileSync(stateFile(dir), 'utf8');
    const keyHex = PRIVATE_KEY.slice(2).toLowerCase();
    assert.equal(raw.toLowerCase().includes(keyHex), false, 'the private key is not in the file');
    assert.equal(raw.includes(Buffer.from(keyHex, 'hex').toString('base64')), false, 'not even base64-encoded');
    assert.equal(statSync(stateFile(dir)).mode & 0o777, 0o600);
    assert.equal(statSync(dir).mode & 0o777, 0o700);

    const parsed = JSON.parse(raw);
    assert.equal(parsed.version, 1);
    const entries = Object.values(parsed.pending);
    assert.equal(entries.length, 1);
    assert.deepEqual(Object.keys(entries[0]).sort(), ['chain', 'key', 'method', 'path', 'paymentRef', 'paymentSignature', 'savedAt', 'tool']);
    assert.equal(entries[0].paymentSignature, gateway.presented()[0]);
    assert.equal(entries[0].tool, 'clubhouse_arcade_start');
    assert.equal(entries[0].path, `/v1/arcade/${SLUG}/session`);
    assert.equal(entries[0].chain, 'incentiv');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('an unreadable state file fails closed: nothing is sent or signed', async () => {
  const dir = tempDir();
  try {
    writeFileSync(stateFile(dir), '{ not json');
    const gateway = fakeGateway();
    const p = serverProcess({ gateway, stateDir: dir });
    await assert.rejects(p.start(), /cannot be read.*no new payment will be signed/s);
    assert.equal(gateway.calls.length, 0);
    assert.equal(p.signer.signs, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a payment that cannot be recorded is never presented, so no money moves', async (t) => {
  if (process.getuid?.() === 0) return t.skip('root ignores directory permissions');
  const dir = tempDir();
  try {
    chmodSync(dir, 0o500); // readable, not writable: the record cannot be written
    const gateway = fakeGateway();
    const p = serverProcess({ gateway, stateDir: dir });
    await assert.rejects(p.start(), /NOT sent and nothing was paid/);
    assert.equal(p.signer.signs, 1);
    assert.equal(gateway.presented().length, 0, 'the signed payment never left this process');
  } finally {
    chmodSync(dir, 0o700);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a seat (find_match) is keyed by its request: same args re-present, other args are another purchase', async () => {
  const gateway = fakeGateway({ grantOn: 4, body: { status: 'queued' } });
  const p = serverProcess({ gateway });
  assert.equal((await p.call('clubhouse_find_match', { game: 'chess' })).pending, true);
  // A different game is a different request (the gateway binds a payment to its body).
  assert.equal((await p.call('clubhouse_find_match', { game: 'pool8' })).pending, true);
  assert.equal(p.signer.signs, 2);
  const chess = await p.call('clubhouse_find_match', { game: 'chess' });
  assert.equal(chess.status, 'queued');
  assert.equal(p.signer.signs, 2, 'the chess payment was re-presented, not re-signed');
});

test('progress notifications are sent while the payment confirms', async () => {
  const gateway = fakeGateway({ grantOn: 6 });
  const p = serverProcess({ gateway });
  const events = [];
  const out = await p.start(p.api.withContext({ onProgress: (e) => events.push(e) }));
  assert.equal(out.pending, true);
  assert.deepEqual(events.map((e) => e.progress), [1, 2, 3], 'one per presentation, increasing');
  assert.match(events[0].message, /presented 1x.*incentiv_retry_submitted/);
});

test('Base `exact` is untouched: no pending path, no state file, each call its own payment', async () => {
  const dir = tempDir();
  try {
    let signs = 0;
    const basePayer = { address: account.address, async headersFor() { signs += 1; return { 'PAYMENT-SIGNATURE': `base-${signs}` }; } };
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push(init?.headers?.['PAYMENT-SIGNATURE'] ?? null);
      const paid = !!init?.headers?.['PAYMENT-SIGNATURE'];
      return {
        status: paid ? 200 : 402, ok: paid,
        headers: { get: (n) => (paid ? null : CHALLENGE[n.toLowerCase()] ?? null) },
        text: async () => JSON.stringify(paid ? sessionBody : {}),
      };
    };
    const clock = fakeClock();
    const api = new ClubhouseApi({
      baseUrl: 'https://gw.invalid', fetchImpl, payer: basePayer,
      pendingStore: PendingPaymentStore.inDir(dir), paymentWaitMs: BUDGET_MS,
      sleep: async () => { throw new Error('a Base payment never waits'); }, budgetTimer: clock.budgetTimer,
    });
    const start = arcadeTools().find((t) => t.name === 'clubhouse_arcade_start');
    const a = await start.handler(api, { slug: SLUG });
    const b = await start.handler(api, { slug: SLUG });
    assert.equal(a.sessionId, SESSION);
    assert.equal(b.sessionId, SESSION);
    assert.deepEqual(calls, [null, 'base-1', null, 'base-2'], 'two plays, two payments, as before');
    assert.equal(existsSync(stateFile(dir)), false, 'nothing written for Base');
    assert.equal(clock.pendingTimers(), 0, 'no budget timer was ever started');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('configuration: the wait is bounded, and the state dir defaults under the home dir', () => {
  assert.equal(paymentWaitMsFromEnv({}), 45_000);
  assert.equal(paymentWaitMsFromEnv({ CLUBHOUSE_PAYMENT_WAIT_SECONDS: '30' }), 30_000);
  for (const bad of ['0', '601', '-5', '4.5', 'soon']) {
    assert.throws(() => paymentWaitMsFromEnv({ CLUBHOUSE_PAYMENT_WAIT_SECONDS: bad }), /CLUBHOUSE_PAYMENT_WAIT_SECONDS/);
  }
  assert.match(stateDirFromEnv({}), /\.clubhouse-mcp$/);
  assert.equal(stateDirFromEnv({ CLUBHOUSE_STATE_DIR: '/var/lib/agent' }), '/var/lib/agent');
});
