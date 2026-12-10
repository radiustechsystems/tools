# radius-sdk

## 0.10.0

### Minor Changes

- b047f5a: Check payment receipts against the offer, and keep reported charges apart from confirmed ones.
  
  - `createRadiusFetch` now checks every x402 receipt against the offer it paid before calling `onPaid`: the network (a Radius receipt cannot satisfy a Base offer), the payer, the transaction format, and the scheme's amount rules. A mismatch throws `invalid_receipt` for `exact` and `upto` alike; `details` is now `{ reason, receipt, response }`, with the unread response that holds the paid content (after a redirect, the followed response). An undecodable `exact` header still means no receipt.
  - A successful `upto` receipt that omits the charge no longer reports the authorized maximum: `amount` stays unset and `receipt.charge.evidence` is `'incomplete'`. A reported zero charge with no transaction is accepted (`evidence: 'zero'`).
  - Receipts gain `asset`, `decimals` and `charge` (`{ scheme, authorized, reported, evidence }`). The `PAYMENT-RESPONSE` header is unchanged.
  - New `validatePaymentReceipt(receipt, expected)` runs the same checks on a receipt you decode yourself.
  - New `reconcilePayment(receipt, offer)` (from `radius-sdk/client`, and `payFetch.reconcilePayment`) checks the token, payer, recipient and amount on chain. It returns `confirmed`, `no_charge`, `mismatch`, `reverted`, or `unresolved` when the evidence is not available, together with the authorized, reported and confirmed amounts. For an EIP-3009 payment it also requires the token's `AuthorizationUsed` event for the signed nonce (`mismatch` / `authorization_not_used` otherwise), so a seller cannot cite an earlier identical payment; Permit2 has no such event. A failed receipt that names a transaction is checked on chain too.
  - Receipts from `createRadiusFetch` carry the signed `authorization` (`{ kind, nonce, from }`), which `reconcilePayment` uses by default.
  - The server's `toReceipt` adds the same fields, and no longer fills a missing `upto` amount with the maximum.

### Patch Changes

- 015d2ec: Follow draft-httpauth-payment-01 and mppx 0.22 for MPP.
  
  - `createRadiusFetch` now pays an MPP challenge that selects `header="Payment-Authorization"`, sending the credential in `Payment-Authorization` and leaving the request's own `Authorization` header alone. It still never sends a credential in any other header.
  - MPP challenges escape characters above U+00FF only in `description`, as mppx does. `radiusPayments` now throws at startup when `mpp.realm` contains such characters, because an MPP client could not read the realm back from the header and would refuse to pay.

## 0.9.0

### Minor Changes

- a9a6269: Tempo presets. `tempo` (eip155:4217) and `tempo-moderato` (eip155:42431) pay in OUSD, a TIP-20 stablecoin with EIP-2612 permit and no EIP-3009, so payments are Permit2 with gas sponsoring, settled by the Radius facilitators. `PaymentNetwork.nativeBalance` says whether `eth_getBalance` means anything on a chain (false on Tempo, which has no native coin), and `wallet balance` now shows the configured network's payment asset and, where there is one, its native coin, instead of SBC and RUSD on every network.

## 0.8.0

### Minor Changes

- 5644f50: Base and Base Sepolia default to the Radius facilitators (`facilitator.radiustech.xyz`, `facilitator.testnet.radiustech.xyz`), as the Radius platform catalog names them; Base Sepolia no longer defaults to x402.org and Base mainnet no longer needs a named facilitator. Presets carry their mainnet/testnet `counterpart` (`counterpartOf()`), and `PRESET_NAMES` / `NETWORK_ALIASES` list the preset ids and aliases, so `NetworkName` follows the preset list. The CLI derives `wallet pay`'s networks from the presets: `RADIUS_<PRESET>_RPC_URL` and `rpcUrls["<preset>"]` set the RPC of every non-Radius preset (`RADIUS_BASE_RPC_URL` and `RADIUS_BASE_SEPOLIA_RPC_URL` are unchanged).

### Patch Changes

- 0f77aa6: Sellers no longer declare `eip2612GasSponsoring` in a 402 whose offers are all EIP-3009 (the Radius default since 0.4.0): EIP-3009 needs no approval, so there is nothing to sponsor. The declaration stays when the 402 carries a Permit2 offer whose facilitator supports sponsoring, and `gasSponsoring: true` now forces it only for Permit2 offers. Buyers see `PaymentOffer.gasSponsored: false` for such offers; payments are unchanged.

## 0.7.1

### Patch Changes

- c455926: Require `@x402/core` and `@x402/evm` 2.29.0 or later (the SDK's peer range was `^2.27.0`; the CLI pinned 2.27.0). 2.29 carries upstream security fixes, among them a zod floor for GHSA-mrhx-c7xc-m3w5, bounded facilitator response reads and stricter payment-header parsing. With 2.29 an unpaid `HEAD` on a route keyed `GET` gets a `402` instead of running the paid handler, so radius-sdk sellers now charge `HEAD` without a separate `HEAD` route.

## 0.7.0

### Minor Changes

- c528b33: Add Radius to an x402 server you already run. `radiusFacilitators()`, `registerRadius()` and `assertRadiusSupported()` (from `radius-sdk/server`) put the Radius facilitators and the `exact` scheme on your own `x402ResourceServer`, for a pipeline that does its own verify, work and settle. `settle` is required there.
  
  **Breaking for installs:** `@x402/core` and `@x402/evm` move from exact-pinned dependencies (`2.27.0`) to peer dependencies (`^2.27.0`), so your app and the SDK share one copy, and you can use a newer `2.x` (the tests also pass on 2.28.0). Install `@x402/core` yourself; `@x402/evm` is an optional peer needed only for `radius-sdk/client`. A project that relied on the SDK installing them must add them to its own `package.json`.
  
  `settle: 'before'` (the default) never calls the facilitator's `/verify`: x402 core's `verifyPayment()` answers `isValid: true` without checking, and `/settle` validates. The docs and JSDoc now say so, and `RadiusExactScheme` exposes `settle` and logs a one-time warning when built without it. The default for `radiusPayments()` and `createRadiusServer()` does not change.
  
  The README no longer says offers use Permit2: they use EIP-3009 unless a facilitator lists Permit2 first. The SDK's MPP covers the `evm` charge method only, not the Tempo method of `mppx`; the docs say so.
  
  `radius-cli` declares `@x402/evm` itself, which it used to get through `radius-sdk`.
- 118203d: `createRadiusFetch` and `wallet pay` handle redirects around a payment. A request whose 402 follows a redirect (fetch follows it, up to its limit of 20) is paid at the final URL, repeating the original method and body, as `@x402/fetch` and `@x402/axios` do. A redirect after payment is followed without the payment header, and the receipt is taken from its `PAYMENT-RESPONSE`. `redirect_refused` is no longer raised.
- 8388099: `createRadiusFetch` no longer signs a facilitator-sponsored raw `approve` (`erc20ApprovalGasSponsoring`: an unlimited Permit2 allowance) without asking. It now passes the same gate as the automatic Permit2 approval: `permit2Approval: 'never'` throws `approval_required`, and `onApprovalRequired` is called with `sponsored: 'erc20Approval'` and may decline. The raw approve is withheld from the signing scheme unless approved, so it cannot be signed on its own, including when the allowance read fails. `eip2612GasSponsoring` permits are signed per payment for the payment amount, so they are part of the payment and are not gated. `wallet pay` words its prompt and non-interactive refusal for the sponsored case; `-y` and `--approve-permit2` still allow it.

### Patch Changes

- 4ed2dfd: Await durable transfer checkpoint callbacks before advancing, retry failed checkpoints, and lag Radius transfer polling by five seconds by default. Document replay, chain-scoped deduplication, and archive receipt reconciliation limits.

## 0.6.0

### Minor Changes

- 726a7a8: `proxyTo(origin)` (from `radius-sdk/server` and `radius-sdk/hono`) forwards a request to an origin you do not change, for a seller in front of it: `pay.wrap(proxyTo(origin))`, or `app.all('/*', (c) => toOrigin(c.req.raw))` after the Hono middleware. It keeps the method, path and query, buffers the body (a stream body needs `duplex` on Node), drops `Host`, hop-by-hop headers (Node's `fetch` throws on `Keep-Alive`, `Expect` and others) and payment credentials, asks for `Accept-Encoding: identity` and drops `Content-Encoding`/`Content-Length` when `fetch` decoded a compressed body anyway, passes the request's `signal` so a disconnect aborts the origin request, returns redirects unfollowed, and copies the response headers so the receipt can be added.

### Patch Changes

- 8175dda: Package metadata points at the renamed repository, github.com/radiustechsystems/tools.
- 67ea7ce: A paid route whose handler returns a `fetch()` response no longer fails after settlement under `@hono/node-server`. The server's global `Response` kept the origin's immutable headers, so adding the receipt threw `TypeError: immutable`: with `settle: 'before'` the payer was charged and got a 500, and with `'after'` a 402. The SDK now copies the headers before it adds the receipt.

## 0.5.0

### Minor Changes

- 8c8c671: Require Node 22 or later. Node 20 reached end of life on 30 April 2026.
- 25eb09d: MPP (the HTTP `Payment` auth scheme, `evm` charge method) alongside x402.
  
  Buyers: `createRadiusFetch` pays `WWW-Authenticate: Payment` challenges with an EIP-3009 authorization bound to the challenge, in the `Authorization: Payment` credential mppx and other MPP servers expect, and reads `Payment-Receipt`. `protocols` (default `['x402', 'mpp']`) sets the preference when a 402 offers both (a funded network still beats an unfunded one across protocols). `PaymentOffer` is now `X402Offer | MppOffer`, told apart by `offer.protocol`; `requirements` and `x402Version` exist on x402 offers only. `PaymentReceipt` gains `protocol`, and `getPaymentReceipt` also reads `Payment-Receipt`.
  
  Sellers: `radiusPayments({ mpp: { secretKey } })` adds an MPP challenge per network to every 402, mirroring the x402 offers, and accepts MPP credentials: checked statelessly (HMAC challenge id, realm, expiry, route price, nonce binding), then verified and settled by the network's x402 facilitator, before or after the handler per `settle`. Responses carry `Payment-Receipt`; the handler and `onSettled` get receipts with `protocol: 'mpp'`. Not available through the upstream x402 framework adapters.
- 8f4900a: Pay and charge on more than one network. Networks are now `PaymentNetwork`s (was `RadiusNetwork`), built with `definePaymentNetwork({ chain, asset })` (was `defineRadiusNetwork`), with presets for Radius (`'radius'` / `'mainnet'`, `'radius-testnet'` / `'testnet'`), Base (`'base'`) and Base Sepolia (`'base-sepolia'`), both paying in USDC. Preset `name`s are now the preset ids (`'radius'`, `'radius-testnet'`), and `radiusNetworkForChainId` is `presetForChainId`.
  
  `createRadiusFetch({ networks: [...] })` pays on any of the listed networks, preferring them in order among those the payer's balance covers (`preferFunded: false` skips the balance reads; none funded throws `insufficient_balance`); `offer.network` and `ApprovalRequest.network` are the `PaymentNetwork` paid on, a USD `maxPerRequest` is converted per asset, and `payFetch.on(network)` gives the wallet helpers for each network. x402 v1 challenges that name a network (`base`, `base-sepolia`) are matched too.
  
  `radiusPayments({ networks: [...] })` / `createRadiusServer` offer one payment option per network on every route, each settled by its own facilitator (`{ network, facilitator }`); Base mainnet has no default facilitator, so sellers name one, and Base Sepolia defaults to x402.org. Receipts and `onSettled` report the network a payment settled on. When a facilitator's `/supported` names no transfer method, `exact` offers now default to EIP-3009 (x402's default) instead of Permit2.

## 0.4.0

### Minor Changes

- bdd6d76: Accept payments from any HTTP stack, not just Hono. New `radius-sdk/server` entry point:
  
  - `radiusPayments()` is a web-standard handler (`Request` in, `Response` out) for Cloudflare Workers without a framework, Bun, Deno, Node 18+, and Next.js / SvelteKit / Remix route handlers. Paid handlers receive the settled receipt as a second argument.
  - `createRadiusServer()` exposes the Radius x402 resource server and a `routes()` builder that plug straight into the upstream adapters: `paymentMiddleware(radius.routes({ … }), radius.server)` with `@x402/express`, `@x402/next` or `@x402/hono`.
  - `onSettled` is registered on the resource server, so it fires whichever adapter served the request (it receives the x402 request context; `requestOf(context)` returns the `Request` for the SDK's own adapters). Errors thrown by `onSettled` are logged by x402 core instead of failing the request.
  - Paid responses stream through in the default `settle: 'before'` flow instead of being buffered (the previous Hono middleware buffered every paid response, stalling SSE and token streams).
  - **Breaking:** `radius-sdk/hono` is now a thin wrapper over the web-standard handler with the same options. `RadiusHonoAdapter` is removed; `RequestAdapter` from `radius-sdk/server` (an x402 `HTTPAdapter` over a web-standard `Request`) replaces it.
  - `@x402/core` / `@x402/evm` bumped to 2.27.0 (the version line the upstream adapters require).
  - New examples: `examples/worker-plain` (no framework), `examples/express-seller` (`@x402/express`) and `examples/astro-seller` (validate before charging in an Astro API route).

### Patch Changes

- 23f73d6: `radiusPayments` accepts facilitators that list the `eip3009` transfer method for `exact`. Previously every paid route answered 500 once the facilitator's `/supported` named `eip3009` before `permit2`.
- 5a915b2: `radiusPayments` answers `502` (`facilitator_error`) when a facilitator call fails without the facilitator's own answer, such as a dropped connection or an error page from a gateway. These were reported as `402`, which a buyer reads as "rejected, nothing moved", although a settle may have reached the chain. The facilitator's own rejections are still `402`.

## 0.3.0

### Minor Changes

- c504f65: Add Permit2 interactions covering both SignatureTransfer (with optional witness) and AllowanceTransfer: `approvePermit2`, `signPermit2Transfer`, `permit2TransferFrom`, `signPermit2Allowance`, `permit2Permit`, `permit2AllowanceTransferFrom`, the `permit2Actions()` client extension and the EIP-712 helpers, exported from `radius-sdk/client`.

## 0.2.0

### Minor Changes

- 2dae8ec: Add ERC-20 interactions as viem actions, exported from `radius-sdk/client`: `getTokenMetadata`, `getAllowance`, `approve`, `transfer`, `transferFrom`, `getTransfers`, `watchTransfers` and the `erc20Actions({ token?, network? })` client extension. The default token is the payment asset of the client's chain when it is a Radius preset, or of `network`; any other chain must name a `token` (a `config` error, never a silent SBC address). Writes wait for the receipt; `wait: false` returns `status: 'pending'` (`TxResult.status` is now `'pending' | 'success' | 'reverted'`). `getTransfers` defaults to the last `MAX_LOG_RANGE` (1e6) blocks and splits wider ranges into sequential `eth_getLogs` calls; `watchTransfers` is an SDK poller with a resumable `fromBlock`, ordered at-least-once delivery, `onCheckpoint`, retry without gaps, and `transferKey` as the dedupe key. `createRadiusFetch(...)` gains `allowance(spender)` and `approve(spender, amount)`; every allowance change it makes (payment-time Permit2 approval, `approvePermit2()`, `approve()`) now passes through `onApprovalRequired`, whose `ApprovalRequest` carries a `reason` and an optional `offer`.

### Patch Changes

- fd86bf6: README: drop the PoC and unpublished-preview wording, add an entry-point table, and list every `src/` module.

## 0.1.0

### Minor Changes

- 94add33: Add balance queries that separate native RUSD from convertible stablecoin holdings: `getBalances`, `getNativeBalance`, `getAggregateBalance`, `getTokenBalance` and the `radiusActions()` client extension, exported from `radius-sdk/client`.

### Patch Changes

- d966811: Make viem an optional peer dependency so buyer applications can supply their existing compatible installation. Remove its runtime import from shared network definitions so root and Hono seller imports no longer load viem. Document entry-point dependencies and add runtime import-isolation checks. Upstream x402 dependencies can still install viem transitively.
