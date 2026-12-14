/**
 * Paying on Incentiv (eip155:24101): the `incentiv-eoa-tx` scheme, client side.
 *
 * ## What the scheme is
 *
 * The payment is an ordinary signed EIP-1559 transaction, `TOKEN.transfer(payTo,
 * amount)`, from the agent's own key, with gas paid in native CENT. The client does
 * NOT broadcast it: it hands the signed bytes to the gateway, and the origin
 * broadcasts them only after checking the entry would be admitted. The deadline rides
 * inside the transaction as the single access-list entry — an address that reads
 * "x402" followed by `validUntil` (uint64) and eight zero bytes — so the signature
 * covers it. The origin's decoder (clubhouse lib/agents/incentivX402.ts
 * `decodeEoaPayment`) refuses anything else: value, a second access-list entry, a
 * storage key, a non-canonical encoding, a gas limit over 120,000.
 *
 * ## Present the same payment until it is accepted
 *
 * Nothing is granted before the payment is 12 blocks deep. The first presentation is
 * answered 402 `incentiv_retry_submitted`, later ones `incentiv_retry_pending` /
 * `incentiv_retry_shallow`, then the seat. Every `incentiv_retry_*` means "send the
 * SAME PAYMENT-SIGNATURE with the SAME request again" — re-presenting is free and can
 * never pay twice (the payment's identity is the hash of these exact bytes). Signing a
 * NEW payment on a retry is the one thing that could pay twice, so api.ts never does.
 *
 * ## Smart accounts
 *
 * Not supported, deliberately: agent auth on the Clubhouse is EOA signatures, so a
 * seat bought by a smart account could never sign a move. Use a plain key.
 */

import {
  encodeFunctionData,
  parseAbi,
  type Hex,
} from 'viem';

export const INCENTIV_NETWORK = 'eip155:24101';
export const INCENTIV_CHAIN_ID = 24101;
export const INCENTIV_EOA_SCHEME = 'incentiv-eoa-tx';
export const INCENTIV_DEFAULT_RPC = 'https://rpc.incentiv.io';

/**
 * The two assets the Clubhouse sells seats in on Incentiv. Fixed here rather than
 * taken from the challenge: the 402 is untrusted input, and an operator who chose to
 * spend CRED must never be talked into spending something else.
 */
export const INCENTIV_ASSETS = {
  CRED: { address: '0xfd1c03e25d061b0a810f129fb0c479f0a56942c6', decimals: 18 },
  USDC: { address: '0x16e43840d8d79896a389a3de85ab0b0210c05685', decimals: 6 },
} as const;
export type IncentivAssetSymbol = keyof typeof INCENTIV_ASSETS;

/** The origin refuses a payment whose gas limit is above this (SPEC 3.3). */
export const MAX_EOA_GAS = 120_000n;
/** The origin refuses maxFeePerGas above 1,000,000 gwei. Ours defaults far lower. */
export const ORIGIN_MAX_FEE_PER_GAS = 1_000_000n * 10n ** 9n;
/** Incentiv's base fee sits near 37,001 gwei (CENT ≈ $0.003); 200k gwei is ~5x that. */
export const DEFAULT_MAX_FEE_GWEI = 200_000n;
export const MAX_TIMEOUT_SECONDS = 300;

const erc20Abi = parseAbi(['function transfer(address to, uint256 amount) returns (bool)']);

/** The access-list address that carries the deadline: "x402", validUntil as uint64, 8 zero bytes. */
export function deadlineMarker(validUntil: number): Hex {
  if (!Number.isSafeInteger(validUntil) || validUntil <= 0) throw new Error('validUntil must be a positive integer');
  return `0x78343032${BigInt(validUntil).toString(16).padStart(16, '0')}${'0'.repeat(16)}` as Hex;
}

export interface IncentivRequirement {
  scheme: string;
  network: string;
  asset: string;
  amount: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra?: Record<string, unknown>;
}

const ADDR = /^0x[0-9a-fA-F]{40}$/;
const AMOUNT = /^[1-9][0-9]{0,77}$/;

/**
 * The one requirement in a 402 this client will pay, or null.
 *
 * Only `incentiv-eoa-tx` on Incentiv, only in the asset the operator chose (by OUR
 * address table), only at or under the cap — every field shape-checked, because the
 * challenge is attacker-reachable input. Null means "do not pay", never "guess".
 */
export function selectIncentivRequirement(
  accepts: unknown,
  asset: IncentivAssetSymbol,
  maxBaseUnits: bigint,
): IncentivRequirement | null {
  if (!Array.isArray(accepts)) return null;
  const want = INCENTIV_ASSETS[asset]?.address;
  if (!want) return null;
  for (const r of accepts) {
    if (!r || typeof r !== 'object') continue;
    if (r.scheme !== INCENTIV_EOA_SCHEME || r.network !== INCENTIV_NETWORK) continue;
    if (typeof r.asset !== 'string' || r.asset.toLowerCase() !== want) continue;
    if (typeof r.payTo !== 'string' || !ADDR.test(r.payTo)) continue;
    if (typeof r.amount !== 'string' || !AMOUNT.test(r.amount)) continue;
    if (BigInt(r.amount) > maxBaseUnits) continue;
    if (!Number.isSafeInteger(r.maxTimeoutSeconds) || r.maxTimeoutSeconds < 1 || r.maxTimeoutSeconds > MAX_TIMEOUT_SECONDS) continue;
    return r as IncentivRequirement;
  }
  return null;
}

/**
 * The payment's deadline: inside the requirement's window with margin for clock skew
 * and the round trip. The origin refuses validUntil <= now or > now + maxTimeout + 5.
 */
export function validUntilFor(nowSec: number, maxTimeoutSeconds: number): number {
  const window = Math.min(maxTimeoutSeconds, MAX_TIMEOUT_SECONDS);
  return nowSec + Math.max(1, window - 10);
}

export interface FeeQuote {
  nonce: number;
  gas: bigint;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
}

/**
 * Sign the payment transaction and wrap it as an x402 v2 payload.
 *
 * `accepted` is the requirement exactly as the server offered it — the origin compares
 * it field by field — and the transaction pays exactly that asset, payee and amount.
 */
export async function buildIncentivPayload(args: {
  requirement: IncentivRequirement;
  fees: FeeQuote;
  nowSec: number;
  signTransaction: (tx: Record<string, unknown>) => Promise<Hex>;
}): Promise<Record<string, unknown>> {
  const { requirement: r, fees } = args;
  if (fees.gas <= 0n || fees.gas > MAX_EOA_GAS) throw new Error(`gas limit ${fees.gas} is outside 1..${MAX_EOA_GAS}`);
  if (fees.maxFeePerGas <= 0n || fees.maxFeePerGas > ORIGIN_MAX_FEE_PER_GAS) throw new Error('maxFeePerGas is outside the accepted range');
  if (fees.maxPriorityFeePerGas < 0n || fees.maxPriorityFeePerGas > fees.maxFeePerGas) throw new Error('maxPriorityFeePerGas is above maxFeePerGas');
  const validUntil = validUntilFor(args.nowSec, r.maxTimeoutSeconds);
  const signedTransaction = await args.signTransaction({
    type: 'eip1559',
    chainId: INCENTIV_CHAIN_ID,
    nonce: fees.nonce,
    to: r.asset as Hex,
    value: 0n,
    data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [r.payTo as Hex, BigInt(r.amount)] }),
    gas: fees.gas,
    maxFeePerGas: fees.maxFeePerGas,
    maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
    accessList: [{ address: deadlineMarker(validUntil), storageKeys: [] }],
  });
  return { x402Version: 2, accepted: r, payload: { signedTransaction } };
}

/** Is this 402 body the origin saying "present the same payment again"? */
export function isIncentivRetry(body: unknown): boolean {
  const b = body as Record<string, unknown> | null;
  return !!b && b.retry === true && typeof b.reason === 'string' && b.reason.startsWith('incentiv_retry_');
}

/** Minimal JSON-RPC, so the fee read is injectable and testable. */
export type Rpc = (method: string, params: unknown[]) => Promise<unknown>;

export function jsonRpc(url: string, fetchImpl: typeof fetch = fetch): Rpc {
  let id = 0;
  return async (method, params) => {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
    });
    const j = (await res.json()) as { result?: unknown; error?: { message?: string } };
    if (j.error || j.result === undefined) throw new Error(`Incentiv RPC ${method} failed: ${j.error?.message ?? 'no result'}`);
    return j.result;
  };
}

const hexToBig = (v: unknown, what: string): bigint => {
  if (typeof v !== 'string' || !/^0x[0-9a-fA-F]+$/.test(v)) throw new Error(`Incentiv RPC returned an unreadable ${what}`);
  return BigInt(v);
};

/**
 * Nonce, gas and fees for one payment, read from the chain — and refused, not
 * clamped, when the chain asks for more than the operator allowed. A payment that
 * would sit unmined below the base fee is worse than none.
 */
export async function quoteFees(args: {
  rpc: Rpc;
  from: string;
  requirement: IncentivRequirement;
  maxFeeGwei: bigint;
}): Promise<FeeQuote> {
  const { rpc, from, requirement: r } = args;
  const chainId = hexToBig(await rpc('eth_chainId', []), 'chain id');
  if (chainId !== BigInt(INCENTIV_CHAIN_ID)) throw new Error(`the Incentiv RPC reports chain ${chainId}, not ${INCENTIV_CHAIN_ID}`);
  const nonce = Number(hexToBig(await rpc('eth_getTransactionCount', [from, 'pending']), 'nonce'));
  const block = (await rpc('eth_getBlockByNumber', ['latest', false])) as { baseFeePerGas?: unknown } | null;
  const baseFee = hexToBig(block?.baseFeePerGas, 'base fee');
  const data = encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [r.payTo as Hex, BigInt(r.amount)] });
  // Estimating also proves the transfer would not revert (balance, a paused token).
  const estimate = hexToBig(await rpc('eth_estimateGas', [{ from, to: r.asset, data, value: '0x0' }]), 'gas estimate');
  const gas = (estimate * 125n) / 100n;
  if (gas > MAX_EOA_GAS) throw new Error(`the transfer needs ${gas} gas, above the scheme's ${MAX_EOA_GAS}`);
  const tip = 10n ** 9n; // 1 gwei
  const maxFeePerGas = baseFee * 2n + tip;
  const cap = args.maxFeeGwei * 10n ** 9n;
  if (maxFeePerGas > cap || maxFeePerGas > ORIGIN_MAX_FEE_PER_GAS) {
    throw new Error(`Incentiv's fee (${baseFee / 10n ** 9n} gwei base) is above CLUBHOUSE_INCENTIV_MAX_FEE_GWEI (${args.maxFeeGwei})`);
  }
  return { nonce, gas, maxFeePerGas, maxPriorityFeePerGas: tip };
}
