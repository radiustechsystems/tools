/**
 * Shared fixtures for owner-locked budget tests. Keys are generated per run and every address and
 * chain id is a placeholder: nothing here names a real network, token or wallet.
 */
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { grantTypedData, revocationTypedData, type BudgetDomainConfig, type GrantRevocation, type SignedGrant, type SignedRevocation, type SpendingGrant } from '../src/budget/index.js';

export const DOMAIN: BudgetDomainConfig = { name: 'Test Budget Grants' };
export const CHAIN_ID = 999_001;
export const NETWORK = `eip155:${CHAIN_ID}`;
export const OTHER_NETWORK = 'eip155:999002';
export const TOKEN6 = '0x00000000000000000000000000000000000a0006' as const;
export const TOKEN18 = '0x00000000000000000000000000000000000a0018' as const;
export const SELLER = '0x5e11e50000000000000000000000000000000001' as const;
export const STRANGER = '0x5e11e50000000000000000000000000000000bad' as const;
export const AGENT = 'agent0-main';

export const owner = privateKeyToAccount(generatePrivateKey());
export const wallet = privateKeyToAccount(generatePrivateKey());
export const intruder = privateKeyToAccount(generatePrivateKey());

export function baseGrant(overrides: Partial<SpendingGrant> = {}): SpendingGrant {
  return {
    grantId: 'g-1',
    version: 1,
    owner: owner.address,
    agent: AGENT,
    currency: 'USD',
    totalLimit: '0.60',
    perPaymentLimit: '0.10',
    allow: {
      payTo: [SELLER],
      hosts: ['api.seller.test'],
      networks: [NETWORK],
      assets: [
        { network: NETWORK, token: TOKEN6, decimals: 6 },
        { network: NETWORK, token: TOKEN18, decimals: 18 },
      ],
    },
    nonce: '1',
    ...overrides,
  };
}

export async function signGrant(grant: SpendingGrant, signer = owner): Promise<SignedGrant> {
  return { grant, signature: await signer.signTypedData(grantTypedData(grant, DOMAIN)) };
}

export async function signRevocation(revocation: GrantRevocation, signer = owner): Promise<SignedRevocation> {
  return { revocation, signature: await signer.signTypedData(revocationTypedData(revocation, DOMAIN)) };
}

let nonceCounter = 0;
function freshNonce(): `0x${string}` {
  nonceCounter += 1;
  return `0x${nonceCounter.toString(16).padStart(64, '0')}`;
}

/** An EIP-3009 TransferWithAuthorization payload, as the SDK hands it to a signer. */
/**
 * The clock the fixtures' default valid-before times follow. Tests that drive a gate's clock use
 * this object as that clock, so a default authorization is always valid for 300 more seconds.
 */
export const fixtureClock = { now: 1_900_000_000 };

export function eip3009(amount: bigint, opts: { token?: `0x${string}`; to?: `0x${string}`; chainId?: number; validBefore?: number; nonce?: `0x${string}` } = {}) {
  return {
    domain: { name: 'Test USD', version: '1', chainId: opts.chainId ?? CHAIN_ID, verifyingContract: opts.token ?? TOKEN6 },
    types: {
      TransferWithAuthorization: [
        { name: 'from', type: 'address' },
        { name: 'to', type: 'address' },
        { name: 'value', type: 'uint256' },
        { name: 'validAfter', type: 'uint256' },
        { name: 'validBefore', type: 'uint256' },
        { name: 'nonce', type: 'bytes32' },
      ],
    },
    primaryType: 'TransferWithAuthorization',
    message: { from: wallet.address, to: opts.to ?? SELLER, value: amount, validAfter: 0n, validBefore: BigInt(opts.validBefore ?? fixtureClock.now + 300), nonce: opts.nonce ?? freshNonce() },
  };
}

/** An x402 Permit2 PermitWitnessTransferFrom payload. */
export function permit2(amount: bigint, opts: { token?: `0x${string}`; to?: `0x${string}`; deadline?: number } = {}) {
  return {
    domain: { name: 'Permit2', chainId: CHAIN_ID, verifyingContract: '0x000000000000000000000000000000000000a002' },
    types: {
      PermitWitnessTransferFrom: [
        { name: 'permitted', type: 'TokenPermissions' },
        { name: 'spender', type: 'address' },
        { name: 'nonce', type: 'uint256' },
        { name: 'deadline', type: 'uint256' },
        { name: 'witness', type: 'Witness' },
      ],
      TokenPermissions: [
        { name: 'token', type: 'address' },
        { name: 'amount', type: 'uint256' },
      ],
      Witness: [
        { name: 'to', type: 'address' },
        { name: 'validAfter', type: 'uint256' },
      ],
    },
    primaryType: 'PermitWitnessTransferFrom',
    message: {
      permitted: { token: opts.token ?? TOKEN6, amount },
      spender: '0x000000000000000000000000000000000000a003',
      nonce: BigInt(++nonceCounter),
      deadline: BigInt(opts.deadline ?? fixtureClock.now + 300),
      witness: { to: opts.to ?? SELLER, validAfter: 0n },
    },
  };
}
