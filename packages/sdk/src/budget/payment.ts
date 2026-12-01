/**
 * Read a payment out of the EIP-712 payload a client asks the proxy to sign. Amount, recipient,
 * token, network, signer, nonce and expiry all come from the bytes that get signed, so a client
 * cannot under-report them. Only the host and a decimals hint come from the client.
 *
 * Recognised payment authorizations:
 * - EIP-3009 `TransferWithAuthorization` (x402 `exact` with eip3009, MPP charges): token is the
 *   domain's `verifyingContract`, recipient `message.to`, amount `message.value`.
 * - Permit2 `PermitWitnessTransferFrom` with an x402 witness (x402 `exact` with permit2, and
 *   `upto`): token `permitted.token`, amount `permitted.amount` (the ceiling, for `upto`),
 *   recipient `witness.to`, expiry `deadline`.
 */
import { getAddress, hashTypedData, isAddress, type Hex } from 'viem';
import type { PaymentRequest } from './types.js';

export interface TypedDataInput {
  domain?: Record<string, unknown>;
  types: Record<string, unknown>;
  primaryType: string;
  message: Record<string, unknown>;
}

export type TypedDataClass =
  | {
      type: 'payment';
      payment: Omit<PaymentRequest, 'host' | 'decimalsHint'>;
      authorizationId: Hex;
      /**
       * Permit2 only: who may submit the permit and which contract verifies it. `witness.to` binds
       * the recipient only when `spender` is a trusted x402 Permit2 proxy contract; any other
       * spender can pull the tokens anywhere, so the gate checks both against configuration.
       */
      permit2?: { spender: `0x${string}`; contract: `0x${string}` };
    }
  /** An EIP-2612 permit: an allowance, not a payment. */
  | { type: 'permit'; token: `0x${string}`; network: string; spender: `0x${string}`; value: bigint }
  | { type: 'other'; primaryType: string };

/** Classify a typed-data payload. Malformed payment payloads classify as `other` (and are refused). */
export function classifyTypedData(typedData: TypedDataInput): TypedDataClass {
  const primaryType = String(typedData?.primaryType ?? '');
  const domain = isRecord(typedData?.domain) ? typedData.domain : {};
  const m = isRecord(typedData?.message) ? typedData.message : {};
  const chainId = toBigInt(domain.chainId);
  const network = chainId !== undefined && chainId > 0n ? `eip155:${chainId}` : undefined;
  try {
    if (primaryType === 'TransferWithAuthorization' && network && isAddr(domain.verifyingContract) && isAddr(m.from) && isAddr(m.to)) {
      const value = toBigInt(m.value);
      const validBefore = toBigInt(m.validBefore);
      const nonce = typeof m.nonce === 'string' ? m.nonce : undefined;
      if (value === undefined || validBefore === undefined || !nonce) return { type: 'other', primaryType };
      return {
        type: 'payment',
        authorizationId: authorizationId(typedData),
        payment: {
          kind: 'eip3009',
          network,
          token: getAddress(domain.verifyingContract),
          payTo: getAddress(m.to),
          from: getAddress(m.from),
          amountAtomic: value,
          authorizationNonce: nonce,
          validBefore: Number(validBefore),
        },
      };
    }
    if (
      primaryType === 'PermitWitnessTransferFrom' &&
      network &&
      isAddr(domain.verifyingContract) &&
      isAddr(m.spender) &&
      isRecord(m.permitted) &&
      isRecord(m.witness) &&
      isAddr(m.permitted.token) &&
      isAddr(m.witness.to) &&
      hasX402Witness(typedData.types)
    ) {
      const amount = toBigInt(m.permitted.amount);
      const deadline = toBigInt(m.deadline);
      const nonce = toBigInt(m.nonce);
      if (amount === undefined || deadline === undefined || nonce === undefined) return { type: 'other', primaryType };
      return {
        type: 'payment',
        authorizationId: authorizationId(typedData),
        permit2: { spender: getAddress(m.spender), contract: getAddress(domain.verifyingContract) },
        payment: {
          kind: 'permit2',
          network,
          token: getAddress(m.permitted.token),
          payTo: getAddress(m.witness.to),
          // Permit2 has no `from` in the message; the proxy fills in the wallet's own address.
          from: '0x0000000000000000000000000000000000000000',
          amountAtomic: amount,
          authorizationNonce: nonce.toString(),
          validBefore: Number(deadline),
        },
      };
    }
    if (primaryType === 'Permit' && network && isAddr(domain.verifyingContract) && isAddr(m.spender)) {
      const value = toBigInt(m.value);
      if (value === undefined) return { type: 'other', primaryType };
      return { type: 'permit', token: getAddress(domain.verifyingContract), network, spender: getAddress(m.spender), value };
    }
  } catch {
    return { type: 'other', primaryType };
  }
  return { type: 'other', primaryType };
}

/** EIP-712 hash of the payload: identifies one authorization exactly (its nonce included). */
export function authorizationId(typedData: TypedDataInput): Hex {
  const { EIP712Domain: _drop, ...types } = typedData.types as Record<string, unknown>;
  return hashTypedData({
    domain: typedData.domain,
    types,
    primaryType: typedData.primaryType,
    message: typedData.message,
  } as unknown as Parameters<typeof hashTypedData>[0]);
}

/** The x402 witness: `Witness(address to,uint256 validAfter)`, or with `address facilitator` for `upto`. */
function hasX402Witness(types: Record<string, unknown>): boolean {
  const w = types?.Witness;
  if (!Array.isArray(w)) return false;
  const sig = w.map((f) => (isRecord(f) ? `${String(f.type)} ${String(f.name)}` : '')).join(',');
  return sig === 'address to,uint256 validAfter' || sig === 'address to,address facilitator,uint256 validAfter';
}

function isAddr(v: unknown): v is `0x${string}` {
  return typeof v === 'string' && isAddress(v, { strict: false });
}

function toBigInt(v: unknown): bigint | undefined {
  if (typeof v === 'bigint') return v >= 0n ? v : undefined;
  if (typeof v === 'number') return Number.isSafeInteger(v) && v >= 0 ? BigInt(v) : undefined;
  if (typeof v === 'string' && /^(0|[1-9][0-9]*|0x[0-9a-fA-F]+)$/.test(v)) return BigInt(v);
  return undefined;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
