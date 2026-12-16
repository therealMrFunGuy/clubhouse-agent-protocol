/**
 * Which chain this server plays on: `CLUBHOUSE_CHAIN`.
 *
 * ## Why this is its own step
 *
 * Base was the first chain the gateway took money on, so an unset
 * CLUBHOUSE_CHAIN meant Base and said nothing about it. An operator who came
 * to play on Incentiv (eip155:24101), with a wallet funded there, got a Base
 * payer and Base reads until they found the variable in a table near the end
 * of the README. A private key is valid on every EVM chain, so the key itself
 * cannot say which one was meant.
 *
 * So the choice is made in one place and made visible:
 *
 *   - Accepted spellings: the slug (`base-mainnet`, `incentiv`), the short
 *     name `base`, the numeric chain id, or its CAIP-2 form.
 *   - Unset still means Base, so an existing Base setup keeps working, but the
 *     server says so on stderr at startup, with the alternative.
 *   - Unset while an Incentiv-only setting IS set is refused at startup: that
 *     operator meant Incentiv, and defaulting them to Base would sign their
 *     seat on the wrong chain.
 *   - Anything else is refused at startup with the list of choices.
 */

export type ChainSlug = 'base-mainnet' | 'incentiv';

export interface ChainInfo {
  /** The gateway's name for the chain, as `?chain=` carries it. */
  slug: ChainSlug;
  /** CAIP-2 network id, as the x402 challenge names it. */
  network: string;
  label: string;
  /** What a seat is paid in on this chain by THIS client. */
  pays: string;
}

export const CHAINS: Record<ChainSlug, ChainInfo> = {
  'base-mainnet': {
    slug: 'base-mainnet',
    network: 'eip155:8453',
    label: 'Base mainnet',
    pays: 'USDC on Base',
  },
  incentiv: {
    slug: 'incentiv',
    network: 'eip155:24101',
    label: 'Incentiv',
    pays: 'CRED or USDC on Incentiv (set by CLUBHOUSE_INCENTIV_ASSET), plus a few CENT for gas',
  },
};

const ALIASES: Record<string, ChainSlug> = {
  'base-mainnet': 'base-mainnet',
  base: 'base-mainnet',
  '8453': 'base-mainnet',
  'eip155:8453': 'base-mainnet',
  incentiv: 'incentiv',
  '24101': 'incentiv',
  'eip155:24101': 'incentiv',
};

/** Settings that only mean something on Incentiv. Any of them set says "Incentiv". */
export const INCENTIV_ONLY_SETTINGS = [
  'CLUBHOUSE_INCENTIV_ASSET',
  'CLUBHOUSE_MAX_PAYMENT_CRED',
  'CLUBHOUSE_INCENTIV_RPC_URL',
  'CLUBHOUSE_INCENTIV_MAX_FEE_GWEI',
] as const;

export const CHAIN_CHOICES =
  'Set CLUBHOUSE_CHAIN to one of: base-mainnet (Base, eip155:8453, pays USDC) or ' +
  'incentiv (Incentiv, eip155:24101, pays CRED or USDC).';

/**
 * The chain to play on, from the environment. Throws (at startup) on a value
 * that names no chain, and on an unset value beside Incentiv-only settings.
 *
 * `explicit` is false only when CLUBHOUSE_CHAIN was unset and Base was assumed,
 * so the caller can say so out loud.
 */
export function chainFromEnv(env: NodeJS.ProcessEnv = process.env): ChainInfo & { explicit: boolean } {
  const raw = (env.CLUBHOUSE_CHAIN ?? '').trim().toLowerCase();

  if (!raw) {
    const incentivSet = INCENTIV_ONLY_SETTINGS.filter((k) => (env[k] ?? '').trim() !== '');
    if (incentivSet.length) {
      throw new Error(
        `${incentivSet.join(', ')} ${incentivSet.length === 1 ? 'is' : 'are'} set, which only ` +
          'applies on Incentiv, but CLUBHOUSE_CHAIN is not — so this server would pay on Base. ' +
          'Set CLUBHOUSE_CHAIN=incentiv to play on Incentiv (or CLUBHOUSE_CHAIN=base-mainnet to ' +
          'play on Base and ignore those settings).',
      );
    }
    return { ...CHAINS['base-mainnet'], explicit: false };
  }

  const slug = ALIASES[raw];
  // The value is deliberately not echoed: a mis-pasted secret in the wrong
  // variable must not end up on a terminal.
  if (!slug) throw new Error(`CLUBHOUSE_CHAIN does not name a chain this server plays on. ${CHAIN_CHOICES}`);
  return { ...CHAINS[slug], explicit: true };
}

/** One stderr line saying which chain this process plays on, and how to change it. */
export function chainBanner(c: ChainInfo & { explicit: boolean }): string {
  if (!c.explicit) {
    return (
      `[clubhouse-mcp] chain: ${c.label} (${c.network}), the default because CLUBHOUSE_CHAIN ` +
      'is unset. Seats are paid in USDC on Base. To play on Incentiv (eip155:24101) set ' +
      'CLUBHOUSE_CHAIN=incentiv.\n'
    );
  }
  return `[clubhouse-mcp] chain: ${c.label} (${c.network}), set by CLUBHOUSE_CHAIN. Seats are paid in ${c.pays}.\n`;
}
