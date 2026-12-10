# Follow-ups: owner-locked budgets (do not build here)

From ENG-2468 / ENG-2958. Each item needs its own issue.

- **radius-platform: issue and show grants.** Let an owner create, sign (with their own key, in the browser or with a hardware wallet), install and revoke grants from radius-platform. Show each grant next to the wallet it governs, with spent, reserved and remaining amounts. Record every grant install, replacement and revocation in the audit log, together with the owner signature.
- **Receipts carry `grantId` (ENG-2029).** Payment receipts should name the grant and reservation that authorized the payment, so a statement can be tied out against the owner's limits.
- **Advertised-price check in the same proxy step.** The Nov 29 briefing's check that the 402 price matches the seller's advertised catalog price should run in the gate, before `reserve`, using the same refusal shape.
- **Optional grant check in the facilitator.** A facilitator could verify an owner-signed grant (or a proxy attestation of the reservation) before settling, as defense in depth for wallets that sign outside a proxy.
- **Per-alias agent credentials on the Worker.** Today one bearer token covers every alias. Bind a token or Access service token to each alias, so the grant's `agent` is a real credential subject.
- **Shard the ledger.** One Durable Object instance serializes every agent on a Worker. Shard by owner or alias if throughput needs it. Revocation then needs a grant-id-to-shard index.
- **Prune settled reservations** older than the per-day window, to keep Durable Object state small.
- **Replace the vendored budget code** in the Worker with `radius-sdk/budget` once it is released.
- **Bring the Worker up to the 2026-12-10 review fixes.** Until its vendored code is replaced, port the gate changes (grant checked first, validity cap, zero-value refusal), check its Durable Object store for prototype-named ids, cap `/grants` body size, and set `permit2` and `permitSpenders` where it serves Tempo. See items 40 to 48 in the decisions file.
- **Skill update.** After the release, document `budget_refused`, `observeOffer` and `radius-cli budget` in the `x402` skill, with the minimum versions.
- **Docs follow-through for ENG-2348 and ENG-2347.** Fold the owner-locked rule into the agent spend policy docs, and into the metered and session payment docs (`upto` reserves its ceiling).
