/**
 * Arcade plays on Incentiv, through the REAL Worker, against a stub origin.
 *
 * Both sides of the deploy order are driven here:
 *
 *   - TODAY's origin, whose Incentiv `supported` carries seat and buy-in prices but
 *     no `arcadeBase`: this gateway must keep selling seats on Incentiv exactly as
 *     before, and sell no arcade play there (not in the 402, and a presented payment
 *     is refused before verify, so the origin is never asked to broadcast it).
 *   - The origin once it adds `arcadeBase`: the arcade 402 lists the Base `exact`
 *     options AND the Incentiv `incentiv-eoa-tx` options at the arcade price, and a
 *     play is paid upfront: verify (retry until deep) → origin → settle → report, in
 *     that order, and a play the origin refuses is never settled.
 *
 * Same harness as arcadeWorker.test.mjs: index.ts bundled with esbuild, the only
 * network a stub `globalThis.fetch` that answers for the origin and throws for
 * anything else. The Worker caches the origin's Incentiv offer per isolate for a
 * minute, so each origin shape gets its OWN module instance (a fresh import URL),
 * the way a fresh isolate would see it.
 */

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash, createHmac } from 'node:crypto';
import { build } from 'esbuild';
import { encodeFunctionData, parseAbi } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

import { canonicalString } from '../src/origin.ts';

const GATEWAY = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ORIGIN = 'https://origin.invalid';
const SECRET = 'test-hmac-secret-not-a-real-one';
const BASE_POT = '0x000000000000000000000000000000000000dEaD';
const INCENTIV_POT = '0x7d9b82ad6967ca8c8fda6586718f76391c612d99';
const ENV = { AGENT_POT_ADDRESS: BASE_POT, ORIGIN_BASE_URL: ORIGIN, ORIGIN_HMAC_SECRET: SECRET, INCENTIV_X402: '1' };

const USDC_BASE = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const WETH_BASE = '0x4200000000000000000000000000000000000006';
const CRED_BASE = '0xfd1c03e25d061b0a810f129fb0c479f0a56942c6';
const USDC_INC = '0x16e43840d8d79896a389a3de85ab0b0210c05685';
const CRED_INC = '0xfd1c03e25d061b0a810f129fb0c479f0a56942c6';
const E18 = 10n ** 18n;

/** Section 1 of the contract: 0.10 USDC and 100 CRED a play (a fifth of the 500 CRED seat). */
const ARCADE_USDC = '100000';
const ARCADE_CRED = (100n * E18).toString();
const SEAT_CRED = (500n * E18).toString();

/** The origin's Incentiv asset list. `arcade` adds `arcadeBase` the way the new origin does. */
const incentivAssets = (arcade = {}) => [
  { symbol: 'USDC', address: USDC_INC, decimals: 6, seatBase: '500000', tournamentBase: '5000000', ...(arcade.usdc ? { arcadeBase: arcade.usdc } : {}) },
  { symbol: 'CRED', address: CRED_INC, decimals: 18, seatBase: SEAT_CRED, tournamentBase: (5000n * E18).toString(), ...(arcade.cred ? { arcadeBase: arcade.cred } : {}) },
];

const agent = privateKeyToAccount(generatePrivateKey());
const sha = (s) => createHash('sha256').update(s, 'utf8').digest('hex');
const unb64 = (s) => JSON.parse(Buffer.from(s, 'base64').toString('utf8'));
const b64 = (v) => Buffer.from(JSON.stringify(v), 'utf8').toString('base64');
const NONCE = 'incentiv-x402:24101:0x' + 'cd'.repeat(32);
const TX = '0x' + 'ef'.repeat(32);
const SESSION = 'c1a55c00-0000-4000-8000-1bc8afb9c6a6';

let dir;
let outfile;
let instances = 0;
const realFetch = globalThis.fetch;

/** Every request the Worker sent to the origin, and the script for answering. */
const origin = { calls: [], answer: null };

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'cap-gw-inc-'));
  outfile = join(dir, 'worker.mjs');
  await build({
    entryPoints: [join(GATEWAY, 'src/index.ts')],
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    conditions: ['workerd', 'worker', 'browser'],
    mainFields: ['module', 'main'],
    outfile,
    logLevel: 'error',
  });
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.origin !== ORIGIN) throw new Error(`test tried to reach ${url.origin} — only the stub origin is allowed`);
    const headers = Object.fromEntries(new Headers(init.headers).entries());
    const body = init.body === undefined ? '' : String(init.body);
    const call = { method: init.method, path: url.pathname.replace('/api/internal/agent/v1', ''), search: url.search, headers, body, rawPath: url.pathname };
    origin.calls.push(call);
    const { status = 200, json = {}, headers: h = {} } = origin.answer(call) ?? { status: 500, json: { error: 'unscripted origin call' } };
    return new Response(JSON.stringify(json), { status, headers: { 'content-type': 'application/json', ...h } });
  };
});

after(() => {
  globalThis.fetch = realFetch;
  rmSync(dir, { recursive: true, force: true });
});

/** A fresh Worker module (a fresh isolate's caches), answering through `answer`. */
async function freshWorker(answer) {
  origin.calls = [];
  origin.answer = answer;
  instances += 1;
  return (await import(`${pathToFileURL(outfile).href}?isolate=${instances}`)).default;
}

/**
 * The origin's facilitator: Base `exact` on base-mainnet; on Incentiv, the scheme
 * with `assets` (prices) as given, and verify/settle answers from the script.
 */
function facilitator({ assets, verify = [], settle = { success: true, transaction: TX } } = {}) {
  const verifies = [...verify];
  return (c) => {
    if (c.path === '/facilitator/supported') {
      const chainId = JSON.parse(c.body).chainId;
      if (chainId === 'incentiv') {
        return { json: { kinds: [{ x402Version: 2, scheme: 'incentiv-eoa-tx', network: 'eip155:24101', extra: { payTo: INCENTIV_POT, assets } }], extensions: [], signers: {} } };
      }
      return { json: { kinds: [{ x402Version: 2, scheme: 'exact', network: 'eip155:8453' }], extensions: [], signers: {} } };
    }
    if (c.path === '/facilitator/verify') {
      const b = JSON.parse(c.body);
      if (b.chainId !== 'incentiv') return { status: 500, json: { error: 'a Base verify in an Incentiv test' } };
      return { json: verifies.shift() ?? { isValid: false, invalidReason: 'unscripted' } };
    }
    if (c.path === '/facilitator/settle') return { json: settle };
    if (c.path === '/payments/settlement') return { json: { ok: true } };
    return null;
  };
}

const paidVerdict = (asset, amount) => ({
  isValid: true, payer: agent.address, extra: { nonce: NONCE, scheme: 'incentiv-eoa-tx', asset, amount },
});

/** The accepts of a 402, decoded. */
function acceptsOf(res) {
  assert.equal(res.status, 402);
  return unb64(res.headers.get('payment-required')).accepts;
}

/** A real signed incentiv-eoa-tx payment for `requirement` (the gateway never decodes it; the origin does). */
async function incentivPayment(requirement) {
  const signedTransaction = await agent.signTransaction({
    type: 'eip1559', chainId: 24101, nonce: 0, to: requirement.asset, value: 0n,
    data: encodeFunctionData({ abi: parseAbi(['function transfer(address,uint256) returns (bool)']), functionName: 'transfer', args: [requirement.payTo, BigInt(requirement.amount)] }),
    gas: 65_000n, maxFeePerGas: 75_000n * 10n ** 9n, maxPriorityFeePerGas: 10n ** 9n,
  });
  return b64({ x402Version: 2, accepted: requirement, payload: { signedTransaction } });
}

/** Recompute the envelope HMAC the way the origin does; true only if it verifies. */
function envelopeVerifies(call) {
  const h = call.headers;
  const expected = createHmac('sha256', SECRET)
    .update(canonicalString({
      timestamp: h['x-cap-timestamp'], nonce: h['x-cap-nonce'], method: call.method,
      path: call.path + call.search, bodyHash: sha(call.body), wallet: h['x-cap-wallet'] ?? '',
      chainId: h['x-chain-id'] ?? '', paymentHash: h['x-cap-payment'] ? sha(h['x-cap-payment']) : '',
      clientIp: h['x-cap-client-ip'] || undefined,
    }))
    .digest('hex');
  return expected === h['x-cap-signature'];
}

const post = (worker, path, { env = ENV, payment, body, ip } = {}) => worker.fetch(
  new Request(`https://agents.goclubhouse.io${path}`, {
    method: 'POST',
    body,
    headers: {
      ...(payment ? { 'PAYMENT-SIGNATURE': payment } : {}),
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(ip ? { 'cf-connecting-ip': ip } : {}),
    },
  }),
  env,
);

const ARCADE = '/v1/arcade/neural-tunnel/session';
const notArcadeOrAdmit = (c) => !c.path.includes('/arcade/') && !c.path.includes('/admit');

// ── Today's origin: no arcadeBase ──────────────────────────────────────────

test("today's origin (no arcadeBase): the arcade 402 offers Base only, and seats still list Incentiv", async () => {
  const worker = await freshWorker(facilitator({ assets: incentivAssets() }));
  const arcade = acceptsOf(await post(worker, ARCADE));
  assert.ok(arcade.length > 0);
  for (const a of arcade) assert.equal(a.network, 'eip155:8453', 'no Incentiv play without an origin arcade price');

  const seat = acceptsOf(await post(worker, '/v1/matchmaking/queue', { body: '{"game":"chess"}' }));
  const inc = seat.filter((a) => a.network === 'eip155:24101');
  assert.deepEqual(inc.map((a) => [a.scheme, a.asset, a.amount]), [
    ['incentiv-eoa-tx', USDC_INC, '500000'],
    ['incentiv-eoa-tx', CRED_INC, SEAT_CRED],
  ]);
  assert.ok(seat.some((a) => a.network === 'eip155:8453'), 'the Base seat options are still there');
  assert.ok(origin.calls.every(notArcadeOrAdmit), 'nothing but the facilitator was asked');
});

test("today's origin: an Incentiv payment presented for a play is refused BEFORE verify (nothing can be broadcast)", async () => {
  const worker = await freshWorker(facilitator({ assets: incentivAssets(), verify: [paidVerdict(CRED_INC, SEAT_CRED)] }));
  // The agent tries the seat price, then a made-up arcade price.
  for (const amount of [SEAT_CRED, ARCADE_CRED]) {
    const requirement = { scheme: 'incentiv-eoa-tx', network: 'eip155:24101', asset: CRED_INC, amount, payTo: INCENTIV_POT, maxTimeoutSeconds: 120, extra: { paymentFlow: 'upfront' } };
    const res = await post(worker, ARCADE, { payment: await incentivPayment(requirement) });
    assert.equal(res.status, 402);
    assert.match((await res.json()).error, /not accepted on this route/);
  }
  assert.deepEqual(origin.calls.filter((c) => c.path !== '/facilitator/supported'), [], 'no verify, no session, no settle');
});

test("today's origin: an Incentiv SEAT is still sold end to end (verify, origin, settle, report)", async () => {
  const worker = await freshWorker((c) => {
    if (c.path === '/matchmaking/queue') return { json: { status: 'queued' } };
    return facilitator({ assets: incentivAssets(), verify: [paidVerdict(CRED_INC, SEAT_CRED)] })(c);
  });
  const offered = acceptsOf(await post(worker, '/v1/matchmaking/queue', { body: '{"game":"chess"}' }))
    .find((a) => a.network === 'eip155:24101' && a.asset === CRED_INC);
  origin.calls = [];
  const res = await post(worker, '/v1/matchmaking/queue', { payment: await incentivPayment(offered), body: '{"game":"chess"}' });
  assert.equal(res.status, 200);
  assert.deepEqual(origin.calls.map((c) => c.path).filter((p) => p !== '/facilitator/supported'),
    ['/facilitator/verify', '/matchmaking/queue', '/facilitator/settle', '/payments/settlement']);
});

// ── The origin with arcadeBase ─────────────────────────────────────────────

test('with arcadeBase: the arcade 402 lists the Base exact options AND Incentiv eoa-tx at the arcade price', async () => {
  const worker = await freshWorker(facilitator({ assets: incentivAssets({ usdc: ARCADE_USDC, cred: ARCADE_CRED }) }));
  const accepts = acceptsOf(await post(worker, ARCADE));

  const base = accepts.filter((a) => a.network === 'eip155:8453');
  assert.deepEqual(
    Object.fromEntries(base.map((a) => [a.asset.toLowerCase(), [a.scheme, a.amount, a.payTo]])),
    {
      [USDC_BASE]: ['exact', '100000', BASE_POT],
      [WETH_BASE]: ['exact', '2000000000000', BASE_POT],
      [CRED_BASE]: ['exact', '2000000000000000000', BASE_POT],
    },
  );
  const inc = accepts.filter((a) => a.network === 'eip155:24101');
  assert.deepEqual(inc, [
    { scheme: 'incentiv-eoa-tx', network: 'eip155:24101', asset: USDC_INC, amount: ARCADE_USDC, payTo: INCENTIV_POT, maxTimeoutSeconds: 120, extra: { paymentFlow: 'upfront' } },
    { scheme: 'incentiv-eoa-tx', network: 'eip155:24101', asset: CRED_INC, amount: ARCADE_CRED, payTo: INCENTIV_POT, maxTimeoutSeconds: 120, extra: { paymentFlow: 'upfront' } },
  ]);
  assert.equal(accepts.length, base.length + inc.length);
  // A play takes every priced asset: no tournament-style admission round per 402.
  assert.ok(origin.calls.every(notArcadeOrAdmit));
});

test('with arcadeBase: a full Incentiv play — retry until deep, then verify, origin, settle, report, in order', async () => {
  const sessionBody = { sessionId: SESSION, seed: 1944909697, slug: 'neural-tunnel', engine: 'neural-tunnel-v1', version: 1, tickHz: 60, maxTicks: 216000 };
  const worker = await freshWorker((c) => {
    if (c.path === '/arcade/neural-tunnel/session') return { json: sessionBody };
    return answer(c);
  });
  const answer = facilitator({
    assets: incentivAssets({ usdc: ARCADE_USDC, cred: ARCADE_CRED }),
    verify: [{ isValid: false, invalidReason: 'incentiv_retry_submitted' }, paidVerdict(CRED_INC, ARCADE_CRED)],
  });

  const offered = acceptsOf(await post(worker, ARCADE)).find((a) => a.network === 'eip155:24101' && a.asset === CRED_INC);
  const payment = await incentivPayment(offered);

  // First presentation: broadcast, not deep yet. Nothing reaches the session route.
  origin.calls = [];
  const first = await post(worker, ARCADE, { payment, ip: '203.0.113.7' });
  assert.equal(first.status, 402);
  const firstBody = await first.json();
  assert.equal(firstBody.retry, true);
  assert.equal(firstBody.reason, 'incentiv_retry_submitted');
  assert.equal(first.headers.get('retry-after'), '15');
  assert.deepEqual(origin.calls.map((c) => c.path).filter((p) => p !== '/facilitator/supported'), ['/facilitator/verify']);

  // The verify carried the bound request and OUR requirement at the arcade price.
  const v = JSON.parse(origin.calls.find((c) => c.path === '/facilitator/verify').body);
  assert.equal(v.chainId, 'incentiv');
  assert.equal(v.paymentRequirements.amount, ARCADE_CRED);
  assert.equal(v.paymentRequirements.asset, CRED_INC);
  assert.equal(v.paymentRequirements.payTo, INCENTIV_POT);
  assert.deepEqual(v.request, { method: 'POST', pathWithQuery: ARCADE, rawBody: '' });
  assert.equal(v.binding, sha(`incentiv-x402-binding-v1\nPOST\n${ARCADE}\n${sha('')}`));

  // Same payment again, now 12 deep: verify → origin → settle → report.
  origin.calls = [];
  const paid = await post(worker, ARCADE, { payment, ip: '203.0.113.7' });
  assert.equal(paid.status, 200);
  assert.deepEqual(await paid.json(), sessionBody);
  assert.equal(paid.headers.get('x-cap-chain'), 'incentiv');
  const receiptOut = unb64(paid.headers.get('payment-response'));
  assert.deepEqual(receiptOut, { success: true, transaction: TX, network: 'eip155:24101', payer: agent.address.toLowerCase() });
  assert.deepEqual(origin.calls.map((c) => c.path).filter((p) => p !== '/facilitator/supported'),
    ['/facilitator/verify', '/arcade/neural-tunnel/session', '/facilitator/settle', '/payments/settlement']);

  const toOrigin = origin.calls.find((c) => c.path === '/arcade/neural-tunnel/session');
  assert.equal(toOrigin.headers['x-chain-id'], 'incentiv', 'the session is bought on Incentiv');
  assert.equal(toOrigin.headers['x-cap-wallet'], agent.address.toLowerCase());
  assert.deepEqual(JSON.parse(toOrigin.headers['x-cap-payment']), {
    nonce: NONCE, scheme: 'incentiv-eoa-tx', network: 'eip155:24101', asset: CRED_INC, amount: ARCADE_CRED, resource: ARCADE,
  });
  assert.ok(envelopeVerifies(toOrigin), 'the receipt must be covered by the envelope signature');
  const report = JSON.parse(origin.calls.find((c) => c.path === '/payments/settlement').body);
  assert.equal(report.nonce, NONCE);
  assert.equal(report.outcome, 'settled');
});

test('with arcadeBase: a play the origin refuses is never settled, and its refund notice reaches the agent', async () => {
  const answer = facilitator({ assets: incentivAssets({ usdc: ARCADE_USDC, cred: ARCADE_CRED }), verify: [paidVerdict(USDC_INC, ARCADE_USDC)] });
  const worker = await freshWorker((c) => {
    if (c.path === '/arcade/block-hopper/session') return { status: 409, json: { error: 'Payment already used' }, headers: { 'x-cap-refund': 'claimable' } };
    return answer(c);
  });
  const path = '/v1/arcade/block-hopper/session';
  const offered = acceptsOf(await post(worker, path)).find((a) => a.network === 'eip155:24101' && a.asset === USDC_INC);
  assert.equal(offered.amount, ARCADE_USDC);
  origin.calls = [];
  const res = await post(worker, path, { payment: await incentivPayment(offered) });
  assert.equal(res.status, 409);
  assert.equal(res.headers.get('x-cap-refund'), 'claimable');
  assert.deepEqual(origin.calls.map((c) => c.path).filter((p) => p !== '/facilitator/supported'),
    ['/facilitator/verify', '/arcade/block-hopper/session']);
});

test('an asset the origin gives no arcadeBase is not offered for a play (and an unknown cabinet is 404)', async () => {
  const worker = await freshWorker(facilitator({ assets: incentivAssets({ cred: ARCADE_CRED }) }));
  const inc = acceptsOf(await post(worker, ARCADE)).filter((a) => a.network === 'eip155:24101');
  assert.deepEqual(inc.map((a) => [a.asset, a.amount]), [[CRED_INC, ARCADE_CRED]]);
  assert.equal((await post(worker, '/v1/arcade/pinball/session')).status, 404);
});

test('a MALFORMED arcadeBase: seats still list Incentiv; the play offers no Incentiv option and refuses an Incentiv payment before verify', async () => {
  // Every asset's arcade price unreadable (a decimal, and a number instead of a string).
  const assets = incentivAssets({ usdc: '0.10', cred: 100 });
  const worker = await freshWorker(facilitator({ assets, verify: [paidVerdict(CRED_INC, ARCADE_CRED)] }));

  const seat = acceptsOf(await post(worker, '/v1/matchmaking/queue', { body: '{"game":"chess"}' }))
    .filter((a) => a.network === 'eip155:24101');
  assert.deepEqual(seat.map((a) => [a.asset, a.amount]), [[USDC_INC, '500000'], [CRED_INC, SEAT_CRED]], 'seats keep selling on Incentiv');

  const arcade = acceptsOf(await post(worker, ARCADE));
  assert.ok(arcade.length > 0);
  for (const a of arcade) assert.equal(a.network, 'eip155:8453', 'a price we cannot read is never offered');

  origin.calls = [];
  for (const amount of [ARCADE_CRED, '100', SEAT_CRED]) {
    const requirement = { scheme: 'incentiv-eoa-tx', network: 'eip155:24101', asset: CRED_INC, amount, payTo: INCENTIV_POT, maxTimeoutSeconds: 120, extra: { paymentFlow: 'upfront' } };
    const res = await post(worker, ARCADE, { payment: await incentivPayment(requirement) });
    assert.equal(res.status, 402);
    assert.match((await res.json()).error, /not accepted on this route/);
  }
  assert.deepEqual(origin.calls.filter((c) => c.path !== '/facilitator/supported'), [], 'no verify, no session, no settle');
});

test('with arcadeBase but INCENTIV_X402 off: no Incentiv option, and the origin is not asked for one', async () => {
  const worker = await freshWorker(facilitator({ assets: incentivAssets({ usdc: ARCADE_USDC, cred: ARCADE_CRED }) }));
  const { INCENTIV_X402: _off, ...env } = ENV;
  for (const a of acceptsOf(await post(worker, ARCADE, { env }))) assert.equal(a.network, 'eip155:8453');
  assert.ok(origin.calls.every((c) => !(c.path === '/facilitator/supported' && JSON.parse(c.body).chainId === 'incentiv')));
});
