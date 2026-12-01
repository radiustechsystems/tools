/**
 * An in-process wallet proxy that speaks the Worker API of `radius-workshop/wallet-proxy` with
 * owner-locked budgets (ENG-2468): the SDK tests, the CLI tests and `pnpm demo:budget` run it.
 * It takes the `radius-sdk/budget` module as a parameter so tests pass the source and the demo the
 * build. Keys are local viem accounts handed in by the caller; nothing touches a network.
 *
 *   const proxy = createReferenceProxy(budget, { agents: { 'agent0-main': { account, owner } }, agentToken, domain });
 *   proxySigner({ url: proxy.url, alias: 'agent0-main', token: agentToken, fetch: proxy.fetch });
 */

/**
 * @param {typeof import('../../packages/sdk/src/budget/index.ts')} budget
 * @param {{
 *   agents: Record<string, { account: { address: `0x${string}`, signTypedData: Function, signMessage: Function }, owner?: `0x${string}` }>,
 *   agentToken: string,
 *   domain: { name: string, version?: string },
 *   permit2?: { contracts: string[], spenders: string[] },
 *   permitSpenders?: string[],
 *   assetDecimals?: Record<string, number>,
 *   now?: () => number,
 *   signTypedData?: (typedData: unknown) => Promise<string>,
 *   url?: string,
 * }} options
 */
export function createReferenceProxy(budget, options) {
  const store = new budget.MemoryBudgetStore();
  const ownerFor = (agent) => options.agents[agent]?.owner;
  const gate = budget.createBudgetGate({
    store,
    domain: options.domain,
    ownerFor,
    permit2: options.permit2,
    permitSpenders: options.permitSpenders,
    assetDecimals: options.assetDecimals,
    now: options.now,
  });
  const url = options.url ?? 'https://wallet-proxy.test';
  /** Every request, for assertions: { method, path, auth, body }. */
  const calls = [];
  const isAgentAuthorized = (request) => request.headers.get('authorization') === `Bearer ${options.agentToken}`;

  const json = (status, body) => new Response(JSON.stringify(body, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)), { status, headers: { 'content-type': 'application/json' } });
  const error = (status, code, message) => json(status, { error: { code, message } });

  async function handle(request) {
    const path = new URL(request.url).pathname;
    const text = await request.clone().text();
    calls.push({ method: request.method, path, auth: request.headers.get('authorization') ?? undefined, body: text ? safeJson(text) : undefined });

    // Owner routes: authenticated by the owner's signature alone, never by the agent credential.
    const grantResponse = await budget.handleGrantRoutes(request, { gate, domain: options.domain, ownerFor, isAgentAuthorized, now: options.now });
    if (grantResponse) return grantResponse;

    if (!isAgentAuthorized(request)) return error(401, 'UNAUTHORIZED', 'Unauthorized');
    const m = /^\/v1\/wallets\/([^/]+)\/([^/]+)$/.exec(path);
    if (!m) return error(404, 'NOT_FOUND', 'Not found');
    const alias = decodeURIComponent(m[1]);
    const op = m[2];
    const agent = options.agents[alias];
    if (!agent) return error(404, 'WALLET_NOT_FOUND', `Unknown wallet alias: ${alias}`);
    const body = text ? safeJson(text) ?? {} : {};

    switch (op) {
      case 'address':
        return json(200, { provider: 'local', alias, address: agent.account.address });
      case 'capabilities':
        return json(200, { provider: 'local', alias, capabilities: { signTypedData: true, signMessage: true, signTransaction: !gate.isBudgeted(alias), hashSigning: !gate.isBudgeted(alias), exportPrivateKey: false, ownerLockedBudget: gate.isBudgeted(alias) } });
      case 'budget': {
        const v = await gate.activeGrant(alias);
        return json(200, { alias, budget: v ?? null });
      }
      case 'sign-typed-data': {
        if (!body.typedData) return error(400, 'INVALID_REQUEST', 'sign-typed-data requires typedData.');
        const b = body.budget ?? {};
        const d = await gate.authorizeTypedData({
          agent: alias,
          wallet: agent.account.address,
          typedData: body.typedData,
          reservationId: typeof b.reservationId === 'string' ? b.reservationId : undefined,
          host: typeof b.host === 'string' ? b.host : undefined,
          decimals: typeof b.decimals === 'number' ? b.decimals : undefined,
        });
        if (!d.allow) return json(403, budget.budgetRefusal(d));
        let signature;
        try {
          signature = await (options.signTypedData ?? ((td) => agent.account.signTypedData(td)))(body.typedData);
        } catch (e) {
          // No signature left the proxy: give the budget back.
          if (d.reservationId) await gate.finishSigning(d.reservationId, false);
          return error(502, 'PROVIDER_ERROR', `signer failed: ${e instanceof Error ? e.message : String(e)}`);
        }
        // Confirm before the signature leaves: a concurrent request may have cancelled the reservation.
        if (d.budgeted && d.reservationId && !(await gate.finishSigning(d.reservationId, true))) {
          return error(409, 'RESERVATION_CANCELLED', 'the reservation was cancelled by a failed concurrent request; retry');
        }
        const report = budget.budgetReport(d);
        return json(200, { provider: 'local', alias, signature, ...(report ? { budget: report } : {}) });
      }
      case 'sign-message': {
        if (typeof body.message !== 'string') return error(400, 'INVALID_REQUEST', 'sign-message requires a string message.');
        return json(200, { provider: 'local', alias, signature: await agent.account.signMessage({ message: body.message }) });
      }
      case 'sign-transaction': {
        const d = gate.authorizeOperation(alias, typeof body.hash === 'string' ? 'sign-hash' : 'sign-transaction');
        if (!d.allow) return json(403, budget.budgetRefusal(d));
        return error(400, 'INVALID_REQUEST', 'the reference proxy does not sign transactions');
      }
      case 'settled': {
        // The agent may report a settlement: committing only ever keeps budget consumed.
        if (typeof body.reservationId === 'string') await gate.commit(body.reservationId, alias);
        return json(200, { ok: true });
      }
      default:
        return error(404, 'NOT_FOUND', 'Not found');
    }
  }

  return {
    url,
    gate,
    store,
    calls,
    fetch: async (input, init) => handle(new Request(input, init)),
  };
}

function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
