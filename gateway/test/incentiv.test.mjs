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
  offerFromSupported,
  settleIsFinalFailure,
  matchRequirement,
  requestBinding,
  interpretVerify,
  withIncentivAccepts,
  decodePaymentHeader,
  networkForSignedCall,
  paysOnIncentiv,
  pricedKind,
} from '../src/incentiv.ts';
import { chainIdForNetwork, canonicalString } from '../src/origin.ts';

const POT = '0x7D9B82AD6967cA8c8fDA6586718f76391C612d99';
const USDC = '0x16e43840d8D79896A389a3De85aB0B0210C05685';
const CRED = '0xFD1c03e25D061B0A810F129fb0C479f0A56942C6';
// What the origin facilitator's `supported` answers for chainId incentiv (userOp off).
const SUPPORTED = {
  kinds: [{
    x402Version: 2, scheme: 'incentiv-eoa-tx', network: 'eip155:24101',
    extra: {
      payTo: POT.toLowerCase(),
      assets: [
        { symbol: 'USDC', address: USDC.toLowerCase(), decimals: 6, seatBase: '500000', tournamentBase: '5000000' },
        { symbol: 'CRED', address: CRED.toLowerCase(), decimals: 18, seatBase: '500000000000000000000', tournamentBase: '5000000000000000000000' },
      ],
    },
  }],
};
const OFFER = offerFromSupported(SUPPORTED);
const seat = () => incentivRequirements('/v1/matchmaking/queue', OFFER);

test('switched on only by exactly "1"', () => {
  assert.equal(incentivEnabled({ INCENTIV_X402: '1' }), true);
  for (const v of [undefined, '', 'true', 'yes', '0']) assert.equal(incentivEnabled({ INCENTIV_X402: v }), false);
});

test('the offer comes from the origin: its pot, its prices, its schemes (eoa-tx only while userOp is off)', () => {
  const r = seat();
  assert.equal(r.length, 2);
  assert.deepEqual(r.map((x) => x.scheme), ['incentiv-eoa-tx', 'incentiv-eoa-tx']);
  assert.deepEqual(r.map((x) => x.amount), ['500000', '500000000000000000000']);
  for (const x of r) {
    assert.equal(x.network, 'eip155:24101');
    assert.equal(x.payTo, POT.toLowerCase());
    assert.equal(x.extra.paymentFlow, 'upfront');
  }
  // A userOp kind is offered only when the origin lists it.
  const withOp = offerFromSupported({ kinds: [...SUPPORTED.kinds, { ...SUPPORTED.kinds[0], scheme: 'incentiv-userop', extra: { ...SUPPORTED.kinds[0].extra, entryPoint: INCENTIV_ENTRY_POINT } }] });
  const four = incentivRequirements('/v1/matchmaking/queue', withOp);
  assert.equal(four.length, 4);
  assert.equal(four.find((x) => x.scheme === 'incentiv-userop').extra.entryPoint, INCENTIV_ENTRY_POINT);
});

test('an unusable or inconsistent origin answer offers nothing', () => {
  assert.equal(offerFromSupported(null), null);
  assert.equal(offerFromSupported({ kinds: [] }), null);
  const bad = structuredClone(SUPPORTED); bad.kinds[0].extra.assets[0].seatBase = '0.5';
  assert.equal(offerFromSupported(bad), null);
  const split = { kinds: [SUPPORTED.kinds[0], { ...SUPPORTED.kinds[0], scheme: 'incentiv-userop', extra: { ...SUPPORTED.kinds[0].extra, payTo: '0x' + '11'.repeat(20) } }] };
  assert.equal(offerFromSupported(split), null);
  assert.deepEqual(incentivRequirements('/v1/matchmaking/queue', null), []);
});

test('a tournament is offered at the buy-in, only in the assets the origin admission names; ids must be plain integers', () => {
  const t = incentivRequirements('/v1/tournaments/42/join', OFFER, [CRED.toLowerCase()]);
  assert.deepEqual(t.map((x) => [x.asset, x.amount]), [[CRED.toLowerCase(), '5000000000000000000000']]);
  assert.deepEqual(incentivRequirements('/v1/tournaments/42/join', OFFER, []), []);
  assert.deepEqual(incentivRequirements('/v1/chess/1/move', OFFER), []);
  for (const p of ['/v1/tournaments/x/join', '/v1/tournaments/0/join', '/v1/tournaments/07/join', '/v1/tournaments/42/join/x']) {
    assert.equal(pricedKind(p), null, p);
  }
});

test('settle: only a final answer is reported failed; incentiv_retry_* never voids a paid seat', () => {
  assert.equal(settleIsFinalFailure({ success: true }), false);
  assert.equal(settleIsFinalFailure({ success: false, errorReason: 'incentiv_retry_store' }), false);
  assert.equal(settleIsFinalFailure({ success: false, errorReason: 'incentiv_retry_unreachable' }), false);
  assert.equal(settleIsFinalFailure({ success: false }), false);
  assert.equal(settleIsFinalFailure(null), false);
  assert.equal(settleIsFinalFailure({ success: false, errorReason: 'incentiv_tx_reverted' }), true);
});

test('the client IP is its own signed line, only when present', () => {
  const base = { timestamp: '1', nonce: 'n', method: 'POST', path: '/p', bodyHash: 'h', wallet: '', chainId: '', paymentHash: '' };
  assert.equal(canonicalString({ ...base }), canonicalString({ ...base, clientIp: '' }));
  assert.ok(canonicalString({ ...base, clientIp: '203.0.113.7' }).endsWith('\nip:203.0.113.7'));
});

test('matchRequirement returns OUR requirement, and only on every money field', () => {
  const offered = incentivRequirements('/v1/matchmaking/queue', offerFromSupported({ kinds: [...SUPPORTED.kinds, { ...SUPPORTED.kinds[0], scheme: 'incentiv-userop', extra: { ...SUPPORTED.kinds[0].extra, entryPoint: INCENTIV_ENTRY_POINT } }] }));
  const ours = offered.find((x) => x.scheme === 'incentiv-userop' && x.asset === CRED.toLowerCase());
  const echo = { ...ours, asset: CRED, payTo: POT, extra: { entryPoint: INCENTIV_ENTRY_POINT.toLowerCase() } };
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
  const terms = { scheme: 'incentiv-eoa-tx', asset: CRED, amount: '500000000000000000000' };
  assert.deepEqual(interpretVerify({ isValid: true, payer, extra: { nonce, ...terms } }), { kind: 'paid', payer: payer.toLowerCase(), nonce, ...terms, asset: CRED.toLowerCase() });
  // Paid needs the PROVEN terms too: no amount, no receipt.
  assert.equal(interpretVerify({ isValid: true, payer, extra: { nonce, scheme: 'incentiv-eoa-tx', asset: CRED } }).kind, 'refused');
  assert.equal(interpretVerify({ isValid: true, payer }).kind, 'refused');
  assert.equal(interpretVerify({ isValid: true, payer, extra: { nonce: '0x' + 'ab'.repeat(32) } }).kind, 'refused');
  assert.equal(interpretVerify({ isValid: 'true', payer, extra: { nonce, ...terms } }).kind, 'refused');
  assert.equal(interpretVerify({ isValid: false, invalidReason: 'incentiv_retry_shallow' }).kind, 'retry');
  assert.equal(interpretVerify({ isValid: false, invalidReason: 'incentiv_binding_mismatch' }).kind, 'refused');
  assert.equal(interpretVerify(undefined).kind, 'refused');
});

test('the 402 challenge gains the Incentiv accepts; an unreadable one passes through untouched', () => {
  const base = btoa(JSON.stringify({ x402Version: 2, accepts: [{ scheme: 'exact', network: 'eip155:8453' }] }));
  const out = decodePaymentHeader(withIncentivAccepts(base, seat()));
  assert.equal(out.accepts.length, 3);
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

test('the binding is the documented formula, computed independently (the origin test asserts the same)', async () => {
  const { createHash } = await import('node:crypto');
  const h = (x) => createHash('sha256').update(x, 'utf8').digest('hex');
  assert.equal(
    await requestBinding('POST', '/v1/matchmaking/queue', '{"game":"chess"}'),
    h(`incentiv-x402-binding-v1\nPOST\n/v1/matchmaking/queue\n${h('{"game":"chess"}')}`),
  );
});
