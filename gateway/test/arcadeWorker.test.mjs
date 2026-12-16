/**
 * The agent arcade through the REAL Worker, end to end, against a stub origin.
 *
 * ## Why this bundles index.ts instead of testing the route tables
 *
 * The route tables are tested on their own (arcadeRoutes.test.mjs), but a table
 * can be right while the entrypoint that consults it is wrong: a branch order
 * that lets a prefix read swallow a signed route, a paid branch that forwards
 * before verifying, a passthrough that drops `Retry-After`. Those only show up
 * when a Request goes in one end and an envelope comes out the other.
 *
 * index.ts cannot be imported under node's type-stripping (extensionless
 * relative imports), so this bundles it with esbuild — the bundler wrangler
 * itself uses — and drives `fetch()` on the result. The ONLY network is a stub
 * `globalThis.fetch` that answers for the origin and throws for anything else,
 * so nothing here can reach a real service.
 */

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { build } from 'esbuild';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { x402Client, x402HTTPClient } from '@x402/core/client';
import { registerExactEvmScheme } from '@x402/evm/exact/client';

import { canonicalString } from '../src/origin.ts';
import { challengeString } from '../src/agentAuth.ts';

const GATEWAY = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ORIGIN = 'https://origin.invalid';
const SECRET = 'test-hmac-secret-not-a-real-one';
const POT = '0x000000000000000000000000000000000000dEaD';
const ENV = { AGENT_POT_ADDRESS: POT, ORIGIN_BASE_URL: ORIGIN, ORIGIN_HMAC_SECRET: SECRET };
const USDC_BASE = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';

const agent = privateKeyToAccount(generatePrivateKey());
const sha = (s) => createHash('sha256').update(s, 'utf8').digest('hex');

let worker;
let dir;
const realFetch = globalThis.fetch;

/** Every request the Worker sent to the origin, and the script for answering. */
const origin = { calls: [], answer: null };

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'cap-gw-'));
  const outfile = join(dir, 'worker.mjs');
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
  worker = (await import(outfile)).default;

  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.origin !== ORIGIN) throw new Error(`test tried to reach ${url.origin} — only the stub origin is allowed`);
    const headers = Object.fromEntries(new Headers(init.headers).entries());
    const body = init.body === undefined ? '' : String(init.body);
    const call = { method: init.method, path: url.pathname, search: url.search, headers, body };
    origin.calls.push(call);
    const { status = 200, json = {}, headers: h = {} } = origin.answer(call) ?? {};
    return new Response(JSON.stringify(json), { status, headers: { 'content-type': 'application/json', ...h } });
  };
});

after(() => {
  globalThis.fetch = realFetch;
  rmSync(dir, { recursive: true, force: true });
});

function reset(answer) {
  origin.calls = [];
  origin.answer = answer;
}

/** Recompute the envelope HMAC the way the origin does; true only if it verifies. */
function envelopeVerifies(call) {
  const h = call.headers;
  const bodyHash = sha(call.body);
  const paymentHash = h['x-cap-payment'] ? sha(h['x-cap-payment']) : '';
  const expected = createHmac('sha256', SECRET)
    .update(
      canonicalString({
        timestamp: h['x-cap-timestamp'],
        nonce: h['x-cap-nonce'],
        method: call.method,
        path: call.path.replace(/^\/api\/internal\/agent\/v1/, '') + call.search,
        bodyHash,
        wallet: h['x-cap-wallet'] ?? '',
        chainId: h['x-chain-id'] ?? '',
        paymentHash,
      }),
    )
    .digest('hex');
  return expected === h['x-cap-signature'];
}

async function signedRequest(method, pathWithQuery, body = '') {
  const timestamp = String(Date.now());
  const nonce = randomUUID();
  const signature = await agent.signMessage({
    message: challengeString({ timestamp, nonce, method, path: pathWithQuery, bodyHash: sha(body) }),
  });
  return new Request(`https://agents.goclubhouse.io${pathWithQuery}`, {
    method,
    body: body || undefined,
    headers: {
      'content-type': 'application/json',
      'x-cap-agent-address': agent.address,
      'x-cap-agent-timestamp': timestamp,
      'x-cap-agent-nonce': nonce,
      'x-cap-agent-signature': signature,
    },
  });
}

const call = (method, path, init = {}) => worker.fetch(new Request(`https://agents.goclubhouse.io${path}`, { method, ...init }), ENV);

// ── Free reads ─────────────────────────────────────────────────────────────

test('GET /v1/arcade/games is free and reaches the origin anonymously, under a valid envelope', async () => {
  reset(() => ({ json: { games: [{ slug: 'neural-tunnel', priceUsd: 0.1 }] } }));
  const res = await call('GET', '/v1/arcade/games');
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { games: [{ slug: 'neural-tunnel', priceUsd: 0.1 }] });
  assert.equal(origin.calls.length, 1);
  const c = origin.calls[0];
  assert.equal(c.path, '/api/internal/agent/v1/arcade/games');
  assert.equal(c.search, '?chain=base-mainnet');
  assert.equal(c.headers['x-cap-wallet'], '');
  assert.equal(c.headers['x-cap-payment'], undefined);
  assert.ok(envelopeVerifies(c), 'the origin would refuse this envelope');
});

test('board and pots are free reads; the board keeps its range', async () => {
  reset(() => ({ json: { range: 'week', entries: [] } }));
  assert.equal((await call('GET', '/v1/arcade/block-hopper/board?range=week')).status, 200);
  assert.equal((await call('GET', '/v1/arcade/pots')).status, 200);
  assert.deepEqual(
    origin.calls.map((c) => c.path + c.search),
    [
      '/api/internal/agent/v1/arcade/block-hopper/board?range=week&chain=base-mainnet',
      '/api/internal/agent/v1/arcade/pots?chain=base-mainnet',
    ],
  );
});

test('a board for a cabinet agents cannot play is a 404 that never reaches the origin', async () => {
  reset(() => ({ json: {} }));
  for (const p of ['/v1/arcade/pinball/board', '/v1/arcade/games/extra', '/v1/arcade', '/v1/arcade/neural-tunnel']) {
    const res = await call('GET', p);
    assert.equal(res.status, 404, p);
  }
  assert.equal(origin.calls.length, 0);
});

// ── Signed score submission ────────────────────────────────────────────────

const SESSION = 'c1a55c00-0000-4000-8000-1bc8afb9c6a6';
const SCORE_PATH = `/v1/arcade/sessions/${SESSION}/score`;
const REPLAY = JSON.stringify({ v: 1, table: 'neural-tunnel', seed: 1944909697, ticks: 262, log: 'AYYCBhQEAQAiAgEAJwEBAA' });

test('an UNSIGNED score submission is refused at the edge and never forwarded', async () => {
  reset(() => ({ json: { score: 999999 } }));
  const res = await call('POST', SCORE_PATH, { body: REPLAY, headers: { 'content-type': 'application/json' } });
  assert.equal(res.status, 401);
  assert.equal(origin.calls.length, 0);
});

test('a score signed for a DIFFERENT body is refused', async () => {
  reset(() => ({ json: {} }));
  const req = await signedRequest('POST', SCORE_PATH, REPLAY);
  const tampered = new Request(req.url, { method: 'POST', headers: req.headers, body: REPLAY.replace('262', '263') });
  assert.equal((await worker.fetch(tampered, ENV)).status, 401);
  assert.equal(origin.calls.length, 0);
});

test('a signed submission is forwarded as the signer, with the exact bytes, and the score comes back', async () => {
  reset(() => ({ json: { score: 7800, ticks: 262, over: true, engine: 'neural-tunnel-v1', rankDay: 1, rankWeek: 3 } }));
  const res = await worker.fetch(await signedRequest('POST', SCORE_PATH, REPLAY), ENV);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).score, 7800);
  const c = origin.calls[0];
  assert.equal(c.path, `/api/internal/agent/v1/arcade/sessions/${SESSION}/score`);
  assert.equal(c.headers['x-cap-wallet'], agent.address);
  assert.equal(c.body, REPLAY, 're-serialised bytes would not be the bytes the agent signed');
  // Free: no receipt rides along, so it can never be mistaken for a paid entry.
  assert.equal(c.headers['x-cap-payment'], undefined);
  assert.ok(envelopeVerifies(c));
});

test('a run for a play bought on Incentiv names its chain inside the signed path, and reaches Incentiv', async () => {
  reset(() => ({ json: { score: 10 } }));
  const res = await worker.fetch(await signedRequest('POST', `${SCORE_PATH}?chain=incentiv`, REPLAY), ENV);
  assert.equal(res.status, 200);
  const c = origin.calls[0];
  assert.equal(c.path + c.search, `/api/internal/agent/v1/arcade/sessions/${SESSION}/score?chain=incentiv`);
  assert.equal(c.headers['x-chain-id'], 'incentiv');
  assert.ok(envelopeVerifies(c));
  // An unknown chain is refused at the edge.
  reset(() => ({ json: {} }));
  assert.equal((await worker.fetch(await signedRequest('POST', `${SCORE_PATH}?chain=solana`, REPLAY), ENV)).status, 400);
  assert.equal(origin.calls.length, 0);
});

test('a 425 "not plausible yet" survives the hop with its retryAfterSec and Retry-After', async () => {
  reset(() => ({ status: 425, json: { error: 'Too early', retryAfterSec: 42 }, headers: { 'retry-after': '42' } }));
  const res = await worker.fetch(await signedRequest('POST', SCORE_PATH, REPLAY), ENV);
  assert.equal(res.status, 425);
  assert.equal((await res.json()).retryAfterSec, 42);
  assert.equal(res.headers.get('retry-after'), '42');
});


// ── The paid session ───────────────────────────────────────────────────────

const facilitatorAnswers = (call) => {
  const p = call.path.replace('/api/internal/agent/v1', '');
  if (p === '/facilitator/supported') {
    return {
      json: {
        kinds: [{ x402Version: 2, scheme: 'exact', network: 'eip155:8453' }],
        extensions: [],
        signers: {},
      },
    };
  }
  if (p === '/facilitator/verify') {
    const auth = JSON.parse(call.body).paymentPayload.payload.authorization;
    return { json: { isValid: true, payer: auth.from } };
  }
  if (p === '/facilitator/settle') {
    return { json: { success: true, transaction: `0x${'ab'.repeat(32)}`, network: 'eip155:8453', payer: agent.address } };
  }
  if (p === '/payments/settlement') return { json: { ok: true } };
  return null;
};

test('a malformed session id is not a signed route, and is never forwarded', async () => {
  // Falls through to the paid branch, which prices nothing here: 404. The x402
  // layer may ask the facilitator what it supports on the way; nothing else.
  reset((c) => facilitatorAnswers(c) ?? { json: { score: 1 } });
  for (const id of ['short', 'a'.repeat(129), 'has.dots.in.it', 'x/y/zzzzzzzz']) {
    const res = await worker.fetch(await signedRequest('POST', `/v1/arcade/sessions/${id}/score`, REPLAY), ENV);
    assert.equal(res.status, 404, id);
  }
  assert.deepEqual(origin.calls.filter((c) => c.path.includes('/arcade/')), []);
});

test('a play with no payment is a 402 for exactly 0.10 USDC (and 0.000002 WETH / 2 CRED) to the agent pot', async () => {
  reset((c) => facilitatorAnswers(c) ?? { status: 500, json: { error: 'unexpected origin call' } });
  const res = await call('POST', '/v1/arcade/neural-tunnel/session');
  assert.equal(res.status, 402);
  const challenge = JSON.parse(Buffer.from(res.headers.get('payment-required'), 'base64').toString('utf8'));
  const byAsset = Object.fromEntries(challenge.accepts.map((a) => [a.asset.toLowerCase(), a]));
  assert.equal(byAsset[USDC_BASE.toLowerCase()].amount, '100000');
  assert.equal(byAsset['0x4200000000000000000000000000000000000006'].amount, '2000000000000');
  assert.equal(byAsset['0xfd1c03e25d061b0a810f129fb0c479f0a56942c6'].amount, '2000000000000000000');
  for (const a of challenge.accepts) assert.equal(a.payTo, POT);
  // Nothing about the session reached the origin: only the facilitator was asked what it supports.
  assert.deepEqual(origin.calls.filter((c) => c.path.includes('/arcade/')), []);
});

test('a wrong method on the paid path is 405, an unknown cabinet is 404', async () => {
  reset((c) => facilitatorAnswers(c) ?? { status: 500, json: {} });
  const get = await call('GET', '/v1/arcade/block-hopper/session');
  assert.equal(get.status, 405);
  assert.equal(get.headers.get('allow'), 'POST');
  assert.equal((await call('POST', '/v1/arcade/pinball/session')).status, 404);
  assert.deepEqual(origin.calls.filter((c) => c.path.includes('/arcade/')), []);
});

test('a PAID play: verified, forwarded with the server-side terms, settled only after the origin grants it', async () => {
  const sessionBody = { sessionId: SESSION, seed: 1944909697, slug: 'neural-tunnel', engine: 'neural-tunnel-v1', version: 1, tickHz: 60, maxTicks: 216000, expiresAt: '2026-12-17T00:00:00Z' };
  const order = [];
  reset((c) => {
    order.push(c.path.replace('/api/internal/agent/v1', ''));
    if (c.path.endsWith('/arcade/neural-tunnel/session')) return { json: sessionBody };
    return facilitatorAnswers(c);
  });

  const first = await call('POST', '/v1/arcade/neural-tunnel/session');
  assert.equal(first.status, 402);

  // A real x402 v2 client signs a real EIP-3009 authorisation for the 402.
  const client = new x402Client();
  registerExactEvmScheme(client, { signer: { address: agent.address, signTypedData: (m) => agent.signTypedData(m) } });
  client.setSpendControls({ maxAmountPerPayment: '$1' });
  const http = new x402HTTPClient(client);
  const required = http.getPaymentRequiredResponse((n) => first.headers.get(n));
  const payload = await client.createPaymentPayload(required);
  const payHeaders = http.encodePaymentSignatureHeader(payload);

  order.length = 0;
  const paid = await call('POST', '/v1/arcade/neural-tunnel/session', { headers: payHeaders });
  assert.equal(paid.status, 200);
  assert.deepEqual(await paid.json(), sessionBody);
  assert.equal(paid.headers.get('x-cap-chain'), 'base-mainnet');

  const toOrigin = origin.calls.find((c) => c.path.endsWith('/arcade/neural-tunnel/session'));
  assert.equal(toOrigin.headers['x-cap-wallet'], agent.address);
  assert.equal(toOrigin.headers['x-chain-id'], 'base-mainnet');
  const receipt = JSON.parse(toOrigin.headers['x-cap-payment']);
  assert.deepEqual(
    { amount: receipt.amount, asset: receipt.asset, network: receipt.network, resource: receipt.resource },
    { amount: '100000', asset: USDC_BASE, network: 'eip155:8453', resource: '/v1/arcade/neural-tunnel/session' },
  );
  assert.ok(envelopeVerifies(toOrigin), 'the payment receipt must be covered by the envelope signature');
  // Verify, THEN the origin, THEN settle, THEN the report: a refused play never charges.
  assert.deepEqual(order, ['/facilitator/verify', '/arcade/neural-tunnel/session', '/facilitator/settle', '/payments/settlement']);
});

test('a play the origin refuses is never settled', async () => {
  const order = [];
  reset((c) => {
    order.push(c.path.replace('/api/internal/agent/v1', ''));
    if (c.path.endsWith('/arcade/block-hopper/session')) return { status: 409, json: { error: 'Payment already used' } };
    return facilitatorAnswers(c);
  });
  const first = await call('POST', '/v1/arcade/block-hopper/session');
  const client = new x402Client();
  registerExactEvmScheme(client, { signer: { address: agent.address, signTypedData: (m) => agent.signTypedData(m) } });
  const http = new x402HTTPClient(client);
  const payload = await client.createPaymentPayload(http.getPaymentRequiredResponse((n) => first.headers.get(n)));
  order.length = 0;
  const res = await call('POST', '/v1/arcade/block-hopper/session', { headers: http.encodePaymentSignatureHeader(payload) });
  assert.equal(res.status, 409);
  assert.deepEqual(order, ['/facilitator/verify', '/arcade/block-hopper/session']);
});

test('with Incentiv switched on and an origin that prices no Incentiv play, a play is offered on the primary network only', async () => {
  // Production runs INCENTIV_X402=1. This stub origin's facilitator offers no
  // Incentiv kind at all, so there is no arcade price on Incentiv to sell at;
  // arcadeIncentivWorker.test.mjs drives the origin that adds one.
  reset((c) => facilitatorAnswers(c) ?? { status: 500, json: { error: 'unexpected origin call' } });
  const res = await worker.fetch(
    new Request('https://agents.goclubhouse.io/v1/arcade/neural-tunnel/session', { method: 'POST' }),
    { ...ENV, INCENTIV_X402: '1' },
  );
  assert.equal(res.status, 402);
  const challenge = JSON.parse(Buffer.from(res.headers.get('payment-required'), 'base64').toString('utf8'));
  assert.ok(challenge.accepts.length > 0);
  for (const a of challenge.accepts) assert.equal(a.network, 'eip155:8453');
  // A play is never put through the tournament admission dry-run.
  assert.deepEqual(origin.calls.filter((c) => /admit/.test(c.path)), []);
});
