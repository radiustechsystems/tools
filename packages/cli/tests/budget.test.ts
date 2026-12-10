/**
 * `radius-cli budget` and `wallet pay` under an owner-locked budget (ENG-2468, ENG-2958). The
 * wallet proxy is the in-process reference proxy running the radius-sdk/budget gate; the seller
 * and the RPC are stubs on the global fetch. No network, no funded wallet.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { parseUnits, toHex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import * as budget from 'radius-sdk/budget';
import { resolveNetwork } from 'radius-sdk';
// @ts-expect-error plain ESM helper shared with the SDK tests and the demo
import { createReferenceProxy } from '../../../scripts/budget/reference-proxy.mjs';

process.env.RADIUS_HOME = mkdtempSync(join(tmpdir(), 'radius-cli-budget-'));
const { registerWallet } = await import('../src/commands/wallet.js');
const { registerBudget, setBudgetFetch } = await import('../src/commands/budget.js');
const { resetProxySigner, requireAccount } = await import('../src/lib/account.js');
const { configPath, resolveConfig } = await import('../src/lib/config.js');

const RPC = 'http://rpc.test';
const NETWORK = resolveNetwork('testnet', { rpcUrl: RPC });
const CAIP2 = `eip155:${NETWORK.chain.id}`;
const DOMAIN_NAME = 'Test Budget Grants';
const PROXY_URL = 'https://wallet-proxy.test';
const ALIAS = 'agent0-main';
const AGENT_TOKEN = 'agent-token';
const SELLER = '0x5e11e50000000000000000000000000000000001';
const SELLER_URL = 'https://api.seller.test/report';

const ownerKey = generatePrivateKey();
const owner = privateKeyToAccount(ownerKey);
const wallet = privateKeyToAccount(generatePrivateKey());

let proxy: ReturnType<typeof createReferenceProxy>;
let out: string[];
let err: string[];

function program(): Command {
  const p = new Command();
  p.exitOverride();
  p.option('--network <name>').option('--rpc-url <url>').option('--private-key <hex>').option('--sbc <address>').option('--rusd <address>').option('--json');
  registerWallet(p);
  registerBudget(p);
  return p;
}
const run = (...args: string[]) => program().parseAsync(['node', 'radius-cli', '--network', 'testnet', '--rpc-url', RPC, ...args]);

function sellerChallenge(price: string) {
  return {
    x402Version: 2,
    resource: { url: SELLER_URL, description: 'report' },
    accepts: [{ scheme: 'exact', network: CAIP2, asset: NETWORK.asset.address, payTo: SELLER, amount: parseUnits(price, NETWORK.asset.decimals).toString(), maxTimeoutSeconds: 120, extra: { name: NETWORK.asset.name, version: NETWORK.asset.version, assetTransferMethod: 'eip3009' } }],
  };
}

const ownerEnv = () => {
  vi.stubEnv('RADIUS_WALLET', 'keystore');
  vi.stubEnv('RADIUS_WALLET_PROXY_AGENT_TOKEN', '');
  vi.stubEnv('RADIUS_WALLET_PROXY_TOKEN', '');
  vi.stubEnv('RADIUS_OWNER_PRIVATE_KEY', ownerKey);
  vi.stubEnv('RADIUS_WALLET_PROXY_URL', PROXY_URL);
  vi.stubEnv('RADIUS_BUDGET_TYPED_DATA_DOMAIN_NAME', DOMAIN_NAME);
};
const agentEnv = () => {
  vi.stubEnv('RADIUS_OWNER_PRIVATE_KEY', '');
  vi.stubEnv('RADIUS_WALLET', 'proxy');
  vi.stubEnv('RADIUS_WALLET_PROXY_URL', PROXY_URL);
  vi.stubEnv('RADIUS_WALLET_ALIAS', ALIAS);
  vi.stubEnv('RADIUS_WALLET_PROXY_AGENT_TOKEN', AGENT_TOKEN);
  vi.stubEnv('RADIUS_BUDGET_TYPED_DATA_DOMAIN_NAME', DOMAIN_NAME);
  resetProxySigner();
};

beforeEach(() => {
  proxy = createReferenceProxy(budget, { agents: { [ALIAS]: { account: wallet, owner: owner.address } }, agentToken: AGENT_TOKEN, domain: { name: DOMAIN_NAME }, url: PROXY_URL });
  setBudgetFetch(proxy.fetch);
  out = [];
  err = [];
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => void out.push(a.join(' ')));
  vi.spyOn(process.stdout, 'write').mockImplementation((() => true) as typeof process.stdout.write);
  vi.spyOn(process.stderr, 'write').mockImplementation(((s: string) => (err.push(String(s)), true)) as typeof process.stderr.write);
  const price = '0.04';
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const req = new Request(input as RequestInfo, init);
    const url = new URL(req.url);
    if (url.origin === PROXY_URL) return proxy.fetch(req);
    if (url.origin === RPC) {
      const body = JSON.parse(await req.text()) as { id: number; method: string } | { id: number; method: string }[];
      const answer = (c: { id: number; method: string }) =>
        c.method === 'eth_chainId' ? { jsonrpc: '2.0', id: c.id, result: toHex(NETWORK.chain.id) } : { jsonrpc: '2.0', id: c.id, result: toHex(10n ** 24n, { size: 32 }) };
      return Response.json(Array.isArray(body) ? body.map(answer) : answer(body));
    }
    if (url.href === SELLER_URL) {
      if (req.headers.has('payment-signature')) return Response.json({ ok: true });
      return new Response('{}', { status: 402, headers: { 'PAYMENT-REQUIRED': Buffer.from(JSON.stringify(sellerChallenge(price))).toString('base64'), 'content-type': 'application/json' } });
    }
    throw new Error(`unexpected fetch ${req.url}`);
  });
  process.exitCode = 0;
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  resetProxySigner();
  process.exitCode = 0;
});

const grantArgs = ['budget', 'grant', '--agent', ALIAS, '--total', '0.10', '--per-payment', '0.05', '--allow-pay-to', SELLER, '--allow-host', 'api.seller.test', '--grant-id', 'g-cli', '--nonce', '1'];

describe('radius-cli budget', () => {
  it('grant signs with the owner key and installs on the proxy; show reads it back on the owner side', async () => {
    ownerEnv();
    await run(...grantArgs);
    expect(out.join('\n')).toMatch(/installed grant g-cli for agent0-main: 0.10 USD of 0.10 USD/);
    const installed = await proxy.gate.readGrant('g-cli');
    expect(installed?.grant).toMatchObject({ owner: owner.address, totalLimit: '0.10', allow: { networks: [CAIP2], assets: [{ network: CAIP2, decimals: NETWORK.asset.decimals }] } });
    out = [];
    await run('budget', 'show', 'g-cli');
    expect(out.join('\n')).toMatch(/remaining: +0.10 USD of 0.10 USD/);
  });

  it('refuses to load the owner key in a process that holds the agent credential', async () => {
    ownerEnv();
    vi.stubEnv('RADIUS_WALLET', 'proxy');
    await expect(run(...grantArgs)).rejects.toThrow(/refusing to load the owner key/);
    vi.stubEnv('RADIUS_WALLET', 'keystore');
    vi.stubEnv('RADIUS_WALLET_PROXY_AGENT_TOKEN', AGENT_TOKEN);
    await expect(run('budget', 'revoke', 'g-cli')).rejects.toThrow(/refusing to load the owner key/);
    expect(proxy.calls.filter((c: { path: string }) => c.path.startsWith('/grants'))).toHaveLength(0);
  });

  it('a Cloudflare Access credential, or wallet: proxy in the config file, also keeps the owner key out', async () => {
    ownerEnv();
    vi.stubEnv('CF_ACCESS_CLIENT_ID', 'id');
    await expect(run(...grantArgs)).rejects.toThrow(/refusing to load the owner key.*CF_ACCESS_CLIENT_ID/);
    vi.stubEnv('CF_ACCESS_CLIENT_ID', '');
    vi.stubEnv('CF_ACCESS_CLIENT_SECRET', 'secret');
    await expect(run(...grantArgs)).rejects.toThrow(/CF_ACCESS_CLIENT_SECRET/);
    vi.stubEnv('CF_ACCESS_CLIENT_SECRET', '');
    writeFileSync(configPath(), JSON.stringify({ wallet: 'proxy' }));
    try {
      vi.stubEnv('RADIUS_WALLET', 'keystore');
      await expect(run(...grantArgs)).rejects.toThrow(/wallet: proxy in /);
    } finally {
      rmSync(configPath(), { force: true });
    }
    expect(proxy.calls.filter((c: { path: string }) => c.path.startsWith('/grants'))).toHaveLength(0);
  });

  it('a dry-run update reads the installed grant, so its output keeps the allowlists', async () => {
    ownerEnv();
    await run(...grantArgs);
    out = [];
    await run('budget', 'grant', '--grant-id', 'g-cli', '--total', '0.20', '--dry-run');
    const printed = JSON.parse(out.join('\n')) as { grant: budget.SpendingGrant };
    expect(printed.grant).toMatchObject({ totalLimit: '0.20', perPaymentLimit: '0.05', allow: { hosts: ['api.seller.test'] } });
    expect(printed.grant.allow.payTo.map((p) => p.toLowerCase())).toEqual([SELLER]);
    // Nothing was installed by the dry run.
    expect((await proxy.gate.readGrant('g-cli'))?.grant.totalLimit).toBe('0.10');
  });

  it('refuses to load the agent credential while RADIUS_OWNER_PRIVATE_KEY is set', async () => {
    agentEnv();
    vi.stubEnv('RADIUS_OWNER_PRIVATE_KEY', ownerKey);
    await expect(requireAccount(resolveConfig({}), undefined)).rejects.toThrow(/RADIUS_OWNER_PRIVATE_KEY is set in this process/);
  });

  it('updating a grant keeps the allowlists and limits that are not passed again', async () => {
    ownerEnv();
    await run(...grantArgs);
    await run('budget', 'grant', '--grant-id', 'g-cli', '--total', '0.20');
    const v = await proxy.gate.readGrant('g-cli');
    expect(v?.grant).toMatchObject({ totalLimit: '0.20', perPaymentLimit: '0.05', agent: ALIAS, allow: { hosts: ['api.seller.test'] } });
    expect(v?.grant.allow.payTo.map((p: string) => p.toLowerCase())).toEqual([SELLER]);
    expect(BigInt(v!.grant.nonce)).toBeGreaterThan(1n);
  });

  it('an update can clear a per-day limit and an expiry on purpose', async () => {
    ownerEnv();
    await run(...grantArgs, '--per-day', '0.05', '--expires', '30d');
    expect((await proxy.gate.readGrant('g-cli'))?.grant).toMatchObject({ perDayLimit: '0.05' });
    await run('budget', 'grant', '--grant-id', 'g-cli', '--total', '0.20');
    expect((await proxy.gate.readGrant('g-cli'))?.grant.perDayLimit).toBe('0.05'); // kept when not passed
    await run('budget', 'grant', '--grant-id', 'g-cli', '--per-day', 'none', '--expires', 'never');
    const g = (await proxy.gate.readGrant('g-cli'))?.grant;
    expect(g?.perDayLimit).toBeUndefined();
    expect(g?.expiresAt).toBeUndefined();
    expect(g?.totalLimit).toBe('0.20');
  });

  it('refuses to overwrite an installed grant it could not read (wrong domain name)', async () => {
    ownerEnv();
    await run(...grantArgs);
    vi.stubEnv('RADIUS_BUDGET_TYPED_DATA_DOMAIN_NAME', 'Some Other Name');
    await expect(run('budget', 'grant', '--agent', ALIAS, '--grant-id', 'g-cli', '--total', '9.00', '--per-payment', '9.00')).rejects.toThrow(/already installed/);
    expect((await proxy.gate.readGrant('g-cli'))?.grant.totalLimit).toBe('0.10');
  });

  it('a new grant needs --total and --per-payment', async () => {
    ownerEnv();
    await expect(run('budget', 'grant', '--agent', ALIAS, '--total', '0.10')).rejects.toThrow(/needs --total and --per-payment/);
  });

  it('revoke makes the proxy refuse every further payment', async () => {
    ownerEnv();
    await run(...grantArgs);
    await run('budget', 'revoke', 'g-cli');
    expect((await proxy.gate.readGrant('g-cli'))?.revoked).toBe(true);
  });
});

describe('wallet pay under an owner-locked budget', () => {
  it('prints the remaining budget after each payment and refuses past the cap', async () => {
    ownerEnv();
    await run(...grantArgs);
    agentEnv();
    await run('wallet', 'pay', 'get', SELLER_URL, '--threshold', '1', '-y');
    expect(err.join('')).toMatch(/pay: budget left: 0.06 USD under grant g-cli/);
    await run('wallet', 'pay', 'get', SELLER_URL, '--threshold', '1', '-y');
    expect(err.join('')).toMatch(/budget left: 0.02 USD/);
    err = [];
    await run('wallet', 'pay', 'get', SELLER_URL, '--threshold', '1', '-y');
    expect(err.join('')).toMatch(/refused by the owner's spending grant \(over_total\); nothing was signed or paid. 0.02 USD left under grant g-cli/);
    expect(process.exitCode).toBe(2);
  });

  it('budget show on the agent side reads the active grant with the agent credential', async () => {
    ownerEnv();
    await run(...grantArgs);
    agentEnv();
    await run('budget', 'show');
    expect(out.join('\n')).toMatch(/grant: +g-cli/);
  });
});
