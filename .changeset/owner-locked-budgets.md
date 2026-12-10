---
'radius-sdk': minor
'radius-cli': minor
---

Owner-locked budgets (ENG-2468): new `radius-sdk/budget` entry point (owner-signed spending grants, exact-decimal limits, an atomic idempotent reservation ledger and the gate a wallet proxy runs before it signs). The proxy signer sends a `reservationId` with each signing request, learns the offer's host and decimals from `observeOffer`, throws `RadiusPaymentError('budget_refused')` with the reason code and remaining budget, and reads `RADIUS_WALLET_PROXY_AGENT_TOKEN` (falling back to `RADIUS_WALLET_PROXY_TOKEN`). New `radius-cli budget grant|show|revoke`; `wallet pay` prints the budget left after each payment; the owner key and the agent's proxy credential refuse to load in the same process. Payment offers now carry `requestUrl`, the URL the client fetched, and the proxy signer reports that host rather than the seller's `resource.url`. The gate refuses zero-value payments (`amount_zero`) and authorizations valid past the grant's expiry or `maxAuthorizationSeconds` (`validity_too_long`), and checks the grant before any permit.
