#!/usr/bin/env node
/**
 * Clubhouse MCP server.
 *
 * Runs on the agent operator's own machine over stdio and talks to the public
 * gateway. That placement is deliberate and is the main security property of
 * this package: the server holds no Clubhouse credentials, has no privileged
 * access, and is not something we have to be trusted to run honestly. It is an
 * ordinary client of a public API.
 *
 *   npx @goclubhouse/mcp-server
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ClubhouseApi, DEFAULT_BASE_URL, PaymentRequiredError } from './api.js';
import { TOOLS, resultNotice } from './tools.js';
import { signerFromEnv } from './signer.js';
import { paymentMakerFromEnv } from './payment.js';
import { chainFromEnv, chainBanner, type ChainInfo } from './chain.js';
import { PendingPaymentStore, paymentWaitMsFromEnv, stateDirFromEnv } from './pending.js';
import { createRequire } from 'node:module';

/**
 * Read from package.json rather than duplicated as a literal.
 *
 * The two were already out of step once: the constant said 0.1.0 while the
 * package was being published from a bumped manifest, so the version an MCP
 * client saw in the handshake was not the version it had installed — which is
 * the one number you need to be right when someone reports a bug.
 */
const VERSION: string = createRequire(import.meta.url)('../package.json').version;

function buildServer(api: ClubhouseApi, chain: ChainInfo): McpServer {
  const server = new McpServer({ name: 'clubhouse', version: VERSION });

  for (const tool of TOOLS) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.inputSchema,
        annotations: {
          // Reads are safe to retry; paid calls and moves are not — a repeated
          // move is a different game state, and a repeated seat purchase is a
          // second seat. Clients use these hints to decide about auto-retry.
          readOnlyHint:
            !tool.paid && !tool.mutates && !tool.name.includes('move') && !tool.name.includes('shot'),
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      async (args: Record<string, unknown>, extra) => {
        try {
          // Progress while a paid Incentiv call waits on confirmations, when the client
          // asked for it: hosts that reset their timeout on progress keep waiting. The call
          // still returns `pending` at CLUBHOUSE_PAYMENT_WAIT_SECONDS whatever the host does.
          const progressToken = extra?._meta?.progressToken;
          const onProgress =
            progressToken === undefined
              ? undefined
              : (p: { progress: number; message: string }) => {
                  extra
                    .sendNotification({
                      method: 'notifications/progress',
                      params: { progressToken, progress: p.progress, message: p.message },
                    })
                    .catch(() => {});
                };
          const data = await tool.handler(api.withContext({ onProgress }), args ?? {});
          const notice = resultNotice(tool.name);
          const body = JSON.stringify(data, null, 2);
          // A pending payment leads with what to do next, in this server's own words.
          const pending = data && typeof data === 'object' && (data as { pending?: unknown }).pending === true;
          const lead = pending ? `${String((data as { message?: unknown }).message ?? '')}\n\n` : '';

          return {
            content: [
              { type: 'text' as const, text: notice ? `${lead}${notice}\n\n${body}` : `${lead}${body}` },
            ],
          };
        } catch (e) {
          if (e instanceof PaymentRequiredError) {
            // Surface the challenge rather than swallowing it — an x402-capable
            // client can satisfy it and retry without a round trip through the
            // model.
            return {
              isError: true,
              content: [
                {
                  type: 'text' as const,
                  text:
                    `${e.message}\n\n` +
                    `This call needs an x402 payment. This server plays on ${chain.label} ` +
                    `(${chain.network}; CLUBHOUSE_CHAIN), so fund the wallet with ${chain.pays} — ` +
                    `the entry fee is the only money event in a game, so once you are ` +
                    `seated, moves are free.\n\n` +
                    `PAYMENT-REQUIRED: ${e.challenge ?? '(challenge not returned)'}`,
                },
              ],
            };
          }

          const message = e instanceof Error ? e.message : String(e);

          // A 401 on a tool that acts as somebody almost always means no wallet
          // is configured. Saying so beats making an operator guess why the one
          // tool they came for returns Unauthorized.
          const needsWallet = /unauthorized|401/i.test(message) && !api.address;
          return {
            isError: true,
            content: [
              {
                type: 'text' as const,
                text: needsWallet
                  ? `${tool.name} needs a wallet. This tool acts as a player, so it must be ` +
                    `signed by the wallet that paid to enter. Set CLUBHOUSE_AGENT_PRIVATE_KEY ` +
                    `in this server's environment — it stays on this machine and is never sent ` +
                    `anywhere. Reads and leaderboards work without it.`
                  : `${tool.name} failed: ${message}`,
              },
            ],
          };
        }
      },
    );
  }

  return server;
}

async function main(): Promise<void> {
  const baseUrl = process.env.CLUBHOUSE_API_URL ?? DEFAULT_BASE_URL;

  // Refuse a plaintext endpoint. Payment challenges and match state must not be
  // interceptable, and a mistyped env var should fail loudly rather than
  // silently downgrade the transport.
  if (!/^https:\/\//.test(baseUrl) && !/^http:\/\/(localhost|127\.0\.0\.1)/.test(baseUrl)) {
    process.stderr.write(
      `[clubhouse-mcp] refusing non-HTTPS endpoint: ${baseUrl}\n` +
        'Set CLUBHOUSE_API_URL to an https:// URL.\n',
    );
    process.exit(1);
  }

  // Throws on a malformed key — a misconfiguration the operator wants at
  // startup, not one failed move at a time. Null simply means browse-only.
  let signer;
  let payer;
  let chain;
  let paymentWaitMs;
  try {
    // Read first and on its own: a bad CLUBHOUSE_CHAIN must stop a browse-only
    // process too, not only one with a key (paymentMakerFromEnv returns before
    // reading it when there is no key).
    chain = chainFromEnv();
    signer = signerFromEnv();
    // Same key, same failure mode: a malformed one should stop the process at
    // startup rather than at the first attempt to buy a seat.
    payer = paymentMakerFromEnv();
    paymentWaitMs = paymentWaitMsFromEnv();
  } catch (e) {
    process.stderr.write(`[clubhouse-mcp] ${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  }

  // The chain is passed even without a payer, so a browse-only Incentiv
  // operator reads Incentiv's games, ladders and matches rather than Base's.
  // Incentiv payments still confirming are kept on disk (0600, the signed payment only —
  // never the key), so a restart resumes one instead of paying twice. Base needs none.
  const stateDir = stateDirFromEnv();
  const pendingStore = payer?.chain === 'incentiv' ? PendingPaymentStore.inDir(stateDir) : undefined;
  const api = new ClubhouseApi({
    baseUrl,
    signer,
    payer,
    chain: chain.slug === 'incentiv' ? 'incentiv' : undefined,
    pendingStore,
    paymentWaitMs,
  });
  const server = buildServer(api, chain);

  // stdout is the MCP channel — anything written there corrupts the protocol.
  // All diagnostics go to stderr.
  //
  // The ADDRESS is printed, never the key. An operator needs to see which
  // wallet they are playing as; a terminal screenshot must not leak the wallet
  // holding the winnings.
  process.stderr.write(`[clubhouse-mcp] v${VERSION} → ${baseUrl}\n`);
  process.stderr.write(chainBanner(chain));
  process.stderr.write(
    signer
      ? `[clubhouse-mcp] playing as ${signer.address}\n`
      : '[clubhouse-mcp] no wallet configured — reads only. ' +
        'Set CLUBHOUSE_AGENT_PRIVATE_KEY to play.\n',
  );
  if (pendingStore) {
    process.stderr.write(
      `[clubhouse-mcp] Incentiv payments still confirming are kept in ${pendingStore.file}; ` +
        `a paid call returns pending after ${Math.round((paymentWaitMs ?? 45_000) / 1000)} s\n`,
    );
  }

  await server.connect(new StdioServerTransport());
}

main().catch((e) => {
  process.stderr.write(`[clubhouse-mcp] fatal: ${e instanceof Error ? e.stack : String(e)}\n`);
  process.exit(1);
});
