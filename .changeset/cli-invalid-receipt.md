---
'radius-cli': patch
---

`wallet pay` no longer hides a paid response when the seller's receipt fails validation (`invalid_receipt`). It prints the reason and the receipt's transaction hash, prints the response body, and exits `1`; with `--json`, `payment.txHash` and `payment.invalidReceipt` (`{ reason, message }`) report them, so you can check the transaction instead of paying again.
