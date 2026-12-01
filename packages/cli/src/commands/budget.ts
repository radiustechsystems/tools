/**
 * `radius-cli budget`: owner-locked budgets (ENG-2468). The owner signs a spending grant with a key
 * the agent never holds and installs it on the wallet proxy; the proxy, which holds the agent's
 * key, refuses to sign any payment outside it.
 *
 * `grant` and `revoke` run on the owner's machine with RADIUS_OWNER_PRIVATE_KEY or an external
 * signer, and refuse to run in a process that holds the agent's proxy credential. `show` works on
 * either side: with the agent credential, or with the owner key (a signed read).
 */
import type { Command } from 'commander';
import { spawnSync } from 'node:child_process';
import { getAddress, isAddress, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { grantReadTypedData, grantTypedData, revocationTypedData, validateGrant, type BudgetDomainConfig, type GrantAsset, type SpendingGrant } from 'radius-sdk/budget';
import { activeProxySigner, hasAgentCredential, OWNER_KEY_ENV } from '../lib/account.js';
import { radiusNetwork, resolveConfig } from '../lib/config.js';
import { jsonStringify } from '../lib/format.js';
import type { GlobalOptions, ResolvedConfig } from '../types.js';

interface OwnerOptions {
  externalSigner?: string;
  owner?: string;
  proxyUrl?: string;
}

interface GrantOptions extends OwnerOptions {
  agent?: string;
  total: string;
  perPayment: string;
  perDay?: string;
  notBefore?: string;
  expires?: string;
  allowPayTo?: string[];
  allowHost?: string[];
  allowNetwork?: string[];
  allowAsset?: string[];
  grantId?: string;
  nonce?: string;
  dryRun?: boolean;
}

/** Something that signs EIP-712 for the owner: the env key, or an external command (hardware wallet bridge). */
interface OwnerSigner {
  address: Address;
  signTypedData(typedData: { domain: unknown; types: unknown; primaryType: string; message: unknown }): Promise<Hex>;
}

const collect = (value: string, previous: string[] = []) => [...previous, ...value.split(',').map((v) => v.trim()).filter(Boolean)];

export function registerBudget(program: Command): void {
  const budget = program
    .command('budget')
    .description("Owner-locked spending limits: the agent spends, only the owner's key changes limits");

  budget
    .command('grant')
    .description('Sign a spending grant with the owner key and install it on the wallet proxy (owner machine only)')
    .requiredOption('--total <usd>', 'total limit in USD, e.g. 0.10')
    .requiredOption('--per-payment <usd>', 'limit per payment in USD')
    .option('--per-day <usd>', 'limit per UTC day in USD')
    .option('--agent <alias>', 'wallet alias the grant applies to (default RADIUS_WALLET_ALIAS)')
    .option('--expires <when>', 'expiry: unix seconds, an ISO date, or a duration such as 30d / 12h')
    .option('--not-before <when>', 'start: unix seconds or an ISO date')
    .option('--allow-pay-to <address>', 'allowed recipient (repeatable or comma-separated; default any)', collect)
    .option('--allow-host <host>', 'allowed resource host (repeatable; default any)', collect)
    .option('--allow-network <caip2>', 'allowed network, e.g. eip155:<chainId> (repeatable; default: the configured Radius network)', collect)
    .option('--allow-asset <caip2:token:decimals>', 'allowed token with its decimals (repeatable; default: the configured network asset)', collect)
    .option('--grant-id <id>', 'grant id (default: a new one). Reuse an id with a higher nonce to change a grant and keep its spending')
    .option('--nonce <n>', 'grant nonce; must exceed the installed one (default: current time in ms)')
    .option('--external-signer <command>', 'sign with an external command: typed data JSON on stdin, signature on stdout')
    .option('--owner <address>', 'owner address (required with --external-signer)')
    .option('--proxy-url <url>', 'wallet proxy URL (default RADIUS_WALLET_PROXY_URL)')
    .option('--dry-run', 'print the signed grant without installing it')
    .action(async (subOpts: GrantOptions, cmd) => {
      const opts = cmd.optsWithGlobals() as GlobalOptions;
      const cfg = resolveConfig(opts);
      const signer = await loadOwnerSigner(cfg, subOpts);
      const domain = domainConfig();
      const grant = buildGrant(cfg, subOpts, signer.address);
      const problem = validateGrant(grant);
      if (problem) throw new Error(`budget grant: ${problem}`);
      const signature = await signer.signTypedData(grantTypedData(grant, domain));
      if (subOpts.dryRun) {
        console.log(jsonStringify({ grant, signature }));
        return;
      }
      const res = await proxyFetch(subOpts.proxyUrl, '/grants', { method: 'PUT', body: JSON.stringify({ grant, signature }) });
      await report(res, opts.json, (body) => `installed grant ${grant.grantId} for ${grant.agent}: ${body.grant?.remainingUsd ?? grant.totalLimit} USD of ${grant.totalLimit} USD available${body.replaced ? ` (replaces ${body.replaced})` : ''}`);
    });

  budget
    .command('revoke')
    .description('Revoke a grant with the owner key (owner machine only). A revoked grant id is never reinstalled')
    .argument('<grantId>', 'grant to revoke')
    .option('--external-signer <command>', 'sign with an external command: typed data JSON on stdin, signature on stdout')
    .option('--owner <address>', 'owner address (required with --external-signer)')
    .option('--proxy-url <url>', 'wallet proxy URL (default RADIUS_WALLET_PROXY_URL)')
    .action(async (grantId: string, subOpts: OwnerOptions, cmd) => {
      const opts = cmd.optsWithGlobals() as GlobalOptions;
      const cfg = resolveConfig(opts);
      const signer = await loadOwnerSigner(cfg, subOpts);
      const revocation = { grantId, owner: signer.address, revokedAt: Math.floor(Date.now() / 1000) };
      const signature = await signer.signTypedData(revocationTypedData(revocation, domainConfig()));
      const res = await proxyFetch(subOpts.proxyUrl, `/grants/${encodeURIComponent(grantId)}/revoke`, { method: 'POST', body: JSON.stringify({ revocation, signature }) });
      await report(res, opts.json, () => `revoked grant ${grantId}: the proxy refuses every further payment under it`);
    });

  budget
    .command('show')
    .description('Show a grant and the remaining budget (agent credential, or the owner key)')
    .argument('[grantId]', 'grant to show (default: the agent’s active grant; required on the owner side)')
    .option('--external-signer <command>', 'owner side: sign the read with an external command')
    .option('--owner <address>', 'owner address (with --external-signer)')
    .option('--proxy-url <url>', 'wallet proxy URL (default RADIUS_WALLET_PROXY_URL)')
    .action(async (grantId: string | undefined, subOpts: OwnerOptions, cmd) => {
      const opts = cmd.optsWithGlobals() as GlobalOptions;
      const cfg = resolveConfig(opts);
      const agent = await activeProxySigner(cfg, opts.privateKey);
      let view: Record<string, unknown> | undefined;
      if (agent) {
        if (grantId) {
          const token = process.env.RADIUS_WALLET_PROXY_AGENT_TOKEN || process.env.RADIUS_WALLET_PROXY_TOKEN;
          const res = await proxyFetch(subOpts.proxyUrl ?? agent.url, `/grants/${encodeURIComponent(grantId)}`, { headers: token ? { authorization: `Bearer ${token}` } : {} });
          view = (await expectOk(res)).grant as Record<string, unknown>;
        } else {
          view = await agent.budget();
          if (!view) throw new Error(`no grant is installed for ${agent.alias}: the proxy refuses every payment (no_grant)`);
        }
      } else {
        if (!grantId) throw new Error('budget show: pass a grant id on the owner side (the agent side reads its active grant)');
        const signer = await loadOwnerSigner(cfg, subOpts);
        const readAt = Math.floor(Date.now() / 1000);
        const signature = await signer.signTypedData(grantReadTypedData({ grantId, owner: signer.address, readAt }, domainConfig()));
        const res = await proxyFetch(subOpts.proxyUrl, `/grants/${encodeURIComponent(grantId)}`, { headers: { 'x-radius-owner-read': `${readAt}.${signature}` } });
        view = (await expectOk(res)).grant as Record<string, unknown>;
      }
      if (opts.json) {
        console.log(jsonStringify(view));
        return;
      }
      console.log(describeView(view));
    });
}

/**
 * The owner signer. Refuses in a process that holds the agent credential: the owner key changes
 * limits, so the agent must never be able to read it.
 */
async function loadOwnerSigner(cfg: ResolvedConfig, opts: OwnerOptions): Promise<OwnerSigner> {
  if (hasAgentCredential(cfg)) {
    throw new Error(
      'refusing to load the owner key: this process holds the agent wallet proxy credential (RADIUS_WALLET=proxy or RADIUS_WALLET_PROXY_AGENT_TOKEN). ' +
        'The owner key changes spending limits; keep it on a separate machine from the agent, or an agent could raise its own limit.',
    );
  }
  if (opts.externalSigner) {
    if (!opts.owner || !isAddress(opts.owner)) throw new Error('--external-signer needs --owner <address>');
    const address = getAddress(opts.owner);
    const command = opts.externalSigner;
    return {
      address,
      async signTypedData(typedData) {
        const r = spawnSync(command, { shell: true, input: jsonStringify(typedData, 0), encoding: 'utf8', stdio: ['pipe', 'pipe', 'inherit'] });
        if (r.status !== 0) throw new Error(`external signer exited with ${r.status ?? r.signal}`);
        const sig = r.stdout.trim();
        if (!/^0x[0-9a-fA-F]{130}$/.test(sig)) throw new Error('external signer did not print a 65-byte 0x signature');
        return sig as Hex;
      },
    };
  }
  const raw = process.env[OWNER_KEY_ENV];
  if (!raw) throw new Error(`set ${OWNER_KEY_ENV} on the owner's machine, or pass --external-signer and --owner`);
  const key = (raw.startsWith('0x') ? raw : `0x${raw}`) as Hex;
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error(`${OWNER_KEY_ENV} must be a 32-byte hex key`);
  const account = privateKeyToAccount(key);
  return { address: account.address, signTypedData: (td) => account.signTypedData(td as never) };
}

function domainConfig(): BudgetDomainConfig {
  const name = process.env.RADIUS_BUDGET_TYPED_DATA_DOMAIN_NAME;
  if (!name) throw new Error('set RADIUS_BUDGET_TYPED_DATA_DOMAIN_NAME to the domain name the wallet proxy is configured with');
  return { name };
}

function buildGrant(cfg: ResolvedConfig, o: GrantOptions, owner: Address): SpendingGrant {
  const agent = o.agent ?? process.env.RADIUS_WALLET_ALIAS;
  if (!agent) throw new Error('budget grant: pass --agent <alias> or set RADIUS_WALLET_ALIAS');
  const net = radiusNetwork(cfg);
  const defaultNetwork = `eip155:${net.chain.id}`;
  // Decimals come from configuration (the SDK's network preset) or are given explicitly; never guessed.
  const assets: GrantAsset[] = o.allowAsset?.length
    ? o.allowAsset.map(parseAsset)
    : [{ network: defaultNetwork, token: getAddress(net.asset.address), decimals: net.asset.decimals }];
  const grant: SpendingGrant = {
    grantId: o.grantId ?? `g-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    version: 1,
    owner,
    agent,
    currency: 'USD',
    totalLimit: o.total,
    perPaymentLimit: o.perPayment,
    allow: {
      payTo: (o.allowPayTo ?? []).map((a) => {
        if (!isAddress(a)) throw new Error(`--allow-pay-to: not an address: ${a}`);
        return getAddress(a);
      }),
      hosts: (o.allowHost ?? []).map((h) => h.toLowerCase()),
      networks: o.allowNetwork?.length ? o.allowNetwork : o.allowAsset?.length ? [] : [defaultNetwork],
      assets,
    },
    nonce: o.nonce ?? Date.now().toString(),
  };
  if (o.perDay) grant.perDayLimit = o.perDay;
  if (o.notBefore) grant.notBefore = parseWhen(o.notBefore, '--not-before');
  if (o.expires) grant.expiresAt = parseWhen(o.expires, '--expires');
  return grant;
}

function parseAsset(spec: string): GrantAsset {
  // caip2 itself contains a colon: eip155:<chainId>:<token>:<decimals>
  const parts = spec.split(':');
  if (parts.length !== 4) throw new Error(`--allow-asset must be <caip2>:<token>:<decimals>, e.g. eip155:<chainId>:0x…:6 (got ${spec})`);
  const [ns, ref, token, decimals] = parts;
  if (!isAddress(token)) throw new Error(`--allow-asset: not a token address: ${token}`);
  const d = Number(decimals);
  if (!Number.isInteger(d) || d < 0 || d > 18) throw new Error(`--allow-asset: decimals must be 0..18 (got ${decimals})`);
  return { network: `${ns}:${ref}`, token: getAddress(token), decimals: d };
}

function parseWhen(value: string, flag: string): number {
  const now = Math.floor(Date.now() / 1000);
  const dur = /^([0-9]+)([smhd])$/.exec(value);
  if (dur) return now + Number(dur[1]) * { s: 1, m: 60, h: 3600, d: 86_400 }[dur[2] as 's' | 'm' | 'h' | 'd'];
  if (/^[0-9]{9,12}$/.test(value)) return Number(value);
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) throw new Error(`${flag}: expected unix seconds, an ISO date or a duration like 30d (got ${value})`);
  return Math.floor(ms / 1000);
}

async function proxyFetch(urlOpt: string | undefined, path: string, init: RequestInit): Promise<Response> {
  const base = (urlOpt ?? process.env.RADIUS_WALLET_PROXY_URL)?.replace(/\/+$/, '');
  if (!base) throw new Error('set RADIUS_WALLET_PROXY_URL or pass --proxy-url');
  const headers = new Headers(init.headers);
  if (init.body) headers.set('content-type', 'application/json');
  // Cloudflare Access service token for the owner, if the proxy sits behind Access. Never the agent's token.
  if (process.env.CF_ACCESS_CLIENT_ID && process.env.CF_ACCESS_CLIENT_SECRET) {
    headers.set('CF-Access-Client-Id', process.env.CF_ACCESS_CLIENT_ID);
    headers.set('CF-Access-Client-Secret', process.env.CF_ACCESS_CLIENT_SECRET);
  }
  return budgetFetch(`${base}${path}`, { ...init, headers });
}

/** Swappable for tests. */
let budgetFetch: typeof fetch = (input, init) => fetch(input, init);
export function setBudgetFetch(f: typeof fetch): void {
  budgetFetch = f;
}

async function expectOk(res: Response): Promise<Record<string, any>> {
  const body = (await res.json().catch(() => ({}))) as Record<string, any>;
  if (!res.ok) {
    const e = body.error ?? {};
    throw new Error(`wallet proxy refused (${res.status}${e.code ? ` ${e.code}` : ''}${e.reason ? `: ${e.reason}` : ''}): ${e.message ?? res.statusText}`);
  }
  return body;
}

async function report(res: Response, json: boolean | undefined, text: (body: Record<string, any>) => string): Promise<void> {
  const body = await expectOk(res);
  if (json) console.log(jsonStringify(body));
  else console.log(text(body));
}

function describeView(v: Record<string, any>): string {
  const g = v.grant ?? {};
  const a = g.allow ?? {};
  const list = (xs: unknown[] | undefined) => (xs && xs.length ? xs.join(', ') : 'any');
  return [
    `grant:        ${g.grantId}${v.revoked ? ' (REVOKED)' : ''}`,
    `agent:        ${g.agent}`,
    `owner:        ${g.owner}`,
    `remaining:    ${v.remainingUsd} USD of ${g.totalLimit} USD (spent ${v.totals?.spentUsd} USD, reserved ${v.totals?.reservedUsd} USD)`,
    `per payment:  ${g.perPaymentLimit} USD${g.perDayLimit ? `, per day ${g.perDayLimit} USD (today ${v.totals?.todayUsd} USD)` : ''}`,
    `expires:      ${g.expiresAt ? new Date(g.expiresAt * 1000).toISOString() : 'never'}`,
    `recipients:   ${list(a.payTo)}`,
    `hosts:        ${list(a.hosts)}`,
    `assets:       ${a.assets?.length ? a.assets.map((x: GrantAsset) => `${x.token} on ${x.network} (${x.decimals} decimals)`).join(', ') : 'any'}`,
  ].join('\n');
}
