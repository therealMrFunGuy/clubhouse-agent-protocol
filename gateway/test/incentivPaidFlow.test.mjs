/**
 * The gateway's Incentiv paid flow, end to end, against a STUB origin (re-review):
 * handleIncentivPaid drives verify → origin hop → settle → report exactly as the
 * Worker wires it (index.ts passes the real origin, quota and reporter).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handleIncentivPaid, offerFromSupported, incentivRequirements } from '../src/incentiv.ts';

const POT = '0x7d9b82ad6967ca8c8fda6586718f76391c612d99';
const CRED = '0xfd1c03e25d061b0a810f129fb0c479f0a56942c6';
const USDC = '0x16e43840d8d79896a389a3de85ab0b0210c05685';
const offerAt = (seat, buyIn = '5000000000000000000000', payTo = POT) => offerFromSupported({ kinds: [{
  x402Version: 2, scheme: 'incentiv-eoa-tx', network: 'eip155:24101',
  extra: { payTo, assets: [
    { address: USDC, seatBase: '500000', tournamentBase: '5000000' },
    { address: CRED, seatBase: seat, tournamentBase: buyIn },
  ] },
}] });
const NONCE = 'incentiv-x402:24101:0x' + 'ab'.repeat(32);
const PAYER = '0x' + 'a1'.repeat(20);

function stub({ offer = offerAt('500000000000000000000'), challenge = null, verify, origin = { status: 200, body: { status: 'queued' } }, settle = [{ success: true, transaction: '0x' + 'ab'.repeat(32) }], quota = null } = {}) {
  const calls = { verify: [], settle: 0, forward: [], report: [], sleeps: 0 };
  const settles = [...settle];
  const deps = {
    offer: async () => offer,
    challenge: async () => challenge ?? incentivRequirements('/v1/tournaments/7/join', offer),
    facilitator: async (action, payload, requirement, bound) => {
      if (action === 'verify') { calls.verify.push({ requirement, bound }); return verify; }
      calls.settle++;
      const s = settles.shift();
      if (s instanceof Error) throw s;
      return s;
    },
    forward: async (args) => {
      calls.forward.push(args);
      return new Response(JSON.stringify(origin.body), { status: origin.status, headers: origin.headers ?? {} });
    },
    report: async (o) => { calls.report.push(o); },
    quota: async () => quota,
    sleep: async () => { calls.sleeps++; },
  };
  return { deps, calls };
}
const paid = (amount, asset = CRED) => ({ isValid: true, payer: PAYER, extra: { nonce: NONCE, scheme: 'incentiv-eoa-tx', asset, amount } });
const accepted = (amount, path = '/v1/matchmaking/queue') => ({ scheme: 'incentiv-eoa-tx', network: 'eip155:24101', asset: CRED, payTo: POT, amount, maxTimeoutSeconds: 120, extra: { paymentFlow: 'upfront' } });
const run = (path, decoded, deps, body = '{"game":"chess"}') => handleIncentivPaid(
  new Request(`https://agents.goclubhouse.io${path}`, { method: 'POST', body, headers: { 'cf-connecting-ip': '203.0.113.7' } }),
  new URL(`https://agents.goclubhouse.io${path}`), path, decoded, deps,
);

test('retry, then paid: forwards with the PROVEN terms, settles, reports, and sends PAYMENT-RESPONSE', async () => {
  const decoded = { x402Version: 2, accepted: accepted('500000000000000000000'), payload: {} };
  const a = stub({ verify: { isValid: false, invalidReason: 'incentiv_retry_submitted' } });
  const r1 = await run('/v1/matchmaking/queue', decoded, a.deps);
  assert.equal(r1.status, 402);
  assert.equal((await r1.json()).retry, true);
  assert.equal(a.calls.forward.length, 0);
  assert.equal(a.calls.verify[0].bound.clientIp, '203.0.113.7');
  assert.equal(a.calls.verify[0].bound.request.rawBody, '{"game":"chess"}');

  const b = stub({ verify: paid('500000000000000000000') });
  const r2 = await run('/v1/matchmaking/queue', decoded, b.deps);
  assert.equal(r2.status, 200);
  assert.deepEqual(b.calls.forward[0].receipt, { nonce: NONCE, scheme: 'incentiv-eoa-tx', network: 'eip155:24101', asset: CRED, amount: '500000000000000000000', resource: '/v1/matchmaking/queue' });
  assert.equal(b.calls.forward[0].payer, PAYER);
  assert.deepEqual(b.calls.report, [{ nonce: NONCE, outcome: 'settled', txHash: '0x' + 'ab'.repeat(32) }]);
  assert.ok(r2.headers.get('PAYMENT-RESPONSE'));
});

test('N-2: the bracket filled during the wait — the payment is STILL verified and forwarded, and the origin refund reaches the agent', async () => {
  const path = '/v1/tournaments/7/join';
  const decoded = { x402Version: 2, accepted: accepted('5000000000000000000000', path), payload: {} };
  const s = stub({
    challenge: [], // the admission-filtered offer is now empty: it may only shape a 402
    verify: paid('5000000000000000000000'),
    origin: { status: 409, body: { error: 'Tournament is full' }, headers: { 'x-cap-refund': 'claimable' } },
  });
  const res = await run(path, decoded, s.deps, '');
  assert.equal(s.calls.verify.length, 1);
  assert.equal(s.calls.forward.length, 1);
  assert.equal(res.status, 409);
  assert.equal(res.headers.get('x-cap-refund'), 'claimable');
  assert.equal(s.calls.settle, 0);
  assert.equal(s.calls.report.length, 0);
});

test('N-2: the price changed between broadcast and depth — the presentation is still verified (the origin judges it by its broadcast terms) and forwarded; the origin refunds', async () => {
  const decoded = { x402Version: 2, accepted: accepted('500000000000000000000'), payload: {} };
  const s = stub({
    offer: offerAt('600000000000000000000'), // today's price
    verify: paid('500000000000000000000'),   // proven at the price it was broadcast at
    origin: { status: 402, body: { error: 'Payment insufficient' }, headers: { 'x-cap-refund': 'claimable' } },
  });
  const res = await run('/v1/matchmaking/queue', decoded, s.deps);
  assert.equal(s.calls.verify[0].requirement.amount, '500000000000000000000');
  assert.equal(s.calls.forward[0].receipt.amount, '500000000000000000000');
  assert.equal(res.status, 402);
  assert.equal(res.headers.get('x-cap-refund'), 'claimable');
});

test('the receipt never takes money terms from the client echo', async () => {
  const decoded = { x402Version: 2, accepted: { ...accepted('999'), amount: '999' }, payload: {} };
  const s = stub({ verify: paid('500000000000000000000') });
  await run('/v1/matchmaking/queue', decoded, s.deps);
  assert.equal(s.calls.forward[0].receipt.amount, '500000000000000000000');
});

test('settle: retries a retry answer and never reports it failed; a final answer is reported failed', async () => {
  const decoded = { x402Version: 2, accepted: accepted('500000000000000000000'), payload: {} };
  const r = stub({ verify: paid('500000000000000000000'), settle: [{ success: false, errorReason: 'incentiv_retry_store' }, new Error('down'), { success: false, errorReason: 'incentiv_retry_rpc' }] });
  await run('/v1/matchmaking/queue', decoded, r.deps);
  assert.equal(r.calls.settle, 3);
  assert.deepEqual(r.calls.report, []);
  const f = stub({ verify: paid('500000000000000000000'), settle: [{ success: false, errorReason: 'incentiv_tx_reverted' }] });
  await run('/v1/matchmaking/queue', decoded, f.deps);
  assert.equal(f.calls.report[0].outcome, 'failed');
});

test('a refusal is final and forwards nothing; an over-quota caller reaches nothing', async () => {
  const decoded = { x402Version: 2, accepted: accepted('500000000000000000000'), payload: {} };
  const s = stub({ verify: { isValid: false, invalidReason: 'incentiv_binding_mismatch' } });
  const res = await run('/v1/matchmaking/queue', decoded, s.deps);
  assert.equal(res.status, 402);
  assert.equal((await res.json()).retry, false);
  assert.equal(s.calls.forward.length, 0);
  const q = stub({ verify: paid('500000000000000000000'), quota: { allowed: false, resetSeconds: 9 } });
  const r = await run('/v1/matchmaking/queue', decoded, q.deps);
  assert.equal(r.status, 429);
  assert.equal(q.calls.verify.length, 0);
});

test('a structurally unusable accepted is refused before verify', async () => {
  const s = stub({ verify: paid('1') });
  const res = await run('/v1/matchmaking/queue', { x402Version: 2, accepted: { network: 'eip155:24101', scheme: 'exact' } }, s.deps);
  assert.equal(res.status, 402);
  assert.equal(s.calls.verify.length, 0);
});
