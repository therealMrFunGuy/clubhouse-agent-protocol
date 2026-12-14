/**
 * Incentiv (eip155:24101) agent payments, checked against the LIVE gateway.
 *
 * Read-only by default — nothing is signed, nothing is spent:
 *   - /.well-known/x402 lists eip155:24101
 *   - /v1/status says incentiv is accepting entries
 *   - an unpaid POST /v1/matchmaking/queue answers 402 WITH Incentiv CRED/USDC
 *     requirements (scheme incentiv-eoa-tx, payTo = the agent pot)
 *   - the wallet's CENT and CRED balances, and the fee a payment would cost now
 *
 * With --pay it buys ONE ranked seat in CRED (500 CRED by default) through the same
 * client the MCP server uses (packages/mcp-server/dist), presenting the payment until
 * it is 12 blocks deep. With no opponent the seat expires after ~15 minutes and the
 * full entry comes back as a claim — then --claims lists it and --claim <id> pays it
 * out from the pot, which exercises the payout path end to end.
 *
 * The key is read from CLUBHOUSE_AGENT_PRIVATE_KEY, or --wallet <name> from
 * ~/.config/clubhouse/agent-test-wallets.json. It is never printed. It must be a plain
 * EOA holding CRED and a few CENT for gas.
 *
 * Build first:  npm --workspace packages/mcp-server run build
 * Usage:
 *   node scripts/incentiv-smoke.mjs [--wallet gamma]            # read-only
 *   node scripts/incentiv-smoke.mjs --wallet gamma --pay        # one real seat
 *   node scripts/incentiv-smoke.mjs --wallet gamma --claims     # list claims on Incentiv
 *   node scripts/incentiv-smoke.mjs --wallet gamma --claim 42   # pay one claim out
 */

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { privateKeyToAccount } from 'viem/accounts';
import { encodeFunctionData, parseAbi } from 'viem';

import { ClubhouseApi } from '../packages/mcp-server/dist/api.js';
import { signerFromEnv } from '../packages/mcp-server/dist/signer.js';
import { incentivPaymentMaker } from '../packages/mcp-server/dist/payment.js';
import {
  INCENTIV_ASSETS,
  INCENTIV_DEFAULT_RPC,
  INCENTIV_NETWORK,
  jsonRpc,
  quoteFees,
  selectIncentivRequirement,
} from '../packages/mcp-server/dist/incentiv.js';

const GATEWAY = process.env.GATEWAY ?? 'https://agents.goclubhouse.io';
const RPC_URL = process.env.CLUBHOUSE_INCENTIV_RPC_URL ?? INCENTIV_DEFAULT_RPC;
const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const opt = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };

function keyFromArgs() {
  const name = opt('--wallet');
  if (!name) return (process.env.CLUBHOUSE_AGENT_PRIVATE_KEY ?? '').trim() || null;
  const file = JSON.parse(readFileSync(`${homedir()}/.config/clubhouse/agent-test-wallets.json`, 'utf8'));
  // An array of { name, address, privateKey } (the file live-game.mjs reads).
  const w = Array.isArray(file) ? file.find((x) => x?.name === name) : file[name];
  const k = w?.privateKey;
  if (!k) throw new Error(`no key named ${name} in agent-test-wallets.json`);
  return k;
}

const ok = (b, msg) => { console.log(`${b ? 'PASS' : 'FAIL'}  ${msg}`); if (!b) process.exitCode = 1; };
const fmt = (v, d) => { const s = v.toString().padStart(d + 1, '0'); return `${s.slice(0, -d)}.${s.slice(-d).replace(/0+$/, '') || '0'}`; };

const key = keyFromArgs();
const env = { ...process.env, CLUBHOUSE_AGENT_PRIVATE_KEY: key ?? '', CLUBHOUSE_CHAIN: 'incentiv' };
const account = key ? privateKeyToAccount(key.startsWith('0x') ? key : `0x${key}`) : null;
const rpc = jsonRpc(RPC_URL);

// ── read-only checks ────────────────────────────────────────────────────────
const wk = await (await fetch(`${GATEWAY}/.well-known/x402`)).json();
ok(Array.isArray(wk.networks) && wk.networks.includes(INCENTIV_NETWORK), `/.well-known/x402 lists ${INCENTIV_NETWORK} (networks: ${JSON.stringify(wk.networks)})`);

const status = await (await fetch(`${GATEWAY}/v1/status`)).json();
const inc = (status.chains ?? []).find((c) => c.chain === 'incentiv');
ok(inc?.acceptingEntries === true, `/v1/status incentiv acceptingEntries (${inc ? JSON.stringify(inc) : 'incentiv not reported'})`);

const probe = await fetch(`${GATEWAY}/v1/matchmaking/queue`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ game: 'chess' }),
});
const header = probe.headers.get('PAYMENT-REQUIRED');
const challenge = header ? JSON.parse(Buffer.from(header, 'base64').toString('utf8')) : null;
const incAccepts = (challenge?.accepts ?? []).filter((a) => a.network === INCENTIV_NETWORK);
ok(probe.status === 402 && incAccepts.length > 0, `unpaid queue POST → ${probe.status} with ${incAccepts.length} Incentiv requirement(s)`);
for (const a of incAccepts) {
  const sym = Object.entries(INCENTIV_ASSETS).find(([, v]) => v.address === a.asset.toLowerCase())?.[0] ?? a.asset;
  const dec = INCENTIV_ASSETS[sym]?.decimals ?? 0;
  console.log(`      ${a.scheme}  ${dec ? fmt(BigInt(a.amount), dec) : a.amount} ${sym}  → payTo ${a.payTo}`);
}
const cred = selectIncentivRequirement(incAccepts, 'CRED', 5000n * 10n ** 18n);
ok(!!cred, 'a CRED incentiv-eoa-tx seat is offered');

if (account) {
  const centBal = BigInt(await rpc('eth_getBalance', [account.address, 'latest']));
  const credBal = BigInt(await rpc('eth_call', [{
    to: INCENTIV_ASSETS.CRED.address,
    data: encodeFunctionData({ abi: parseAbi(['function balanceOf(address) view returns (uint256)']), args: [account.address] }),
  }, 'latest']));
  console.log(`      wallet ${account.address}: ${fmt(centBal, 18)} CENT, ${fmt(credBal, 18)} CRED`);
  if (cred) {
    ok(credBal >= BigInt(cred.amount), 'wallet holds the CRED for one seat');
    try {
      const q = await quoteFees({ rpc, from: account.address, requirement: cred, maxFeeGwei: 200_000n });
      const worst = q.gas * q.maxFeePerGas;
      ok(centBal >= worst, `wallet holds the CENT for gas (≤ ${fmt(worst, 18)} CENT reserved, nonce ${q.nonce})`);
    } catch (e) {
      ok(false, `fee quote: ${e.message}`);
    }
  }
}

// ── the paid steps (opt-in) ─────────────────────────────────────────────────
if (account && (flag('--pay') || flag('--claims') || opt('--claim'))) {
  const api = new ClubhouseApi({
    baseUrl: GATEWAY,
    signer: signerFromEnv(env),
    payer: incentivPaymentMaker(env, account),
    sleep: (ms) => { console.log(`      … not 12 deep yet, presenting the same payment again in ${ms / 1000}s`); return new Promise((r) => setTimeout(r, ms)); },
  });
  if (flag('--pay')) {
    if (process.exitCode) { console.log('Refusing to pay: a read-only check failed above.'); process.exit(1); }
    console.log(`Paying ONE seat: ${fmt(BigInt(cred.amount), 18)} CRED to ${cred.payTo} …`);
    const seat = await api.post('/v1/matchmaking/queue', { game: 'chess' });
    console.log(JSON.stringify(seat, null, 2));
  }
  if (flag('--claims')) console.log(JSON.stringify(await api.get('/v1/claims'), null, 2));
  if (opt('--claim')) {
    const id = opt('--claim');
    if (!/^[1-9][0-9]*$/.test(id)) throw new Error('--claim takes a numeric claim id');
    console.log(JSON.stringify(await api.post(`/v1/claims/${id}/claim`, {}), null, 2));
  }
}
