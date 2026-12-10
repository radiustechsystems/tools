/**
 * The budget decision: a pure function of the grant, the ledger totals and the payment.
 */
import { atomicToAtto, formatUsd, isSupportedDecimals, parseUsd } from './usd.js';
import { sameAddress } from './grant.js';
import type { BudgetDecision, LedgerTotals, PaymentRequest, ReasonCode, SpendingGrant } from './types.js';

export interface DecideOptions {
  /** Unix seconds (default: now). */
  now?: number;
  /** True when the grant id has been revoked. */
  revoked?: boolean;
  /**
   * Trusted decimals for tokens a grant with an empty `allow.assets` may pay in, keyed
   * `<caip2>:<lower-case token>`. From proxy configuration, never from the client.
   */
  assetDecimals?: Record<string, number>;
}

/** The decision plus what the ledger needs when it allows. */
export interface DecideResult extends BudgetDecision {
  decimals?: number;
  amountUsdAtto?: bigint;
}

export function decide(grant: SpendingGrant, totals: LedgerTotals, payment: PaymentRequest, options: DecideOptions = {}): DecideResult {
  const now = options.now ?? Math.floor(Date.now() / 1000);
  const total = parseUsd(grant.totalLimit);
  const used = parseUsd(totals.spentUsd) + parseUsd(totals.reservedUsd);
  const remaining = total > used ? total - used : 0n;
  const refuse = (reason: ReasonCode): DecideResult => ({ allow: false, reason, remainingUsd: formatUsd(remaining), grantId: grant.grantId });

  if (options.revoked) return refuse('grant_revoked');
  if (grant.notBefore && now < grant.notBefore) return refuse('grant_not_yet_valid');
  if (grant.expiresAt && now >= grant.expiresAt) return refuse('grant_expired');

  const { allow } = grant;
  if (allow.networks.length > 0 && !allow.networks.includes(payment.network)) return refuse('network_not_allowed');

  let decimals: number | undefined;
  if (allow.assets.length > 0) {
    const asset = allow.assets.find((a) => a.network === payment.network && sameAddress(a.token, payment.token));
    if (!asset) return refuse('asset_not_allowed');
    decimals = asset.decimals;
  } else {
    decimals = options.assetDecimals?.[`${payment.network}:${payment.token.toLowerCase()}`];
  }
  if (!isSupportedDecimals(decimals)) return refuse('decimals_unknown');
  if (payment.decimalsHint !== undefined && payment.decimalsHint !== decimals) return refuse('decimals_unknown');

  if (allow.payTo.length > 0 && !allow.payTo.some((p) => sameAddress(p, payment.payTo))) return refuse('recipient_not_allowed');
  if (allow.hosts.length > 0) {
    const host = payment.host?.toLowerCase();
    if (!host || !allow.hosts.includes(host)) return refuse('host_not_allowed');
  }

  const amount = atomicToAtto(payment.amountAtomic, decimals);
  if (amount > parseUsd(grant.perPaymentLimit)) return refuse('over_per_payment');
  if (grant.perDayLimit && parseUsd(totals.todayUsd) + amount > parseUsd(grant.perDayLimit)) return refuse('over_per_day');
  if (used + amount > total) return refuse('over_total');

  return { allow: true, remainingUsd: formatUsd(remaining - amount), grantId: grant.grantId, decimals, amountUsdAtto: amount };
}
