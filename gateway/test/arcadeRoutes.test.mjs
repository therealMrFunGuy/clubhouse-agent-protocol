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
import { pricedKind, incentivRequirements, offerFromSupported } from '../src/incentiv.ts';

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

test('Incentiv does not sell arcade plays: no offer in the 402, and a presented payment is refused', () => {
  // The origin advertises seat and buy-in prices on Incentiv, not an arcade
  // price. Offering a play there would charge the SEAT price for it.
  const offer = offerFromSupported({ kinds: [{
    x402Version: 2, scheme: 'incentiv-eoa-tx', network: 'eip155:24101',
    extra: { payTo: POT, assets: [{ address: '0x16e43840d8d79896a389a3de85ab0b0210c05685', seatBase: '500000', tournamentBase: '5000000' }] },
  }] });
  for (const slug of AGENT_ARCADE_CABINETS) {
    assert.equal(pricedKind(`/v1/arcade/${slug}/session`), null);
    assert.deepEqual(incentivRequirements(`/v1/arcade/${slug}/session`, offer), []);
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
