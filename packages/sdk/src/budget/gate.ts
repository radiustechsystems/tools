/**
 * The budget gate: the step a wallet proxy runs before it signs. It owns no keys and does no I/O
 * of its own; the store and the configuration are injected. The wallet proxy
 * (`radius-workshop/wallet-proxy`) runs this same code with a Durable Object store.
 *
 *   const gate = createBudgetGate({ store, domain, ownerFor: (agent) => config[agent]?.owner });
 *   const d = await gate.authorizeTypedData({ agent, wallet, typedData, reservationId, host });
 *   if (!d.allow) return refuse(d);   // nothing is signed
 *   return sign(typedData);
 *
 * Only an owner signature changes a grant. There is no other path: no agent credential, header,
 * flag or message raises, extends or redirects one.
 */
import { decide, type DecideOptions } from './decide.js';
import { normalizeGrant, sameAddress, verifyGrant, verifyRevocation } from './grant.js';
import { classifyTypedData, type TypedDataInput } from './payment.js';
import { formatUsd, parseUsd } from './usd.js';
import type { BudgetStore, GrantRecord, ReleaseResult, IsAuthorizationUsed } from './ledger.js';
import type { BudgetDecision, BudgetDomainConfig, LedgerTotals, PaymentRequest, ReasonCode, Reservation, SignedGrant, SignedRevocation } from './types.js';

export interface BudgetGateOptions {
  store: BudgetStore;
  domain: BudgetDomainConfig;
  /** The owner address configured for an agent (proxy configuration). Undefined: agent is not budgeted. */
  ownerFor(agent: string): `0x${string}` | undefined;
  /** Trusted decimals for grants with an empty `allow.assets`, keyed `<caip2>:<lower-case token>`. */
  assetDecimals?: Record<string, number>;
  /**
   * Spenders an EIP-2612 `Permit` may name (the Permit2 contract, for sponsored approvals). Any
   * other permit is refused: an allowance to an arbitrary spender would bypass the budget.
   */
  permitSpenders?: readonly string[];
  /**
   * Permit2 payments are allowed only through these, from configuration: `contracts` is the
   * Permit2 contract (EIP-712 `verifyingContract`), `spenders` the x402 Permit2 proxy contracts
   * (exact and upto) that enforce the witness recipient. Unset: Permit2 payments are refused.
   */
  permit2?: { contracts: readonly string[]; spenders: readonly string[] };
  /**
   * Seconds to wait after an authorization's valid-before time before asking the chain whether it
   * was used (default 300). Covers clock skew between the proxy and the chain, and RPC lag: a
   * release that runs too early would free budget for a payment that then settles.
   */
  releaseGraceSeconds?: number;
  /**
   * The longest an authorization may stay valid, in seconds from when it is signed (default 900).
   * A payment whose valid-before time (Permit2: deadline) is later than this, or later than the
   * grant's `expiresAt`, is refused: an authorization that outlives its grant stays spendable
   * after the owner revokes or replaces it, and its reservation could never be released.
   */
  maxAuthorizationSeconds?: number;
  /** Unix seconds (default: the clock). */
  now?: () => number;
}

export interface AuthorizeTypedDataInput {
  agent: string;
  /** The wallet's own address (the signer of Permit2 authorizations). */
  wallet: `0x${string}`;
  typedData: TypedDataInput;
  /** Idempotency key for this signing request. Defaults to the authorization's hash. */
  reservationId?: string;
  host?: string;
  decimals?: number;
}

export interface GateDecision extends BudgetDecision {
  /** False when the agent has no owner configured: the gate does not apply. */
  budgeted: boolean;
  reservationId?: string;
  message?: string;
}

export interface GrantView {
  /**
   * The grant, without the owner's signature. Installing a grant needs nothing but that
   * signature, so returning it would let whoever can read a grant (the agent) carry it to another
   * proxy that shares the domain name, owner and alias.
   */
  grant: GrantRecord['grant'];
  installedAt: number;
  revoked: boolean;
  totals: LedgerTotals;
  remainingUsd: string;
}

export interface OwnerActionResult {
  ok: boolean;
  reason?: ReasonCode | 'not_found';
  message?: string;
  view?: GrantView;
  replaced?: string;
}

export interface BudgetGate {
  /** Is this agent under an owner-locked budget? */
  isBudgeted(agent: string): boolean;
  authorizeTypedData(input: AuthorizeTypedDataInput): Promise<GateDecision>;
  /** Raw hash and transaction signing can move funds outside any accounting: refused for budgeted agents. */
  authorizeOperation(agent: string, operation: 'sign-message' | 'sign-transaction' | 'sign-hash'): GateDecision;
  installGrant(signed: SignedGrant): Promise<OwnerActionResult>;
  revokeGrant(signed: SignedRevocation): Promise<OwnerActionResult>;
  readGrant(grantId: string): Promise<GrantView | undefined>;
  activeGrant(agent: string): Promise<GrantView | undefined>;
  /** Commit a reservation. Pass the calling agent so it can only commit its own. */
  commit(reservationId: string, agent?: string): Promise<Reservation | undefined>;
  releaseExpired(isAuthorizationUsed: IsAuthorizationUsed): Promise<ReleaseResult>;
  /**
   * Call after the signer ran for an allowed payment. `signed: true` returns false when the
   * reservation was cancelled meanwhile: discard the signature. `signed: false` (the signer
   * failed and returned nothing) gives the budget back.
   */
  finishSigning(reservationId: string, signed: boolean): Promise<boolean>;
  /** Fold settled reservations from before today into their grants. Returns how many were dropped. */
  compact(): Promise<number>;
}

export function createBudgetGate(options: BudgetGateOptions): BudgetGate {
  const { store } = options;
  const now = options.now ?? (() => Math.floor(Date.now() / 1000));
  const permitSpenders = options.permitSpenders ?? [];
  const releaseGrace = options.releaseGraceSeconds ?? 300;
  const maxAuthorization = options.maxAuthorizationSeconds ?? 900;

  const view = async (record: GrantRecord | undefined): Promise<GrantView | undefined> => {
    if (!record) return undefined;
    const totals = await store.totals(record.grant.grantId, now());
    const used = parseUsd(totals.spentUsd) + parseUsd(totals.reservedUsd);
    const total = parseUsd(record.grant.totalLimit);
    return {
      grant: record.grant,
      installedAt: record.installedAt,
      revoked: Boolean(record.revoked),
      totals,
      remainingUsd: formatUsd(total > used ? total - used : 0n),
    };
  };

  const refusal = (reason: ReasonCode, grantId = '', remainingUsd = '0.00', message?: string): GateDecision => ({ allow: false, budgeted: true, reason, grantId, remainingUsd, message });

  return {
    isBudgeted: (agent) => options.ownerFor(agent) !== undefined,

    authorizeOperation(agent, operation) {
      if (options.ownerFor(agent) === undefined) return { allow: true, budgeted: false, grantId: '', remainingUsd: '0.00' };
      if (operation === 'sign-message') return { allow: true, budgeted: true, grantId: '', remainingUsd: '0.00' };
      return refusal('operation_not_allowed', '', '0.00', `${operation} is disabled for an agent under an owner-locked budget: it could move funds outside the grant`);
    },

    async authorizeTypedData(input) {
      const owner = options.ownerFor(input.agent);
      if (owner === undefined) return { allow: true, budgeted: false, grantId: '', remainingUsd: '0.00' };
      const classified = classifyTypedData(input.typedData);
      const record = await store.activeGrant(input.agent);
      const grantId = record?.grant.grantId ?? '';
      const t = now();
      const remaining = async () => (await view(record))?.remainingUsd ?? '0.00';

      // Nothing is signed for a budgeted agent without an installed, valid grant: not a payment,
      // and not a permit either.
      if (!record) return refusal('no_grant');
      if (!sameAddress(record.grant.owner, owner)) return refusal('grant_owner_mismatch', grantId);
      const unusable = grantUnusable(record, t);
      if (unusable) return refusal(unusable, grantId, await remaining());

      if (classified.type === 'permit') {
        // An allowance for the Permit2 contract only; Permit2 transfers are themselves gated. The
        // token must still be one the grant allows.
        if (!permitSpenders.some((s) => sameAddress(s, classified.spender))) return refusal('operation_not_allowed', grantId, await remaining(), `EIP-2612 permit to ${classified.spender} is not allowed`);
        const { allow } = record.grant;
        if (allow.networks.length > 0 && !allow.networks.includes(classified.network)) return refusal('network_not_allowed', grantId, await remaining());
        if (allow.assets.length > 0 && !allow.assets.some((a) => a.network === classified.network && sameAddress(a.token, classified.token))) return refusal('asset_not_allowed', grantId, await remaining());
        return { allow: true, budgeted: true, grantId, remainingUsd: await remaining() };
      }
      if (classified.type === 'other') {
        return refusal('operation_not_allowed', grantId, await remaining(), `typed data ${classified.primaryType || '(none)'} is not a recognised payment authorization`);
      }
      if (classified.permit2) {
        const { spender, contract } = classified.permit2;
        const trusted = options.permit2 && options.permit2.contracts.some((c) => sameAddress(c, contract)) && options.permit2.spenders.some((s) => sameAddress(s, spender));
        if (!trusted) return refusal('operation_not_allowed', grantId, await remaining(), `Permit2 payment via spender ${spender} is not through a configured x402 Permit2 proxy`);
      }
      // The wallet signs as itself: an EIP-3009 authorization "from" anyone else is not a payment
      // by this wallet (and its on-chain "was it used" check would look at the wrong account).
      if (classified.payment.kind === 'eip3009' && !sameAddress(classified.payment.from, input.wallet)) {
        return refusal('operation_not_allowed', grantId, await remaining(), 'authorization "from" is not this wallet');
      }
      // A zero-value payment moves nothing but would still take a ledger entry.
      if (classified.payment.amountAtomic === 0n) return refusal('amount_zero', grantId, await remaining(), 'a zero-value authorization is not a payment');
      // The authorization must expire with the grant, and soon: otherwise it stays spendable after
      // a revocation or replacement, and its reservation is never released.
      const latest = record.grant.expiresAt ? Math.min(record.grant.expiresAt, t + maxAuthorization) : t + maxAuthorization;
      if (!(classified.payment.validBefore <= latest)) {
        return refusal('validity_too_long', grantId, await remaining(), `the authorization is valid until ${classified.payment.validBefore}, later than ${latest} (the grant's expiry or ${maxAuthorization} seconds from now)`);
      }

      const totals = await store.totals(grantId, t);
      const payment: PaymentRequest = {
        ...classified.payment,
        from: classified.payment.kind === 'permit2' ? input.wallet : classified.payment.from,
        host: typeof input.host === 'string' && input.host.length <= 253 ? input.host : undefined,
        decimalsHint: typeof input.decimals === 'number' ? input.decimals : undefined,
      };
      const decideOptions: DecideOptions = { now: t, revoked: Boolean(record.revoked), assetDecimals: options.assetDecimals };
      const d = decide(record.grant, totals, payment, decideOptions);
      if (!d.allow) return { ...d, budgeted: true };

      // Client-chosen strings are stored: bound them. Anything odd falls back to the
      // authorization's own hash, which is also a correct idempotency key.
      const reservationId = typeof input.reservationId === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(input.reservationId) ? input.reservationId : classified.authorizationId;
      const host = typeof input.host === 'string' && input.host.length <= 253 ? input.host : undefined;
      const reservation: Reservation = {
        reservationId,
        grantId,
        authorizationId: classified.authorizationId,
        amountAtomic: payment.amountAtomic.toString(),
        asset: { network: payment.network, token: payment.token },
        decimals: d.decimals!,
        amountUsd: formatUsd(d.amountUsdAtto!),
        payTo: payment.payTo,
        host,
        from: payment.from,
        authorizationNonce: payment.authorizationNonce,
        kind: payment.kind,
        status: 'reserved',
        createdAt: t,
        releaseAfter: payment.validBefore,
      };
      const r = await store.reserve(grantId, reservation, { totalUsd: record.grant.totalLimit, perDayUsd: record.grant.perDayLimit || undefined });
      if (!r.ok) return { allow: false, budgeted: true, reason: r.reason, remainingUsd: r.remainingUsd, grantId, reservationId };
      return { allow: true, budgeted: true, remainingUsd: r.remainingUsd, grantId, reservationId };
    },

    async installGrant(signed) {
      const owner = signed?.grant ? options.ownerFor(signed.grant.agent) : undefined;
      if (owner === undefined) return { ok: false, reason: 'grant_owner_mismatch', message: 'no owner is configured for this agent' };
      const v = await verifyGrant(signed.grant, signed.signature, { domain: options.domain, owner });
      if (!v.ok) return { ok: false, reason: v.reason, message: v.message };
      const r = await store.installGrant({ grant: normalizeGrant(signed.grant), signature: signed.signature }, now());
      if (!r.ok) return { ok: false, reason: r.reason, message: r.reason === 'grant_nonce_stale' ? 'a grant with an equal or higher nonce is installed' : 'this grant id was revoked' };
      return { ok: true, view: await view(r.record), replaced: r.replaced };
    },

    async revokeGrant(signed) {
      const record = signed?.revocation ? await store.getGrant(signed.revocation.grantId) : undefined;
      if (!record) return { ok: false, reason: 'not_found', message: 'unknown grant id' };
      const owner = options.ownerFor(record.grant.agent);
      if (owner === undefined) return { ok: false, reason: 'grant_owner_mismatch', message: 'no owner is configured for this agent' };
      const v = await verifyRevocation(signed.revocation, signed.signature, { domain: options.domain, owner });
      if (!v.ok) return { ok: false, reason: v.reason, message: v.message };
      const revoked = await store.revokeGrant(record.grant.grantId, signed.revocation.revokedAt, now());
      return { ok: true, view: await view(revoked) };
    },

    readGrant: async (grantId) => view(await store.getGrant(grantId)),
    activeGrant: async (agent) => view(await store.activeGrant(agent)),
    commit: (reservationId, agent) => store.commit(reservationId, agent),
    releaseExpired: (isAuthorizationUsed) => store.releaseExpired(now() - releaseGrace, isAuthorizationUsed),
    finishSigning: (reservationId, signed) => store.finishSigning(reservationId, signed),
    compact: () => store.compact(now()),
  };
}

/** Why an installed grant cannot be used at time `t`, or undefined when it can. */
function grantUnusable(record: GrantRecord, t: number): Extract<ReasonCode, 'grant_revoked' | 'grant_not_yet_valid' | 'grant_expired'> | undefined {
  if (record.revoked) return 'grant_revoked';
  if (record.grant.notBefore && t < record.grant.notBefore) return 'grant_not_yet_valid';
  if (record.grant.expiresAt && t >= record.grant.expiresAt) return 'grant_expired';
  return undefined;
}
