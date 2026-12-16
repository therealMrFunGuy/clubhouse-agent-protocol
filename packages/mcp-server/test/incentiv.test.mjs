/**
 * Paying on Incentiv (`incentiv-eoa-tx`): what goes on the wire, and the ways it must
 * not go wrong.
 *
 * The real modules run (built dist), with a real viem account signing; only the
 * Incentiv RPC and the gateway are scripted fakes, so nothing touches a network.
 * The money properties: one payment is SIGNED once and PRESENTED (the same bytes)
 * until accepted; only CRED/USDC by our own address table; never over the cap; and
 * in-game calls name the chain inside the path they sign.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  decodeFunctionData,
  parseAbi,
  parseTransaction,
  recoverTransactionAddress,
  serializeTransaction,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import {
  INCENTIV_ASSETS,
  buildIncentivPayload,
  deadlineMarker,
  isIncentivRetry,
  quoteFees,
  selectIncentivRequirement,
  validUntilFor,
} from '../dist/incentiv.js';
import { incentivPaymentMaker, paymentMakerFromEnv, toBaseUnits } from '../dist/payment.js';
import { ClubhouseApi, PaymentRequiredError } from '../dist/api.js';
import { PaymentPendingError } from '../dist/pending.js';

// Throwaway key — never funded, not derived from anything real.
const KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const account = privateKeyToAccount(KEY);
const POT = '0x7d9b82ad6967ca8c8fda6586718f76391c612d99';
const E18 = 10n ** 18n;

const credReq = (over = {}) => ({
  scheme: 'incentiv-eoa-tx',
  network: 'eip155:24101',
  asset: INCENTIV_ASSETS.CRED.address,
  amount: (500n * E18).toString(),
  payTo: POT,
  maxTimeoutSeconds: 120,
  extra: { paymentFlow: 'upfront' },
  ...over,
});
const usdcReq = (over = {}) => credReq({ asset: INCENTIV_ASSETS.USDC.address, amount: '500000', ...over });
const baseReq = { scheme: 'exact', network: 'eip155:8453', asset: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', amount: '500000', payTo: POT, maxTimeoutSeconds: 60 };

const b64 = (v) => Buffer.from(JSON.stringify(v), 'utf8').toString('base64');
const unb64 = (s) => JSON.parse(Buffer.from(s, 'base64').toString('utf8'));
const erc20 = parseAbi(['function transfer(address to, uint256 amount) returns (bool)']);

/** A scripted Incentiv RPC. */
function fakeRpc(over = {}) {
  const calls = [];
  const answers = {
    eth_chainId: '0x5e25',
    eth_getTransactionCount: '0x7',
    eth_getBlockByNumber: { baseFeePerGas: '0x' + (37_001n * 10n ** 9n).toString(16) },
    eth_estimateGas: '0x' + (52_000).toString(16),
    ...over,
  };
  const rpc = async (method, params) => {
    calls.push({ method, params });
    const a = answers[method];
    if (a instanceof Error) throw a;
    if (a === undefined) throw new Error(`unscripted ${method}`);
    return a;
  };
  rpc.calls = calls;
  return rpc;
}

// ── selecting what to pay ──────────────────────────────────────────────────

test('picks the CRED eoa-tx requirement from a mixed 402', () => {
  const r = selectIncentivRequirement([baseReq, usdcReq(), credReq(), credReq({ scheme: 'incentiv-userop' })], 'CRED', 5000n * E18);
  assert.equal(r.asset, INCENTIV_ASSETS.CRED.address);
  assert.equal(r.scheme, 'incentiv-eoa-tx');
});

test('USDC when the operator chose USDC', () => {
  const r = selectIncentivRequirement([credReq(), usdcReq()], 'USDC', 5_000_000n);
  assert.equal(r.asset, INCENTIV_ASSETS.USDC.address);
});

test('never pays an asset outside our own address table, whatever the 402 calls it', () => {
  const fake = credReq({ asset: '0x000000000000000000000000000000000000dead' });
  assert.equal(selectIncentivRequirement([fake], 'CRED', 5000n * E18), null);
});

test('never pays over the cap', () => {
  assert.equal(selectIncentivRequirement([credReq()], 'CRED', 499n * E18), null);
  assert.ok(selectIncentivRequirement([credReq()], 'CRED', 500n * E18));
});

test('refuses userop, other networks, and malformed fields', () => {
  const cap = 5000n * E18;
  for (const bad of [
    credReq({ scheme: 'incentiv-userop' }),
    credReq({ network: 'eip155:8453' }),
    credReq({ payTo: 'not-an-address' }),
    credReq({ amount: '0' }),
    credReq({ amount: '1e21' }),
    credReq({ maxTimeoutSeconds: 0 }),
    credReq({ maxTimeoutSeconds: 301 }),
    null,
  ]) {
    assert.equal(selectIncentivRequirement([bad], 'CRED', cap), null, JSON.stringify(bad));
  }
  assert.equal(selectIncentivRequirement('nope', 'CRED', cap), null);
});

// ── the signed transaction ─────────────────────────────────────────────────

test('deadline marker: "x402", uint64 validUntil, 8 zero bytes', () => {
  assert.equal(deadlineMarker(0x65000000), '0x78343032000000006500000000000000' + '00000000');
  assert.equal(deadlineMarker(1).length, 42);
  assert.throws(() => deadlineMarker(0));
});

test('validUntil sits inside the window the origin accepts', () => {
  const now = 1_800_000_000;
  for (const t of [1, 5, 30, 120, 300, 999]) {
    const v = validUntilFor(now, t);
    assert.ok(v > now, `t=${t}`);
    assert.ok(v <= now + Math.min(t, 300) + 5, `t=${t}`);
  }
});

test('builds exactly the transaction the origin decodes: canonical, Incentiv, transfer(payTo, amount), one marker', async () => {
  const now = 1_800_000_000;
  const req = credReq();
  const fees = { nonce: 7, gas: 65_000n, maxFeePerGas: 74_003n * 10n ** 9n, maxPriorityFeePerGas: 10n ** 9n };
  const payload = await buildIncentivPayload({ requirement: req, fees, nowSec: now, signTransaction: (tx) => account.signTransaction(tx) });
  assert.equal(payload.x402Version, 2);
  assert.deepEqual(payload.accepted, req);
  const raw = payload.payload.signedTransaction;
  assert.match(raw, /^0x02[0-9a-f]+$/);
  const tx = parseTransaction(raw);
  assert.equal(serializeTransaction(tx), raw, 'canonical encoding');
  assert.equal(tx.chainId, 24101);
  assert.equal(tx.to.toLowerCase(), req.asset);
  assert.ok(tx.value === undefined || tx.value === 0n);
  assert.equal(tx.nonce, 7);
  assert.equal(tx.gas, 65_000n);
  const call = decodeFunctionData({ abi: erc20, data: tx.data });
  assert.equal(call.functionName, 'transfer');
  assert.equal(call.args[0].toLowerCase(), POT);
  assert.equal(call.args[1], 500n * E18);
  assert.equal(tx.accessList.length, 1);
  assert.equal(tx.accessList[0].storageKeys.length, 0);
  assert.equal(tx.accessList[0].address.toLowerCase(), deadlineMarker(validUntilFor(now, 120)));
  assert.equal((await recoverTransactionAddress({ serializedTransaction: raw })).toLowerCase(), account.address.toLowerCase());
});

test('refuses to sign gas or fees the origin would refuse', async () => {
  const base = { requirement: credReq(), nowSec: 1, signTransaction: (tx) => account.signTransaction(tx) };
  const ok = { nonce: 0, gas: 60_000n, maxFeePerGas: 10n ** 13n, maxPriorityFeePerGas: 10n ** 9n };
  await assert.rejects(buildIncentivPayload({ ...base, fees: { ...ok, gas: 120_001n } }));
  await assert.rejects(buildIncentivPayload({ ...base, fees: { ...ok, maxFeePerGas: 1_000_001n * 10n ** 9n } }));
  await assert.rejects(buildIncentivPayload({ ...base, fees: { ...ok, maxPriorityFeePerGas: 10n ** 14n } }));
  await buildIncentivPayload({ ...base, fees: { ...ok, gas: 120_000n } });
});

// ── fees from the chain ────────────────────────────────────────────────────

test('quoteFees: pending nonce, 2x base fee + 1 gwei tip, estimate + 25%', async () => {
  const rpc = fakeRpc();
  const q = await quoteFees({ rpc, from: account.address, requirement: credReq(), maxFeeGwei: 200_000n });
  assert.equal(q.nonce, 7);
  assert.equal(q.gas, 65_000n);
  assert.equal(q.maxPriorityFeePerGas, 10n ** 9n);
  assert.equal(q.maxFeePerGas, 2n * 37_001n * 10n ** 9n + 10n ** 9n);
  assert.deepEqual(rpc.calls.find((c) => c.method === 'eth_getTransactionCount').params, [account.address, 'pending']);
});

test('quoteFees refuses the wrong chain, a fee over the cap, and a transfer needing too much gas', async () => {
  const args = { from: account.address, requirement: credReq(), maxFeeGwei: 200_000n };
  await assert.rejects(quoteFees({ ...args, rpc: fakeRpc({ eth_chainId: '0x2105' }) }), /chain/);
  await assert.rejects(quoteFees({ ...args, maxFeeGwei: 74_000n, rpc: fakeRpc() }), /CLUBHOUSE_INCENTIV_MAX_FEE_GWEI/);
  await assert.rejects(quoteFees({ ...args, rpc: fakeRpc({ eth_estimateGas: '0x' + (100_000).toString(16) }) }), /gas/);
  await assert.rejects(quoteFees({ ...args, rpc: fakeRpc({ eth_estimateGas: new Error('execution reverted') }) }), /reverted/);
  await assert.rejects(quoteFees({ ...args, rpc: fakeRpc({ eth_getBlockByNumber: {} }) }), /base fee/);
});

// ── the payer ──────────────────────────────────────────────────────────────

const challengeOf = (accepts) => (name) => (name === 'PAYMENT-REQUIRED' ? b64({ x402Version: 2, accepts }) : null);

test('payer: builds a PAYMENT-SIGNATURE for the CRED requirement', async () => {
  const payer = incentivPaymentMaker({}, account, { rpc: fakeRpc(), now: () => 1_800_000_000 });
  assert.equal(payer.chain, 'incentiv');
  const h = await payer.headersFor(challengeOf([baseReq, usdcReq(), credReq()]));
  const p = unb64(h['PAYMENT-SIGNATURE']);
  assert.equal(p.accepted.asset, INCENTIV_ASSETS.CRED.address);
  assert.match(p.payload.signedTransaction, /^0x02/);
});

test('payer: nothing to pay when the 402 offers no Incentiv CRED, or it is over the cap', async () => {
  const rpc = fakeRpc();
  const payer = incentivPaymentMaker({}, account, { rpc });
  assert.equal(await payer.headersFor(challengeOf([baseReq])), null);
  assert.equal(await payer.headersFor(() => null), null);
  const capped = incentivPaymentMaker({ CLUBHOUSE_MAX_PAYMENT_CRED: '499.9' }, account, { rpc });
  assert.equal(await capped.headersFor(challengeOf([credReq()])), null);
  assert.equal(rpc.calls.length, 0, 'never touched the chain for a payment it will not make');
});

test('payer: USDC is capped by CLUBHOUSE_MAX_PAYMENT_USD', async () => {
  const rpc = fakeRpc();
  const usd = incentivPaymentMaker({ CLUBHOUSE_INCENTIV_ASSET: 'usdc', CLUBHOUSE_MAX_PAYMENT_USD: '$0.49' }, account, { rpc });
  assert.equal(await usd.headersFor(challengeOf([usdcReq()])), null);
  const ok = incentivPaymentMaker({ CLUBHOUSE_INCENTIV_ASSET: 'USDC', CLUBHOUSE_MAX_PAYMENT_USD: '0.50' }, account, { rpc });
  assert.ok(await ok.headersFor(challengeOf([usdcReq()])));
});

test('payer: bad configuration fails at startup, not mid-payment', () => {
  assert.throws(() => incentivPaymentMaker({ CLUBHOUSE_INCENTIV_ASSET: 'WETH' }, account), /CRED or USDC/);
  assert.throws(() => incentivPaymentMaker({ CLUBHOUSE_MAX_PAYMENT_CRED: 'lots' }, account), /ceiling/);
  assert.throws(() => incentivPaymentMaker({ CLUBHOUSE_MAX_PAYMENT_CRED: '0' }, account), /ceiling/);
  assert.throws(() => incentivPaymentMaker({ CLUBHOUSE_INCENTIV_MAX_FEE_GWEI: '1.5' }, account), /MAX_FEE_GWEI/);
});

test('toBaseUnits is exact and refuses what it cannot represent', () => {
  assert.equal(toBaseUnits('5000', 18), 5000n * E18);
  assert.equal(toBaseUnits('0.5', 6), 500_000n);
  assert.equal(toBaseUnits('0.0000001', 6), null);
  assert.equal(toBaseUnits('-1', 6), null);
  assert.equal(toBaseUnits('1e3', 6), null);
});

test('paymentMakerFromEnv: CLUBHOUSE_CHAIN=incentiv selects the Incentiv payer; unknown chains are refused', () => {
  assert.equal(paymentMakerFromEnv({ CLUBHOUSE_AGENT_PRIVATE_KEY: KEY, CLUBHOUSE_CHAIN: 'incentiv' }).chain, 'incentiv');
  assert.equal(paymentMakerFromEnv({ CLUBHOUSE_AGENT_PRIVATE_KEY: KEY }).chain, undefined);
  assert.throws(() => paymentMakerFromEnv({ CLUBHOUSE_AGENT_PRIVATE_KEY: KEY, CLUBHOUSE_CHAIN: 'solana' }), /CLUBHOUSE_CHAIN/);
});

// ── the API client: present the same payment until accepted ───────────────

function fakeFetch(script) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, headers: init?.headers ?? {}, method: init?.method });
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

const CHALLENGE = { 'payment-required': b64({ x402Version: 2, accepts: [credReq()] }) };
const retry = (reason) => ({ status: 402, headers: CHALLENGE, body: { error: 'not yet', reason, retry: true, retryAfterSeconds: 15 } });

function countingPayer() {
  const p = {
    address: account.address,
    chain: 'incentiv',
    calls: 0,
    async headersFor() {
      p.calls += 1;
      return { 'PAYMENT-SIGNATURE': `signed-${p.calls}` };
    },
  };
  return p;
}

test('presents the SAME payment through every incentiv_retry_* until the seat, signing once', async () => {
  const fetchImpl = fakeFetch([
    { status: 402, headers: CHALLENGE },
    retry('incentiv_retry_submitted'),
    retry('incentiv_retry_pending'),
    retry('incentiv_retry_shallow'),
    { status: 200, body: { status: 'queued' } },
  ]);
  const slept = [];
  const payer = countingPayer();
  const api = new ClubhouseApi({ payer, fetchImpl, sleep: async (ms) => { slept.push(ms); } });
  const out = await api.post('/v1/matchmaking/queue', { game: 'chess' });
  assert.equal(out.status, 'queued');
  assert.equal(payer.calls, 1, 'one payment signed');
  assert.equal(fetchImpl.calls.length, 5);
  for (const c of fetchImpl.calls.slice(1)) assert.equal(c.headers['PAYMENT-SIGNATURE'], 'signed-1');
  assert.deepEqual(slept, [15_000, 15_000, 15_000]);
  // The paid route takes its chain from the payment, never ?chain=.
  for (const c of fetchImpl.calls) assert.equal(c.url, 'https://agents.goclubhouse.io/v1/matchmaking/queue');
});

test('a final refusal stops at once: no new payment, no more presentations', async () => {
  const fetchImpl = fakeFetch([
    { status: 402, headers: CHALLENGE },
    { status: 402, headers: CHALLENGE, body: { error: 'Payment refused', reason: 'incentiv_admission_bracket_full', retry: false } },
  ]);
  const payer = countingPayer();
  const api = new ClubhouseApi({ payer, fetchImpl, sleep: async () => {} });
  await assert.rejects(api.post('/v1/matchmaking/queue', {}), (e) => e instanceof PaymentRequiredError && /refused/.test(e.message));
  assert.equal(fetchImpl.calls.length, 2);
  assert.equal(payer.calls, 1);
});

test('presentations are bounded, and pausing never signs a second payment: the next call resumes the same one', async () => {
  const fetchImpl = fakeFetch([
    { status: 402, headers: CHALLENGE },
    retry('incentiv_retry_pending'), retry('incentiv_retry_pending'), retry('incentiv_retry_pending'),
    { status: 200, body: { status: 'queued' } },
  ]);
  const payer = countingPayer();
  const api = new ClubhouseApi({ payer, fetchImpl, sleep: async () => {}, maxPresentations: 3 });
  // Not refused, so it may still land: "pending", and the payment is kept.
  await assert.rejects(api.post('/v1/matchmaking/queue', {}), (e) => e instanceof PaymentPendingError && e.paused && /after 3 presentations/.test(e.message));
  assert.equal(fetchImpl.calls.length, 4);
  const out = await api.post('/v1/matchmaking/queue', {});
  assert.equal(out.status, 'queued');
  assert.equal(fetchImpl.calls.length, 5, 'no new probe: straight to presenting the kept payment');
  assert.equal(fetchImpl.calls[4].headers['PAYMENT-SIGNATURE'], 'signed-1');
  assert.equal(payer.calls, 1);
});

test('an absurd retryAfterSeconds is not obeyed', async () => {
  const fetchImpl = fakeFetch([
    { status: 402, headers: CHALLENGE },
    { status: 402, body: { reason: 'incentiv_retry_pending', retry: true, retryAfterSeconds: 99999 } },
    { status: 200, body: {} },
  ]);
  const slept = [];
  const api = new ClubhouseApi({ payer: countingPayer(), fetchImpl, sleep: async (ms) => { slept.push(ms); } });
  await api.post('/v1/matchmaking/queue', {});
  assert.deepEqual(slept, [15_000]);
});

test('isIncentivRetry: only retry:true with an incentiv_retry_* reason', () => {
  assert.equal(isIncentivRetry({ retry: true, reason: 'incentiv_retry_pending' }), true);
  assert.equal(isIncentivRetry({ retry: true, reason: 'insufficient_funds' }), false);
  assert.equal(isIncentivRetry({ retry: false, reason: 'incentiv_retry_pending' }), false);
  assert.equal(isIncentivRetry(null), false);
});

test('in-game calls carry ?chain=incentiv INSIDE the signed path; paid routes do not', async () => {
  const signed = [];
  const signer = { address: account.address, async headersFor(method, path) { signed.push(`${method} ${path}`); return {}; } };
  const fetchImpl = fakeFetch([{ status: 200, body: {} }, { status: 200, body: {} }, { status: 200, body: {} }, { status: 200, body: {} }]);
  const api = new ClubhouseApi({ payer: countingPayer(), signer, fetchImpl });
  await api.post('/v1/chess/7/move', { move: 'e2e4' });
  await api.get('/v1/tournaments?status=open');
  await api.post('/v1/tournaments/12/join', {});
  await api.get('/v1/games?chain=polygon');
  assert.deepEqual(fetchImpl.calls.map((c) => c.url.replace('https://agents.goclubhouse.io', '')), [
    '/v1/chess/7/move?chain=incentiv',
    '/v1/tournaments?status=open&chain=incentiv',
    '/v1/tournaments/12/join',
    '/v1/games?chain=polygon',
  ]);
  assert.deepEqual(signed, [
    'POST /v1/chess/7/move?chain=incentiv',
    'GET /v1/tournaments?status=open&chain=incentiv',
    'POST /v1/tournaments/12/join',
    'GET /v1/games?chain=polygon',
  ]);
});

test('a Base payer is untouched: no ?chain=, and a paid 402 is still final', async () => {
  const fetchImpl = fakeFetch([{ status: 200, body: {} }, { status: 402, headers: CHALLENGE }, retry('incentiv_retry_pending')]);
  const basePayer = { address: '0xP', async headersFor() { return { 'PAYMENT-SIGNATURE': 'x' }; } };
  const api = new ClubhouseApi({ payer: basePayer, fetchImpl, sleep: async () => { throw new Error('must not wait'); } });
  await api.post('/v1/chess/7/move', {});
  assert.equal(fetchImpl.calls[0].url, 'https://agents.goclubhouse.io/v1/chess/7/move');
  await assert.rejects(api.post('/v1/matchmaking/queue', {}), PaymentRequiredError);
  assert.equal(fetchImpl.calls.length, 3);
});
