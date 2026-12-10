# Radius plugin changelog

The `radius` Claude Code plugin and its skills (`radius-dev`, `x402`, `sell-api`, `dripping-faucet`).
The version is `plugins/radius/.claude-plugin/plugin.json`. Every version bump adds an entry here,
newest first, as `## <version> (<YYYY-MM-DD>)` with the date it reached `main`. The docs release
notes (docs.radiustech.xyz/release-notes) are built from this file: write each change's first
sentence for developers who use the skills.

## 0.2.8 (2026-12-10)

- The `sell-api` skill no longer tells sellers to add a `HEAD` route next to each paid `GET`: from `radius-sdk` 0.7.1 the `GET` route charges an unpaid `HEAD` too. Its gotcha about `HEAD` now covers only versions before 0.7.1, and its examples drop the `HEAD` routes.
- The `sell-api` skill's networks table gives the Radius facilitators as the defaults for Base and Base Sepolia (from `radius-sdk` 0.8.0), in place of x402.org and "none", and adds the `tempo` and `tempo-moderato` presets (from 0.9.0).

## 0.2.7 (2026-12-08)

- The `x402` skill's facilitator reference shows that `GET /supported` lists the facilitator's settlement addresses in `signers`, per network, in place of an empty example, and names the `asset` and `upto` fields it returns.

## 0.2.6 (2026-12-03)

- The `radius-dev` skill gives Radius finality as under 55 ms at 11M TPS, from the October 2026 benchmark, in place of "~200-500ms typical".

## 0.2.5 (2026-11-16)

- The `x402` skill says the legacy `cast` flow and `scripts/x402-pay.mjs` sign only a sponsored Permit2 offer, so they cannot pay the EIP-3009 offers that `radius-sdk` sellers on Radius send; use `radius-cli` or `createRadiusFetch()` for those. It also says Permit2 offers come from `upto` and from facilitators that do not offer EIP-3009.

## 0.2.4 (2026-11-16)

- The `x402` skill's facilitator table says each Radius facilitator also settles its tier's Base network: `facilitator.radiustech.xyz` for Radius mainnet and Base, `facilitator.testnet.radiustech.xyz` for Radius testnet and Base Sepolia.

## 0.2.3 (2026-11-09)

- The `x402` and `radius-dev` skills now say SBC on Radius supports EIP-3009, the preferred x402 transfer method. The payer signs one `TransferWithAuthorization` and needs no Permit2 approval and no gas, and the Radius facilitators list `eip3009` before `permit2`. Permit2 is no longer called the recommended path. The `x402` skill adds an EIP-3009 signing example and gotchas (the `Stable Coin` / `1` domain, `to` = `payTo`, a random `bytes32` nonce, the `validBefore` window), and scopes the Permit2, EIP-2612 and gas-sponsoring guidance to Permit2 offers.

## 0.2.2 (2026-10-26)

- The buyer install commands in the `x402` and `radius-dev` skills install both x402 peer packages, `@x402/core` and `@x402/evm`. `@x402/evm` is an optional peer that npm and pnpm skip, which left `radius-sdk/client` unable to load. The `sell-api` skill names `@x402/core` for sellers, and the plugin README says which peer each entry point needs.

## 0.2.1 (2026-10-21)

- The `sell-api` skill says Radius SBC offers use EIP-3009, not Permit2, and that MPP support is the `evm` charge method only.

## 0.2.0 (2026-10-16)

- **Breaking:** the plugin is now `radius` in the `tools` marketplace. Install it with `claude plugin marketplace add radiustechsystems/tools` and `claude plugin install radius@tools`. It replaces `radius-dev@radius-cli`; an existing install needs a one-time migration ([commands](https://docs.radiustech.xyz/build/coding-assistants#claude-code)). Skill names are unchanged, and slash commands take the `radius` prefix, for example `/radius:sell-api`.
- The plugin README shows how to install the skills in Codex with `npx skills add`.

## 0.1.2 (2026-10-15)

- The `sell-api` proxy snippet drops `Content-Encoding` and `Content-Length` when Node's `fetch` has already decoded a compressed origin response, and passes the request's `signal` so a client disconnect aborts the origin request.

## 0.1.1 (2026-10-15)

- The `sell-api` skill covers a Hono proxy on Node in front of an origin (with a Dockerfile), checks that free routes stay free, and ends with a minimum verify checklist. Its gotchas add the `duplex` option a stream body needs on Node, and the immutable-headers error a raw `fetch()` response hit after settlement under `@hono/node-server`.

## 0.1.0 (2026-10-15)

- New `sell-api` skill: charge for an API with `radius-sdk`. It detects the framework, installs and configures the SDK, runs the server locally, verifies the `402` with `radius-cli sell check`, and hands off deployment, with references for frameworks, protocols, networks and facilitators, and settlement.
- The `x402` skill covers buying and the protocol, and points sellers to `sell-api`.

## 0.0.6 (2026-10-14)

- Links and install commands point at the renamed repository, github.com/radiustechsystems/tools.

## 0.0.5 (2026-10-13)

- The `radius-dev` skill requires Node.js 22 or later for `radius-sdk`.

## 0.0.4 (2026-10-13)

- The skills use `radius-cli wallet pay` and `--threshold`, the new names for `wallet x402` and `--x402-threshold` in radius-cli 0.4.0.

## 0.0.3 (2026-10-07)

- The `radius-dev` and `x402` skills build with `radius-sdk` (`radius-sdk/client` for buyers, `radius-sdk/hono` for sellers) and `radius-cli`, with viem for other EVM work, instead of hand-written viem payment code.

## 0.0.2 (2026-10-02)

- The `radius-dev`, `x402` and `dripping-faucet` skills move into this repository as the `radius-dev` Claude Code plugin, with eval cases that run in CI.
