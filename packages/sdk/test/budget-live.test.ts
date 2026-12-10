/**
 * Optional live test (ENG-2468): on Radius testnet, a ten-cent owner grant lets the agent pay a
 * docs.radiustech.xyz endpoint until the cap, then the proxy refuses before any transaction is
 * sent. Skipped unless RADIUS_BUDGET_LIVE_TEST=1 and every live-only variable is set; it spends
 * testnet funds from the agent key, so run it only when a person asks for it. Having the
 * variables in the environment is not enough: the opt-in flag keeps a routine `pnpm test` free.
 *
 *   RADIUS_BUDGET_LIVE_TEST=1 RADIUS_TESTNET_RPC_URL=… RADIUS_TESTNET_ASSET=0x… RADIUS_TESTNET_PAY_TO=0x… \
 *   RADIUS_TESTNET_NETWORK=eip155:… RADIUS_TESTNET_OWNER_PRIVATE_KEY=0x… \
 *   RADIUS_TESTNET_AGENT_PRIVATE_KEY=0x… [RADIUS_TESTNET_PAY_URL=https://docs.radiustech.xyz/…] \
 *   npx vitest run test/budget-live.test.ts
 *
 * The wallet proxy here is the in-process reference proxy (same gate as the Worker) holding the
 * agent key; the seller is real. RADIUS_TESTNET_PAY_TO must be the endpoint's payTo.
 */
import { describe, expect, it } from 'vitest';
import { createPublicClient, erc20Abi, http, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import * as budget from '../src/budget/index.js';
import { createRadiusFetch, RadiusPaymentError } from '../src/client/index.js';
import { proxySigner, type BudgetRefusalDetails } from '../src/signers/proxy.js';
import { resolveNetwork } from '../src/networks.js';
// @ts-expect-error plain ESM helper
import { createReferenceProxy } from '../../../scripts/budget/reference-proxy.mjs';

const env = process.env;
const LIVE = ['RADIUS_TESTNET_RPC_URL', 'RADIUS_TESTNET_ASSET', 'RADIUS_TESTNET_PAY_TO', 'RADIUS_TESTNET_NETWORK', 'RADIUS_TESTNET_OWNER_PRIVATE_KEY', 'RADIUS_TESTNET_AGENT_PRIVATE_KEY'];
const run = env.RADIUS_BUDGET_LIVE_TEST === '1' && LIVE.every((k) => env[k]) ? describe : describe.skip;

run('live: owner-locked budget on Radius testnet', () => {
  it('pays until the ten-cent cap, then refuses before sending anything', async () => {
    const rpcUrl = env.RADIUS_TESTNET_RPC_URL!;
    const asset = env.RADIUS_TESTNET_ASSET as Address;
    const caip2 = env.RADIUS_TESTNET_NETWORK!;
    const payUrl = env.RADIUS_TESTNET_PAY_URL ?? 'https://docs.radiustech.xyz/api/try/hello';
    const network = resolveNetwork('testnet', { rpcUrl, asset: { address: asset } });
    expect(`eip155:${network.chain.id}`).toBe(caip2);
    // Decimals from the chain, not assumed.
    const decimals = await createPublicClient({ transport: http(rpcUrl) }).readContract({ address: asset, abi: erc20Abi, functionName: 'decimals' });

    const owner = privateKeyToAccount(env.RADIUS_TESTNET_OWNER_PRIVATE_KEY as Hex);
    const agent = privateKeyToAccount(env.RADIUS_TESTNET_AGENT_PRIVATE_KEY as Hex);
    const domain = { name: 'Radius Budget Live Test' };
    const proxy = createReferenceProxy(budget, { agents: { agent: { account: agent, owner: owner.address } }, agentToken: 't', domain });
    const grant: budget.SpendingGrant = {
      grantId: `live-${Date.now()}`,
      version: 1,
      owner: owner.address,
      agent: 'agent',
      currency: 'USD',
      totalLimit: '0.10',
      perPaymentLimit: '0.10',
      allow: { payTo: [env.RADIUS_TESTNET_PAY_TO as Address], hosts: [new URL(payUrl).hostname], networks: [caip2], assets: [{ network: caip2, token: asset, decimals }] },
      nonce: '1',
    };
    const put = await proxy.fetch(`${proxy.url}/grants`, { method: 'PUT', body: JSON.stringify({ grant, signature: await owner.signTypedData(budget.grantTypedData(grant, domain)) }) });
    expect(put.status).toBe(200);

    const signer = await proxySigner({ url: proxy.url, alias: 'agent', token: 't', fetch: proxy.fetch });
    let paidRequests = 0;
    const counting: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      if (req.headers.has('payment-signature') || req.headers.has('x-payment')) paidRequests += 1;
      return fetch(req);
    };
    const payFetch = createRadiusFetch({ network, signer, maxPerRequest: '$0.10', fetch: counting, onPaymentRequired: signer.observeOffer });

    let refusal: RadiusPaymentError | undefined;
    let paid = 0;
    for (let i = 0; i < 200 && !refusal; i++) {
      try {
        const res = await payFetch(payUrl);
        expect(res.status).toBeLessThan(400);
        paid += 1;
      } catch (e) {
        if (e instanceof RadiusPaymentError && e.code === 'budget_refused') refusal = e;
        else throw e;
      }
    }
    expect(refusal, 'the cap was never reached').toBeDefined();
    expect(['over_total', 'over_per_payment']).toContain((refusal!.details as BudgetRefusalDetails).reason);
    const before = paidRequests;
    await expect(payFetch(payUrl)).rejects.toMatchObject({ code: 'budget_refused' });
    expect(paidRequests).toBe(before); // refused before any payment header (or transaction) went out
    const v = await proxy.gate.activeGrant('agent');
    expect(budget.parseUsd(v.totals.spentUsd) + budget.parseUsd(v.totals.reservedUsd)).toBeLessThanOrEqual(budget.parseUsd('0.10'));
    console.log(`live: ${paid} payments settled, then refused (${(refusal!.details as BudgetRefusalDetails).reason}); reserved ${v.totals.reservedUsd} USD of 0.10 USD, ${v.remainingUsd} USD left; payment headers sent: ${paidRequests}`);
  }, 600_000);
});
