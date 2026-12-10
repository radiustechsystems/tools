---
'radius-sdk': patch
---

Follow draft-httpauth-payment-01 and mppx 0.22 for MPP.

- `createRadiusFetch` now pays an MPP challenge that selects `header="Payment-Authorization"`, sending the credential in `Payment-Authorization` and leaving the request's own `Authorization` header alone. It still never sends a credential in any other header.
- MPP challenges escape characters above U+00FF only in `description`, as mppx does. `radiusPayments` now throws at startup when `mpp.realm` contains such characters, because an MPP client could not read the realm back from the header and would refuse to pay.
