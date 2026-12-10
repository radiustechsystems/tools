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
import { activeProxySigner, agentCredentialSources, OWNER_KEY_ENV } from '../lib/account.js';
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
  total?: string;
  perPayment?: string;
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
    .option('--total <usd>', 'total limit in USD, e.g. 0.10 (required for a new grant)')
    .option('--per-payment <usd>', 'limit per payment in USD (required for a new grant)')
    .option('--per-day <usd>', 'limit per UTC day in USD ("none" clears it on an update)')
    .option('--agent <alias>', 'wallet alias the grant applies to (default RADIUS_WALLET_ALIAS)')
    .option('--expires <when>', 'expiry: unix seconds, an ISO date, or a duration such as 30d / 12h ("never" clears it on an update)')
    .option('--not-before <when>', 'start: unix seconds or an ISO date')
    .option('--allow-pay-to <address>', 'allowed recipient (repeatable or comma-separated; default any)', collect)
    .option('--allow-host <host>', 'allowed resource host (repeatable; default any)', collect)
    .option('--allow-network <caip2>', 'allowed network, e.g. eip155:<chainId> (repeatable; default: the configured Radius network)', collect)
    .option('--allow-asset <caip2:token:decimals>', 'allowed token with its decimals (repeatable; default: the configured network asset)', collect)
    .option('--grant-id <id>', 'grant id (default: a new one). An installed id is updated: its spending carries over and every limit and allowlist you do not pass is kept')
    .option('--nonce <n>', 'grant nonce; must exceed the installed one (default: current time in ms)')
    .option('--external-signer <command>', 'sign with an external command: typed data JSON on stdin, signature on stdout')
    .option('--owner <address>', 'owner address (required with --external-signer)')
    .option('--proxy-url <url>', 'wallet proxy URL (default RADIUS_WALLET_PROXY_URL)')
    .option('--dry-run', 'print the signed grant without installing it (with --grant-id, the installed grant is still read)')
    .action(async (subOpts: GrantOptions, cmd) => {
      const opts = cmd.optsWithGlobals() as GlobalOptions;
      const cfg = resolveConfig(opts);
      const signer = await loadOwnerSigner(cfg, subOpts);
      const domain = domainConfig();
      // Updating an installed grant starts from what the owner already signed, so raising one
      // limit never silently drops an allowlist. A dry run reads it too: its output is a signed
      // grant that anyone can install.
      const existing = subOpts.grantId ? await readExisting(subOpts.grantId, signer, domain, subOpts.proxyUrl) : undefined;
      if (existing && existing.owner.toLowerCase() !== signer.address.toLowerCase()) throw new Error(`budget grant: grant ${subOpts.grantId} belongs to another owner`);
      const grant = buildGrant(cfg, subOpts, signer.address, existing);
      const problem = validateGrant(grant);
      if (problem) throw new Error(`budget grant: ${problem}`);
      const signature = await signer.signTypedData(grantTypedData(grant, domain));
      if (subOpts.dryRun) {
        console.log(jsonStringify({ grant, signature }));
        return;
      }
      const res = await proxyFetch(subOpts.proxyUrl, '/grants', { method: 'PUT', body: JSON.stringify({ grant, signature, ...(existing ? {} : { ifAbsent: true }) }) });
      if (res.status === 409) {
        throw new Error(
          `budget grant: grant ${grant.grantId} is already installed, but it could not be read with the owner key, so nothing was changed. ` +
            'Check RADIUS_BUDGET_TYPED_DATA_DOMAIN_NAME, the owner key and this machine’s clock, then retry.',
        );
      }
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
  const sources = agentCredentialSources(cfg);
  if (sources.length > 0) {
    throw new Error(
      `refusing to load the owner key: this process holds or is set up for the agent wallet proxy credential (${sources.join(', ')}). ` +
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

/** The installed grant with this id, read with an owner signature; undefined when there is none. */
async function readExisting(grantId: string, signer: OwnerSigner, domain: BudgetDomainConfig, proxyUrl: string | undefined): Promise<SpendingGrant | undefined> {
  const readAt = Math.floor(Date.now() / 1000);
  const signature = await signer.signTypedData(grantReadTypedData({ grantId, owner: signer.address, readAt }, domain));
  const res = await proxyFetch(proxyUrl, `/grants/${encodeURIComponent(grantId)}`, { headers: { 'x-radius-owner-read': `${readAt}.${signature}` } });
  // An unknown id answers 401 to a read that cannot be tied to a grant's owner, or 404.
  if (res.status === 401 || res.status === 404) return undefined;
  const view = (await expectOk(res)).grant as { grant?: SpendingGrant; revoked?: boolean };
  if (view.revoked) throw new Error(`budget grant: grant ${grantId} was revoked and cannot be reinstalled; use a new --grant-id`);
  return view.grant;
}

function buildGrant(cfg: ResolvedConfig, o: GrantOptions, owner: Address, existing?: SpendingGrant): SpendingGrant {
  if (existing) return updateGrant(existing, o, owner);
  if (!o.total || !o.perPayment) throw new Error('budget grant: a new grant needs --total and --per-payment');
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
      payTo: (o.allowPayTo ?? []).map(parsePayTo),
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

/** A new version of an installed grant: flags override, everything else is kept. */
function updateGrant(existing: SpendingGrant, o: GrantOptions, owner: Address): SpendingGrant {
  if (o.agent && o.agent !== existing.agent) throw new Error(`budget grant: grant ${existing.grantId} is for agent ${existing.agent}; use a new --grant-id for ${o.agent}`);
  const nonce = o.nonce ?? maxDecimal(Date.now().toString(), (BigInt(existing.nonce) + 1n).toString());
  const grant: SpendingGrant = {
    ...existing,
    owner,
    totalLimit: o.total ?? existing.totalLimit,
    perPaymentLimit: o.perPayment ?? existing.perPaymentLimit,
    allow: {
      payTo: o.allowPayTo ? o.allowPayTo.map(parsePayTo) : existing.allow.payTo,
      hosts: o.allowHost ? o.allowHost.map((h) => h.toLowerCase()) : existing.allow.hosts,
      networks: o.allowNetwork ?? existing.allow.networks,
      assets: o.allowAsset ? o.allowAsset.map(parseAsset) : existing.allow.assets,
    },
    nonce,
  };
  // On an update, "none" (or an empty value) clears an optional limit; leaving the flag out keeps it.
  const cleared = (v: string) => v === '' || v === 'none' || v === 'never';
  if (o.perDay !== undefined) {
    if (cleared(o.perDay)) delete grant.perDayLimit;
    else grant.perDayLimit = o.perDay;
  }
  if (o.notBefore !== undefined) {
    if (cleared(o.notBefore)) delete grant.notBefore;
    else grant.notBefore = parseWhen(o.notBefore, '--not-before');
  }
  if (o.expires !== undefined) {
    if (cleared(o.expires)) delete grant.expiresAt;
    else grant.expiresAt = parseWhen(o.expires, '--expires');
  }
  return grant;
}

function maxDecimal(a: string, b: string): string {
  return BigInt(a) >= BigInt(b) ? a : b;
}

function parsePayTo(a: string): Address {
  if (!isAddress(a)) throw new Error(`--allow-pay-to: not an address: ${a}`);
  return getAddress(a);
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
