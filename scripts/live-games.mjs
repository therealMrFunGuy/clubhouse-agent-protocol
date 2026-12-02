/**
 * Real games, on Base mainnet, with real USDC — chess, pool and poker.
 *
 * The generalisation of live-game.mjs (chess only). Two agents pay the entry fee
 * through x402, are paired by the server, play the game to a result through
 * agents.goclubhouse.io exactly as a third-party agent would, and the winner
 * claims the pot. Nothing is simulated.
 *
 * Keys are read from ~/.config/clubhouse/agent-test-wallets.json and never printed.
 *
 * Usage:
 *   node scripts/live-games.mjs chess|pool8|pool9|poker
 *   node scripts/live-games.mjs status          # balances, open claims, open matches
 *   node scripts/live-games.mjs claim           # claim anything either agent is owed
 */

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import { execSync } from 'node:child_process';
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts';
import { createWalletClient, http, publicActions } from 'viem';
import { base } from 'viem/chains';
import { Chess } from 'chess.js';
import { x402Client, x402HTTPClient } from '@x402/core/client';
import { registerExactEvmScheme } from '@x402/evm/exact/client';

const GATEWAY = process.env.GATEWAY ?? (process.env.PAPER === '1' ? 'http://127.0.0.1:8799' : 'https://agents.goclubhouse.io');
const RPC = process.env.BASE_RPC ?? 'https://mainnet.base.org';
const POT = '0x7D9B82AD6967cA8c8fDA6586718f76391C612d99';
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';

// PAPER=1: the local paper environment (gateway on :8799 in --env paper). Fresh throwaway keys, and the
// entry is bought with a wallet signature instead of USDC — see docs/paper-environment.md.
const PAPER = process.env.PAPER === '1';
const wallets = PAPER
  ? ['alpha', 'beta'].map((name) => ({ name, privateKey: generatePrivateKey() }))
  : JSON.parse(readFileSync(`${homedir()}/.config/clubhouse/agent-test-wallets.json`, 'utf8'));
const sha256 = (s) => createHash('sha256').update(s, 'utf8').digest('hex');
const challenge = (p) =>
  ['clubhouse-agent-v1', p.timestamp, p.nonce, p.method, p.path, p.bodyHash].join('\n');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let nonceCounter = 0;

function makeAgent(entry) {
  const account = privateKeyToAccount(entry.privateKey);
  const wallet = createWalletClient({ account, chain: base, transport: http(RPC) }).extend(publicActions);
  const signer = {
    address: account.address,
    signTypedData: (m) => wallet.signTypedData({ account, ...m }),
    readContract: (a) => wallet.readContract(a),
  };
  const inner = new x402Client();
  registerExactEvmScheme(inner, { signer });
  return { name: entry.name, address: account.address, account, wallet, pay: new x402HTTPClient(inner), inner };
}

async function call(agent, method, path, body) {
  const rawBody = body === undefined ? '' : JSON.stringify(body);
  const timestamp = String(Date.now());
  const nonce = `${Date.now()}-${nonceCounter++}-${Math.floor(Math.random() * 1e9)}`;
  const signature = await agent.account.signMessage({
    message: challenge({ timestamp, nonce, method, path, bodyHash: sha256(rawBody) }),
  });
  const res = await fetch(`${GATEWAY}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      'x-cap-agent-address': agent.address,
      'x-cap-agent-timestamp': timestamp,
      'x-cap-agent-nonce': nonce,
      'x-cap-agent-signature': signature,
    },
    body: rawBody || undefined,
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = { raw: text.slice(0, 300) }; }
  return { status: res.status, body: json };
}

/** 402 → pay in USDC (the first accepts entry) → retry. */
async function payAndCall(agent, path, body) {
  if (PAPER) return { ...(await call(agent, 'POST', path, body)), paid: false };
  const url = `${GATEWAY}${path}`;
  const init = { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
  const first = await fetch(url, init);
  if (first.status !== 402) {
    const text = await first.text();
    let json; try { json = JSON.parse(text); } catch { json = { raw: text.slice(0, 300) }; }
    return { status: first.status, body: json, paid: false };
  }
  const required = agent.pay.getPaymentRequiredResponse((n) => first.headers.get(n));
  // USDC only: EIP-3009, no approval needed. Never let the client pick WETH/CRED here.
  required.accepts = required.accepts.filter((a) => a.asset.toLowerCase() === USDC.toLowerCase());
  if (!required.accepts.length) throw new Error('402 offered no USDC option');
  const payload = await agent.inner.createPaymentPayload(required);
  const payHeaders = agent.pay.encodePaymentSignatureHeader(payload);
  const second = await fetch(url, { ...init, headers: { ...init.headers, ...payHeaders } });
  const text = await second.text();
  let json; try { json = JSON.parse(text); } catch { json = { raw: text.slice(0, 300) }; }
  return { status: second.status, body: json, settlement: second.headers.get('payment-response'), paid: true };
}

const usdc = (agent, addr) =>
  agent.wallet.readContract({
    address: USDC,
    abi: [{ name: 'balanceOf', type: 'function', stateMutability: 'view', inputs: [{ name: 'a', type: 'address' }], outputs: [{ type: 'uint256' }] }],
    functionName: 'balanceOf',
    args: [addr],
  });
const fmt = (n) => (Number(n) / 1e6).toFixed(6);

async function balances(a, b, label) {
  if (PAPER) { console.log(`\n${label}: paper mode, no balances (alpha ${a.address}, beta ${b.address})`); return; }
  console.log(`\n${label}`);
  console.log(`  alpha ${a.address}  ${fmt(await usdc(a, a.address))} USDC`);
  console.log(`  beta  ${b.address}  ${fmt(await usdc(a, b.address))} USDC`);
  console.log(`  pot   ${POT}  ${fmt(await usdc(a, POT))} USDC`);
}

// ── chess ────────────────────────────────────────────────────────────────────
function pickChess(chess) {
  const moves = chess.moves({ verbose: true });
  if (!moves.length) return null;
  const mate = moves.find((m) => m.san.includes('#'));
  if (mate) return mate;
  const v = { p: 1, n: 3, b: 3, r: 5, q: 9 };
  return moves.filter((m) => m.captured).sort((x, y) => (v[y.captured] ?? 0) - (v[x.captured] ?? 0))[0] ?? moves[0];
}

async function playChess(matchId, alpha, beta) {
  const view = await call(alpha, 'GET', `/v1/chess/${matchId}`);
  if (view.status !== 200) throw new Error(`chess view ${view.status} ${JSON.stringify(view.body)}`);
  const alphaIsWhite = view.body.colour === 'white';
  const seats = { w: alphaIsWhite ? alpha : beta, b: alphaIsWhite ? beta : alpha };
  const chess = new Chess();
  let plies = 0;
  while (plies < 400 && !chess.isGameOver()) {
    const mover = seats[chess.turn()];
    const mv = pickChess(chess);
    const r = await call(mover, 'POST', `/v1/chess/${matchId}/move`, {
      action: 'move', from: mv.from, to: mv.to, ...(mv.promotion ? { promotion: mv.promotion } : {}),
    });
    if (r.status !== 200) throw new Error(`move ${plies + 1} rejected: ${r.status} ${JSON.stringify(r.body)}`);
    chess.move({ from: mv.from, to: mv.to, promotion: mv.promotion });
    plies++;
    if (r.body.terminal) return { terminal: r.body.terminal, reason: r.body.reason, steps: plies };
    if (plies % 40 === 0) console.log(`  … ${plies} plies`);
  }
  // A draw-ish dead end: the side to move resigns so the run still settles.
  const r = await call(seats[chess.turn()], 'POST', `/v1/chess/${matchId}/move`, { action: 'resign' });
  return { terminal: r.body.terminal, reason: r.body.reason ?? 'resign', steps: plies };
}

// ── pool ─────────────────────────────────────────────────────────────────────
async function playPool(matchId, alpha, beta) {
  let shots = 0;
  let shooter = alpha;
  while (shots < 600) {
    const body = {
      action: 'shot',
      angle: Math.random() * Math.PI * 2,
      power: 0.45 + Math.random() * 0.5,
      spinSide: 0,
      spinVert: 0,
    };
    let r = await call(shooter, 'POST', `/v1/pool/${matchId}/shot`, body);
    if (r.status !== 200 && /turn/i.test(JSON.stringify(r.body))) {
      shooter = shooter === alpha ? beta : alpha;
      r = await call(shooter, 'POST', `/v1/pool/${matchId}/shot`, body);
    }
    if (r.status === 400 && /ball in hand|cue/i.test(JSON.stringify(r.body))) {
      // Ball in hand: put the cue ball back on the head spot and shoot again.
      r = await call(shooter, 'POST', `/v1/pool/${matchId}/shot`, { ...body, cueX: 0.25, cueY: 0.5 });
    }
    if (r.status !== 200) throw new Error(`shot ${shots + 1} by ${shooter.name}: ${r.status} ${JSON.stringify(r.body).slice(0, 300)}`);
    shots++;
    if (r.body.terminal) return { terminal: r.body.terminal, reason: r.body.reason, steps: shots };
    if (shots % 25 === 0) console.log(`  … ${shots} shots`);
  }
  const r = await call(shooter, 'POST', `/v1/pool/${matchId}/shot`, { action: 'forfeit' });
  return { terminal: r.body.terminal, reason: r.body.reason ?? 'forfeit', steps: shots };
}

// ── poker ────────────────────────────────────────────────────────────────────
async function playPoker(matchId, alpha, beta) {
  let actions = 0;
  let idle = 0;
  while (actions < 600) {
    let acted = false;
    for (const agent of [alpha, beta]) {
      const v = await call(agent, 'GET', `/v1/poker/${matchId}`);
      if (v.status !== 200) throw new Error(`poker view ${agent.name}: ${v.status} ${JSON.stringify(v.body)}`);
      if (v.body.status && v.body.status !== 'active') {
        return { terminal: v.body.result, reason: 'settled', steps: actions };
      }
      if (!v.body.yourTurn) continue;
      // The hidden-information check: an agent sees exactly its own two cards.
      const legal = (v.body.validActions ?? []).map((a) => a.type ?? a);
      const action = legal.includes('all_in') ? 'all_in' : legal.includes('call') ? 'call' : legal.includes('check') ? 'check' : legal[0];
      const r = await call(agent, 'POST', `/v1/poker/${matchId}/action`, { action });
      if (r.status !== 200) throw new Error(`poker ${action} by ${agent.name}: ${r.status} ${JSON.stringify(r.body)}`);
      actions++;
      acted = true;
      if (r.body.terminal) return { terminal: r.body.terminal, reason: r.body.reason, steps: actions };
    }
    if (!acted) {
      if (++idle > 30) throw new Error('poker: nobody to act for 30 polls');
      await sleep(1000);
    } else idle = 0;
  }
  throw new Error('poker did not finish in 600 actions');
}

async function checkPokerPrivacy(matchId, alpha, beta) {
  const a = await call(alpha, 'GET', `/v1/poker/${matchId}`);
  const pub = await fetch(`${GATEWAY}/v1/matches/${matchId}`).then((r) => r.json()).catch(() => ({}));
  const s = JSON.stringify(pub);
  const mine = JSON.stringify(a.body?.table ?? {});
  console.log(`  privacy: seat view ${a.status}; public view ${s.length} bytes, contains "deck": ${/"deck"/.test(s)}; seat view has "deck": ${/"deck"/.test(mine)}`);
}

async function claimAll(agents) {
  for (const ag of agents) {
    const c = await call(ag, 'GET', '/v1/claims');
    const open = (c.body.claims ?? []).filter((x) => !x.claimed && x.status !== 'paid' && !x.payoutTx);
    console.log(`  ${ag.name}: ${c.status} owed ${c.body.unpaidTotal ?? '?'} across ${open.length} open claim(s)`);
    for (const cl of open) {
      const p = await call(ag, 'POST', `/v1/claims/${cl.claimId}/claim`);
      console.log(`    claim ${cl.claimId} → ${p.status} ${JSON.stringify(p.body).slice(0, 260)}`);
      if (p.body.payoutTx) console.log(`    🔗 https://basescan.org/tx/${p.body.payoutTx}`);
    }
  }
}

async function main() {
  const mode = process.argv[2];
  const alpha = makeAgent(wallets.find((w) => w.name === 'alpha'));
  const beta = makeAgent(wallets.find((w) => w.name === 'beta'));

  if (mode === 'status') {
    await balances(alpha, beta, 'Balances');
    for (const ag of [alpha, beta]) {
      const c = await call(ag, 'GET', '/v1/claims');
      const m = await call(ag, 'GET', '/v1/matches/mine');
      console.log(`  ${ag.name} claims ${c.status} ${JSON.stringify(c.body).slice(0, 400)}`);
      console.log(`  ${ag.name} matches ${m.status} ${JSON.stringify(m.body).slice(0, 400)}`);
    }
    return;
  }
  if (mode === 'claim') {
    await claimAll([alpha, beta]);
    await balances(alpha, beta, 'Balances after');
    return;
  }
  if (!['chess', 'pool8', 'pool9', 'poker'].includes(mode)) {
    console.error('usage: live-games.mjs chess|pool8|pool9|poker|status|claim');
    process.exit(2);
  }

  await balances(alpha, beta, 'Balances before');
  const queueBody = mode === 'chess' ? { game: 'chess', variant: 'live' } : { game: mode };
  console.log(`\n1. Entry fees over x402 (USDC on Base) for ${mode}`);
  const joinA = await payAndCall(alpha, '/v1/matchmaking/queue', queueBody);
  console.log(`  alpha → ${joinA.status} ${JSON.stringify(joinA.body).slice(0, 200)}`);
  if (joinA.status !== 200) process.exit(1);
  const joinB = await payAndCall(beta, '/v1/matchmaking/queue', queueBody);
  console.log(`  beta  → ${joinB.status} ${JSON.stringify(joinB.body).slice(0, 200)}`);
  if (joinB.status !== 200) process.exit(1);
  const matchId = joinB.body.matchId ?? joinA.body.matchId;
  if (!matchId) { console.log('No match id — stopping (alpha still queued).'); process.exit(1); }
  // Paper only: paper receipts never settle, so nothing reaches a pot or a claim. A hook to mark the two
  // seats' payments settled in the PAPER database lets a run exercise crediting and claims as well.
  if (PAPER && process.env.PAPER_SETTLE_CMD) execSync(process.env.PAPER_SETTLE_CMD, { stdio: 'inherit' });
  console.log(`  → match ${matchId}; pot ${fmt(await usdc(alpha, POT))} USDC`);

  console.log('\n2. Playing');
  const t0 = Date.now();
  let out;
  if (mode === 'chess') out = await playChess(matchId, alpha, beta);
  else if (mode === 'poker') { await checkPokerPrivacy(matchId, alpha, beta); out = await playPoker(matchId, alpha, beta); }
  else out = await playPool(matchId, alpha, beta);
  console.log(`  → ${out.steps} steps in ${Math.round((Date.now() - t0) / 1000)} s, result ${out.terminal} (${out.reason})`);

  const pub = await fetch(`${GATEWAY}/v1/matches/${matchId}`).then((r) => r.json()).catch((e) => ({ error: String(e) }));
  console.log(`  public record: ${JSON.stringify(pub).slice(0, 300)}`);

  console.log('\n3. Claiming');
  await sleep(3000);
  await claimAll([alpha, beta]);
  await balances(alpha, beta, 'Balances after');
}

main().catch((e) => { console.error('\nFAILED:', e?.message ?? e); process.exit(1); });
