/**
 * Incentiv (eip155:24101) at the gateway: what a 402 offers, which requirement a
 * payment is held to, the request binding, and how the origin's verdict is read.
 * Drives the real functions in src/incentiv.ts (no relative value imports, so it
 * loads under node's type stripping).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  INCENTIV_ENTRY_POINT,
  incentivEnabled,
  incentivRequirements,
  matchRequirement,
  requestBinding,
  interpretVerify,
  withIncentivAccepts,
  decodePaymentHeader,
  networkForSignedCall,
  paysOnIncentiv,
  pricedKind,
} from '../src/incentiv.ts';
import { chainIdForNetwork } from '../src/origin.ts';

const POT = '0x7D9B82AD6967cA8c8fDA6586718f76391C612d99';
const USDC = '0x16e43840d8D79896A389a3De85aB0B0210C05685';
const CRED = '0xFD1c03e25D061B0A810F129fb0C479f0A56942C6';
const seat = () => incentivRequirements('/v1/matchmaking/queue', POT);

test('switched on only by exactly "1"', () => {
  assert.equal(incentivEnabled({ INCENTIV_X402: '1' }), true);
  for (const v of [undefined, '', 'true', 'yes', '0']) assert.equal(incentivEnabled({ INCENTIV_X402: v }), false);
});

test('a seat offers USDC 0.50 and CRED 500 over both schemes, upfront, paid to the pot', () => {
  const r = seat();
  assert.equal(r.length, 4);
  const amounts = Object.fromEntries(r.map((x) => [`${x.asset}/${x.scheme}`, x.amount]));
  assert.equal(amounts[`${USDC}/incentiv-eoa-tx`], '500000');
  assert.equal(amounts[`${CRED}/incentiv-userop`], '500000000000000000000');
  for (const x of r) {
    assert.equal(x.network, 'eip155:24101');
    assert.equal(x.payTo, POT);
    assert.equal(x.extra.paymentFlow, 'upfront');
    assert.equal(x.extra.entryPoint, x.scheme === 'incentiv-userop' ? INCENTIV_ENTRY_POINT : undefined);
  }
});

test('a tournament buy-in is 5.00 USDC / 5,000 CRED; unpriced paths and a bad payTo offer nothing', () => {
  const t = incentivRequirements('/v1/tournaments/42/join', POT);
  assert.deepEqual([...new Set(t.map((x) => x.amount))].sort(), ['5000000', '5000000000000000000000']);
  assert.deepEqual(incentivRequirements('/v1/chess/1/move', POT), []);
  assert.deepEqual(incentivRequirements('/v1/matchmaking/queue', ''), []);
  assert.equal(pricedKind('/v1/tournaments/42/join/x'), null);
});

test('matchRequirement returns OUR requirement, and only on every money field', () => {
  const offered = seat();
  const ours = offered.find((x) => x.scheme === 'incentiv-userop' && x.asset === CRED);
  const echo = { ...ours, asset: CRED.toLowerCase(), payTo: POT.toLowerCase(), extra: { entryPoint: INCENTIV_ENTRY_POINT.toLowerCase() } };
  assert.equal(matchRequirement(echo, offered), ours);
  assert.equal(matchRequirement({ ...echo, amount: '500000000000000000001' }, offered), null);
  assert.equal(matchRequirement({ ...echo, amount: '499999999999999999999' }, offered), null);
  assert.equal(matchRequirement({ ...echo, payTo: '0x' + '11'.repeat(20) }, offered), null);
  assert.equal(matchRequirement({ ...echo, network: 'eip155:8453' }, offered), null);
  assert.equal(matchRequirement({ ...echo, asset: '0x' + '22'.repeat(20) }, offered), null);
  assert.equal(matchRequirement({ ...echo, maxTimeoutSeconds: 300 }, offered), null);
  assert.equal(matchRequirement({ ...echo, extra: {} }, offered), null);
  assert.equal(matchRequirement(null, offered), null);
});

test('the binding changes with the method, the path or query, and the body', async () => {
  const a = await requestBinding('POST', '/v1/matchmaking/queue', '{"game":"chess"}');
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.equal(a, await requestBinding('POST', '/v1/matchmaking/queue', '{"game":"chess"}'));
  assert.notEqual(a, await requestBinding('POST', '/v1/matchmaking/queue', '{"game":"poker"}'));
  assert.notEqual(a, await requestBinding('POST', '/v1/matchmaking/queue?x=1', '{"game":"chess"}'));
  assert.notEqual(a, await requestBinding('GET', '/v1/matchmaking/queue', '{"game":"chess"}'));
});

test('a verdict is paid ONLY with isValid === true, a payer and an Incentiv nonce', () => {
  const nonce = 'incentiv-x402:24101:0x' + 'ab'.repeat(32);
  const payer = '0x' + 'Aa'.repeat(20);
  assert.deepEqual(interpretVerify({ isValid: true, payer, extra: { nonce } }), { kind: 'paid', payer: payer.toLowerCase(), nonce });
  assert.equal(interpretVerify({ isValid: true, payer }).kind, 'refused');
  assert.equal(interpretVerify({ isValid: true, payer, extra: { nonce: '0x' + 'ab'.repeat(32) } }).kind, 'refused');
  assert.equal(interpretVerify({ isValid: 'true', payer, extra: { nonce } }).kind, 'refused');
  assert.equal(interpretVerify({ isValid: false, invalidReason: 'incentiv_retry_shallow' }).kind, 'retry');
  assert.equal(interpretVerify({ isValid: false, invalidReason: 'incentiv_binding_mismatch' }).kind, 'refused');
  assert.equal(interpretVerify(undefined).kind, 'refused');
});

test('the 402 challenge gains the Incentiv accepts; an unreadable one passes through untouched', () => {
  const base = btoa(JSON.stringify({ x402Version: 2, accepts: [{ scheme: 'exact', network: 'eip155:8453' }] }));
  const out = decodePaymentHeader(withIncentivAccepts(base, seat()));
  assert.equal(out.accepts.length, 5);
  assert.equal(out.accepts[0].scheme, 'exact');
  assert.equal(withIncentivAccepts('%%%not-base64', seat()), '%%%not-base64');
  assert.equal(withIncentivAccepts(base, []), base);
  assert.equal(decodePaymentHeader(withIncentivAccepts(undefined, seat(), 'why')).error, 'why');
});

test('a payment pays on Incentiv only when it ACCEPTED eip155:24101', () => {
  assert.equal(paysOnIncentiv({ accepted: { network: 'eip155:24101' } }), true);
  assert.equal(paysOnIncentiv({ accepted: { network: 'eip155:8453' } }), false);
  assert.equal(paysOnIncentiv(null), false);
});

test('signed in-game calls name their chain from an allowlist; Incentiv maps to its own database', () => {
  const u = (q) => new URL(`https://agents.goclubhouse.io/v1/chess/7/move${q}`);
  assert.equal(networkForSignedCall(u(''), 'eip155:8453'), 'eip155:8453');
  assert.equal(networkForSignedCall(u('?chain=incentiv'), 'eip155:8453'), 'eip155:24101');
  assert.equal(networkForSignedCall(u('?chain=shared'), 'eip155:8453'), null);
  assert.equal(networkForSignedCall(u('?chain=base-sepolia'), 'eip155:8453'), null);
  assert.equal(chainIdForNetwork('eip155:24101'), 'incentiv');
});
