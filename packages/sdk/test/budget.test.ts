/**
 * Owner-locked budgets (ENG-2468): the pure library and the gate a wallet proxy runs before it
 * signs. Offline; the on-chain "was this authorization used" check is injected.
 */
import { describe, expect, it } from 'vitest';
import {
  MemoryBudgetStore,
  classifyTypedData,
  createBudgetGate,
  decide,
  formatUsd,
  parseUsd,
  toUsd,
  verifyGrant,
  type BudgetGate,
  type SpendingGrant,
} from '../src/budget/index.js';
import {
  AGENT,
  DOMAIN,
  NETWORK,
  OTHER_NETWORK,
  SELLER,
  STRANGER,
  TOKEN18,
  TOKEN6,
  baseGrant,
  eip3009,
  fixtureClock,
  intruder,
  owner,
  permit2,
  signGrant,
  signRevocation,
  wallet,
} from './budgetFixtures.js';

const START = 1_900_000_000; // a fixed clock, mid-day UTC
const cents = (n: number) => BigInt(n) * 10_000n; // 6-decimal atomic

const PERMIT2 = { contracts: ['0x000000000000000000000000000000000000a002'], spenders: ['0x000000000000000000000000000000000000a003'] };

function setup(grantOverrides: Partial<SpendingGrant> = {}, gateOverrides: { assetDecimals?: Record<string, number>; permitSpenders?: string[]; permit2?: typeof PERMIT2 } = {}) {
  const store = new MemoryBudgetStore();
  const clock = fixtureClock;
  clock.now = START;
  const gate = createBudgetGate({
    store,
    domain: DOMAIN,
    ownerFor: (agent) => (agent === AGENT ? owner.address : undefined),
    now: () => clock.now,
    permit2: PERMIT2,
    releaseGraceSeconds: 0,
    ...gateOverrides,
  });
  const install = async (overrides: Partial<SpendingGrant> = grantOverrides) => {
    const r = await gate.installGrant(await signGrant(baseGrant(overrides)));
    expect(r.ok, r.message).toBe(true);
    return r;
  };
  const pay = (typedData: ReturnType<typeof eip3009> | ReturnType<typeof permit2>, extra: { host?: string; reservationId?: string; decimals?: number } = {}) =>
    gate.authorizeTypedData({ agent: AGENT, wallet: wallet.address, typedData, host: extra.host ?? 'api.seller.test', reservationId: extra.reservationId, decimals: extra.decimals });
  return { store, clock, gate, install, pay };
}

describe('exact decimal USD', () => {
  it('converts atomic amounts with no floating point', () => {
    expect(toUsd(40_000n, 6)).toBe('0.04');
    expect(toUsd(40_000_000_000_000_000n, 18)).toBe('0.04');
    expect(toUsd('1', 18)).toBe('0.000000000000000001');
    expect(toUsd(123_456_789n, 6)).toBe('123.456789');
    expect(formatUsd(parseUsd('0.1') + parseUsd('0.2'))).toBe('0.30'); // 0.1 + 0.2 is exactly 0.3 here
  });
  it('rejects malformed decimals and unsupported precision', () => {
    expect(() => parseUsd('1e3')).toThrow();
    expect(() => parseUsd('-1')).toThrow();
    expect(() => parseUsd('0.' + '1'.repeat(19))).toThrow();
    expect(() => toUsd(1n, 19)).toThrow();
  });
});

describe('limits refuse at the boundary and allow just under it', () => {
  it('per-payment: 0.10 allowed, 0.100001 refused', async () => {
    const { install, pay } = setup();
    await install();
    expect((await pay(eip3009(cents(10)))).allow).toBe(true);
    const over = await pay(eip3009(cents(10) + 1n));
    expect(over).toMatchObject({ allow: false, reason: 'over_per_payment' });
  });

  it('total: spend to exactly 0.60, then one atomic unit more is refused', async () => {
    const { install, pay } = setup();
    await install();
    for (let i = 0; i < 6; i++) expect((await pay(eip3009(cents(10)))).allow).toBe(true);
    const over = await pay(eip3009(1n));
    expect(over).toMatchObject({ allow: false, reason: 'over_total', remainingUsd: '0.00' });
  });

  it('total: just under the cap is allowed', async () => {
    const { install, pay } = setup();
    await install();
    for (let i = 0; i < 5; i++) await pay(eip3009(cents(10)));
    const last = await pay(eip3009(cents(10) - 1n));
    expect(last).toMatchObject({ allow: true, remainingUsd: '0.000001' });
  });

  it('per-day: refused at the daily boundary, allowed again the next UTC day', async () => {
    const { install, pay, clock } = setup();
    await install({ perDayLimit: '0.15' });
    expect((await pay(eip3009(cents(10)))).allow).toBe(true);
    expect((await pay(eip3009(cents(5)))).allow).toBe(true); // exactly 0.15 today
    expect(await pay(eip3009(1n))).toMatchObject({ allow: false, reason: 'over_per_day' });
    clock.now += 86_400;
    expect((await pay(eip3009(cents(5)))).allow).toBe(true);
  });
});

describe('concurrency and idempotency', () => {
  it('20 parallel 0.04 payments against a 0.60 grant reserve exactly 15', async () => {
    const { install, pay, gate } = setup();
    await install();
    const results = await Promise.all(Array.from({ length: 20 }, () => pay(eip3009(cents(4)))));
    const allowed = results.filter((r) => r.allow);
    expect(allowed).toHaveLength(15);
    expect(results.filter((r) => !r.allow).every((r) => r.reason === 'over_total')).toBe(true);
    for (const r of allowed) await gate.commit(r.reservationId!);
    const v = await gate.activeGrant(AGENT);
    expect(v?.totals).toMatchObject({ spentUsd: '0.60', reservedUsd: '0.00' });
    expect(v?.remainingUsd).toBe('0.00');
  });

  it('a retried reservationId does not double-count', async () => {
    const { install, pay, gate } = setup();
    await install();
    const td = eip3009(cents(4));
    const first = await pay(td, { reservationId: 'r-1' });
    const again = await pay(td, { reservationId: 'r-1' });
    expect(first.allow && again.allow).toBe(true);
    expect((await gate.activeGrant(AGENT))?.totals.reservedUsd).toBe('0.04');
  });

  it('a reservationId reused for a different authorization is a conflict', async () => {
    const { install, pay } = setup();
    await install();
    await pay(eip3009(cents(4)), { reservationId: 'r-1' });
    expect(await pay(eip3009(cents(4)), { reservationId: 'r-1' })).toMatchObject({ allow: false, reason: 'reservation_conflict' });
  });
});

describe('decimals', () => {
  it('the same dollar amount in a 6- and an 18-decimal token counts the same', async () => {
    const { install, pay, gate } = setup();
    await install();
    await pay(eip3009(cents(4), { token: TOKEN6 }));
    await pay(eip3009(40_000_000_000_000_000n, { token: TOKEN18 }));
    expect((await gate.activeGrant(AGENT))?.totals.reservedUsd).toBe('0.08');
  });

  it('unknown decimals refuse with decimals_unknown', async () => {
    const { install, pay } = setup();
    await install({ allow: { payTo: [], hosts: [], networks: [], assets: [] } });
    expect(await pay(eip3009(cents(4)))).toMatchObject({ allow: false, reason: 'decimals_unknown' });
  });

  it('decimals from proxy configuration apply to a grant that allows any asset', async () => {
    const { install, pay } = setup({}, { assetDecimals: { [`${NETWORK}:${TOKEN6.toLowerCase()}`]: 6 } });
    await install({ allow: { payTo: [], hosts: [], networks: [], assets: [] } });
    expect((await pay(eip3009(cents(4)))).allow).toBe(true);
  });

  it('a client claiming different decimals than the grant is refused', async () => {
    const { install, pay } = setup();
    await install();
    // An agent claiming 18 decimals for a 6-decimal token would make 0.04 look like 0.00000000004.
    expect(await pay(eip3009(cents(4)), { decimals: 18 })).toMatchObject({ allow: false, reason: 'decimals_unknown' });
  });
});

describe('allowlists refuse with their own code', () => {
  it('recipient, host, network and token', async () => {
    const { install, pay } = setup();
    await install();
    expect(await pay(eip3009(cents(1), { to: STRANGER }))).toMatchObject({ reason: 'recipient_not_allowed' });
    expect(await pay(eip3009(cents(1)), { host: 'evil.test' })).toMatchObject({ reason: 'host_not_allowed' });
    expect(await pay(eip3009(cents(1), { chainId: Number(OTHER_NETWORK.split(':')[1]) }))).toMatchObject({ reason: 'network_not_allowed' });
    expect(await pay(eip3009(cents(1), { token: '0x00000000000000000000000000000000000a0bad' }))).toMatchObject({ reason: 'asset_not_allowed' });
  });

  it('a missing host is refused when the grant lists hosts', async () => {
    const { install, gate } = setup();
    await install();
    const d = await gate.authorizeTypedData({ agent: AGENT, wallet: wallet.address, typedData: eip3009(cents(1)) });
    expect(d).toMatchObject({ allow: false, reason: 'host_not_allowed' });
  });

  it('Permit2 witness payments are priced from the signed permit', async () => {
    const { install, pay } = setup();
    await install();
    expect((await pay(permit2(cents(10)))).allow).toBe(true);
    expect(await pay(permit2(cents(11)))).toMatchObject({ reason: 'over_per_payment' });
    expect(await pay(permit2(cents(1), { to: STRANGER }))).toMatchObject({ reason: 'recipient_not_allowed' });
  });

  it('Permit2 through an untrusted spender or contract is refused (witness.to would not bind)', async () => {
    const { install, pay } = setup();
    await install();
    const viaAttacker = permit2(cents(1));
    viaAttacker.message.spender = STRANGER;
    expect(await pay(viaAttacker)).toMatchObject({ allow: false, reason: 'operation_not_allowed' });
    const fakeContract = permit2(cents(1));
    fakeContract.domain.verifyingContract = STRANGER;
    expect(await pay(fakeContract)).toMatchObject({ allow: false, reason: 'operation_not_allowed' });
    const oddWitness = permit2(cents(1));
    (oddWitness.types as Record<string, unknown>).Witness = [{ name: 'to', type: 'address' }];
    expect(await pay(oddWitness)).toMatchObject({ allow: false, reason: 'operation_not_allowed' });
    const unconfigured = setup({}, { permit2: undefined as never });
    await unconfigured.install();
    expect(await unconfigured.pay(permit2(cents(1)))).toMatchObject({ allow: false, reason: 'operation_not_allowed' });
  });
});

describe('grant security', () => {
  it('a grant signed by any key other than the configured owner is refused', async () => {
    const { gate } = setup();
    const forged = await signGrant(baseGrant(), intruder);
    expect(await gate.installGrant(forged)).toMatchObject({ ok: false, reason: 'grant_signature_invalid' });
    const selfOwned = await signGrant(baseGrant({ owner: intruder.address }), intruder);
    expect(await gate.installGrant(selfOwned)).toMatchObject({ ok: false, reason: 'grant_owner_mismatch' });
    // The agent's own wallet key is not the owner either.
    expect(await gate.installGrant(await signGrant(baseGrant(), wallet as never))).toMatchObject({ ok: false, reason: 'grant_signature_invalid' });
  });

  it('a signed grant edited after signing is refused', async () => {
    const { gate } = setup();
    const signed = await signGrant(baseGrant());
    const edited = { ...signed, grant: { ...signed.grant, totalLimit: '100.00' } };
    expect(await gate.installGrant(edited)).toMatchObject({ ok: false, reason: 'grant_signature_invalid' });
    expect(await verifyGrant(edited.grant, edited.signature, { domain: DOMAIN, owner: owner.address })).toMatchObject({ ok: false });
  });

  it('an older nonce cannot replace a newer grant', async () => {
    const { install, gate } = setup();
    await install({ nonce: '5' });
    const older = await signGrant(baseGrant({ grantId: 'g-old', nonce: '4', totalLimit: '100.00' }));
    expect(await gate.installGrant(older)).toMatchObject({ ok: false, reason: 'grant_nonce_stale' });
    expect((await gate.activeGrant(AGENT))?.grant.nonce).toBe('5');
  });

  it('a newer nonce of the same grant id keeps the ledger; a new id starts fresh', async () => {
    const { install, pay, gate } = setup();
    await install({ totalLimit: '0.10' });
    await pay(eip3009(cents(10)));
    expect(await pay(eip3009(cents(1)))).toMatchObject({ reason: 'over_total' });
    await install({ totalLimit: '0.20', nonce: '2' });
    expect((await gate.activeGrant(AGENT))?.remainingUsd).toBe('0.10');
    expect((await pay(eip3009(cents(1)))).allow).toBe(true);
  });

  it('expired, not-yet-valid and revoked grants refuse', async () => {
    const { install, pay, gate, clock } = setup();
    await install({ notBefore: START + 10, expiresAt: START + 100 });
    expect(await pay(eip3009(cents(1)))).toMatchObject({ reason: 'grant_not_yet_valid' });
    clock.now = START + 50;
    // An authorization may not outlive the grant: valid until its expiry at most.
    expect(await pay(eip3009(cents(1), { validBefore: START + 101 }))).toMatchObject({ allow: false, reason: 'validity_too_long' });
    expect((await pay(eip3009(cents(1), { validBefore: START + 100 }))).allow).toBe(true);
    clock.now = START + 100;
    expect(await pay(eip3009(cents(1)))).toMatchObject({ reason: 'grant_expired' });

    const s2 = setup();
    await s2.install();
    const forgedRevoke = await signRevocation({ grantId: 'g-1', owner: owner.address, revokedAt: START }, intruder);
    expect(await s2.gate.revokeGrant(forgedRevoke)).toMatchObject({ ok: false, reason: 'grant_signature_invalid' });
    expect((await s2.gate.revokeGrant(await signRevocation({ grantId: 'g-1', owner: owner.address, revokedAt: START }))).ok).toBe(true);
    expect(await s2.pay(eip3009(cents(1)))).toMatchObject({ allow: false, reason: 'grant_revoked' });
    // A revoked id is never reinstalled, even with a higher nonce.
    expect(await s2.gate.installGrant(await signGrant(baseGrant({ nonce: '9' })))).toMatchObject({ ok: false, reason: 'grant_revoked' });
    void gate;
  });

  it('no grant refuses; non-payment typed data and raw signing are refused for budgeted agents', async () => {
    const { pay, gate, install } = setup();
    expect(await pay(eip3009(cents(1)))).toMatchObject({ allow: false, reason: 'no_grant' });
    await install();
    const grantAsTypedData = { domain: { name: DOMAIN.name, version: '1' }, types: { Mail: [{ name: 'x', type: 'string' }] }, primaryType: 'Mail', message: { x: 'raise my limit' } };
    expect(await gate.authorizeTypedData({ agent: AGENT, wallet: wallet.address, typedData: grantAsTypedData })).toMatchObject({ allow: false, reason: 'operation_not_allowed' });
    expect(gate.authorizeOperation(AGENT, 'sign-transaction')).toMatchObject({ allow: false, reason: 'operation_not_allowed' });
    expect(gate.authorizeOperation(AGENT, 'sign-hash')).toMatchObject({ allow: false, reason: 'operation_not_allowed' });
    expect(gate.authorizeOperation(AGENT, 'sign-message').allow).toBe(true);
    expect(gate.authorizeOperation('unbudgeted', 'sign-transaction')).toMatchObject({ allow: true, budgeted: false });
  });

  it('EIP-2612 permits are allowed only to configured spenders', async () => {
    const spender = '0x000000000000000000000000000000000000a002';
    const { install, gate } = setup({}, { permitSpenders: [spender] });
    await install();
    const permit = (to: string) => ({
      domain: { name: 'Test USD', version: '1', chainId: 999001, verifyingContract: TOKEN6 },
      types: { Permit: [{ name: 'owner', type: 'address' }, { name: 'spender', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }] },
      primaryType: 'Permit',
      message: { owner: wallet.address, spender: to, value: 1n, nonce: 0n, deadline: 1n },
    });
    expect((await gate.authorizeTypedData({ agent: AGENT, wallet: wallet.address, typedData: permit(spender) })).allow).toBe(true);
    expect(await gate.authorizeTypedData({ agent: AGENT, wallet: wallet.address, typedData: permit(STRANGER) })).toMatchObject({ allow: false, reason: 'operation_not_allowed' });
  });
});

describe('release of expired reservations', () => {
  it('releases an expired, unused reservation and commits a used one', async () => {
    const { install, pay, gate, clock } = setup();
    await install();
    const unused = await pay(eip3009(cents(4), { validBefore: START + 60 }));
    const used = await pay(eip3009(cents(5), { validBefore: START + 60 }));
    const live = await pay(eip3009(cents(6), { validBefore: START + 600 }));
    clock.now = START + 61;
    const result = await gate.releaseExpired(async (r) => r.reservationId === used.reservationId);
    expect(result.released).toEqual([unused.reservationId]);
    expect(result.committed).toEqual([used.reservationId]);
    const v = await gate.activeGrant(AGENT);
    expect(v?.totals).toMatchObject({ spentUsd: '0.05', reservedUsd: '0.06' });
    void live;
  });

  it('a failing on-chain check leaves the reservation reserved', async () => {
    const { install, pay, gate, clock } = setup();
    await install();
    await pay(eip3009(cents(4), { validBefore: START + 1 }));
    clock.now = START + 10;
    const result = await gate.releaseExpired(async () => {
      throw new Error('rpc down');
    });
    expect(result).toEqual({ released: [], committed: [] });
    expect((await gate.activeGrant(AGENT))?.totals.reservedUsd).toBe('0.04');
  });
});

describe('decide and classifyTypedData are pure', () => {
  it('decide reports remaining budget', () => {
    const payment = { ...(classifyTypedData(eip3009(cents(4))) as { payment: never }).payment as object, host: 'api.seller.test' } as Parameters<typeof decide>[2];
    const d = decide(baseGrant(), { spentUsd: '0.50', reservedUsd: '0.04', todayUsd: '0.54' }, payment, { now: START });
    expect(d).toMatchObject({ allow: true, remainingUsd: '0.02', grantId: 'g-1' });
  });
  it('reads recipient, token, network and amount from the signed bytes', () => {
    const c = classifyTypedData(eip3009(cents(4)));
    expect(c.type).toBe('payment');
    if (c.type !== 'payment') return;
    expect(c.payment).toMatchObject({ kind: 'eip3009', network: NETWORK, amountAtomic: cents(4) });
    expect(c.payment.token.toLowerCase()).toBe(TOKEN6);
    expect(c.payment.payTo.toLowerCase()).toBe(SELLER.toLowerCase());
  });
});

// -- Regression tests from the bug hunt ---------------------------------------------------------
describe('bug hunt regressions', () => {
  const reservationFor = (grantId: string, id: string, usd = '0.04') => ({
    reservationId: id,
    grantId,
    authorizationId: `0x${id.padStart(64, '0').replace(/[^0-9a-f]/g, 'a')}` as `0x${string}`,
    amountAtomic: '40000',
    asset: { network: NETWORK, token: TOKEN6 },
    decimals: 6,
    amountUsd: usd,
    payTo: SELLER,
    from: wallet.address,
    authorizationNonce: '0x01',
    kind: 'eip3009' as const,
    status: 'reserved' as const,
    createdAt: START,
    releaseAfter: START + 60,
  });

  it('a grant replaced by a new id can no longer be reserved against (stale read race)', async () => {
    const { install, store } = setup();
    await install();
    await install({ grantId: 'g-2', nonce: '2' });
    // A request that read g-1 as active just before the owner replaced it.
    const r = await store.reserve('g-1', reservationFor('g-1', 'r1'), { totalUsd: '0.60' });
    expect(r).toMatchObject({ ok: false, reason: 'no_grant' });
  });

  it('reserve enforces the installed grant limits, not stale limits passed by the caller', async () => {
    const { install, store } = setup();
    await install({ totalLimit: '0.60' });
    await install({ totalLimit: '0.03', nonce: '2' }); // the owner lowers the cap
    const r = await store.reserve('g-1', reservationFor('g-1', 'r2'), { totalUsd: '0.60' });
    expect(r).toMatchObject({ ok: false, reason: 'over_total' });
  });

  it('an agent cannot commit another agent’s reservation', async () => {
    const { install, pay, gate } = setup();
    await install();
    const d = await pay(eip3009(cents(4), { validBefore: START + 60 }));
    expect(await gate.commit(d.reservationId!, 'someone-else')).toBeUndefined();
    expect((await gate.activeGrant(AGENT))?.totals).toMatchObject({ spentUsd: '0.00', reservedUsd: '0.04' });
    expect((await gate.commit(d.reservationId!, AGENT))?.status).toBe('committed');
  });

  it('refuses payment typed data whose struct definition is not the canonical one', async () => {
    const { install, pay } = setup();
    await install();
    const reordered = eip3009(cents(1));
    (reordered.types as Record<string, unknown>).TransferWithAuthorization = [...reordered.types.TransferWithAuthorization].reverse();
    expect(await pay(reordered)).toMatchObject({ allow: false, reason: 'operation_not_allowed' });
    const retyped = eip3009(cents(1));
    (retyped.types as Record<string, unknown>).TransferWithAuthorization = retyped.types.TransferWithAuthorization.map((f) => (f.name === 'value' ? { ...f, type: 'string' } : f));
    expect(await pay(retyped)).toMatchObject({ allow: false, reason: 'operation_not_allowed' });
    const oddPermit = permit2(cents(1));
    (oddPermit.types as Record<string, unknown>).TokenPermissions = [{ name: 'amount', type: 'uint256' }, { name: 'token', type: 'address' }];
    expect(await pay(oddPermit)).toMatchObject({ allow: false, reason: 'operation_not_allowed' });
  });

  it('refuses a custom EIP712Domain type that hides domain fields from the signature', async () => {
    const { install, pay } = setup();
    await install();
    const td = eip3009(cents(1));
    // The domain object names an allowed token and chain, but the supplied domain type leaves them
    // out of what is actually signed.
    (td.types as Record<string, unknown>).EIP712Domain = [{ name: 'name', type: 'string' }, { name: 'version', type: 'string' }];
    expect(await pay(td)).toMatchObject({ allow: false, reason: 'operation_not_allowed' });
    const ok = eip3009(cents(1));
    (ok.types as Record<string, unknown>).EIP712Domain = [{ name: 'name', type: 'string' }, { name: 'version', type: 'string' }, { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }];
    expect((await pay(ok)).allow).toBe(true);
  });

  it('refuses an EIP-3009 authorization whose from is not the wallet', async () => {
    const { install, pay } = setup();
    await install();
    const td = eip3009(cents(1));
    td.message.from = STRANGER;
    expect(await pay(td)).toMatchObject({ allow: false, reason: 'operation_not_allowed' });
  });

  it('does not release a reservation until a grace period after its expiry (clock skew, RPC lag)', async () => {
    const store = new MemoryBudgetStore();
    const clock = { now: START };
    const gate = createBudgetGate({ store, domain: DOMAIN, ownerFor: () => owner.address, now: () => clock.now, releaseGraceSeconds: 300 });
    await gate.installGrant(await signGrant(baseGrant()));
    await gate.authorizeTypedData({ agent: AGENT, wallet: wallet.address, typedData: eip3009(cents(4), { validBefore: START + 60 }), host: 'api.seller.test' });
    clock.now = START + 61;
    expect(await gate.releaseExpired(async () => false)).toEqual({ released: [], committed: [] });
    clock.now = START + 361;
    expect((await gate.releaseExpired(async () => false)).released).toHaveLength(1);
  });

  it('stores only the signed fields of a grant', async () => {
    const { gate } = setup();
    const signed = await signGrant(baseGrant());
    const padded = { ...signed, grant: { ...signed.grant, note: 'limit is really $100', allow: { ...signed.grant.allow, extra: ['x'] } } };
    const r = await gate.installGrant(padded as never);
    expect(r.ok).toBe(true);
    expect(r.view?.grant).not.toHaveProperty('note');
    expect(r.view?.grant.allow).not.toHaveProperty('extra');
  });
});

// -- Second bug hunt -------------------------------------------------------------------------------
describe('second bug hunt regressions', () => {
  it('a signing that failed at the provider gives the budget back; one that succeeded cannot be cancelled', async () => {
    const { install, pay, gate } = setup();
    await install();
    const failed = await pay(eip3009(cents(4)), { reservationId: 'r-fail' });
    expect(failed.allow).toBe(true);
    // The provider threw: no signature left the proxy.
    await gate.finishSigning('r-fail', false);
    expect((await gate.activeGrant(AGENT))?.totals.reservedUsd).toBe('0.00');

    const td = eip3009(cents(4));
    await pay(td, { reservationId: 'r-ok' });
    expect(await gate.finishSigning('r-ok', true)).toBe(true);
    // A later replay of the same request fails at the provider: the signature already left, keep it counted.
    await pay(td, { reservationId: 'r-ok' });
    await gate.finishSigning('r-ok', false);
    expect((await gate.activeGrant(AGENT))?.totals.reservedUsd).toBe('0.04');
  });

  it('two concurrent requests for one reservation: a cancel by the first stops the second from releasing a signature', async () => {
    const { install, pay, gate } = setup();
    await install();
    const td = eip3009(cents(4));
    const a = await pay(td, { reservationId: 'r-race' });
    const b = await pay(td, { reservationId: 'r-race' });
    expect(a.allow && b.allow).toBe(true);
    await gate.finishSigning('r-race', false); // request A: provider failed, budget returned
    // Request B's provider call succeeded, but it must not hand out a signature for a cancelled reservation.
    expect(await gate.finishSigning('r-race', true)).toBe(false);
    expect((await gate.activeGrant(AGENT))?.totals.reservedUsd).toBe('0.00');
  });

  it('compaction folds old settled reservations into the grant and keeps every total the same', async () => {
    const { install, pay, gate, store, clock } = setup();
    await install({ perDayLimit: '0.30' });
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push((await pay(eip3009(cents(4), { validBefore: START + 60 }))).reservationId!);
    await gate.commit(ids[0], AGENT);
    await gate.commit(ids[1], AGENT);
    clock.now = START + 61;
    await gate.releaseExpired(async (r) => r.reservationId === ids[2]); // ids[2] used → committed; 3 and 4 released
    const before = await gate.activeGrant(AGENT);
    expect(before?.totals).toMatchObject({ spentUsd: '0.12', reservedUsd: '0.00' });

    // Same day: nothing is compacted (the per-day total still needs the records).
    expect(await gate.compact()).toBe(0);
    clock.now = START + 2 * 86_400;
    const today = await pay(eip3009(cents(5)));
    expect(await gate.compact()).toBe(5);
    expect(Object.keys(store.ledger.state.reservations)).toEqual([today.reservationId]);
    expect((await gate.activeGrant(AGENT))?.totals).toMatchObject({ spentUsd: '0.12', reservedUsd: '0.05', todayUsd: '0.05' });
    // The archived spend survives the owner updating the grant.
    await install({ perDayLimit: '0.30', totalLimit: '0.70', nonce: '2' });
    expect((await gate.activeGrant(AGENT))?.remainingUsd).toBe('0.53');
  });

  it('rejects grant times that are not plausible unix seconds', async () => {
    const { gate } = setup();
    const ms = await signGrant(baseGrant({ expiresAt: Date.now() + 86_400_000 }));
    expect(await gate.installGrant(ms)).toMatchObject({ ok: false, reason: 'grant_invalid' });
  });
});


describe('review fixes', () => {
  const PERMIT_SPENDER = '0x000000000000000000000000000000000000a002';
  const permit = (token: `0x${string}` = TOKEN6) => ({
    domain: { name: 'Test USD', version: '1', chainId: 999001, verifyingContract: token },
    types: { Permit: [{ name: 'owner', type: 'address' }, { name: 'spender', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }] },
    primaryType: 'Permit',
    message: { owner: wallet.address, spender: PERMIT_SPENDER, value: 2n ** 256n - 1n, nonce: 0n, deadline: 1n },
  });

  it('an authorization valid past the grant expiry or the maximum window is refused', async () => {
    const { install, pay } = setup();
    await install({ expiresAt: START + 3600 });
    expect(await pay(eip3009(cents(1), { validBefore: 2 ** 53 }))).toMatchObject({ allow: false, reason: 'validity_too_long' });
    expect(await pay(permit2(cents(1), { deadline: START + 3601 }))).toMatchObject({ allow: false, reason: 'validity_too_long' });
    // Without an expiry, 900 seconds from now is the limit.
    const s2 = setup();
    await s2.install();
    expect(await s2.pay(eip3009(cents(1), { validBefore: START + 901 }))).toMatchObject({ allow: false, reason: 'validity_too_long' });
    expect((await s2.pay(eip3009(cents(1), { validBefore: START + 900 }))).allow).toBe(true);
  });

  it('every reservation can be released once its authorization has expired', async () => {
    const { install, pay, gate, clock, store } = setup();
    await install();
    for (let i = 0; i < 3; i++) expect((await pay(eip3009(cents(4)))).allow).toBe(true);
    clock.now = START + 901;
    const r = await gate.releaseExpired(async () => false);
    expect(r.released).toHaveLength(3);
    expect(Object.values(store.ledger.state.reservations).every((x) => x.status === 'released')).toBe(true);
  });

  it('a zero-value payment is refused and leaves no ledger entry', async () => {
    const { install, pay, store } = setup();
    await install();
    expect(await pay(eip3009(0n))).toMatchObject({ allow: false, reason: 'amount_zero' });
    expect(await pay(permit2(0n))).toMatchObject({ allow: false, reason: 'amount_zero' });
    expect(Object.keys(store.ledger.state.reservations)).toHaveLength(0);
    expect(Object.keys(store.ledger.state.results)).toHaveLength(0);
  });

  it('a permit is checked against the grant first: no grant, a revoked grant or another token refuses', async () => {
    const { install, gate } = setup({}, { permitSpenders: [PERMIT_SPENDER] });
    const ask = (typedData: ReturnType<typeof permit>) => gate.authorizeTypedData({ agent: AGENT, wallet: wallet.address, typedData });
    expect(await ask(permit())).toMatchObject({ allow: false, reason: 'no_grant' });
    await install();
    expect((await ask(permit())).allow).toBe(true);
    expect(await ask(permit('0x00000000000000000000000000000000000b0bad'))).toMatchObject({ allow: false, reason: 'asset_not_allowed' });
    expect((await gate.revokeGrant(await signRevocation({ grantId: 'g-1', owner: owner.address, revokedAt: START }))).ok).toBe(true);
    expect(await ask(permit())).toMatchObject({ allow: false, reason: 'grant_revoked' });
  });

  it('ids that name Object.prototype members are plain unknown ids', async () => {
    const { gate, store, pay, install } = setup();
    for (const id of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
      expect(await gate.readGrant(id)).toBeUndefined();
      expect(await gate.revokeGrant(await signRevocation({ grantId: id, owner: owner.address, revokedAt: START }))).toMatchObject({ ok: false, reason: 'not_found' });
      expect(await gate.commit(id, AGENT)).toBeUndefined();
      expect(await gate.finishSigning(id, true)).toBe(false);
    }
    expect(await gate.activeGrant('constructor')).toBeUndefined();
    await install();
    // A reservation id of __proto__ is stored as data, never as a prototype.
    expect((await pay(eip3009(cents(1)), { reservationId: '__proto__' })).allow).toBe(true);
    expect(Object.getPrototypeOf(store.ledger.state.reservations)).toBe(Object.prototype);
    expect(Object.getPrototypeOf(store.ledger.state.results)).toBe(Object.prototype);
    expect(JSON.parse(JSON.stringify(store.ledger.state)).reservations.__proto__.reservationId).toBe('__proto__');
  });
});
