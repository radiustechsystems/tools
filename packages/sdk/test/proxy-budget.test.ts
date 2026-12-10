/**
 * The proxy signer under an owner-locked budget (ENG-2468, finishing ENG-2958): each signing
 * request carries a reservationId and the offer's host and decimals; refusals surface as
 * `RadiusPaymentError('budget_refused')` before any payment header is sent; allowed signatures
 * report the remaining budget. The proxy is the in-process reference proxy running the same
 * `radius-sdk/budget` gate as the Worker.
 */
import { describe, expect, it } from 'vitest';
import { parseUnits, type Address } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import * as budget from '../src/budget/index.js';
import { createRadiusFetch, RadiusPaymentError } from '../src/client/index.js';
import { proxySigner, proxySignerEnv, type BudgetRefusalDetails, type BudgetReport } from '../src/signers/proxy.js';
import { resolveNetwork } from '../src/networks.js';
// @ts-expect-error plain ESM helper shared with the CLI tests and the demo
import { createReferenceProxy } from '../../../scripts/budget/reference-proxy.mjs';

const NETWORK = resolveNetwork('testnet', { rpcUrl: 'http://127.0.0.1:1' });
const CAIP2 = `eip155:${NETWORK.chain.id}`;
const { address: TOKEN, decimals: DECIMALS } = NETWORK.asset;
const DOMAIN = { name: 'Test Budget Grants' };
const ALIAS = 'agent0-main';
const AGENT_TOKEN = 'agent-token';
const SELLER = '0x5e11e50000000000000000000000000000000001' as Address;
const STRANGER = '0x5e11e50000000000000000000000000000000bad' as Address;
const RESOURCE_URL = 'https://api.seller.test/report';

const owner = privateKeyToAccount(generatePrivateKey());
const wallet = privateKeyToAccount(generatePrivateKey());

const b64 = (v: unknown) => Buffer.from(JSON.stringify(v), 'utf8').toString('base64');
const usd = (d: string) => parseUnits(d, DECIMALS).toString();

function seller(price: string, payTo: Address = SELLER, url = RESOURCE_URL) {
  const paid: Request[] = [];
  const challenge = {
    x402Version: 2,
    resource: { url, description: 'report' },
    accepts: [{ scheme: 'exact', network: CAIP2, asset: TOKEN, payTo, amount: usd(price), maxTimeoutSeconds: 120, extra: { name: NETWORK.asset.name, version: NETWORK.asset.version, assetTransferMethod: 'eip3009' } }],
  };
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    if (req.headers.has('payment-signature')) {
      paid.push(req);
      return Response.json({ ok: true });
    }
    return new Response(null, { status: 402, headers: { 'PAYMENT-REQUIRED': b64(challenge) } });
  }) as typeof fetch;
  return { fetch, paid };
}

async function setup(grant: Partial<budget.SpendingGrant> = {}) {
  const proxy = createReferenceProxy(budget, { agents: { [ALIAS]: { account: wallet, owner: owner.address } }, agentToken: AGENT_TOKEN, domain: DOMAIN });
  const g: budget.SpendingGrant = {
    grantId: 'g-1',
    version: 1,
    owner: owner.address,
    agent: ALIAS,
    currency: 'USD',
    totalLimit: '0.10',
    perPaymentLimit: '0.05',
    allow: { payTo: [SELLER], hosts: ['api.seller.test'], networks: [CAIP2], assets: [{ network: CAIP2, token: TOKEN, decimals: DECIMALS }] },
    nonce: '1',
    ...grant,
  };
  const signature = await owner.signTypedData(budget.grantTypedData(g, DOMAIN));
  const put = await proxy.fetch(`${proxy.url}/grants`, { method: 'PUT', body: JSON.stringify({ grant: g, signature }) });
  expect(put.status).toBe(200);
  const reports: BudgetReport[] = [];
  const signer = await proxySigner({ url: proxy.url, alias: ALIAS, token: AGENT_TOKEN, fetch: proxy.fetch, onBudget: (r) => reports.push(r) });
  return { proxy, signer, reports };
}

const refused = (p: Promise<unknown>, reason: string) =>
  expect(p).rejects.toSatisfy((e: unknown) => e instanceof RadiusPaymentError && e.code === 'budget_refused' && (e.details as BudgetRefusalDetails).reason === reason);

describe('proxy signer with an owner-locked budget', () => {
  it('pays until the cap, then refuses with budget_refused before any payment is sent', async () => {
    const { proxy, signer, reports } = await setup();
    const shop = seller('0.04');
    const payFetch = createRadiusFetch({ network: NETWORK, signer, maxPerRequest: '$1', fetch: shop.fetch, onPaymentRequired: signer.observeOffer });
    expect((await payFetch(RESOURCE_URL)).status).toBe(200);
    expect((await payFetch(RESOURCE_URL)).status).toBe(200);
    expect(signer.lastBudget()).toMatchObject({ grantId: 'g-1', remainingUsd: '0.02' });
    await refused(payFetch(RESOURCE_URL), 'over_total');
    expect(shop.paid).toHaveLength(2);
    expect(reports.map((r) => r.remainingUsd)).toEqual(['0.06', '0.02']);

    // Every signing request carried its own reservationId, the host and the decimals.
    const signs = proxy.calls.filter((c: { path: string }) => c.path.endsWith('/sign-typed-data'));
    expect(signs).toHaveLength(3);
    const ids = signs.map((c: { body: { budget: { reservationId: string } } }) => c.body.budget.reservationId);
    expect(new Set(ids).size).toBe(3);
    expect(signs[0].body.budget).toMatchObject({ host: 'api.seller.test', decimals: DECIMALS });
  });

  it('the refusal carries the reason code, remaining budget and grant id', async () => {
    const { signer } = await setup();
    const payFetch = createRadiusFetch({ network: NETWORK, signer, maxPerRequest: '$1', fetch: seller('0.06').fetch, onPaymentRequired: signer.observeOffer });
    const err = await payFetch(RESOURCE_URL).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RadiusPaymentError);
    expect((err as RadiusPaymentError).code).toBe('budget_refused');
    expect((err as RadiusPaymentError).details).toMatchObject({ reason: 'over_per_payment', remainingUsd: '0.10', grantId: 'g-1', status: 403, code: 'BUDGET_REFUSED' });
  });

  it('refuses a recipient off the allowlist and a host the grant does not list', async () => {
    const { signer } = await setup();
    const offList = createRadiusFetch({ network: NETWORK, signer, maxPerRequest: '$1', fetch: seller('0.01', STRANGER).fetch, onPaymentRequired: signer.observeOffer });
    await refused(offList(RESOURCE_URL), 'recipient_not_allowed');
    const otherHost = 'https://elsewhere.test/r';
    const wrongHost = createRadiusFetch({ network: NETWORK, signer, maxPerRequest: '$1', fetch: seller('0.01', SELLER, otherHost).fetch, onPaymentRequired: signer.observeOffer });
    await refused(wrongHost(otherHost), 'host_not_allowed');
  });

  it('takes the host from the URL the agent fetched, not the resource.url the seller writes', async () => {
    const { signer } = await setup();
    // The 402 claims the allowed host, but the agent fetched another site.
    const spoof = seller('0.01', SELLER, RESOURCE_URL);
    const payFetch = createRadiusFetch({ network: NETWORK, signer, maxPerRequest: '$1', fetch: spoof.fetch, onPaymentRequired: signer.observeOffer });
    await refused(payFetch('https://evil.test/anything'), 'host_not_allowed');
    expect(spoof.paid).toHaveLength(0);
  });

  it('without observeOffer the proxy has no host, and a grant that lists hosts refuses', async () => {
    const { signer } = await setup();
    const payFetch = createRadiusFetch({ network: NETWORK, signer, maxPerRequest: '$1', fetch: seller('0.01').fetch });
    await refused(payFetch(RESOURCE_URL), 'host_not_allowed');
  });

  it('budget() reads the active grant and remaining budget', async () => {
    const { signer } = await setup();
    const v = await signer.budget();
    expect(v).toMatchObject({ remainingUsd: '0.10', revoked: false, grant: { grantId: 'g-1', totalLimit: '0.10' } });
  });

  it('raw hash and transaction signing are refused for a budgeted agent', async () => {
    const { signer } = await setup();
    await refused(signer.signHash(`0x${'11'.repeat(32)}`), 'operation_not_allowed');
  });
});

describe('a grant cannot be carried to another deployment by the agent', () => {
  it('nothing the agent credential can read includes the owner signature', async () => {
    const { proxy, signer } = await setup();
    const viaBudget = JSON.stringify(await signer.budget());
    const viaGrant = await (await proxy.fetch(`${proxy.url}/grants/g-1`, { headers: { authorization: `Bearer ${AGENT_TOKEN}` } })).text();
    const stored = (await proxy.store.getGrant('g-1')).signature;
    expect(viaBudget).not.toContain(stored);
    expect(viaGrant).not.toContain(stored);
    // With the signature, the same grant installs on a second proxy that shares the domain name,
    // owner and alias: that is why the agent must never see it, and why domain names are per deployment.
    const other = createReferenceProxy(budget, { agents: { [ALIAS]: { account: wallet, owner: owner.address } }, agentToken: 'other', domain: DOMAIN });
    const replay = await other.fetch(`${other.url}/grants`, { method: 'PUT', body: JSON.stringify({ grant: JSON.parse(viaBudget).grant, signature: stored }) });
    expect(replay.status).toBe(200);
    const elsewhere = createReferenceProxy(budget, { agents: { [ALIAS]: { account: wallet, owner: owner.address } }, agentToken: 'other', domain: { name: 'Another Deployment' } });
    const refused = await elsewhere.fetch(`${elsewhere.url}/grants`, { method: 'PUT', body: JSON.stringify({ grant: JSON.parse(viaBudget).grant, signature: stored }) });
    expect(refused.status).toBe(403);
  });
});

describe('a provider outage does not burn budget', () => {
  it('a failed signature returns the reservation; the retry pays', async () => {
    let fail = true;
    const proxy = createReferenceProxy(budget, {
      agents: { [ALIAS]: { account: wallet, owner: owner.address } },
      agentToken: AGENT_TOKEN,
      domain: DOMAIN,
      signTypedData: async (td: never) => {
        if (fail) throw new Error('provider 502');
        return wallet.signTypedData(td);
      },
    });
    const g: budget.SpendingGrant = { grantId: 'g-1', version: 1, owner: owner.address, agent: ALIAS, currency: 'USD', totalLimit: '0.05', perPaymentLimit: '0.05', allow: { payTo: [SELLER], hosts: [], networks: [CAIP2], assets: [{ network: CAIP2, token: TOKEN, decimals: DECIMALS }] }, nonce: '1' };
    await proxy.fetch(`${proxy.url}/grants`, { method: 'PUT', body: JSON.stringify({ grant: g, signature: await owner.signTypedData(budget.grantTypedData(g, DOMAIN)) }) });
    const signer = await proxySigner({ url: proxy.url, alias: ALIAS, token: AGENT_TOKEN, fetch: proxy.fetch });
    const payFetch = createRadiusFetch({ network: NETWORK, signer, maxPerRequest: '$1', fetch: seller('0.04').fetch, onPaymentRequired: signer.observeOffer });
    // Three outages in a row: with a 0.05 cap and 0.04 per call, even one stuck reservation would block the retry.
    for (let i = 0; i < 3; i++) await expect(payFetch(RESOURCE_URL)).rejects.toMatchObject({ code: 'signer_unavailable' });
    expect((await signer.budget())?.remainingUsd).toBe('0.05');
    fail = false;
    expect((await payFetch(RESOURCE_URL)).status).toBe(200);
    expect(signer.lastBudget()?.remainingUsd).toBe('0.01');
  });
});

describe('proxySignerEnv', () => {
  it('prefers RADIUS_WALLET_PROXY_AGENT_TOKEN and falls back to RADIUS_WALLET_PROXY_TOKEN', () => {
    const base = { RADIUS_WALLET_PROXY_URL: 'https://p.test', RADIUS_WALLET_ALIAS: ALIAS };
    expect(proxySignerEnv({ ...base, RADIUS_WALLET_PROXY_AGENT_TOKEN: 'a', RADIUS_WALLET_PROXY_TOKEN: 'b' }).token).toBe('a');
    expect(proxySignerEnv({ ...base, RADIUS_WALLET_PROXY_TOKEN: 'b' }).token).toBe('b');
  });
});
