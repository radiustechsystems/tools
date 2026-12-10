/**
 * Owner-locked budgets: the data model. An owner signs a `SpendingGrant` with a key the agent never
 * holds; the wallet proxy, which holds the agent's signing key, refuses to sign any payment outside
 * it. See docs/owner-locked-budgets.md.
 */

/** A token a grant allows: its network (CAIP-2), contract address and decimals, all owner-signed. */
export interface GrantAsset {
  /** CAIP-2 network id, for example `eip155:<chainId>`. */
  network: string;
  /** Token contract address. */
  token: `0x${string}`;
  /**
   * Token decimals, signed by the owner so the agent cannot claim a different precision. Read them
   * from the payment requirements or the network configuration when building the grant.
   */
  decimals: number;
}

/** What a grant allows. An empty list means "any" for that dimension. */
export interface GrantAllow {
  payTo: `0x${string}`[];
  hosts: string[];
  networks: string[];
  assets: GrantAsset[];
}

export interface SpendingGrant {
  grantId: string;
  version: 1;
  /** Address of the owner key that signs this grant. */
  owner: `0x${string}`;
  /** The proxy credential subject the grant applies to: the wallet alias. */
  agent: string;
  /** "USD": a label only. Budget tokens are USD stablecoins counted 1:1. */
  currency: 'USD';
  /** Decimal strings in dollars, for example "0.10". */
  totalLimit: string;
  perPaymentLimit: string;
  /** Optional cap per calendar day in UTC (it resets at 00:00 UTC, not 24 hours after a payment). Absent or "" means none. */
  perDayLimit?: string;
  /** Unix seconds. Absent or 0 means none. */
  notBefore?: number;
  expiresAt?: number;
  allow: GrantAllow;
  /** Monotonic per agent: a grant replaces the installed one only with a higher nonce. */
  nonce: string;
}

/** A grant plus the owner's EIP-712 signature over it. */
export interface SignedGrant {
  grant: SpendingGrant;
  signature: `0x${string}`;
}

/** An owner-signed revocation of one grant id. Permanent: a revoked id is never reinstalled. */
export interface GrantRevocation {
  grantId: string;
  owner: `0x${string}`;
  /** Unix seconds when the owner signed it. */
  revokedAt: number;
}

export interface SignedRevocation {
  revocation: GrantRevocation;
  signature: `0x${string}`;
}

/** EIP-712 domain for grants. The name comes from configuration (`RADIUS_BUDGET_TYPED_DATA_DOMAIN_NAME`). */
export interface BudgetDomainConfig {
  name: string;
  /** Default "1". */
  version?: string;
}

export interface BudgetConfig {
  domain: BudgetDomainConfig;
  /** The owner address configured for the agent, outside the agent's reach (proxy config). */
  owner: `0x${string}`;
}

export type ReasonCode =
  | 'no_grant'
  | 'grant_expired'
  | 'grant_not_yet_valid'
  | 'grant_signature_invalid'
  | 'grant_owner_mismatch'
  | 'grant_revoked'
  | 'grant_invalid'
  | 'grant_nonce_stale'
  | 'over_per_payment'
  | 'over_total'
  | 'over_per_day'
  | 'recipient_not_allowed'
  | 'host_not_allowed'
  | 'network_not_allowed'
  | 'asset_not_allowed'
  | 'decimals_unknown'
  | 'operation_not_allowed'
  | 'amount_zero'
  | 'validity_too_long'
  | 'reservation_conflict';

export interface BudgetDecision {
  allow: boolean;
  reason?: ReasonCode;
  /** Dollars left under `totalLimit` after this decision (an exact decimal string). */
  remainingUsd: string;
  grantId: string;
}

export type ReservationStatus = 'reserved' | 'committed' | 'released';

export interface Reservation {
  /** Unique per signing request; the idempotency key. */
  reservationId: string;
  grantId: string;
  /** EIP-712 hash of the authorization being signed. A repeated reservationId must match it. */
  authorizationId: `0x${string}`;
  amountAtomic: string;
  /** CAIP-2 network plus token address. */
  asset: { network: string; token: `0x${string}` };
  decimals: number;
  /** Exact decimal dollars. */
  amountUsd: string;
  payTo: `0x${string}`;
  host?: string;
  /** The authorization's signer and nonce, for the on-chain "was it used" check. */
  from: `0x${string}`;
  authorizationNonce: string;
  kind: PaymentKind;
  status: ReservationStatus;
  /** Unix seconds. */
  createdAt: number;
  /** Unix seconds: the authorization's valid-before (or Permit2 deadline). */
  releaseAfter: number;
}

/** Running totals for a grant, in exact decimal dollars. */
export interface LedgerTotals {
  spentUsd: string;
  reservedUsd: string;
  /** Spent plus reserved within the current UTC day. */
  todayUsd: string;
}

export type PaymentKind = 'eip3009' | 'permit2';

/** A payment as the proxy sees it: everything except `host` and `decimalsHint` comes from the typed data. */
export interface PaymentRequest {
  kind: PaymentKind;
  network: string;
  token: `0x${string}`;
  payTo: `0x${string}`;
  from: `0x${string}`;
  amountAtomic: bigint;
  authorizationNonce: string;
  validBefore: number;
  /** Host of the resource being paid for, as reported by the client. Advisory: see docs. */
  host?: string;
  /** Decimals the client read from the payment requirements; must agree with the grant's. */
  decimalsHint?: number;
}
