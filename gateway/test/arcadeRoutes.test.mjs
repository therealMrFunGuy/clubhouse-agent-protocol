/**
 * Agent arcade: the price, and which rail may sell it.
 *
 * Driven through the real x402 resource server over the real buildRoutes(),
 * not by reading the table: the amount that matters is the one a 402 actually
 * carries, because that is what an agent signs and what the facilitator settles.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { x402ResourceServer, x402HTTPResourceServer } from '@x402/core/server';
import { registerExactEvmScheme } from '@x402/evm/exact/server';

import { buildRoutes, PAYABLE_ASSETS, baseUnits } from '../src/x402.ts';
import { isArcadePublicRead, ARCADE_SIGNED_ROUTES, AGENT_ARCADE_CABINETS } from '../src/pricedRoutes.ts';
import { pricedKind, incentivRequirements, offerFromSupported, INCENTIV_ARCADE_CABINETS } from '../src/incentiv.ts';

const POT = '0x000000000000000000000000000000000000dEaD';

async function serverFor(network) {
  const facilitator = {
    async getSupported() {
      return { kinds: [{ x402Version: 2, scheme: 'exact', network }] };
    },
    async verify() { return { isValid: false }; },
    async settle() { return { success: false }; },
  };
  const rs = new x402ResourceServer(facilitator);
  registerExactEvmScheme(rs, {});
  const server = new x402HTTPResourceServer(rs, buildRoutes({ AGENT_POT_ADDRESS: POT, X402_NETWORK: network }));
  await server.initialize();
  return server;
}

const ctx = (path, method = 'POST') => {
  const url = new URL(`https://agents.goclubhouse.io${path}`);
  return {
    adapter: {
      getHeader: () => undefined,
      getMethod: () => method,
      getPath: () => url.pathname,
      getUrl: () => url.toString(),
      getAcceptHeader: () => 'application/json',
      getUserAgent: () => 'test',
      getQueryParams: () => ({}),
      getQueryParam: () => undefined,
      getBody: async () => undefined,
    },
    path,
    method,
  };
};

/** The amounts a real 402 for `path` asks for, by asset symbol. */
async function challengeAmounts(network, path) {
  const server = await serverFor(network);
  const r = await server.processHTTPRequest(ctx(path));
  assert.equal(r.type, 'payment-error');
  assert.equal(r.response.status, 402);
  const header = Object.entries(r.response.headers).find(([k]) => k.toLowerCase() === 'payment-required')[1];
  const challenge = JSON.parse(Buffer.from(header, 'base64').toString('utf8'));
  const symbol = Object.fromEntries(PAYABLE_ASSETS[network].map((a) => [a.address.toLowerCase(), a.symbol]));
  for (const a of challenge.accepts) assert.equal(a.payTo, POT, 'an arcade play pays the AGENT pot');
  return Object.fromEntries(challenge.accepts.map((a) => [symbol[a.asset.toLowerCase()], a.amount]));
}

test('a play costs 0.10 USDC on Base, and a fifth of a seat in WETH and CRED', async () => {
  for (const slug of AGENT_ARCADE_CABINETS) {
    assert.deepEqual(await challengeAmounts('eip155:8453', `/v1/arcade/${slug}/session`), {
      USDC: '100000',
      WETH: '2000000000000',
      CRED: '2000000000000000000',
    });
  }
});

test('0.10 USDC on Polygon too', async () => {
  assert.deepEqual(await challengeAmounts('eip155:137', '/v1/arcade/block-hopper/session'), { USDC: '100000' });
});

test('every asset: the arcade price is exactly a fifth of the seat price, never more', () => {
  // A transposed price (arcade at the seat price, or a seat at the arcade price)
  // would charge five times too much or sell seats at a fifth. Both are caught.
  for (const [network, assets] of Object.entries(PAYABLE_ASSETS)) {
    for (const a of assets) {
      const seat = BigInt(baseUnits(a.seatPrice, a.decimals));
      const play = BigInt(baseUnits(a.arcadePrice, a.decimals));
      assert.equal(play * 5n, seat, `${a.symbol} on ${network}`);
    }
  }
});

test('the seat and tournament prices did not move', async () => {
  const seat = await challengeAmounts('eip155:8453', '/v1/matchmaking/queue');
  assert.equal(seat.USDC, '500000');
});

test('an unknown cabinet is not priced at all', async () => {
  const server = await serverFor('eip155:8453');
  assert.equal(server.requiresPayment(ctx('/v1/arcade/pinball/session')), false);
  assert.equal(server.requiresPayment(ctx('/v1/arcade/neural-tunnel/session')), true);
});

const INC_USDC = '0x16e43840d8d79896a389a3de85ab0b0210c05685';
const INC_CRED = '0xfd1c03e25d061b0a810f129fb0c479f0a56942c6';
const incentivSupported = (usdc = {}, cred = {}) => ({ kinds: [{
  x402Version: 2, scheme: 'incentiv-eoa-tx', network: 'eip155:24101',
  extra: { payTo: POT, assets: [
    { address: INC_USDC, seatBase: '500000', tournamentBase: '5000000', ...usdc },
    { address: INC_CRED, seatBase: '500000000000000000000', tournamentBase: '5000000000000000000000', ...cred },
  ] },
}] });

test("Incentiv against TODAY's origin (no arcadeBase): seats and buy-ins still sold, no arcade play offered", () => {
  // The origin advertises seat and buy-in prices on Incentiv, not an arcade
  // price. Offering a play there would charge the SEAT price for it.
  const offer = offerFromSupported(incentivSupported());
  assert.ok(offer, 'an offer without arcadeBase is still a usable offer');
  assert.deepEqual(incentivRequirements('/v1/matchmaking/queue', offer).map((r) => r.amount), ['500000', '500000000000000000000']);
  assert.deepEqual(incentivRequirements('/v1/tournaments/7/join', offer).map((r) => r.amount), ['5000000', '5000000000000000000000']);
  for (const slug of AGENT_ARCADE_CABINETS) {
    assert.equal(pricedKind(`/v1/arcade/${slug}/session`), 'arcade');
    assert.deepEqual(incentivRequirements(`/v1/arcade/${slug}/session`, offer), []);
  }
});

test('Incentiv with arcadeBase: a play is priced at exactly arcadeBase, in every asset that has one and no other', () => {
  const offer = offerFromSupported(incentivSupported({ arcadeBase: '100000' }, { arcadeBase: '100000000000000000000' }));
  for (const slug of AGENT_ARCADE_CABINETS) {
    const r = incentivRequirements(`/v1/arcade/${slug}/session`, offer);
    assert.deepEqual(r.map((x) => [x.scheme, x.asset, x.amount, x.payTo]), [
      ['incentiv-eoa-tx', INC_USDC, '100000', POT.toLowerCase()],
      ['incentiv-eoa-tx', INC_CRED, '100000000000000000000', POT.toLowerCase()],
    ]);
  }
  // Seats and buy-ins keep their own prices beside it.
  assert.deepEqual(incentivRequirements('/v1/matchmaking/queue', offer).map((r) => r.amount), ['500000', '500000000000000000000']);
  // One asset priced: only that asset is offered for a play.
  const credOnly = offerFromSupported(incentivSupported({}, { arcadeBase: '100000000000000000000' }));
  assert.deepEqual(incentivRequirements('/v1/arcade/neural-tunnel/session', credOnly).map((x) => x.asset), [INC_CRED]);
  assert.equal(incentivRequirements('/v1/matchmaking/queue', credOnly).length, 2);
});

test('arcadeBase is held to the same amount rule: malformed = that asset sells no play, seats still sell; null = absent', () => {
  for (const bad of ['0', '0.1', '-1', '1e20', '', ' 100000', '100000 ', 100000, true, {}, '0100000', '1'.repeat(79)]) {
    const offer = offerFromSupported(incentivSupported({ arcadeBase: bad }, { arcadeBase: '100000000000000000000' }));
    assert.ok(offer, `${JSON.stringify(bad)}: the offer survives`);
    assert.equal('arcadeBase' in offer.assets[0], false, JSON.stringify(bad));
    // Never priced: only the well-formed asset is offered for a play.
    assert.deepEqual(incentivRequirements('/v1/arcade/neural-tunnel/session', offer).map((x) => [x.asset, x.amount]), [[INC_CRED, '100000000000000000000']], JSON.stringify(bad));
    // Seats and buy-ins sell in both assets as before.
    assert.deepEqual(incentivRequirements('/v1/matchmaking/queue', offer).map((r) => r.amount), ['500000', '500000000000000000000']);
    assert.deepEqual(incentivRequirements('/v1/tournaments/7/join', offer).map((r) => r.amount), ['5000000', '5000000000000000000000']);
  }
  const nul = offerFromSupported(incentivSupported({ arcadeBase: null }, { arcadeBase: '100000000000000000000' }));
  assert.ok(nul);
  assert.deepEqual(incentivRequirements('/v1/arcade/block-hopper/session', nul).map((x) => x.asset), [INC_CRED]);
  assert.equal('arcadeBase' in nul.assets[0], false);
  // A malformed SEAT or buy-in price still refuses the whole offer, unchanged.
  assert.equal(offerFromSupported(incentivSupported({ seatBase: '0.5', arcadeBase: '100000' })), null);
  assert.equal(offerFromSupported(incentivSupported({ tournamentBase: '', arcadeBase: '100000' })), null);
  // Two schemes must agree on the arcade price too, like every other price.
  const a = incentivSupported({ arcadeBase: '100000' });
  const b = incentivSupported({ arcadeBase: '200000' });
  assert.equal(offerFromSupported({ kinds: [a.kinds[0], { ...b.kinds[0], scheme: 'incentiv-userop' }] }), null);
});

test('an Incentiv play is only for an allowlisted cabinet, and that allowlist is the same one', () => {
  assert.deepEqual([...INCENTIV_ARCADE_CABINETS], [...AGENT_ARCADE_CABINETS]);
  const offer = offerFromSupported(incentivSupported({ arcadeBase: '100000' }));
  for (const p of ['/v1/arcade/pinball/session', '/v1/arcade//session', '/v1/arcade/neural-tunnel/session/x', '/v1/arcade/NEURAL-TUNNEL/session', '/v1/arcade/neural-tunnel/board', '/v1/arcade/sessions/abcdefgh/score', '/v1/arcade/neural-tunnelx/session', '/v1/arcade/xneural-tunnel/session']) {
    assert.equal(pricedKind(p), null, p);
    assert.deepEqual(incentivRequirements(p, offer), [], p);
  }
});

test('the score route is signed, POST only, and takes the ids the verifier takes', () => {
  const signed = (m, p) => ARCADE_SIGNED_ROUTES.some((r) => r.method === m && r.pattern.test(p));
  assert.ok(signed('POST', '/v1/arcade/sessions/c1a55c00-0000-4000-8000-1bc8afb9c6a6/score'));
  assert.ok(signed('POST', `/v1/arcade/sessions/${'a'.repeat(128)}/score`));
  assert.equal(signed('GET', '/v1/arcade/sessions/c1a55c00-0000-4000-8000-1bc8afb9c6a6/score'), false);
  for (const id of ['1234567', 'a'.repeat(129), 'a.b.c.d.e.f', 'aaaa/bbbbbbbb', '']) {
    assert.equal(signed('POST', `/v1/arcade/sessions/${id}/score`), false, id);
  }
});

test('the free arcade reads are exactly games, pots and allowlisted boards', () => {
  for (const p of ['/v1/arcade/games', '/v1/arcade/pots', '/v1/arcade/neural-tunnel/board', '/v1/arcade/block-hopper/board']) {
    assert.ok(isArcadePublicRead('GET', p), p);
    assert.equal(isArcadePublicRead('POST', p), false, `POST ${p}`);
  }
  for (const p of ['/v1/arcade', '/v1/arcade/', '/v1/arcade/pinball/board', '/v1/arcade/games/x', '/v1/arcade/sessions/abcdefgh/score', '/v1/arcade/neural-tunnel/session']) {
    assert.equal(isArcadePublicRead('GET', p), false, p);
  }
});
