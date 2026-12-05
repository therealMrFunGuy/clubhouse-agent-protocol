# Cryptography inventory and post-quantum notes

**As of 2026-12-05.** Written after the 2026-12-02 NSA/CISA/ONCD notice
(disclosed weaknesses in "some cryptography currently in use"; move to PQC)
and the 2026-12-05 Anthropic/OpenAI statement (the NIST PQ standards ML-KEM and
ML-DSA are not affected). The affected primitives were not named. This document
treats **classical public-key crypto (secp256k1, Ed25519, P-256, RSA) as
"plan to retire"** and **SHA-256 / HMAC-SHA256 / AES-256 as fine**.

The private origin's inventory lives in the private repository. This file
covers only what this public repository does.

## Inventory

| # | What | Algorithm | Key lives | Where | PQ |
|---|---|---|---|---|---|
| 1 | Gateway → origin envelope | HMAC-SHA256 over timestamp, nonce, method, path+query, sha256(body), wallet, chain, sha256(receipt), sha256(voucher), client IP | `ORIGIN_HMAC_SECRET`, a Cloudflare Worker secret (write-only). It must equal the origin's `AGENT_GATEWAY_HMAC_SECRET`; ≥ 32 bytes enforced by the origin | `gateway/src/origin.ts:44-52,182-233`, `docs/hmac-secret.md` | **OK.** Symmetric. Rotate on the post-AI assumption that long-lived secrets leak |
| 2 | Agent request authentication (free routes) | EIP-191 `personal_sign` over `clubhouse-agent-v1\n ts\n nonce\n METHOD\n path?query\n sha256(body)`, recovered with viem `verifyMessage` (secp256k1 ecrecover). ±30 s skew; the nonce is namespaced by address | The agent operator's EOA key, never sent to us | `gateway/src/agentAuth.ts:50-145` | **Retire / Sig.** EOA-only: a smart-account (ERC-1271) or future PQ-signer agent cannot authenticate. The format is versioned on line 1, which is the hook for a new scheme |
| 3 | Paid entry (x402 `exact`) | EIP-3009 / Permit2 typed-data signatures (secp256k1), verified and settled by a facilitator | The agent's EOA key | `gateway/src/x402.ts`, `facilitatorClient.ts` | **Retire / Sig.** Protocol-level (USDC / x402) |
| 4 | Payment channels (batch settlement) | EIP-712 `ClaimBatch` / `Refund` (secp256k1) | **Receiver-authorizer key, the most sensitive key here.** It can sign `Refund`, which needs no payer signature. Production: a separate signer process. Locally: `AuthorizerSigner` | `packages/channel-manager/src/signer.ts`, `facilitator.ts` | **Retire / Sig.** Policy: refuse `primaryType: "Refund"` (see signer.ts) |
| 5 | MCP server (`@goclubhouse/mcp-server`) | Same as #2, plus x402 payments | `CLUBHOUSE_AGENT_PRIVATE_KEY` on the operator's machine (hex secp256k1) | `packages/mcp-server/src/signer.ts:81-95`, `payment.ts:68-82` | **Retire / Sig.** Operator-held |
| 6 | Hashing | SHA-256 (WebCrypto / node:crypto) | n/a | `gateway/src/*.ts` | OK |
| 7 | Nonces | `crypto.randomUUID()` (gateway), caller-supplied (agents) | n/a | `gateway/src/origin.ts:182` | OK |
| 8 | Transport | Cloudflare edge TLS for `agents.goclubhouse.io`; Worker → origin over HTTPS through the same zone | Cloudflare-managed | `gateway/wrangler.jsonc` | **HNDL.** Cloudflare offers hybrid `X25519MLKEM768` to clients by default. Confirm the zone's origin connection also negotiates PQ (Cloudflare → origin) |
| 9 | Test fixtures | `packages/mcp-server/test/signer.test.mjs:26` is the **well-known public Anvil/Hardhat account #1 key**. Selftests and probes call `generatePrivateKey()` / `randomBytes(32)` | n/a | | Not a secret. Never fund that address: sweeper bots drain it instantly |

No password hashing, no JWTs, no data encrypted at rest in this repository.

## Harvest-now-decrypt-later

Only #8, and only for confidentiality of request bodies (moves, matchmaking).
The HMAC envelope is integrity, which a future quantum computer cannot
retroactively break. Nothing here encrypts data for later.

## Post-AI hardening notes

- **CI supply chain.** Done in this change:
  - every action in `ci.yml` is pinned to a commit SHA;
  - `@redocly/cli@latest` is pinned to `2.82.0`;
  - Dependabot keeps the action pins fresh.

  Still open:
  - **`zricethezav/gitleaks:latest`** is a mutable Docker tag that sees the
    full git history. Pin it to a digest:
    `docker pull zricethezav/gitleaks:v8.X.Y && docker inspect --format='{{index .RepoDigests 0}}' zricethezav/gitleaks:v8.X.Y`,
    then use `zricethezav/gitleaks@sha256:…`. Not done here because the digest
    could not be verified from this environment.
  - **No lockfile: `package-lock.json` is in `.gitignore`.** CI runs
    `npm ci … || npm install`, and `npm ci` always fails without a lockfile, so
    it is really `npm install`. The Worker deploys from a local install. Every
    build therefore resolves `^` ranges fresh, and a compromised transitive
    release (viem, @x402/*, wrangler) reaches the deployed gateway on the next
    deploy. To fix:
    1. Drop `package-lock.json` from `.gitignore`.
    2. Commit a root workspace lockfile.
    3. Switch CI to plain `npm ci`.
    4. Add `npm audit --audit-level=high`.

    The published packages (`mcp-server`, `channel-manager`, `pool-sim`) are
    unaffected for their consumers: npm ignores a dependency's lockfile anyway.
- **Facilitator trust.** `X402_FACILITATOR_URL` (or no in-process facilitator)
  routes verification to a public facilitator
  (`gateway/src/x402.ts:193-204,494`). Keep the in-process facilitator as the
  default. Treat the public list as an emergency hatch only.

## PQ migration path

1. **Now:** nothing in this repository holds a key that moves platform funds
   at rest. The receiver-authorizer (#4) does, and it must stay in a separate
   signer or KMS with a `Refund` deny rule.
2. **Agent auth (#2):** extend `verifyAgentSignature` to accept a scheme field
   (header `x-cap-agent-scheme`, default `eip191`). That lets ERC-1271 / ERC-6492
   smart-account agents in first, and with them any PQ-capable account. Mirror
   the origin's `lib/auth/walletProof.ts` registry rather than adding parallel
   verifiers. Bump the challenge prefix to `clubhouse-agent-v2` when the signed
   string changes.
3. **Payments (#3, #4):** follow the x402 / USDC and Base roadmaps. The channel
   contract's EIP-712 verification is on-chain, so moving to a PQ scheme means a
   contract upgrade, or a new channel contract with a PQ verifier. Plan for a
   channel migration window rather than an in-place switch.
4. **HMAC (#1):** no algorithm change needed. Use 32-byte random secrets and
   rotate them.
