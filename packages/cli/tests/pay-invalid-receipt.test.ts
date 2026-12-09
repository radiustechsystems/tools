import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveNetwork } from 'radius-sdk';
import { RadiusPaymentError, type InvalidReceiptDetails, type PaymentOffer } from 'radius-sdk/client';
import { reportPaymentError, type ErrorContext } from '../src/commands/walletPay.js';

const NETWORK = resolveNetwork('testnet');
const TX = `0x${'ab'.repeat(32)}`;
const PAYER = '0x00000000000000000000000000000000000000aa' as const;
const offer = {
  protocol: 'x402',
  scheme: 'exact',
  network: NETWORK,
  asset: NETWORK.asset.address,
  amount: '1000',
  payTo: '0x000000000000000000000000000000000000dEaD',
} as unknown as PaymentOffer;

function invalidReceipt(): RadiusPaymentError {
  const details: InvalidReceiptDetails = {
    reason: 'network_mismatch',
    receipt: { success: true, transaction: TX, network: 'eip155:84532', payer: PAYER },
    response: new Response('{"secret":"paid content"}', { status: 200, headers: { 'content-type': 'application/json' } }),
  };
  return new RadiusPaymentError('invalid_receipt', 'Invalid exact payment response: the receipt names eip155:84532', details);
}

const ctx = (json: boolean, include = false): ErrorContext => ({ refusal: undefined, offer, networks: [NETWORK], payer: PAYER, challengeBody: new Uint8Array(), json, include });

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((c) => (out.push(String(typeof c === 'string' ? c : Buffer.from(c as Uint8Array).toString())), true));
  vi.spyOn(process.stderr, 'write').mockImplementation((c) => (err.push(String(c)), true));
  vi.spyOn(console, 'log').mockImplementation((c) => void out.push(String(c)));
  return { out, err };
}

afterEach(() => vi.restoreAllMocks());

describe('wallet pay: invalid_receipt', () => {
  it('prints the transaction and the reason, and still renders the content that was paid for', async () => {
    const { out, err } = capture();
    expect(await reportPaymentError(invalidReceipt(), ctx(false))).toBe(1);
    expect(err.join('')).toMatch(/may have settled.*network_mismatch/);
    expect(err.join('')).toContain(`transaction ${TX}`);
    expect(out.join('')).toBe('{"secret":"paid content"}');
  });

  it('prints the status and headers of the paid response with --include', async () => {
    const { out, err } = capture();
    expect(await reportPaymentError(invalidReceipt(), ctx(false, true))).toBe(1);
    const stderr = err.join('');
    expect(stderr).toContain('HTTP 200\n');
    expect(stderr).toContain('content-type: application/json\n');
    expect(stderr).toMatch(/may have settled.*network_mismatch/);
    expect(out.join('')).toBe('{"secret":"paid content"}');
  });

  it('reports the content, the transaction and the reason in --json output', async () => {
    const { out } = capture();
    expect(await reportPaymentError(invalidReceipt(), ctx(true))).toBe(1);
    const printed = JSON.parse(out.join(''));
    expect(printed).toMatchObject({
      status: 200,
      body: '{"secret":"paid content"}',
      payment: { paid: false, txHash: TX, invalidReceipt: { reason: 'network_mismatch' } },
    });
  });
});
