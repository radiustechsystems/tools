/**
 * Grant and revocation typed data (EIP-712), validation and signature verification.
 */
import { getAddress, isAddress, recoverTypedDataAddress, type Hex } from 'viem';
import { isSupportedDecimals, parseUsd } from './usd.js';
import type { BudgetConfig, BudgetDomainConfig, GrantRevocation, ReasonCode, SpendingGrant } from './types.js';

export const GRANT_TYPES = {
  SpendingGrant: [
    { name: 'grantId', type: 'string' },
    { name: 'version', type: 'uint8' },
    { name: 'owner', type: 'address' },
    { name: 'agent', type: 'string' },
    { name: 'currency', type: 'string' },
    { name: 'totalLimit', type: 'string' },
    { name: 'perPaymentLimit', type: 'string' },
    { name: 'perDayLimit', type: 'string' },
    { name: 'notBefore', type: 'uint64' },
    { name: 'expiresAt', type: 'uint64' },
    { name: 'allow', type: 'GrantAllow' },
    { name: 'nonce', type: 'uint256' },
  ],
  GrantAllow: [
    { name: 'payTo', type: 'address[]' },
    { name: 'hosts', type: 'string[]' },
    { name: 'networks', type: 'string[]' },
    { name: 'assets', type: 'GrantAsset[]' },
  ],
  GrantAsset: [
    { name: 'network', type: 'string' },
    { name: 'token', type: 'address' },
    { name: 'decimals', type: 'uint8' },
  ],
} as const;

export const REVOCATION_TYPES = {
  GrantRevocation: [
    { name: 'grantId', type: 'string' },
    { name: 'owner', type: 'address' },
    { name: 'revokedAt', type: 'uint64' },
  ],
} as const;

/** An owner's signed request to read a grant: `GET /grants/{id}` without the agent's credential. */
export const GRANT_READ_TYPES = {
  GrantRead: [
    { name: 'grantId', type: 'string' },
    { name: 'owner', type: 'address' },
    { name: 'readAt', type: 'uint64' },
  ],
} as const;

export function grantReadTypedData(read: { grantId: string; owner: `0x${string}`; readAt: number }, domain: BudgetDomainConfig) {
  return {
    domain: budgetDomain(domain),
    types: GRANT_READ_TYPES,
    primaryType: 'GrantRead' as const,
    message: { grantId: read.grantId, owner: read.owner, readAt: BigInt(read.readAt) },
  };
}

export async function verifyGrantRead(read: { grantId: string; owner: `0x${string}`; readAt: number }, signature: Hex, config: BudgetConfig): Promise<boolean> {
  if (!sameAddress(read.owner, config.owner)) return false;
  const signer = await recover(() => recoverTypedDataAddress({ ...grantReadTypedData(read, config.domain), signature }));
  return Boolean(signer && sameAddress(signer, config.owner));
}

export function budgetDomain(config: BudgetDomainConfig): { name: string; version: string } {
  if (!config?.name) throw new Error('budget typed-data domain name is required (RADIUS_BUDGET_TYPED_DATA_DOMAIN_NAME)');
  return { name: config.name, version: config.version ?? '1' };
}

/** The EIP-712 payload an owner signs for a grant. Optional fields are encoded as "" and 0. */
export function grantTypedData(grant: SpendingGrant, domain: BudgetDomainConfig) {
  return {
    domain: budgetDomain(domain),
    types: GRANT_TYPES,
    primaryType: 'SpendingGrant' as const,
    message: {
      grantId: grant.grantId,
      version: grant.version,
      owner: grant.owner,
      agent: grant.agent,
      currency: grant.currency,
      totalLimit: grant.totalLimit,
      perPaymentLimit: grant.perPaymentLimit,
      perDayLimit: grant.perDayLimit ?? '',
      notBefore: BigInt(grant.notBefore ?? 0),
      expiresAt: BigInt(grant.expiresAt ?? 0),
      allow: {
        payTo: grant.allow.payTo,
        hosts: grant.allow.hosts,
        networks: grant.allow.networks,
        assets: grant.allow.assets.map((a) => ({ network: a.network, token: a.token, decimals: a.decimals })),
      },
      nonce: BigInt(grant.nonce),
    },
  };
}

export function revocationTypedData(revocation: GrantRevocation, domain: BudgetDomainConfig) {
  return {
    domain: budgetDomain(domain),
    types: REVOCATION_TYPES,
    primaryType: 'GrantRevocation' as const,
    message: { grantId: revocation.grantId, owner: revocation.owner, revokedAt: BigInt(revocation.revokedAt) },
  };
}

/**
 * Structural validation. Returns the problem, or undefined when the grant is well formed. Hosts are
 * compared lower-case; addresses must be valid; limits must be exact decimal strings.
 */
export function validateGrant(grant: unknown): string | undefined {
  if (!isRecord(grant)) return 'grant must be an object';
  const g = grant as Partial<SpendingGrant>;
  if (typeof g.grantId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(g.grantId)) return 'grantId must be 1-128 chars of [A-Za-z0-9._:-]';
  if (g.version !== 1) return 'version must be 1';
  if (typeof g.owner !== 'string' || !isAddress(g.owner)) return 'owner must be an address';
  if (typeof g.agent !== 'string' || !g.agent) return 'agent is required';
  if (g.currency !== 'USD') return 'currency must be "USD"';
  for (const key of ['totalLimit', 'perPaymentLimit'] as const) {
    if (typeof g[key] !== 'string') return `${key} must be a decimal string`;
    try {
      parseUsd(g[key] as string);
    } catch (e) {
      return `${key}: ${(e as Error).message}`;
    }
  }
  if (g.perDayLimit !== undefined && g.perDayLimit !== '') {
    try {
      parseUsd(g.perDayLimit);
    } catch (e) {
      return `perDayLimit: ${(e as Error).message}`;
    }
  }
  for (const key of ['notBefore', 'expiresAt'] as const) {
    const v = g[key];
    // Above 1e11 is past the year 5000: almost certainly milliseconds, which would never expire.
    if (v !== undefined && (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0 || v > 100_000_000_000)) return `${key} must be unix seconds`;
  }
  if (typeof g.nonce !== 'string' || !/^(0|[1-9][0-9]{0,76})$/.test(g.nonce)) return 'nonce must be a decimal integer string';
  const a = g.allow;
  if (!isRecord(a)) return 'allow is required';
  if (!Array.isArray(a.payTo) || a.payTo.some((p) => typeof p !== 'string' || !isAddress(p))) return 'allow.payTo must be a list of addresses';
  if (!Array.isArray(a.hosts) || a.hosts.some((h) => typeof h !== 'string' || !h || h !== h.toLowerCase())) return 'allow.hosts must be lower-case host names';
  if (!Array.isArray(a.networks) || a.networks.some((n) => typeof n !== 'string' || !/^[-a-z0-9]{3,8}:[-_a-zA-Z0-9]{1,32}$/.test(n))) return 'allow.networks must be CAIP-2 ids';
  if (!Array.isArray(a.assets)) return 'allow.assets must be a list';
  for (const asset of a.assets) {
    if (!isRecord(asset) || typeof asset.network !== 'string' || typeof asset.token !== 'string' || !isAddress(asset.token)) return 'allow.assets entries need network and token address';
    if (!isSupportedDecimals(asset.decimals)) return 'allow.assets decimals must be an integer 0..18';
  }
  return undefined;
}

/**
 * A copy of a validated grant holding only the fields the owner signed. Anything else in the
 * request (it is unsigned, so anyone could have added it) is dropped before the grant is stored.
 */
export function normalizeGrant(grant: SpendingGrant): SpendingGrant {
  const out: SpendingGrant = {
    grantId: grant.grantId,
    version: 1,
    owner: getAddress(grant.owner),
    agent: grant.agent,
    currency: 'USD',
    totalLimit: grant.totalLimit,
    perPaymentLimit: grant.perPaymentLimit,
    allow: {
      payTo: grant.allow.payTo.map((p) => getAddress(p)),
      hosts: [...grant.allow.hosts],
      networks: [...grant.allow.networks],
      assets: grant.allow.assets.map((a) => ({ network: a.network, token: getAddress(a.token), decimals: a.decimals })),
    },
    nonce: grant.nonce,
  };
  if (grant.perDayLimit) out.perDayLimit = grant.perDayLimit;
  if (grant.notBefore) out.notBefore = grant.notBefore;
  if (grant.expiresAt) out.expiresAt = grant.expiresAt;
  return out;
}

export interface GrantVerification {
  ok: boolean;
  reason?: Extract<ReasonCode, 'grant_invalid' | 'grant_signature_invalid' | 'grant_owner_mismatch'>;
  message?: string;
}

/**
 * Verify a grant: well formed, `owner` equals the configured owner, and the signature recovers to
 * it. The configured owner comes from the proxy's configuration, never from the request.
 */
export async function verifyGrant(grant: SpendingGrant, signature: Hex, config: BudgetConfig): Promise<GrantVerification> {
  const problem = validateGrant(grant);
  if (problem) return { ok: false, reason: 'grant_invalid', message: problem };
  if (!sameAddress(grant.owner, config.owner)) return { ok: false, reason: 'grant_owner_mismatch', message: 'grant owner is not the configured owner for this agent' };
  const signer = await recover(() => recoverTypedDataAddress({ ...grantTypedData(grant, config.domain), signature }));
  if (!signer || !sameAddress(signer, config.owner)) return { ok: false, reason: 'grant_signature_invalid', message: 'signature does not recover to the configured owner' };
  return { ok: true };
}

export async function verifyRevocation(revocation: GrantRevocation, signature: Hex, config: BudgetConfig): Promise<GrantVerification> {
  if (!isRecord(revocation) || typeof revocation.grantId !== 'string' || typeof revocation.owner !== 'string' || !isAddress(revocation.owner) || !Number.isSafeInteger(revocation.revokedAt)) {
    return { ok: false, reason: 'grant_invalid', message: 'revocation needs grantId, owner and revokedAt' };
  }
  if (!sameAddress(revocation.owner, config.owner)) return { ok: false, reason: 'grant_owner_mismatch', message: 'revocation owner is not the configured owner' };
  const signer = await recover(() => recoverTypedDataAddress({ ...revocationTypedData(revocation, config.domain), signature }));
  if (!signer || !sameAddress(signer, config.owner)) return { ok: false, reason: 'grant_signature_invalid', message: 'signature does not recover to the configured owner' };
  return { ok: true };
}

export function sameAddress(a: string, b: string): boolean {
  return isAddress(a) && isAddress(b) && getAddress(a) === getAddress(b);
}

async function recover(fn: () => Promise<string>): Promise<string | undefined> {
  try {
    return await fn();
  } catch {
    return undefined;
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
