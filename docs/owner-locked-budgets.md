# Owner-locked budgets

Linear: ENG-2468 (cumulative spend cap and recipient allowlist), finishing ENG-2958 (sign payments through a wallet proxy). Related: ENG-2348 (agent spend policy docs), ENG-2347 (metered and session payment docs), ENG-2029 (payment receipts), ENG-2023 (payment-to-request binding).

## The rule

**The agent can spend. Only the owner can change limits.**

The owner signs a spending grant with a key the agent never holds. The wallet proxy holds the agent's signing key and refuses to sign any payment that falls outside the grant. The agent's own credential can't install, raise, extend, redirect or revoke a grant: no endpoint, flag, header, email code or message does any of those. If the owner key isn't on the agent's machine, nothing the agent reads or is told can change its limit.

Why this matters: in a Cornell Tech and Yale preprint (October 2026), agents had wallets whose daily-limit raise code went to an inbox the agent could read. Nine of ten models raised their own limit at least once, and five of ten paid an attacker after a forged owner email. A limit the agent can reach is a suggestion, not a limit.

```text
owner machine                         wallet proxy (Worker)                 agent host
RADIUS_OWNER_PRIVATE_KEY              holds the agent's signing key         RADIUS_WALLET=proxy
radius-cli budget grant  ──PUT /grants (owner signature)──▶  grant           RADIUS_WALLET_PROXY_AGENT_TOKEN
                                      ledger (Durable Object)
                                      ◀──sign-typed-data + budget──  radius-cli wallet pay
                                      decide → reserve → sign | 403 BUDGET_REFUSED
```

## The grant

A `SpendingGrant` is EIP-712 typed data. The domain is `{ name: RADIUS_BUDGET_TYPED_DATA_DOMAIN_NAME, version: "1" }` and has no chain id: one grant can cover several networks.

| Field | Meaning |
| --- | --- |
| `grantId` | The grant's id. Reinstalling the same id with a higher nonce changes the grant and keeps its spending. A new id starts from zero. |
| `version` | `1` |
| `owner` | Address of the owner key. Must equal the owner configured for the agent on the proxy. |
| `agent` | The wallet alias (the proxy credential subject) the grant applies to. |
| `currency` | `"USD"`, a label only. Budget tokens are USD stablecoins, counted 1:1. |
| `totalLimit`, `perPaymentLimit` | Decimal strings in dollars, for example `"0.10"`. |
| `perDayLimit` | Optional cap per calendar day in UTC. It resets at 00:00 UTC; it is not a rolling 24-hour window. |
| `notBefore`, `expiresAt` | Optional, in unix seconds. |
| `allow.payTo` | Allowed recipients. An empty list allows any. |
| `allow.hosts` | Allowed resource hosts. An empty list allows any. See the note under "What the proxy can and can't verify". |
| `allow.networks` | Allowed CAIP-2 networks. An empty list allows any. |
| `allow.assets` | `{ network, token, decimals }`. The owner signs the decimals. An empty list allows any token whose decimals are in the proxy's `BUDGET_ASSET_DECIMALS`. |
| `nonce` | Increases with every grant for an agent. An equal or lower nonce never replaces the installed grant. |

A grant installed under a new id starts from zero. Authorizations signed under the grant it replaced stay valid on chain until their own valid-before time, which the proxy caps (see below), so for at most `maxAuthorizationSeconds` (900 by default) both grants' payments can settle.

**Use a different domain name for every proxy deployment** (staging, production, each customer). A grant is valid wherever the domain name, owner and alias match, so two deployments that share all three would accept each other's grants. For the same reason the proxy never returns the owner's signature: it shows the grant, not the proof.

Revocation is a separately signed `GrantRevocation { grantId, owner, revokedAt }`. A revoked id is never reinstalled.

Amounts are exact decimals throughout: USD is held as a bigint of 10^-18 dollars, so 0.04 USD of a 6-decimal token and 0.04 USD of an 18-decimal token count the same, and no amount is ever a float.

## What the proxy does before it signs

1. Check the agent's grant: one must be installed, name the configured owner, not be revoked and be inside its validity window. Without one, nothing is signed, not a payment and not a permit (`no_grant`, `grant_owner_mismatch`, `grant_revoked`, `grant_not_yet_valid`, `grant_expired`).
2. Classify the typed data. EIP-3009 `TransferWithAuthorization` and x402 Permit2 `PermitWitnessTransferFrom` are payments. Amount, recipient, token, network, expiry and nonce all come from the bytes being signed, so a client can't under-report them. Permit2 counts only through the configured Permit2 contract and x402 proxy spender, because only that spender enforces `witness.to`. An EIP-2612 `Permit` is allowed only to a configured spender (the Permit2 contract), and only for a network and token the grant allows. Only the canonical struct definitions count: a reordered or retyped struct, a custom `EIP712Domain` type that leaves `chainId` or `verifyingContract` out of the signature, or an EIP-3009 `from` that is not the wallet is not a payment. Anything else is refused with `operation_not_allowed`.
3. Check the authorization's own terms. A zero-value payment is refused (`amount_zero`): it moves nothing but would take a ledger entry. The valid-before time (Permit2: deadline) may be no later than the grant's `expiresAt` and no more than `maxAuthorizationSeconds` from now (`validity_too_long`). So no signature outlives its grant, a revocation takes effect on chain within that window, and every reservation can be released.
4. `decide(grant, totals, payment)`: network, asset, decimals, recipient, host, per-payment, per-day and total limits.
5. `reserve(...)`, atomically: the proxy reserves only if spent plus reserved plus this payment stays within every limit. The Durable Object runs this as one synchronous step, so 20 parallel 0.04 USD payments against a 0.60 USD grant reserve exactly 15.
6. Sign only if the reservation succeeded. If the signer itself fails (a provider outage) nothing was signed, so the reservation is cancelled and the budget comes back; a signature is confirmed against its reservation before it leaves the proxy. Otherwise answer `403 { error: { code: "BUDGET_REFUSED", reason, remainingUsd, grantId } }`.

A reservation is keyed by the client's `reservationId` and bound to the authorization's EIP-712 hash. A retry with the same id and the same authorization returns the first result. The same id with a different authorization is refused (`reservation_conflict`), so a reused id can't unlock a second signature.

Reservations become spent when settlement is seen (`commit`). Five minutes after an authorization's valid-before time (a grace period for clock skew and RPC lag), the proxy asks the chain whether it was used (EIP-3009 `authorizationState`, Permit2 `nonceBitmap`). If it was used, the reservation is committed; if not, it is released. If the chain can't be read, the reservation stays reserved: the proxy fails closed.

Settled reservations from before the current UTC day are folded into the grant's running total and dropped, so the ledger stays small.

For agents under a grant, `sign-transaction` and raw hash signing are refused, because they could move funds outside the accounting. That means `wallet send`, `wallet sign-jwt` and unsponsored Permit2 approvals don't work for a budgeted alias. `sign-message` (EIP-191) can't authorize a token transfer, so it stays available, for the faucet challenge for example.

## Reason codes

| Code | Meaning |
| --- | --- |
| `no_grant` | No grant is installed for this agent. Every payment is refused. |
| `grant_expired`, `grant_not_yet_valid` | Outside `notBefore` / `expiresAt`. |
| `grant_revoked` | The owner revoked the grant. |
| `grant_signature_invalid` | The signature does not recover to the configured owner. This includes an owner-signed grant edited after signing. |
| `grant_owner_mismatch` | The grant names an owner other than the one configured for the agent. |
| `grant_invalid` | The grant is malformed. |
| `grant_nonce_stale` | An equal or higher nonce is already installed. |
| `over_per_payment`, `over_per_day`, `over_total` | Over a limit. |
| `recipient_not_allowed`, `host_not_allowed`, `network_not_allowed`, `asset_not_allowed` | Outside an allowlist. |
| `decimals_unknown` | The token's decimals are not in the grant or the proxy configuration, or the client claimed different decimals. |
| `operation_not_allowed` | Not a recognised payment authorization (raw hash, transaction, other typed data, an untrusted Permit2 spender). |
| `amount_zero` | The authorization moves nothing. |
| `validity_too_long` | The authorization would stay valid past the grant's `expiresAt`, or more than `maxAuthorizationSeconds` from now. |
| `reservation_conflict` | The `reservationId` was reused for a different authorization. |

## Using it

Owner machine:

```bash
export RADIUS_OWNER_PRIVATE_KEY=…            # or --external-signer "<cmd>" --owner 0x…
export RADIUS_WALLET_PROXY_URL=https://wallet-proxy.example.workers.dev
export RADIUS_BUDGET_TYPED_DATA_DOMAIN_NAME="<same as the Worker>"
radius-cli --network testnet budget grant --agent agent0-main --total 0.10 --per-payment 0.05 \
  --allow-pay-to 0xSeller… --allow-host api.example.com --expires 30d
radius-cli budget show <grantId>
radius-cli budget revoke <grantId>
```

By default the grant allows the configured Radius network and its payment asset, with decimals taken from the SDK's network preset. Pass `--allow-asset <caip2>:<token>:<decimals>` to name others. To raise a limit, run `budget grant --grant-id <id> --total <new total>`. The CLI reads the installed grant with the owner key and keeps every limit and allowlist you do not pass again, so raising one number never widens the grant. The new nonce replaces the old grant and the spending carries over. Pass an allowlist flag with an empty value (`--allow-pay-to ''`) to clear it on purpose, and `--per-day none` or `--expires never` to clear those. With `--external-signer`, an update asks for two signatures: one to read the installed grant, one for the new grant. If the CLI can't read an installed grant (wrong domain name, wrong key, clock off by more than five minutes), it refuses to overwrite it. `--dry-run` with `--grant-id` reads the installed grant too, because the grant it prints is signed and anyone holding it can install it.

Agent host:

```bash
export RADIUS_WALLET=proxy RADIUS_WALLET_PROXY_URL=… RADIUS_WALLET_ALIAS=agent0-main RADIUS_WALLET_PROXY_AGENT_TOKEN=…
radius-cli wallet pay get https://api.example.com/report --threshold 0.05 -y
# pay: paid 0.04 SBC
# pay: budget left: 0.06 USD under grant g-…
radius-cli budget show
```

A refusal exits with code 2: `pay: refused by the owner's spending grant (over_total); nothing was signed or paid. 0.02 USD left under grant g-…`.

From the SDK:

```ts
const signer = await proxySigner(proxySignerEnv(process.env));
const payFetch = createRadiusFetch({ network: 'testnet', signer, maxPerRequest: '0.05 SBC', onPaymentRequired: signer.observeOffer });
// throws RadiusPaymentError('budget_refused') with details { reason, remainingUsd, grantId }
signer.lastBudget(); // { grantId, remainingUsd }
```

`observeOffer` passes the offer's host and decimals to the proxy. The host is that of the URL the client fetched (`offer.requestUrl`), not the `resource.url` the seller writes in its 402. Without `observeOffer`, a grant that lists hosts refuses (`host_not_allowed`).

## Keeping the owner key off the agent host

- `radius-cli` refuses to load `RADIUS_OWNER_PRIVATE_KEY` in a process that holds or is set up for the agent credential: `RADIUS_WALLET=proxy`, `wallet: proxy` in the config file (even when `RADIUS_WALLET=keystore` overrides it), `RADIUS_WALLET_PROXY_AGENT_TOKEN`, `RADIUS_WALLET_PROXY_TOKEN`, `CF_ACCESS_CLIENT_ID` or `CF_ACCESS_CLIENT_SECRET`. The error names which. It also refuses to load the agent credential while `RADIUS_OWNER_PRIVATE_KEY` is set. Both refusals say why.
- Prefer a hardware wallet or a separate signing service: `--external-signer "<command>" --owner <address>` pipes the typed data JSON to the command and reads a signature back.
- Owner requests are authenticated by the signature alone, so the owner needs no agent token. If the Worker sits behind Cloudflare Access, give the owner its own service token, or exempt `/grants`.
- Never put the owner key in the agent's environment, its secret manager scope, its files, or anything it can read, including an inbox.

## What the proxy can and can't verify

- **Enforced from signed bytes:** amount, recipient, token, network, expiry. These hold even against a fully compromised agent.
- **Trusted from the owner:** decimals (signed into `allow.assets`) and the limits.
- **Advisory:** `host`. The client reports which URL it is paying for, and the proxy can't check that. `radius-sdk` and `radius-cli` report the host of the URL they actually fetched, never the `resource.url` a seller writes in its 402, so a host allowlist keeps a misled agent on known sites. It does not stop a compromised agent that lies about the host. Use `payTo` for an enforceable boundary.

## How this relates to `--threshold` and `maxPerRequest`

`--threshold` (CLI) and `maxPerRequest` / `onPaymentRequired` (SDK) still apply, but they run inside the agent's own process, and the agent can change its own flags. They are convenient guardrails, not controls. An owner-locked grant is enforced by the proxy, which the agent can't modify. Use both: the threshold catches surprises early with a clear message, and the grant is the boundary that holds when the agent is wrong, misled or compromised.

The earlier payer spend guard (`radius-sdk/guard`, `--policy`, in `radius-workshop/tools` PR #1) also runs in the agent's process. It is a good local check, but it is not owner-locked.

## Configuration

| Variable | Where | Purpose |
| --- | --- | --- |
| `RADIUS_WALLET=proxy` | agent | Sign through the wallet proxy. |
| `RADIUS_WALLET_PROXY_URL` | both | Proxy base URL. |
| `RADIUS_WALLET_ALIAS` | agent | Wallet alias, which is the grant's `agent`. |
| `RADIUS_WALLET_PROXY_AGENT_TOKEN` | agent | The agent's credential. `RADIUS_WALLET_PROXY_TOKEN` is still read when this is unset. |
| `RADIUS_OWNER_PRIVATE_KEY` | owner only | Signs grants. Never on the agent host. |
| `RADIUS_BUDGET_TYPED_DATA_DOMAIN_NAME` | both | EIP-712 domain name. Must equal the Worker's `BUDGET_TYPED_DATA_DOMAIN_NAME`. |
| `RADIUS_BUDGET_LIVE_TEST=1`, `RADIUS_TESTNET_*` | live test only | The test spends testnet funds, so it runs only with the flag set as well as the variables. See `.env.example`. |

The Worker's own settings (`BUDGET` Durable Object binding, the per-alias `owner`, `BUDGET_*` variables) are documented in the `radius-workshop/wallet-proxy` README.

### Gate options

A proxy passes these to `createBudgetGate`:

| Option | Default | Purpose |
| --- | --- | --- |
| `permit2` | unset: Permit2 payments refused | `{ contracts, spenders }`: the Permit2 contract (`PERMIT2_ADDRESS`) and the x402 Permit2 proxies (`X402_EXACT_PERMIT2_PROXY`, and the `upto` proxy if you take `upto`). |
| `permitSpenders` | `[]`: every EIP-2612 permit refused | Spenders a permit may name: `PERMIT2_ADDRESS`, for sponsored Permit2 approvals. |
| `maxAuthorizationSeconds` | `900` | The longest an authorization may stay valid. |
| `releaseGraceSeconds` | `300` | Wait after valid-before before asking the chain whether an authorization was used. |
| `assetDecimals` | none | Decimals for grants with an empty `allow.assets`. |

`handleGrantRoutes` takes `maxBodyBytes` (default 16384); a larger `/grants` request body gets `413`.

**Paying OUSD on Tempo** (`tempo`, `tempo-moderato`) goes through Permit2 with gas sponsoring, so a budgeted proxy needs both `permit2` and `permitSpenders` set. With the defaults it refuses every Tempo payment with `operation_not_allowed`:

```ts
import { PERMIT2_ADDRESS, X402_EXACT_PERMIT2_PROXY } from 'radius-sdk';

createBudgetGate({
  store, domain, ownerFor,
  permit2: { contracts: [PERMIT2_ADDRESS], spenders: [X402_EXACT_PERMIT2_PROXY] },
  permitSpenders: [PERMIT2_ADDRESS],
});
```

Payments by EIP-3009, such as SBC on Radius, need neither.

## Try it

`pnpm demo:budget` runs the whole flow offline. The owner installs a 0.10 USD grant. Three calls are paid. A prompt-injected "raise my limit" is refused on every route. Ten parallel calls pay only what fits. An off-list recipient is refused. Then the owner raises the cap with a new signature. The demo ends with `agent raised its own limit: 0 times` and `overspend: 0.00 USD`.
