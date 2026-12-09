/**
 * Pending and unknown settlement, end to end: the real buyer (`createRadiusFetch`) pays the real
 * seller (`radiusPayments`) in process. The facilitator is a stub that follows the contract the SDK
 * assumes (see `classifySettlement`): a settle whose receipt wait timed out answers
 * `settlement_pending` with the broadcast hash, and presenting the identical payment again settles
 * against that transaction instead of a second one. The chain is a stubbed viem client. Nothing
 * here touches a network or a funded wallet.
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { encodeAbiParameters, encodeEventTopics, parseAbiItem, type Address, type Hex, type PublicClient } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import type { FacilitatorClient } from '@x402/core/server';
import type { PaymentPayload, PaymentRequirements, SettleResponse, SupportedResponse } from '@x402/core/types';
import {
  classifySettlement,
  createRadiusFetch,
  getPaymentReceipt,
  isTerminalSettlement,
  reconcilePayment,
  validatePaymentReceipt,
  RadiusPaymentError,
  type PaymentOutcome,
  type PaymentRejectedDetails,
  type PendingPayment,
  type ReconcileOffer,
} from '../src/client/index.js';
import { createRadiusServer, radiusPayments, type SettlementOutcome } from '../src/server/index.js';
import { resolveNetwork } from '../src/networks.js';

const NETWORK = resolveNetwork('base-sepolia', { rpcUrl: 'http://127.0.0.1:1' });
const ASSET = NETWORK.asset.address;
const BUYER = privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d');
const PAY_TO = '0x000000000000000000000000000000000000dEaD' as Address;
const TX = `0x${'ab'.repeat(32)}` as Hex;
const PRICE = 1000n; // '0.001' USDC
const URL_PAID = 'http://seller.test/api/report';
const FAST = { initialDelayMs: 1, maxDelayMs: 5 };

/** The EIP-3009 nonce the stub facilitator settled; the stub chain's `TX` consumes it (`AuthorizationUsed`). */
let settledNonce: Hex | undefined;

afterEach(() => {
  vi.restoreAllMocks();
  settledNonce = undefined;
});

// -- chain ---------------------------------------------------------------------------------------

const TRANSFER = parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 value)');
const AUTHORIZATION_USED = parseAbiItem('event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)');
const authorizationUsed = (nonce: Hex) => ({ address: ASSET, topics: encodeEventTopics({ abi: [AUTHORIZATION_USED], eventName: 'AuthorizationUsed', args: { authorizer: BUYER.address, nonce } }), data: '0x' as Hex, blockNumber: 9n, logIndex: 1, transactionHash: TX });

/** A chain that knows `TX` once `mined` (succeeded or reverted) and answers EIP-3009 `authorizationState`. */
function chain() {
  // `usesNonce` overrides the nonce `TX` consumes: a transaction that settled another payment.
  const state = { mined: undefined as undefined | 'success' | 'reverted', authorizationUsed: false as boolean | 'error', reads: 0, usesNonce: undefined as Hex | undefined };
  const client = {
    getTransactionReceipt: async ({ hash }: { hash: Hex }) => {
      state.reads++;
      if (hash !== TX || !state.mined) throw new Error(`Transaction receipt with hash "${hash}" could not be found.`);
      return {
        status: state.mined,
        blockNumber: 9n,
        logs:
          state.mined === 'success'
            ? [
                { address: ASSET, topics: encodeEventTopics({ abi: [TRANSFER], eventName: 'Transfer', args: { from: BUYER.address, to: PAY_TO } }), data: encodeAbiParameters([{ type: 'uint256' }], [PRICE]), blockNumber: 9n, logIndex: 0, transactionHash: TX },
                ...((state.usesNonce ?? settledNonce) ? [authorizationUsed((state.usesNonce ?? settledNonce)!)] : []),
              ]
            : [],
      };
    },
    readContract: async ({ functionName }: { functionName: string }) => {
      state.reads++;
      if (functionName !== 'authorizationState') throw new Error(`unexpected read ${functionName}`);
      if (state.authorizationUsed === 'error') throw new Error('rpc down');
      return state.authorizationUsed;
    },
  } as unknown as PublicClient;
  return { state, client };
}

// -- facilitator ---------------------------------------------------------------------------------

type Step = 'pending' | 'success' | 'reverted' | 'reject' | 'hang';

/**
 * A facilitator that plays `steps` in order, one per `/settle` call, repeating the last. It records
 * every signature it was asked to settle and every broadcast. `success` and `pending` both report the
 * one transaction `TX`: re-presenting the same payment never broadcasts a second one.
 */
function facilitator(steps: Step[]) {
  const seen = { settleCalls: 0, verifyCalls: 0, broadcasts: 0, signatures: new Set<string>() };
  let i = 0;
  const response = (step: Step, requirements: PaymentRequirements): SettleResponse => {
    const base = { network: requirements.network, payer: BUYER.address };
    if (step === 'pending') return { ...base, success: false, errorReason: 'settlement_pending', errorMessage: 'receipt wait timed out', transaction: TX };
    if (step === 'success') return { ...base, success: true, transaction: TX };
    if (step === 'reverted') return { ...base, success: false, errorReason: 'transaction_failed', transaction: TX };
    return { ...base, success: false, errorReason: 'invalid_exact_evm_payload_authorization_nonce', transaction: '' };
  };
  const client: FacilitatorClient = {
    verify: async () => {
      seen.verifyCalls++;
      return { isValid: true, payer: BUYER.address };
    },
    settle: async (payload: PaymentPayload, requirements: PaymentRequirements) => {
      seen.settleCalls++;
      seen.signatures.add(String((payload.payload as { signature?: string }).signature));
      settledNonce = (payload.payload as { authorization?: { nonce?: Hex } }).authorization?.nonce;
      if (seen.broadcasts === 0) seen.broadcasts = 1; // the first settle broadcasts TX; later ones reuse it
      const step = steps[Math.min(i++, steps.length - 1)];
      if (step === 'hang') throw new Error('socket hang up');
      return response(step, requirements);
    },
    getSupported: async (): Promise<SupportedResponse> => ({
      kinds: [{ x402Version: 2, scheme: 'exact', network: NETWORK.network, extra: { assetTransferMethod: 'eip3009', name: NETWORK.asset.name, version: NETWORK.asset.version } }],
      extensions: [],
      signers: {},
    }),
  };
  return { client, seen };
}

// -- seller and buyer ----------------------------------------------------------------------------

function seller(fac: FacilitatorClient, settle: 'before' | 'after' = 'before') {
  const outcomes: SettlementOutcome[] = [];
  let deliveries = 0;
  const pay = radiusPayments({
    network: NETWORK,
    facilitator: fac,
    settle,
    settlementRetryAfter: 0,
    payTo: PAY_TO,
    routes: { 'GET /api/report': '0.001', 'POST /api/report': '0.001' },
    onSettlement: (outcome) => {
      outcomes.push(outcome);
    },
  });
  const app = pay.wrap(async (request) => {
    deliveries++;
    const body = request.method === 'POST' ? await request.text() : '';
    return Response.json({ report: 'CONTENT', body });
  });
  return { app, outcomes, deliveries: () => deliveries };
}

/** The buyer, with a signer that counts signatures; `lose(n)` drops the response to the n-th paid request. */
function buyer(app: (r: Request) => Promise<Response>, opts: { lose?: (paidRequest: number) => boolean; onPaymentPending?: (p: PendingPayment) => void } = {}) {
  const signatures: string[] = [];
  const paymentHeaders: string[] = [];
  const signer = { address: BUYER.address, signTypedData: vi.fn((args: Parameters<typeof BUYER.signTypedData>[0]) => BUYER.signTypedData(args)) };
  let paid = 0;
  const payFetch = createRadiusFetch({
    network: NETWORK,
    signer,
    maxPerRequest: '0.01',
    onPaymentPending: opts.onPaymentPending,
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const header = request.headers.get('payment-signature');
      if (header) {
        paid++;
        paymentHeaders.push(header);
        const signature = JSON.parse(Buffer.from(header, 'base64').toString()).payload.signature;
        signatures.push(signature);
      }
      const res = await app(request);
      if (header && opts.lose?.(paid)) {
        await res.arrayBuffer(); // the seller finished, but the buyer never sees the answer
        throw new TypeError('fetch failed: response lost');
      }
      return res;
    }) as typeof fetch,
  });
  return { payFetch, signer, signatures, paymentHeaders, paidRequests: () => paid };
}

function expectStatus<S extends PaymentOutcome['status']>(outcome: PaymentOutcome, status: S): Extract<PaymentOutcome, { status: S }> {
  expect(outcome.status, 'reason' in outcome ? String(outcome.reason) : undefined).toBe(status);
  return outcome as Extract<PaymentOutcome, { status: S }>;
}

/** No authorization was created after the first: one signature, every presentation carries it unchanged. */
function expectSamePayment(b: ReturnType<typeof buyer>) {
  expect(b.signer.signTypedData).toHaveBeenCalledTimes(1);
  expect(new Set(b.paymentHeaders).size).toBe(1);
  expect(new Set(b.signatures).size).toBe(1);
}

// -- tests ---------------------------------------------------------------------------------------

describe('classifySettlement (the assumed facilitator contract)', () => {
  it('maps settle responses to outcomes', () => {
    expect(classifySettlement({ success: true, transaction: TX })).toBe('settled');
    expect(classifySettlement({ success: false, errorReason: 'settlement_pending', transaction: TX })).toBe('pending');
    expect(classifySettlement({ success: false, errorReason: 'settlement_pending', transaction: '' })).toBe('pending');
    expect(classifySettlement({ success: false, errorReason: 'settlement_unknown' })).toBe('unknown');
    expect(classifySettlement({ success: false, errorReason: 'transaction_failed', transaction: TX })).toBe('failed');
    expect(classifySettlement({ success: false, errorReason: 'insufficient_funds', transaction: '' })).toBe('rejected');
  });

  it('separates terminal from retryable outcomes', () => {
    expect(['settled', 'rejected', 'failed'].every(isTerminalSettlement)).toBe(true);
    expect(['pending', 'unknown', 'something_new'].some(isTerminalSettlement)).toBe(false);
  });
});

describe('receipts of a pending settlement', () => {
  const pendingReceipt = { success: false, protocol: 'x402' as const, transaction: TX, network: NETWORK.network, payer: BUYER.address, errorReason: 'settlement_pending' };
  const offer: ReconcileOffer = { scheme: 'exact', amount: PRICE.toString(), asset: ASSET, payTo: PAY_TO, network: NETWORK };

  it('validatePaymentReceipt marks them pending and keeps the transaction', () => {
    const r = validatePaymentReceipt(pendingReceipt, { scheme: 'exact', amount: '1000', network: NETWORK, payer: BUYER.address });
    expect(r).toMatchObject({ transaction: TX, charge: { evidence: 'pending', authorized: '1000' } });
    expect(() => validatePaymentReceipt({ ...pendingReceipt, transaction: '0x12' }, { scheme: 'exact', amount: '1000', network: NETWORK })).toThrow(RadiusPaymentError);
  });

  it('reconcilePayment reads the chain for them: unresolved while unknown, then confirmed or reverted', async () => {
    const { state, client } = chain();
    expect(await reconcilePayment(pendingReceipt, offer, { client })).toMatchObject({ status: 'unresolved', reason: 'not_found' });
    state.mined = 'success';
    expect(await reconcilePayment(pendingReceipt, offer, { client })).toMatchObject({ status: 'confirmed', confirmed: PRICE, reported: PRICE });
    state.mined = 'reverted';
    expect(await reconcilePayment(pendingReceipt, offer, { client })).toMatchObject({ status: 'reverted', confirmed: 0n });
  });

  it('reconcilePayment still reports a failure without a transaction as unresolved', async () => {
    const r = await reconcilePayment({ ...pendingReceipt, errorReason: 'insufficient_funds', transaction: undefined }, offer, { client: chain().client });
    expect(r).toMatchObject({ status: 'unresolved', reason: 'receipt_failed' });
  });
});

describe('seller: pending and unknown settlement are not rejections', () => {
  it("settle: 'before' answers a pending settlement with 503, the pending receipt and Retry-After, and withholds the content", async () => {
    const fac = facilitator(['pending']);
    const s = seller(fac.client, 'before');
    const b = buyer(s.app);
    const res = await b.payFetch(URL_PAID);
    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe('0');
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = await res.json();
    expect(body).toMatchObject({ error: 'settlement_pending', transaction: TX });
    expect(JSON.stringify(body)).not.toContain('CONTENT');
    expect(getPaymentReceipt(res)).toMatchObject({ success: false, errorReason: 'settlement_pending', transaction: TX });
    // x402 core re-presents a pending settle once on its own; both calls report the one transaction.
    expect(fac.seen.settleCalls).toBe(2);
    expect(s.deliveries()).toBe(0);
    expect(s.outcomes.map((o) => o.status)).toEqual(['pending']);
    expect(s.outcomes[0]).toMatchObject({ phase: 'before-handler', receipt: { transaction: TX, charge: { evidence: 'pending' } } });
    expect(s.outcomes[0].payment.payload.payload).toHaveProperty('signature');
  });

  it("settle: 'before' answers a settle with no facilitator answer with 502 settlement: 'unknown'", async () => {
    const fac = facilitator(['hang']);
    const s = seller(fac.client, 'before');
    const res = await buyer(s.app).payFetch(URL_PAID);
    expect(res.status).toBe(502);
    expect(res.headers.get('retry-after')).toBe('0');
    expect(await res.json()).toMatchObject({ error: 'facilitator_error', settlement: 'unknown' });
    expect(s.outcomes.map((o) => o.status)).toEqual(['unknown']);
    expect(s.outcomes[0].receipt).toMatchObject({ success: false, errorReason: 'settlement_unknown' });
  });

  it("settle: 'after' delivers the handler's response with the pending receipt: the buyer could not present the payment again", async () => {
    const fac = facilitator(['pending']);
    const s = seller(fac.client, 'after');
    const res = await buyer(s.app).payFetch(URL_PAID);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ report: 'CONTENT' });
    expect(res.headers.get('retry-after')).toBeNull();
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(getPaymentReceipt(res)).toMatchObject({ success: false, errorReason: 'settlement_pending', transaction: TX });
    expect(s.deliveries()).toBe(1);
    expect(s.outcomes.map((o) => [o.status, o.phase])).toEqual([['pending', 'after-handler']]);
    expect(s.outcomes[0].payment.payload.payload).toHaveProperty('signature');
  });

  it("settle: 'after' delivers with an unknown receipt when settle gets no facilitator answer", async () => {
    const fac = facilitator(['hang']);
    const s = seller(fac.client, 'after');
    const res = await buyer(s.app).payFetch(URL_PAID);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ report: 'CONTENT' });
    expect(getPaymentReceipt(res)).toMatchObject({ success: false, errorReason: 'settlement_unknown' });
    expect(s.outcomes.map((o) => [o.status, o.phase])).toEqual([['unknown', 'after-handler']]);
  });

  for (const settle of ['before', 'after'] as const) {
    it(`settle: '${settle}' keeps 402 for rejections and reports rejected and failed outcomes`, async () => {
      for (const [step, status] of [['reject', 'rejected'], ['reverted', 'failed']] as const) {
        const s = seller(facilitator([step]).client, settle);
        const outcome = await buyer(s.app).payFetch.pay(URL_PAID, undefined, { client: chain().client });
        expect(s.outcomes.map((o) => o.status)).toEqual([status]);
        if (status === 'rejected') expect(expectStatus(outcome, 'rejected').response?.status).toBe(402);
      }
    });
  }

  it('reports settled outcomes next to onSettled', async () => {
    const s = seller(facilitator(['success']).client);
    const res = await buyer(s.app).payFetch(URL_PAID);
    expect(res.status).toBe(200);
    expect(s.outcomes.map((o) => [o.status, o.phase])).toEqual([['settled', 'before-handler']]);
  });

  it('a failed /verify (settle: after) is a 502 without settlement: unknown: nothing was submitted', async () => {
    const fac = facilitator(['success']);
    fac.client.verify = async () => {
      throw new Error('verify connection reset');
    };
    const s = seller(fac.client, 'after');
    const res = await buyer(s.app).payFetch(URL_PAID);
    expect(res.status).toBe(502);
    expect(await res.json()).not.toHaveProperty('settlement');
    expect(fac.seen.settleCalls).toBe(0);
  });

  it('honours a custom classifier for another facilitator contract', async () => {
    const fac = facilitator(['reject']);
    const outcomes: SettlementOutcome[] = [];
    const pay = radiusPayments({
      network: NETWORK, facilitator: fac.client, payTo: PAY_TO, settlementRetryAfter: 7,
      routes: { 'GET /api/report': '0.001' },
      classifySettlement: (r) => (r.errorReason?.endsWith('_nonce') ? 'pending' : classifySettlement(r)),
      onSettlement: (o) => {
        outcomes.push(o);
      },
    });
    const res = await buyer(pay.wrap(() => Response.json({}))).payFetch(URL_PAID);
    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe('7');
    expect(outcomes[0].status).toBe('pending');
  });
});

describe('buyer: pay() and resume() recover the original authorization', () => {
  it('delayed settlement after the facilitator HTTP call timed out: resume delivers the original purchase, charged once', async () => {
    // Base Sepolia: the seller's facilitator call times out after broadcasting (no answer at all), and
    // a later presentation of the same payment finds the transaction settled.
    let hung = false;
    let broadcasts = 0;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.endsWith('/supported')) {
        return Response.json({ kinds: [{ x402Version: 2, scheme: 'exact', network: NETWORK.network, extra: { assetTransferMethod: 'eip3009', name: 'USDC', version: '2' } }], extensions: [], signers: {} });
      }
      if (url.endsWith('/settle')) {
        if (!hung) {
          hung = true;
          broadcasts++;
          const signal = (init?.signal ?? (input instanceof Request ? input.signal : undefined)) as AbortSignal;
          return new Promise<Response>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
        }
        return Response.json({ success: true, transaction: TX, network: NETWORK.network, payer: BUYER.address });
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    const outcomes: SettlementOutcome[] = [];
    let deliveries = 0;
    const pay = radiusPayments({
      network: NETWORK, facilitator: { url: 'https://facilitator.test', timeoutMs: 30 }, payTo: PAY_TO, settlementRetryAfter: 0,
      routes: { 'GET /api/report': '0.001' },
      onSettlement: (o) => {
        outcomes.push(o);
      },
    });
    const b = buyer(pay.wrap(() => {
      deliveries++;
      return Response.json({ report: 'CONTENT' });
    }));

    const first = expectStatus(await b.payFetch.pay(URL_PAID), 'unknown');
    expect(first.response?.status).toBe(502);
    expect(first.pending).toMatchObject({ status: 'unknown', attempts: 1, transaction: undefined, authorization: { kind: 'eip3009', from: BUYER.address } });
    expect(deliveries).toBe(0);

    const done = expectStatus(await b.payFetch.resume(first.pending, FAST), 'settled');
    expect(done).toMatchObject({ delivered: true, evidence: 'receipt', attempts: 2, receipt: { transaction: TX, success: true } });
    expect(await done.response!.json()).toEqual({ report: 'CONTENT' });
    expect(deliveries).toBe(1);
    expect(broadcasts).toBe(1);
    expect(outcomes.map((o) => o.status)).toEqual(['unknown', 'settled']);
    expectSamePayment(b);
    fetchSpy.mockRestore();
  });

  it('a lost response: the buyer resumes with the same payment and gets the purchase without a second charge', async () => {
    const fac = facilitator(['success']);
    const s = seller(fac.client);
    const pendings: PendingPayment[] = [];
    const b = buyer(s.app, { lose: (n) => n === 1, onPaymentPending: (p) => pendings.push(p) });

    const first = expectStatus(await b.payFetch.pay(URL_PAID), 'unknown');
    expect(first.reason).toMatch(/response lost/);
    expect(first.error).toBeInstanceOf(TypeError);
    expect(pendings).toHaveLength(1);

    const done = expectStatus(await b.payFetch.resume(first.pending, FAST), 'settled');
    expect(done.delivered).toBe(true);
    expect(await done.response!.json()).toMatchObject({ report: 'CONTENT' });
    expect(fac.seen.broadcasts).toBe(1);
    expect(fac.seen.signatures.size).toBe(1);
    expectSamePayment(b);
  });

  it('repeated pending results, then success: bounded backoff ends with the original purchase', async () => {
    // Each seller answer is two facilitator calls (x402 core retries a pending settle once).
    const fac = facilitator(['pending', 'pending', 'pending', 'pending', 'pending', 'pending', 'success']);
    const s = seller(fac.client);
    const b = buyer(s.app);
    const { client } = chain();

    const first = expectStatus(await b.payFetch.pay(URL_PAID, undefined, { client }), 'pending');
    expect(first.pending).toMatchObject({ status: 'pending', transaction: TX, receipt: { charge: { evidence: 'pending' } } });
    expect(first.response?.status).toBe(503);

    const started = Date.now();
    const done = expectStatus(await b.payFetch.resume(first.pending, { initialDelayMs: 5, maxDelayMs: 20, client }), 'settled');
    expect(Date.now() - started).toBeGreaterThanOrEqual(5 + 10 - 2); // two waits: 5 ms, then 10 ms
    expect(done).toMatchObject({ delivered: true, attempts: 4, receipt: { transaction: TX } });
    expect(s.deliveries()).toBe(1);
    expect(s.outcomes.map((o) => o.status)).toEqual(['pending', 'pending', 'pending', 'settled']);
    expectSamePayment(b);
  });

  it('repeated pending results, then a definitive failure: the chain confirms the revert', async () => {
    const fac = facilitator(['pending', 'pending', 'pending', 'pending', 'reverted']);
    const s = seller(fac.client);
    const b = buyer(s.app);
    const { state, client } = chain();

    const first = expectStatus(await b.payFetch.pay(URL_PAID, undefined, { client }), 'pending');
    state.mined = 'reverted';
    const done = expectStatus(await b.payFetch.resume(first.pending, { ...FAST, client }), 'failed');
    expect(done.reconciliation).toMatchObject({ status: 'reverted', transaction: TX });
    expect(s.deliveries()).toBe(0);
    expectSamePayment(b);
  });

  it('a reported failure the chain does not show yet stays unknown, and a reported failure that settled on chain is settled', async () => {
    const fac = facilitator(['reverted']);
    const s = seller(fac.client);
    const b = buyer(s.app);
    const { state, client } = chain();
    const unconfirmed = expectStatus(await b.payFetch.pay(URL_PAID, undefined, { client }), 'unknown');
    expect(unconfirmed.pending.transaction).toBe(TX);

    state.mined = 'success';
    const b2 = buyer(seller(facilitator(['reverted']).client).app);
    const settled = expectStatus(await b2.payFetch.pay(URL_PAID, undefined, { client }), 'settled');
    expect(settled).toMatchObject({ delivered: false, evidence: 'chain', reconciliation: { status: 'confirmed' } });
  });

  it('a named transaction that pays the right amount for another authorization is not this payment: unknown while the authorization is unused', async () => {
    // The facilitator (or seller) names TX, which moved the price from the buyer to the seller, but
    // for an earlier payment: it consumed another nonce. This payment's authorization is unused and valid.
    const fac = facilitator(['reverted']);
    const b = buyer(seller(fac.client).app);
    const { state, client } = chain();
    state.mined = 'success';
    state.usesNonce = `0x${'22'.repeat(32)}`;
    const outcome = expectStatus(await b.payFetch.pay(URL_PAID, undefined, { client }), 'unknown');
    expect(outcome.reconciliation).toMatchObject({ status: 'mismatch', reason: 'authorization_not_used', transaction: TX });
    expect(outcome.reason).toMatch(/unused but valid until/);
    expectSamePayment(b);
  });

  it("a seller-supplied hash that does not match, with the authorization unused: resume ends unknown, never failed, and signs nothing new", async () => {
    // The 503 names TX (pending; x402 core retries a pending settle once); the re-presentation is refused. TX moved nothing for this payment.
    const fac = facilitator(['pending', 'pending', 'reject']);
    const b = buyer(seller(fac.client).app);
    const { state, client } = chain();
    const first = expectStatus(await b.payFetch.pay(URL_PAID, undefined, { client }), 'pending');
    expect(first.pending.transaction).toBe(TX);
    state.mined = 'success';
    state.usesNonce = `0x${'22'.repeat(32)}`;
    const done = expectStatus(await b.payFetch.resume(first.pending, { ...FAST, client }), 'unknown');
    expect(done.reconciliation).toMatchObject({ status: 'mismatch', reason: 'authorization_not_used' });
    expect(done.reason).toMatch(/could still settle/);
    expectSamePayment(b);
  });

  it('a reverted transaction is failed only once the authorization is shown unused: used elsewhere is settled, unreadable is unknown', async () => {
    const { state, client } = chain();
    state.mined = 'reverted';
    state.authorizationUsed = false;
    const failed = expectStatus(await buyer(seller(facilitator(['reverted']).client).app).payFetch.pay(URL_PAID, undefined, { client }), 'failed');
    expect(failed.reason).toMatch(/authorization is unused/);

    state.authorizationUsed = true; // another transaction consumed it
    const settled = expectStatus(await buyer(seller(facilitator(['reverted']).client).app).payFetch.pay(URL_PAID, undefined, { client }), 'settled');
    expect(settled).toMatchObject({ evidence: 'authorization', delivered: false, reconciliation: { status: 'reverted' } });

    state.authorizationUsed = 'error';
    const unread = expectStatus(await buyer(seller(facilitator(['reverted']).client).app).payFetch.pay(URL_PAID, undefined, { client }), 'unknown');
    expect(unread.reason).toMatch(/could not be checked/);
  });

  it("settle: 'after' pending: delivered and pending, not replayable; resume asks the chain and never sends the payment again", async () => {
    const fac = facilitator(['pending']);
    // As the Radius facilitator does: /verify refuses an authorization once its transaction mined.
    const { state, client } = chain();
    fac.client.verify = async () => (state.mined ? { isValid: false, invalidReason: 'nonce_used', payer: BUYER.address } : { isValid: true, payer: BUYER.address });
    const s = seller(fac.client, 'after');
    const b = buyer(s.app);
    const first = expectStatus(await b.payFetch.pay(URL_PAID), 'pending');
    expect(first.delivered).toBe(true);
    expect(await first.response!.json()).toMatchObject({ report: 'CONTENT' });
    expect(first.pending).toMatchObject({ replayable: false, transaction: TX });

    // Not mined yet: still pending (the authorization is unused but valid), and nothing was sent.
    const waiting = expectStatus(await b.payFetch.resume(first.pending, { ...FAST, maxAttempts: 2, client }), 'pending');
    expect(waiting).toMatchObject({ delivered: true, pending: { replayable: false } });
    expect(b.paidRequests()).toBe(1);

    state.mined = 'success';
    const done = expectStatus(await b.payFetch.resume(waiting.pending, { ...FAST, client }), 'settled');
    expect(done).toMatchObject({ delivered: true, evidence: 'chain', reconciliation: { status: 'confirmed' } });
    expect(b.paidRequests()).toBe(1);
    expect(s.deliveries()).toBe(1);
    expect(fac.seen.settleCalls).toBe(2); // x402 core's own single re-presentation; the buyer sent nothing more
    expectSamePayment(b);
  });

  it("settle: 'after' pending that reverts: resume reports failed from the chain, without sending the payment again", async () => {
    const s = seller(facilitator(['pending']).client, 'after');
    const b = buyer(s.app);
    const { state, client } = chain();
    const first = expectStatus(await b.payFetch.pay(URL_PAID), 'pending');
    state.mined = 'reverted';
    expectStatus(await b.payFetch.resume(first.pending, { ...FAST, client }), 'failed');
    expect(b.paidRequests()).toBe(1);
  });

  it("settle: 'after' unknown: delivered, not replayable; a used authorization settles it", async () => {
    const s = seller(facilitator(['hang']).client, 'after');
    const pendings: PendingPayment[] = [];
    const b = buyer(s.app, { onPaymentPending: (p) => pendings.push(p) });
    const res = await b.payFetch(URL_PAID);
    expect(await res.json()).toMatchObject({ report: 'CONTENT' });
    expect(pendings).toMatchObject([{ status: 'unknown', replayable: false }]);
    const { state, client } = chain();
    state.authorizationUsed = true;
    const done = expectStatus(await b.payFetch.resume(pendings[0], { ...FAST, client }), 'settled');
    expect(done).toMatchObject({ delivered: true, evidence: 'authorization' });
    expect(b.paidRequests()).toBe(1);
  });

  it("settle: 'before' keeps the 503 and the retry: resume presents the same payment again", async () => {
    const fac = facilitator(['pending', 'pending', 'success']);
    const s = seller(fac.client, 'before');
    const b = buyer(s.app);
    const first = expectStatus(await b.payFetch.pay(URL_PAID), 'pending');
    expect(first.response?.status).toBe(503);
    expect(first.delivered).toBeUndefined();
    expect(first.pending.replayable).toBeUndefined();
    const done = expectStatus(await b.payFetch.resume(first.pending, { ...FAST, client: chain().client }), 'settled');
    expect(done).toMatchObject({ delivered: true, evidence: 'receipt' });
    expect(b.paidRequests()).toBe(2);
    expect(s.deliveries()).toBe(1);
    expectSamePayment(b);
  });

  it("settle: 'before' (x402) never calls /verify, so a re-presentation after the transaction mined still reaches /settle", async () => {
    // x402 core settles 'before' payments in its upfront flow: /settle only. A facilitator whose /verify
    // refuses a used nonce therefore cannot turn the retry into a 402.
    const fac = facilitator(['pending', 'pending', 'success']);
    const { state, client } = chain();
    fac.client.verify = async () => {
      fac.seen.verifyCalls++;
      return state.mined ? { isValid: false, invalidReason: 'nonce_used', payer: BUYER.address } : { isValid: true, payer: BUYER.address };
    };
    const s = seller(fac.client, 'before');
    const b = buyer(s.app);
    const first = expectStatus(await b.payFetch.pay(URL_PAID), 'pending');
    state.mined = 'success';
    const done = expectStatus(await b.payFetch.resume(first.pending, { ...FAST, client }), 'settled');
    expect(done).toMatchObject({ delivered: true, evidence: 'receipt' });
    expect(fac.seen.verifyCalls).toBe(0);
    expect(s.deliveries()).toBe(1);
    expectSamePayment(b);
  });

  it('replays the original method and body', async () => {
    const s = seller(facilitator(['success']).client);
    const b = buyer(s.app, { lose: (n) => n === 1 });
    const first = expectStatus(await b.payFetch.pay(URL_PAID, { method: 'POST', body: 'query=1', headers: { 'content-type': 'text/plain' } }), 'unknown');
    expect(first.pending.request).toMatchObject({ method: 'POST', url: URL_PAID });
    const done = expectStatus(await b.payFetch.resume(first.pending, FAST), 'settled');
    expect(await done.response!.json()).toEqual({ report: 'CONTENT', body: 'query=1' });
  });

  it('the attempt timeout covers the answer, not the delivered body: a slow body after fast headers is read in full', async () => {
    const fac = facilitator(['pending', 'pending', 'success']);
    const shop = seller(fac.client);
    // A real HTTP server and Node's fetch: headers at once, the paid body 300 ms later.
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers.set(k, v);
      const answer = await shop.app(new Request(`http://${req.headers.host}${req.url}`, { method: req.method, headers, body: chunks.length ? Buffer.concat(chunks) : undefined }));
      const body = Buffer.from(await answer.arrayBuffer());
      res.writeHead(answer.status, Object.fromEntries(answer.headers));
      res.flushHeaders();
      if (answer.status === 200) await new Promise((r) => setTimeout(r, 300));
      res.end(body);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/report`;
      const payFetch = createRadiusFetch({ network: NETWORK, signer: BUYER, maxPerRequest: '0.01' });
      const first = expectStatus(await payFetch.pay(url), 'pending');
      const done = expectStatus(await payFetch.resume(first.pending, { ...FAST, attemptTimeoutMs: 100 }), 'settled');
      expect(done.delivered).toBe(true);
      expect(await done.response!.json()).toMatchObject({ report: 'CONTENT' });
    } finally {
      server.close();
    }
  });

  it('stops after maxAttempts while still pending, and never signs again', async () => {
    const fac = facilitator(['pending']);
    const s = seller(fac.client);
    const pendings: PendingPayment[] = [];
    const b = buyer(s.app, { onPaymentPending: (p) => pendings.push(p) });
    const first = expectStatus(await b.payFetch.pay(URL_PAID), 'pending');
    const out = expectStatus(await b.payFetch.resume(first.pending, { ...FAST, maxAttempts: 3, client: chain().client }), 'pending');
    expect(out.attempts).toBe(4);
    expect(out.pending.attempts).toBe(4);
    expect(b.paidRequests()).toBe(4);
    expect(pendings.map((p) => p.attempts)).toEqual([1, 4]); // handed over by pay(), then by resume() when it gave up
    expectSamePayment(b);
  });

  it('aborting the wait resolves with the pending payment, which can be resumed later', async () => {
    const fac = facilitator(['pending', 'pending', 'success']);
    const s = seller(fac.client);
    const b = buyer(s.app);
    const first = expectStatus(await b.payFetch.pay(URL_PAID), 'pending');
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 10);
    const aborted = expectStatus(await b.payFetch.resume(first.pending, { initialDelayMs: 60_000, maxDelayMs: 60_000, signal: controller.signal }), 'pending');
    expect(aborted.aborted).toBe(true);
    expect(b.paidRequests()).toBe(1); // aborting stopped the wait; it sent nothing and cancelled nothing

    const done = expectStatus(await b.payFetch.resume(aborted.pending, { ...FAST, client: chain().client }), 'settled');
    expect(done.delivered).toBe(true);
    expectSamePayment(b);
  });

  it('a seller that refuses the re-presented payment: the consumed authorization proves it settled', async () => {
    // The first settlement went through but the response was lost; the facilitator then refuses the
    // same authorization (nonce used) instead of answering idempotently.
    const fac = facilitator(['success', 'reject']);
    const s = seller(fac.client);
    const b = buyer(s.app, { lose: (n) => n === 1 });
    const { state, client } = chain();
    state.authorizationUsed = true;
    const first = expectStatus(await b.payFetch.pay(URL_PAID), 'unknown');
    const done = expectStatus(await b.payFetch.resume(first.pending, { ...FAST, client }), 'settled');
    expect(done).toMatchObject({ delivered: false, evidence: 'authorization' });
    expect(done.response?.status).toBe(402);
    expectSamePayment(b);
  });

  it('a refused re-presentation with an unused authorization: unknown until it expires, then failed', async () => {
    const fac = facilitator(['hang', 'reject']);
    const s = seller(fac.client);
    const b = buyer(s.app);
    const { client } = chain();
    const first = expectStatus(await b.payFetch.pay(URL_PAID), 'unknown');
    const stillValid = expectStatus(await b.payFetch.resume(first.pending, { ...FAST, client }), 'unknown');
    expect(stillValid.reason).toMatch(/unused but valid until/);
    expect(b.paidRequests()).toBe(2); // a refusal ends the attempts: presenting it again cannot help

    const expired: PendingPayment = { ...stillValid.pending, authorization: { ...stillValid.pending.authorization!, validBefore: Math.floor(Date.now() / 1000) - 3600 } };
    const done = expectStatus(await b.payFetch.resume(expired, { ...FAST, client }), 'failed');
    expect(done.reason).toMatch(/expired unused/);
    expectSamePayment(b);
  });

  it('the first answer is a rejection: rejected, nothing moved', async () => {
    const s = seller(facilitator(['reject']).client);
    const outcome = expectStatus(await buyer(s.app).payFetch.pay(URL_PAID), 'rejected');
    expect(outcome.response?.status).toBe(402);
    expect(outcome.reason).toMatch(/rejected/);
  });

  it('a resource without a price is not_required', async () => {
    const b = buyer(async () => Response.json({ free: true }));
    expect((await b.payFetch.pay('http://seller.test/free')).status).toBe('not_required');
    expect(b.signer.signTypedData).not.toHaveBeenCalled();
  });
});

describe('plain payFetch keeps its behaviour and hands over the pending payment', () => {
  it('returns the 503 response and calls onPaymentPending', async () => {
    const pendings: PendingPayment[] = [];
    const s = seller(facilitator(['pending', 'pending', 'success']).client);
    const b = buyer(s.app, { onPaymentPending: (p) => pendings.push(p) });
    const res = await b.payFetch(URL_PAID);
    expect(res.status).toBe(503);
    expect(pendings).toHaveLength(1);
    expect(pendings[0]).toMatchObject({ status: 'pending', transaction: TX });
    expect(Object.keys(pendings[0].paymentHeaders).map((k) => k.toLowerCase())).toEqual(['payment-signature']);
    const done = expectStatus(await b.payFetch.resume(pendings[0], { ...FAST, client: chain().client }), 'settled');
    expect(done.delivered).toBe(true);
    expectSamePayment(b);
  });

  it('still throws on a lost response, after handing over the record', async () => {
    const pendings: PendingPayment[] = [];
    const b = buyer(seller(facilitator(['success']).client).app, { lose: () => true, onPaymentPending: (p) => pendings.push(p) });
    await expect(b.payFetch(URL_PAID)).rejects.toThrow(TypeError);
    expect(pendings.map((p) => p.status)).toEqual(['unknown']);
  });

  it('a 402 carrying a pending receipt (upstream adapters) is payment_rejected with details.pending', async () => {
    // What x402 core answers through @x402/express & co.: a 402 whose PAYMENT-RESPONSE reports the pending settlement.
    const receipt = Buffer.from(JSON.stringify({ success: false, errorReason: 'settlement_pending', transaction: TX, network: NETWORK.network, payer: BUYER.address })).toString('base64');
    const s = seller(facilitator(['success']).client);
    const app = async (request: Request) => (request.headers.has('payment-signature') ? new Response('{}', { status: 402, headers: { 'PAYMENT-RESPONSE': receipt } }) : s.app(request));
    const b = buyer(app);
    const error = await b.payFetch(URL_PAID).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RadiusPaymentError);
    expect((error as RadiusPaymentError).code).toBe('payment_rejected');
    expect(((error as RadiusPaymentError).details as PaymentRejectedDetails).pending).toMatchObject({ status: 'pending', transaction: TX });
    expectStatus(await b.payFetch.pay(URL_PAID), 'pending');
  });

  it('keeps the body without onPaymentPending, so resuming details.pending re-sends the POST with it', async () => {
    const receipt = Buffer.from(JSON.stringify({ success: false, errorReason: 'settlement_pending', transaction: TX, network: NETWORK.network, payer: BUYER.address })).toString('base64');
    const s = seller(facilitator(['success']).client);
    let paid = 0;
    const app = async (request: Request) => (request.headers.has('payment-signature') && ++paid === 1 ? new Response('{}', { status: 402, headers: { 'PAYMENT-RESPONSE': receipt } }) : s.app(request));
    const b = buyer(app); // no onPaymentPending
    const error = (await b.payFetch(URL_PAID, { method: 'POST', body: 'query=1', headers: { 'content-type': 'text/plain' } }).catch((e: unknown) => e)) as RadiusPaymentError;
    const pending = (error.details as PaymentRejectedDetails).pending!;
    expect(pending.request.body).toEqual(new TextEncoder().encode('query=1'));
    const done = expectStatus(await b.payFetch.resume(pending, FAST), 'settled');
    expect(await done.response!.json()).toEqual({ report: 'CONTENT', body: 'query=1' });
    expectSamePayment(b);
  });
});

describe('upstream adapters', () => {
  it('@x402/express answers a pending settlement with 402 (x402 core); onSettlement still fires and the buyer still resumes', async () => {
    const { paymentMiddleware } = await import('@x402/express');
    const express = (await import('express')).default;
    const fac = facilitator(['pending', 'pending', 'success']);
    const outcomes: string[] = [];
    const radius = createRadiusServer({ network: NETWORK, facilitator: fac.client, settle: 'before', onSettlement: (o) => {
      outcomes.push(o.status);
    } });
    const app = express();
    app.use(paymentMiddleware(radius.routes({ payTo: PAY_TO, routes: { 'GET /api/report': '0.001' } }), radius.server));
    app.get('/api/report', (_req, res) => {
      res.json({ report: 'CONTENT' });
    });
    const server = app.listen(0);
    try {
      const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/report`;
      const b = buyer((request) => fetch(request));
      const first = expectStatus(await b.payFetch.pay(url), 'pending');
      expect(first.response?.status).toBe(402);
      expect(first.pending.transaction).toBe(TX);
      const done = expectStatus(await b.payFetch.resume(first.pending, { ...FAST, client: chain().client }), 'settled');
      expect(await done.response!.json()).toEqual({ report: 'CONTENT' });
      expect(outcomes).toEqual(['pending', 'settled']);
      expectSamePayment(b);
    } finally {
      server.close();
    }
  });
});

// -- MPP -----------------------------------------------------------------------------------------

describe('MPP: a pending or unknown settlement does not leave the buyer charged with nothing', () => {
  const SECRET = 'mpp-test-secret-0123456789abcdefghijklmnop';

  /** The stub facilitator, with a `/verify` that refuses a used nonce once the transaction mined, as the Radius facilitator does. */
  function radiusLike(steps: Step[], state: { mined?: string }) {
    const fac = facilitator(steps);
    fac.client.verify = async () => {
      fac.seen.verifyCalls++;
      return state.mined ? { isValid: false, invalidReason: 'invalid_exact_evm_payload_authorization_nonce', invalidMessage: 'Authorization nonce already used', payer: BUYER.address } : { isValid: true, payer: BUYER.address };
    };
    return fac;
  }

  function mppSeller(fac: FacilitatorClient, settle: 'before' | 'after') {
    let deliveries = 0;
    const outcomes: SettlementOutcome[] = [];
    const pay = radiusPayments({ network: NETWORK, facilitator: fac, settle, settlementRetryAfter: 0, payTo: PAY_TO, routes: { 'GET /api/report': '0.001' }, mpp: { secretKey: SECRET }, onSettlement: (o) => void outcomes.push(o) });
    const app = pay.wrap(async () => {
      deliveries++;
      return Response.json({ report: 'CONTENT' });
    });
    return { app, outcomes, deliveries: () => deliveries };
  }

  function mppBuyer(app: (r: Request) => Promise<Response>) {
    const credentials: string[] = [];
    const signer = { address: BUYER.address, signTypedData: vi.fn((args: Parameters<typeof BUYER.signTypedData>[0]) => BUYER.signTypedData(args)) };
    const payFetch = createRadiusFetch({
      network: NETWORK,
      signer,
      maxPerRequest: '0.01',
      protocols: ['mpp'],
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        const auth = request.headers.get('authorization');
        if (auth) credentials.push(auth);
        return app(request);
      }) as typeof fetch,
    });
    return { payFetch, signer, credentials };
  }

  it("settle: 'before': the same credential, presented again after the transaction mined, skips /verify and settles", async () => {
    const { state, client } = chain();
    const fac = radiusLike(['pending', 'success'], state);
    const s = mppSeller(fac.client, 'before');
    const b = mppBuyer(s.app);
    const first = expectStatus(await b.payFetch.pay(URL_PAID, undefined, { client }), 'pending');
    expect(first.response?.status).toBe(503);
    expect(first.offer.protocol).toBe('mpp');

    state.mined = 'success'; // from here the facilitator's /verify refuses the nonce
    const done = expectStatus(await b.payFetch.resume(first.pending, { ...FAST, client }), 'settled');
    expect(done).toMatchObject({ delivered: true, evidence: 'receipt', receipt: { protocol: 'mpp', transaction: TX } });
    expect(await done.response!.json()).toMatchObject({ report: 'CONTENT' });
    expect(fac.seen.verifyCalls).toBe(1); // the first presentation only
    expect(fac.seen.settleCalls).toBe(2);
    expect(s.deliveries()).toBe(1);
    expect(s.outcomes.map((o) => o.status)).toEqual(['pending', 'settled']);
    expect(b.signer.signTypedData).toHaveBeenCalledTimes(1);
    expect(new Set(b.credentials).size).toBe(1);
  });

  it("settle: 'before': a credential that was never left unsettled is still verified", async () => {
    const { state, client } = chain();
    state.mined = 'success';
    const fac = radiusLike(['success'], state);
    const outcome = expectStatus(await mppBuyer(mppSeller(fac.client, 'before').app).payFetch.pay(URL_PAID, undefined, { client }), 'rejected');
    expect(outcome.response?.status).toBe(402);
    expect(fac.seen.verifyCalls).toBe(1);
    expect(fac.seen.settleCalls).toBe(0);
  });

  it("settle: 'after': a pending settlement delivers the handler's response with an unsettled PAYMENT-RESPONSE and no Payment-Receipt", async () => {
    const { state, client } = chain();
    const fac = radiusLike(['pending'], state);
    const s = mppSeller(fac.client, 'after');
    const b = mppBuyer(s.app);
    const first = expectStatus(await b.payFetch.pay(URL_PAID, undefined, { client }), 'pending');
    expect(first).toMatchObject({ delivered: true, pending: { replayable: false, transaction: TX } });
    expect(first.response?.status).toBe(200);
    expect(first.response?.headers.get('payment-receipt')).toBeNull();
    expect(getPaymentReceipt(first.response!, NETWORK)).toMatchObject({ success: false, errorReason: 'settlement_pending', transaction: TX });
    expect(first.response?.headers.get('cache-control')).toBe('no-store');
    expect(await first.response!.json()).toMatchObject({ report: 'CONTENT' });

    state.mined = 'success';
    const done = expectStatus(await b.payFetch.resume(first.pending, { ...FAST, client }), 'settled');
    expect(done).toMatchObject({ delivered: true, evidence: 'chain', reconciliation: { status: 'confirmed' } });
    expect(b.credentials).toHaveLength(1); // resume asked the chain; the credential was never sent again
    expect(s.deliveries()).toBe(1);
  });

  it("settle: 'after': a settle with no facilitator answer delivers with a settlement_unknown PAYMENT-RESPONSE", async () => {
    const { state, client } = chain();
    const s = mppSeller(radiusLike(['hang'], state).client, 'after');
    const b = mppBuyer(s.app);
    const first = expectStatus(await b.payFetch.pay(URL_PAID, undefined, { client }), 'unknown');
    expect(first).toMatchObject({ delivered: true, pending: { replayable: false } });
    expect(getPaymentReceipt(first.response!, NETWORK)).toMatchObject({ success: false, errorReason: 'settlement_unknown' });
    expect(s.outcomes.map((o) => o.status)).toEqual(['unknown']);
    state.authorizationUsed = true;
    expect(await b.payFetch.resume(first.pending, { ...FAST, client })).toMatchObject({ status: 'settled', delivered: true, evidence: 'authorization' });
    expect(b.credentials).toHaveLength(1);
  });
});
