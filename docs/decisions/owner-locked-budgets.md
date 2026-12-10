# Decisions: owner-locked budgets

ENG-2468 (cumulative spend cap and recipient allowlist), finishing ENG-2958 (sign payments through a wallet proxy). Related, mentioned only: ENG-2348, ENG-2347, ENG-2029, ENG-2023. Branch `eng-2468-owner-locked-budgets`, from the tools#120 draft branch `eriks-claude/proxy-wallet-signer` (head `7c03198`). The Worker half lives on the branch of the same name in the wallet-proxy repository. Its decisions are in `examples/cloudflare-wallet-proxy/docs/decisions/owner-locked-budgets.md` there.

This repository had no decisions folder, so `docs/decisions/` is new.

## Starting point (read before writing code)

**What tools#120 already does.** It adds the `radius-sdk/signers/proxy` entry point. `proxySigner({ url, alias, token, headers, address, fetch })` is a `ClientEvmSigner` backed by the Worker API. It makes one `GET /address` at creation, then calls `sign-typed-data` per payment, `sign-message` for the faucet challenge, and `sign-transaction` (hash or transaction) when `/capabilities` allows it. Proxy failures throw `RadiusPaymentError('signer_unavailable')`. `proxySignerEnv` reads `RADIUS_WALLET_PROXY_URL`, `RADIUS_WALLET_ALIAS`, `RADIUS_WALLET_PROXY_TOKEN` and the `CF_ACCESS_*` pair. In radius-cli, `RADIUS_WALLET=proxy` (env or config `wallet`) routes `requireAccount`, `getOwnAddress` and `deferredAccount` through the proxy, and keystore-only commands refuse. The draft had no budget, no reservation id, and no way to report a refusal other than `signer_unavailable`.

**How the proxy authenticates the agent today.** With an optional single shared bearer token (`WALLET_PROXY_BEARER_TOKEN`), applied to every route, or with Cloudflare Access at the edge (the Worker does not validate Access JWTs itself). There is no per-alias identity: anyone holding the token can use any alias. Decision: the grant's `agent` is the wallet alias, the closest thing the proxy has to a credential subject. Per-alias tokens are listed as a follow-up.

**What it signs.** Through Privy, CDP or Para: `personal_sign` messages, EIP-712 typed data (EIP-3009 `TransferWithAuthorization`, Permit2 `PermitWitnessTransferFrom` for x402 `exact`-permit2 and `upto`, EIP-2612 `Permit` for sponsored approvals, and anything else it is handed), raw 32-byte hashes (not Para), and transactions. `capabilities` reported `localPolicyEngine: false`.

**What `--threshold` does.** `decidePayment` in `packages/cli/src/lib/payPolicy.ts` auto-pays an offer at or below the threshold. Above it, `--yes` refuses, a TTY is prompted, and a non-TTY refuses. It is per request, in the agent's own process, and not cumulative. The SDK's `maxPerRequest` says the same in its docs: "This is NOT a cumulative budget".

**Durable storage.** The Worker had none: no Durable Object, no KV, no D1. Decision: add a Durable Object. Atomic reserve-if-within-limit needs a single serialization point. KV is eventually consistent and has no compare-and-set. D1 would work, but brings a schema and migrations for what is one small ledger. A Durable Object gives single-threaded execution with transactional storage, and that is exactly the primitive needed.

**Radius chain access.** Nothing in this change hardcodes a chain id, RPC URL, token address or decimals. Tests use placeholder addresses and chain ids, or the SDK's own network presets, which are configuration. The CLI reads the default grant asset and its decimals from the configured network preset. The live test reads decimals from the token contract. The radius-dev skill was available but not needed: no code here talks to the chain except the Worker's release check, which takes RPC URLs from configuration.

## Design choices

1. **Repository location.** As the user asked, the work is published to new private repositories under `radius-workshop`, not to `radiustechsystems/tools` (no write access there) and not to the existing `radius-workshop/tools`, which carries the unrelated payer-spend-guard PR. The upstream public `radius-workshop/wallet-proxy` is left untouched, because this is unreviewed security code and the org keeps such work private.
2. **Library is pure and self-contained.** `radius-sdk/budget` imports only viem and its own files, so the Worker can vendor the directory verbatim until the package is released. It also holds the `/grants` HTTP contract (`http.ts`) on web-standard `Request`/`Response`, with no I/O of its own, so the Worker and the test proxies run identical code.
3. **Exact decimals.** USD is a bigint of 10^-18 dollars. 18 is the largest precision in the payment catalog, so every supported token converts exactly. Tokens with more than 18 decimals are refused (`decimals_unknown`), not rounded.
4. **Decimals are never the agent's word.** They come from the owner-signed `allow.assets` entry, or from proxy configuration (`BUDGET_ASSET_DECIMALS`) for grants that allow any asset. A client's `decimals` hint is checked and refused on mismatch. Otherwise an agent claiming 18 decimals for a 6-decimal token would make 0.04 USD look like 0.00000000004 USD.
5. **Everything enforceable is read from the signed bytes.** Amount, recipient, token, network, expiry and nonce come from the typed data. Only `host`, `decimals` and `reservationId` come from the client. Host is documented as advisory.
6. **Permit2 needs a trusted spender** (from the automated security review of the first commit). A Permit2 SignatureTransfer pays whoever the `spender` is. `witness.to` binds the recipient only when the spender is the x402 Permit2 proxy contract. Permit2 payments therefore count only when `verifyingContract` is a configured Permit2 contract and `spender` a configured x402 proxy, and the witness struct must be the exact x402 shape. If neither is configured, Permit2 is refused (fail closed).
7. **EIP-2612 `Permit` only to configured spenders.** A sponsored approval grants Permit2 an allowance, and each Permit2 transfer is gated on its own. An allowance to any other spender would bypass the budget.
8. **Raw hash and transaction signing are refused for budgeted agents.** Both can move funds outside the accounting. `sign-message` stays available because EIP-191 can't authorize a token transfer.
9. **Reservation ids bind to the authorization hash.** "Repeating the same `reservationId` returns the first result" is implemented, but the repeat must carry the same EIP-712 hash. Otherwise the agent could reuse one approved id to get unlimited signatures for new nonces. A mismatch is `reservation_conflict`. The SDK generates a random id per signing request. Refusals are memoized too, as the spec says. A refused id stays refused, and a fresh attempt uses a fresh id.
10. **`upto` reserves the ceiling.** `permitted.amount` is the authorized maximum, so it is what is reserved. `commit` keeps the full amount. An agent-reported lower settlement is never trusted to free budget.
11. **Only the release path can free budget, and only on chain evidence.** `commit` (settlement seen, which the agent may report via `POST /settled`) only keeps budget consumed. `releaseExpired` releases a reservation after its valid-before time only if the injected on-chain check says the authorization was never used. If the check fails, the reservation stays reserved.
12. **Grant versions.** The nonce is monotonic per agent across grant ids. A higher nonce with the same `grantId` keeps the ledger (this is how the owner raises a cap). A new `grantId` starts fresh. Revocation is permanent per id. Re-sending the exact installed grant is an idempotent no-op.
13. **Owner routes never look at the agent credential.** `PUT /grants` and `POST /grants/{id}/revoke` are routed before the bearer check and authenticated only by recovering the owner signature against the owner configured for that alias in the Worker config. The agent can't change that config. `GET /grants/{id}` accepts the agent credential, or an owner-signed `GrantRead` no more than 5 minutes old. A configured owner equal to the wallet's own address is rejected as a config error, so the proxy can never be asked to sign a grant for itself. Signing non-payment typed data is refused anyway.
14. **No grant means no payments.** For an alias with an `owner` configured, every payment is refused until a grant is installed (`no_grant`). Aliases without an owner behave exactly as before, so existing deployments and tests are unchanged.
15. **Per-day limits** use the UTC day of the reservation's creation, counting spent plus reserved.
16. **Env names.** The task names `RADIUS_WALLET_PROXY_AGENT_TOKEN`, and tools#120 shipped `RADIUS_WALLET_PROXY_TOKEN`. The SDK reads the new name first and falls back to the old one, so nothing breaks.
17. **Process separation in the CLI is two-way.** Under `RADIUS_WALLET=proxy`, or with an agent token in the environment, `budget grant|revoke|show` refuse to load the owner key. With `RADIUS_OWNER_PRIVATE_KEY` set, the proxy signer refuses to load. Both errors say why.
18. **External signer** instead of a hardware-wallet SDK: `--external-signer "<cmd>" --owner <addr>` pipes typed-data JSON on stdin and reads a signature on stdout. That covers `cast wallet sign --ledger`-style bridges without a new dependency.
19. **Grant CLI flags are `--allow-*`.** `--network` is already a global flag (mainnet or testnet), so the allowlist flags are `--allow-network`, `--allow-asset`, `--allow-pay-to` and `--allow-host`.
20. **Refusal exit code 2**, matching the existing `--threshold` refusal.
21. **Demo and tests share one reference proxy** (`scripts/budget/reference-proxy.mjs`). It takes the budget module as a parameter: tests pass the source, the demo passes the build. The Worker's own tests exercise the real Worker.
22. **The live test is skipped unless every live variable is set.** The repository forbids tests that spend from a funded wallet unless a person asks, so it was not run here.
23. **ENG-2958 is finished by this branch.** The proxy signer is completed: reservation ids, typed refusals, budget reports, the agent-token name. The PR description says it supersedes tools#120's draft.
24. **The `x402` skill is unchanged.** Repository rule: a skill may name a new SDK API only once it is on npm. This is a follow-up after release, as for tools#120.

## Bug hunt (2026-12-01)

A second pass looked for bugs by writing failing tests first, then hostile-input probes and a randomized invariant test. Each item below had a failing test before the fix.

25. **Stale-read race on grant replacement.** The gate reads the active grant, then reserves. If the owner replaced or lowered the grant in between, the reservation went through under the old limits. `reserve` now refuses unless the grant is still the agent's installed one, and takes the stricter of the caller's limits and the installed grant's.
26. **Cross-agent commit.** Any holder of the shared token could commit another agent's reservation, pinning budget that should have been released. `commit` now takes the calling agent and only commits its own.
27. **Canonical typed data only.** The signed bytes are decided by `types`, while classification reads values by name. Non-canonical struct definitions and a custom `EIP712Domain` type are refused, so the two can't disagree.
28. **EIP-3009 `from` must be the wallet.**
29. **Release grace period** (default 300 seconds). A release that ran the moment valid-before passed could free budget for a payment that then settled, given clock skew or RPC lag.
30. **Only signed grant fields are stored.** Unsigned extra fields in a `PUT /grants` body were stored and shown back.
31. **Crash on a non-string `primaryType`** (a 500 instead of a refusal).
32. **Unbounded client strings.** A 100 KB `reservationId` was stored verbatim. Ids are now limited to 128 characters of `[A-Za-z0-9._:-]`, falling back to the authorization hash; hosts to 253 characters.
33. **Malformed percent-encoding in `/grants/{id}`** threw. It is now a 400.
34. **CLI grant updates dropped allowlists.** `budget grant --grant-id X --total …` rebuilt the grant from flags, so unspecified allowlists became "any". Updates now inherit the installed grant, and a create sends `ifAbsent` so it can't overwrite a grant the CLI could not read.

Worker-side fixes from the same pass are in the Worker's decisions file.

### Second pass

35. **A failed signer burned budget.** A reservation was made before signing and stayed if the provider then failed, permanently when no RPC was configured. `finishSigning(id, false)` now cancels it. A signature is confirmed with `finishSigning(id, true)` before it leaves the proxy, so when two requests share a reservation and one cancels, the other can't hand out a signature with nothing reserved behind it. A confirmed reservation can never be cancelled.
36. **The ledger never shrank.** `compact` folds settled reservations from before the current UTC day into the grant's `archivedSpentUsd` and drops them, along with stale idempotency results. Totals are unchanged by construction, and the randomized test checks that. The archive carries over when the owner updates a grant.
37. **The agent could read the owner's signature** (in the grant view), and installing a grant needs nothing else. An agent with access to two deployments sharing a domain name, owner and alias could copy a larger grant across. Views no longer include the signature, and the docs require a distinct domain name per deployment. The grant schema has no audience field (the spec fixes its fields), so the domain name is the binding.
38. **Grant times in milliseconds were accepted** and would never expire. Times above 1e11 are rejected.
39. **The CLI could not clear a per-day limit or an expiry on update.** `--per-day none` and `--expires never` now do.

## Review of the consolidated pull request (2026-12-10)

40. **The host came from the seller.** `observeOffer` read `resource.url`, which an x402 v2 seller writes, so a 402 from any site could claim an allowed host. Offers now carry `requestUrl`, the URL the client fetched, and `observeOffer` uses only that. The host stays advisory against a compromised agent.
41. **Authorizations could outlive their grant.** Nothing capped `validBefore` or the Permit2 `deadline`, so a signature valid until 2^64 stayed spendable after revocation, its reservation could never be released, and a grant installed under a new id added its limit on top. The gate now refuses an authorization valid past `min(grant.expiresAt, now + maxAuthorizationSeconds)` (`validity_too_long`, default 900 seconds; the SDK client signs for at most 600). The overlap between a replaced grant and its successor is now bounded by that window rather than removed: counting the old grant's live reservations against the new one would make a replacement with a lower limit refuse payments the owner meant to allow.
42. **Zero-value payments** took a ledger entry each and were never compacted while reserved. They are refused (`amount_zero`).
43. **`--dry-run` skipped reading the installed grant**, so it printed a signed grant with empty allowlists that anyone could install. A dry run with `--grant-id` now reads the grant like a real update.
44. **Ids such as `constructor` and `__proto__` crashed `/grants` routes** through plain-object lookups. The ledger reads and writes only own properties.
45. **The CLI's key separation missed two cases**: the Cloudflare Access variables, and `wallet: proxy` in the config file when `RADIUS_WALLET=keystore` overrode it. Both now count, and the error names what it found.
46. **A permit was checked before the grant**, so a configured permit spender got an unlimited permit with no grant, a revoked grant or any token. Every request now needs an installed, valid grant first, and a permit's token and network must be ones the grant allows.
47. **Tempo needs gate options the docs never named.** OUSD pays by Permit2 with a sponsored EIP-2612 approval, so `permit2` and `permitSpenders` must be set. The budgets doc now has a gate options table and the Tempo settings.
48. Smaller: the per-day limit is a calendar day in UTC and is now documented as one; `/grants` bodies are capped (`maxBodyBytes`, default 16384, `413` above it); the live test needs `RADIUS_BUDGET_LIVE_TEST=1` as well as its variables; amounts in the demo and docs are written as amount plus asset.

The Worker (`radius-workshop/wallet-proxy`) runs a vendored copy of this gate with its own Durable Object store, so none of these fixes reach it until that copy is synced or replaced with `radius-sdk/budget`. Not checked here: whether its store has the lookup problem of item 44, whether its routes limit body size, and whether its configuration sets the Tempo options. See the follow-ups.

## Open items

See `docs/follow-ups/owner-locked-budgets.md`.
