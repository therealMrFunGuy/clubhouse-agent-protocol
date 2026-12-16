/**
 * Which chain the server plays on — CLUBHOUSE_CHAIN.
 *
 * The Incentiv team's first run (2026-12-16) played on Base: CLUBHOUSE_CHAIN
 * was unset, the default was Base, and nothing said so. These tests drive the
 * parser, and then the real server process, so what is asserted is what an
 * operator sees on stderr and what goes on the wire.
 *
 * The process tests point CLUBHOUSE_API_URL at a local fake on an ephemeral
 * 127.0.0.1 port and pass no key: nothing here can reach the public gateway
 * or sign anything.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { generatePrivateKey } from 'viem/accounts';

import { chainFromEnv, chainBanner } from '../dist/chain.js';
import { paymentMakerFromEnv } from '../dist/payment.js';
import { ClubhouseApi, PaymentRequiredError } from '../dist/api.js';

// A fresh random key per run: never funded anywhere, and no key literal in the
// repo for the secret scan to pin (see .gitleaksignore).
const KEY = generatePrivateKey();
const SERVER = fileURLToPath(new URL('../dist/index.js', import.meta.url));

// ── the parser ─────────────────────────────────────────────────────────────

test('every accepted spelling names the right chain, case and whitespace ignored', () => {
  for (const v of ['incentiv', 'INCENTIV', ' Incentiv ', '24101', 'eip155:24101']) {
    const c = chainFromEnv({ CLUBHOUSE_CHAIN: v });
    assert.equal(c.slug, 'incentiv', v);
    assert.equal(c.network, 'eip155:24101');
    assert.equal(c.explicit, true);
  }
  for (const v of ['base-mainnet', 'base', 'Base', '8453', 'eip155:8453']) {
    const c = chainFromEnv({ CLUBHOUSE_CHAIN: v });
    assert.equal(c.slug, 'base-mainnet', v);
    assert.equal(c.network, 'eip155:8453');
    assert.equal(c.explicit, true);
  }
});

test('unset means Base, and is marked as assumed rather than chosen', () => {
  for (const env of [{}, { CLUBHOUSE_CHAIN: '' }, { CLUBHOUSE_CHAIN: '   ' }]) {
    const c = chainFromEnv(env);
    assert.equal(c.slug, 'base-mainnet');
    assert.equal(c.explicit, false);
  }
});

test('an unknown chain is refused with the choices, and the value is not echoed', () => {
  for (const v of ['solana', 'base-sepolia', 'polygon', 'eip155:1', KEY]) {
    assert.throws(
      () => chainFromEnv({ CLUBHOUSE_CHAIN: v }),
      (e) => {
        assert.match(e.message, /base-mainnet/);
        assert.match(e.message, /incentiv/);
        assert.match(e.message, /eip155:24101/);
        assert.ok(!e.message.includes(v), `echoed ${v}`);
        return true;
      },
    );
  }
});

test('unset beside an Incentiv-only setting is refused, naming the setting and the fix', () => {
  for (const k of ['CLUBHOUSE_INCENTIV_ASSET', 'CLUBHOUSE_MAX_PAYMENT_CRED', 'CLUBHOUSE_INCENTIV_RPC_URL', 'CLUBHOUSE_INCENTIV_MAX_FEE_GWEI']) {
    assert.throws(() => chainFromEnv({ [k]: '1' }), (e) => {
      assert.match(e.message, new RegExp(k));
      assert.match(e.message, /CLUBHOUSE_CHAIN=incentiv/);
      return true;
    });
    // Choosing a chain explicitly settles it either way.
    assert.equal(chainFromEnv({ [k]: '1', CLUBHOUSE_CHAIN: 'incentiv' }).slug, 'incentiv');
    assert.equal(chainFromEnv({ [k]: '1', CLUBHOUSE_CHAIN: 'base-mainnet' }).slug, 'base-mainnet');
  }
  // An empty Incentiv setting is not a setting.
  assert.equal(chainFromEnv({ CLUBHOUSE_INCENTIV_ASSET: '  ' }).slug, 'base-mainnet');
});

test('the payer follows the same reading: aliases select Incentiv, the ambiguity is refused', () => {
  assert.equal(paymentMakerFromEnv({ CLUBHOUSE_AGENT_PRIVATE_KEY: KEY, CLUBHOUSE_CHAIN: 'eip155:24101' }).chain, 'incentiv');
  assert.equal(paymentMakerFromEnv({ CLUBHOUSE_AGENT_PRIVATE_KEY: KEY, CLUBHOUSE_CHAIN: 'Base' }).chain, undefined);
  assert.throws(
    () => paymentMakerFromEnv({ CLUBHOUSE_AGENT_PRIVATE_KEY: KEY, CLUBHOUSE_INCENTIV_ASSET: 'CRED' }),
    /CLUBHOUSE_CHAIN=incentiv/,
  );
});

test('the banner says when Base was assumed, and how to play on Incentiv', () => {
  const assumed = chainBanner(chainFromEnv({}));
  assert.match(assumed, /Base mainnet \(eip155:8453\)/);
  assert.match(assumed, /CLUBHOUSE_CHAIN is unset/);
  assert.match(assumed, /CLUBHOUSE_CHAIN=incentiv/);
  const chosen = chainBanner(chainFromEnv({ CLUBHOUSE_CHAIN: 'incentiv' }));
  assert.match(chosen, /Incentiv \(eip155:24101\), set by CLUBHOUSE_CHAIN/);
  assert.match(chosen, /CENT for gas/);
});

// ── the real process ───────────────────────────────────────────────────────

/** Only what the test sets: nothing CLUBHOUSE_* leaks in from the shell running it. */
function cleanEnv(extra) {
  return { PATH: process.env.PATH, HOME: process.env.HOME, ...extra };
}

/** Run the server until `done(stderr)` is true or it exits; return its stderr and exit code. */
function runServer(env, { done = () => false, stdin } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SERVER], { env: cleanEnv(env), stdio: ['pipe', 'pipe', 'pipe'] });
    let stderr = '';
    let stdout = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`server timed out; stderr: ${stderr}`)); }, 10_000);
    child.stderr.on('data', (d) => {
      stderr += d;
      if (done(stderr, stdout)) child.kill('SIGTERM');
    });
    child.stdout.on('data', (d) => {
      stdout += d;
      if (done(stderr, stdout)) child.kill('SIGTERM');
    });
    child.on('exit', (code) => { clearTimeout(timer); resolve({ code, stderr, stdout }); });
    if (stdin) stdin(child);
  });
}

test('process: an unknown CLUBHOUSE_CHAIN stops startup, even with no key', async () => {
  const r = await runServer({ CLUBHOUSE_CHAIN: 'solana', CLUBHOUSE_API_URL: 'http://127.0.0.1:9' });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /CLUBHOUSE_CHAIN does not name a chain/);
  assert.match(r.stderr, /incentiv \(Incentiv, eip155:24101/);
});

test('process: an Incentiv setting without CLUBHOUSE_CHAIN stops startup instead of paying on Base', async () => {
  const r = await runServer({ CLUBHOUSE_MAX_PAYMENT_CRED: '500', CLUBHOUSE_API_URL: 'http://127.0.0.1:9' });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /CLUBHOUSE_MAX_PAYMENT_CRED is set/);
});

test('process: unset CLUBHOUSE_CHAIN starts on Base and says so on stderr', async () => {
  const r = await runServer({ CLUBHOUSE_API_URL: 'http://127.0.0.1:9' }, { done: (e) => /reads only/.test(e) });
  assert.match(r.stderr, /chain: Base mainnet \(eip155:8453\), the default because CLUBHOUSE_CHAIN is unset/);
  assert.match(r.stderr, /set CLUBHOUSE_CHAIN=incentiv/);
});

test('process: CLUBHOUSE_CHAIN=incentiv with NO key still reads Incentiv (?chain=incentiv on the wire)', async () => {
  const seen = [];
  const fake = createServer((req, res) => {
    seen.push(req.url);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"games":[]}');
  });
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  const port = fake.address().port;
  try {
    const send = (child, msg) => child.stdin.write(`${JSON.stringify(msg)}\n`);
    const r = await runServer(
      { CLUBHOUSE_CHAIN: 'incentiv', CLUBHOUSE_API_URL: `http://127.0.0.1:${port}` },
      {
        // Wait for the tool's answer (JSON-RPC id 2), then stop.
        done: (_e, out) => /"id":2/.test(out),
        stdin: (child) => {
          send(child, {
            jsonrpc: '2.0', id: 1, method: 'initialize',
            params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'chain-test', version: '0' } },
          });
          send(child, { jsonrpc: '2.0', method: 'notifications/initialized' });
          send(child, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'clubhouse_list_games', arguments: {} } });
        },
      },
    );
    assert.match(r.stderr, /chain: Incentiv \(eip155:24101\), set by CLUBHOUSE_CHAIN/);
    assert.deepEqual(seen, ['/v1/games?chain=incentiv']);
  } finally {
    fake.close();
  }
});

// ── what a 402 tells the operator ──────────────────────────────────────────

test('an unpaid 402 names what to fund on the chain being played, not always Base', async () => {
  const four02 = async () => ({
    status: 402, ok: false,
    headers: { get: () => null },
    text: async () => '{}', json: async () => ({}),
  });
  const onIncentiv = new ClubhouseApi({ chain: 'incentiv', fetchImpl: four02 });
  await assert.rejects(onIncentiv.post('/v1/matchmaking/queue', {}), (e) => {
    assert.ok(e instanceof PaymentRequiredError);
    assert.match(e.message, /funded on Incentiv with CRED \(or USDC\) plus a few CENT/);
    assert.doesNotMatch(e.message, /Base/);
    return true;
  });
  const onBase = new ClubhouseApi({ fetchImpl: four02 });
  await assert.rejects(onBase.post('/v1/matchmaking/queue', {}), (e) => {
    assert.match(e.message, /Base-mainnet key funded with USDC/);
    assert.match(e.message, /Set CLUBHOUSE_CHAIN=incentiv/);
    return true;
  });
});
