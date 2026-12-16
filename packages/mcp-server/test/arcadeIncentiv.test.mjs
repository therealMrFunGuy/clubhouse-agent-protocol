/**
 * clubhouse_arcade_start paying on Incentiv (CLUBHOUSE_CHAIN=incentiv).
 *
 * The REAL Incentiv payer (incentivPaymentMaker, the one the seat path uses), a real
 * viem key signing a real incentiv-eoa-tx, the real API client and the real tool.
 * Only the Incentiv RPC and the gateway are scripted fakes, so nothing touches a
 * network. The 402 is the shape the gateway sends once the origin prices an arcade
 * play on Incentiv: Base `exact` options beside the Incentiv `incentiv-eoa-tx` ones.
 *
 * What must hold: the payer picks the Incentiv requirement in the operator's asset,
 * signs ONE payment for exactly one play, presents those same bytes until the play is
 * granted, and never pays over CLUBHOUSE_MAX_PAYMENT_CRED / CLUBHOUSE_MAX_PAYMENT_USD.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeFunctionData, parseAbi, parseTransaction } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { seedFor, encodeMasks } from '@goclubhouse/arcade-sim';

import { ClubhouseApi, PaymentRequiredError } from '../dist/api.js';
import { arcadeTools } from '../dist/arcade.js';
import { INCENTIV_ASSETS } from '../dist/incentiv.js';
import { incentivPaymentMaker } from '../dist/payment.js';

// A fresh key per run: never funded, and nothing for a secret scan to find.
const account = privateKeyToAccount(generatePrivateKey());
const BASE_POT = '0x000000000000000000000000000000000000dEaD';
const INCENTIV_POT = '0x7d9b82ad6967ca8c8fda6586718f76391c612d99';
const E18 = 10n ** 18n;
const SLUG = 'neural-tunnel';
const SESSION = 'c1a55c00-0000-4000-8000-1bc8afb9c6a6';
const SEED = seedFor(SLUG, SESSION);
const sessionBody = { sessionId: SESSION, seed: SEED, slug: SLUG, engine: 'neural-tunnel-v1', version: 1, tickHz: 60, maxTicks: 216000 };

const b64 = (v) => Buffer.from(JSON.stringify(v), 'utf8').toString('base64');
const unb64 = (s) => JSON.parse(Buffer.from(s, 'base64').toString('utf8'));
const erc20 = parseAbi(['function transfer(address to, uint256 amount) returns (bool)']);

const inc = (asset, amount) => ({
  scheme: 'incentiv-eoa-tx', network: 'eip155:24101', asset, amount, payTo: INCENTIV_POT,
  maxTimeoutSeconds: 120, extra: { paymentFlow: 'upfront' },
});
const baseExact = (asset, amount) => ({
  scheme: 'exact', network: 'eip155:8453', asset, amount, payTo: BASE_POT, maxTimeoutSeconds: 120, extra: {},
});
/** The arcade 402 from a gateway whose origin prices a play on Incentiv. */
const ARCADE_ACCEPTS = [
  baseExact('0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', '100000'),
  baseExact('0xFD1c03e25D061B0A810F129fb0C479f0A56942C6', (2n * E18).toString()),
  inc(INCENTIV_ASSETS.USDC.address, '100000'),
  inc(INCENTIV_ASSETS.CRED.address, (100n * E18).toString()),
];
const challenge = (accepts = ARCADE_ACCEPTS) => ({ 'payment-required': b64({ x402Version: 2, accepts }) });
const retry = (reason) => ({ status: 402, headers: challenge(), body: { error: 'not yet', reason, retry: true, retryAfterSeconds: 15 } });

function fakeFetch(script) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, method: init?.method, headers: init?.headers ?? {}, body: init?.body });
    const next = script.shift();
    if (!next) throw new Error('fake fetch ran out of scripted responses');
    return {
      status: next.status,
      ok: next.status >= 200 && next.status < 300,
      headers: { get: (n) => (next.headers ?? {})[n.toLowerCase()] ?? null },
      text: async () => JSON.stringify(next.body ?? {}),
      json: async () => next.body ?? {},
    };
  };
  fn.calls = calls;
  return fn;
}

/** A scripted Incentiv RPC (chain 24101, base fee ~37k gwei). */
function fakeRpc() {
  const calls = [];
  const answers = {
    eth_chainId: '0x5e25',
    eth_getTransactionCount: '0x3',
    eth_getBlockByNumber: { baseFeePerGas: '0x' + (37_001n * 10n ** 9n).toString(16) },
    eth_estimateGas: '0x' + (52_000).toString(16),
  };
  const rpc = async (method, params) => {
    calls.push({ method, params });
    if (answers[method] === undefined) throw new Error(`unscripted ${method}`);
    return answers[method];
  };
  rpc.calls = calls;
  return rpc;
}

function setup(env, script, { signer = null } = {}) {
  const rpc = fakeRpc();
  const payer = incentivPaymentMaker(env, account, { rpc, now: () => 1_800_000_000 });
  const fetchImpl = fakeFetch(script);
  const slept = [];
  const api = new ClubhouseApi({ baseUrl: 'https://gw.invalid', fetchImpl, payer, signer, sleep: async (ms) => { slept.push(ms); } });
  const sessions = new Map();
  let t = 5_000_000;
  const tools = Object.fromEntries(arcadeTools({ now: () => t, sleep: async (ms) => { t += ms; }, sessions }).map((x) => [x.name, x]));
  return { rpc, payer, fetchImpl, slept, sessions, run: (name, args) => tools[name].handler(api, args), advance: (ms) => { t += ms; } };
}

/** What the signed payment actually transfers. */
function transferOf(header) {
  const p = unb64(header);
  const tx = parseTransaction(p.payload.signedTransaction);
  const call = decodeFunctionData({ abi: erc20, data: tx.data });
  return { accepted: p.accepted, chainId: tx.chainId, token: tx.to.toLowerCase(), to: call.args[0].toLowerCase(), amount: call.args[1] };
}

test('arcade_start pays ONE play in CRED on Incentiv: signs once, presents the same bytes until granted', async () => {
  const s = setup({}, [
    { status: 402, headers: challenge() },
    retry('incentiv_retry_submitted'),
    retry('incentiv_retry_shallow'),
    { status: 200, body: sessionBody },
  ]);
  const out = await s.run('clubhouse_arcade_start', { slug: SLUG });

  assert.equal(out.sessionId, SESSION);
  assert.equal(out.seedMatches, true);
  assert.equal(s.fetchImpl.calls.length, 4);
  // The paid route never carries ?chain=: its chain is the payment's.
  for (const c of s.fetchImpl.calls) assert.equal(c.url, `https://gw.invalid/v1/arcade/${SLUG}/session`);
  const presented = s.fetchImpl.calls.slice(1).map((c) => c.headers['PAYMENT-SIGNATURE']);
  assert.ok(presented[0]);
  assert.deepEqual(presented, [presented[0], presented[0], presented[0]], 'the SAME payment every time');
  assert.equal(s.rpc.calls.filter((c) => c.method === 'eth_getTransactionCount').length, 1, 'one payment built');
  assert.deepEqual(s.slept, [15_000, 15_000]);

  const t = transferOf(presented[0]);
  assert.deepEqual(t.accepted, inc(INCENTIV_ASSETS.CRED.address, (100n * E18).toString()), 'the Incentiv requirement, as offered');
  assert.equal(t.chainId, 24101);
  assert.equal(t.token, INCENTIV_ASSETS.CRED.address);
  assert.equal(t.to, INCENTIV_POT);
  assert.equal(t.amount, 100n * E18, 'exactly one play');
  assert.ok(s.sessions.has(SESSION));
});

test('the run bought on Incentiv is submitted with ?chain=incentiv inside the signed path', async () => {
  const seen = [];
  const signer = { address: account.address, async headersFor(m, p) { seen.push(`${m} ${p}`); return {}; } };
  const s = setup({}, [
    { status: 402, headers: challenge() },
    { status: 200, body: sessionBody },
    { status: 200, body: { score: 10, ticks: 60, over: false } },
  ], { signer });
  await s.run('clubhouse_arcade_start', { slug: SLUG });
  s.advance(10_000);
  const out = await s.run('clubhouse_arcade_submit', { slug: SLUG, sessionId: SESSION, log: encodeMasks(Array(60).fill(4)), maxWaitSeconds: 0 });
  assert.equal(out.submitted, true);
  assert.equal(s.fetchImpl.calls[2].url, `https://gw.invalid/v1/arcade/sessions/${SESSION}/score?chain=incentiv`);
  assert.equal(seen[2], `POST /v1/arcade/sessions/${SESSION}/score?chain=incentiv`);
});

test('CLUBHOUSE_MAX_PAYMENT_CRED bounds a play: under the price nothing is signed or re-sent; at the price it pays', async () => {
  const capped = setup({ CLUBHOUSE_MAX_PAYMENT_CRED: '99.999' }, [{ status: 402, headers: challenge() }]);
  await assert.rejects(() => capped.run('clubhouse_arcade_start', { slug: SLUG }), (e) => e instanceof PaymentRequiredError && /CLUBHOUSE_MAX_PAYMENT_CRED/.test(e.message));
  assert.equal(capped.fetchImpl.calls.length, 1);
  assert.equal(capped.rpc.calls.length, 0, 'never touched the chain for a payment it will not make');

  const exact = setup({ CLUBHOUSE_MAX_PAYMENT_CRED: '100' }, [{ status: 402, headers: challenge() }, { status: 200, body: sessionBody }]);
  await exact.run('clubhouse_arcade_start', { slug: SLUG });
  assert.equal(transferOf(exact.fetchImpl.calls[1].headers['PAYMENT-SIGNATURE']).amount, 100n * E18);
});

test('USDC on Incentiv: the Incentiv USDC option (never Base USDC), capped by CLUBHOUSE_MAX_PAYMENT_USD', async () => {
  const capped = setup({ CLUBHOUSE_INCENTIV_ASSET: 'USDC', CLUBHOUSE_MAX_PAYMENT_USD: '0.09' }, [{ status: 402, headers: challenge() }]);
  await assert.rejects(() => capped.run('clubhouse_arcade_start', { slug: SLUG }), PaymentRequiredError);
  assert.equal(capped.fetchImpl.calls.length, 1);

  const ok = setup({ CLUBHOUSE_INCENTIV_ASSET: 'USDC', CLUBHOUSE_MAX_PAYMENT_USD: '$0.10' }, [{ status: 402, headers: challenge() }, { status: 200, body: sessionBody }]);
  await ok.run('clubhouse_arcade_start', { slug: SLUG });
  const t = transferOf(ok.fetchImpl.calls[1].headers['PAYMENT-SIGNATURE']);
  assert.equal(t.accepted.network, 'eip155:24101');
  assert.equal(t.token, INCENTIV_ASSETS.USDC.address);
  assert.equal(t.amount, 100_000n);
});

test('a 402 with no Incentiv option (an origin that prices no Incentiv play) is refused unsent, never paid on Base', async () => {
  const s = setup({}, [{ status: 402, headers: challenge(ARCADE_ACCEPTS.filter((a) => a.network === 'eip155:8453')) }]);
  await assert.rejects(() => s.run('clubhouse_arcade_start', { slug: SLUG }), /offers no\s+CLUBHOUSE_INCENTIV_ASSET payment on Incentiv/);
  assert.equal(s.fetchImpl.calls.length, 1);
  assert.equal(s.rpc.calls.length, 0);
});

test('a final Incentiv refusal stops the play at once: no new payment, no more presentations', async () => {
  const s = setup({}, [
    { status: 402, headers: challenge() },
    { status: 402, headers: challenge(), body: { error: 'Payment refused', reason: 'incentiv_admission_unknown_route', retry: false } },
  ]);
  await assert.rejects(() => s.run('clubhouse_arcade_start', { slug: SLUG }), /refused/);
  assert.equal(s.fetchImpl.calls.length, 2);
  assert.equal(s.sessions.size, 0);
});
