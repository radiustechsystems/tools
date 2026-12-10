/**
 * Bug-hunt probes for owner-locked budgets: malformed and hostile requests never crash the proxy
 * step or get a signature, and a randomized run never lets spending exceed the owner's limit.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import * as budget from '../src/budget/index.js';
import { AGENT, DOMAIN, baseGrant, eip3009, fixtureClock, owner, permit2, signGrant, wallet } from './budgetFixtures.js';
// @ts-expect-error plain ESM helper
import { createReferenceProxy } from '../../../scripts/budget/reference-proxy.mjs';

const TOKEN = 'agent-token';
const json = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x));

async function proxyWithGrant() {
  const proxy = createReferenceProxy(budget, { agents: { [AGENT]: { account: wallet, owner: owner.address } }, agentToken: TOKEN, domain: DOMAIN });
  const put = await proxy.fetch(`${proxy.url}/grants`, { method: 'PUT', body: json(await signGrant(baseGrant())) });
  expect(put.status).toBe(200);
  const sign = (body: unknown) => proxy.fetch(`${proxy.url}/v1/wallets/${AGENT}/sign-typed-data`, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}` }, body: typeof body === 'string' ? body : json(body) });
  return { proxy, sign };
}

// The reference proxy runs on the real clock, so default authorizations must too.
beforeEach(() => {
  fixtureClock.now = Math.floor(Date.now() / 1000);
});

describe('hostile sign-typed-data requests', () => {
  it('never crash and never get a signature', async () => {
    const { sign } = await proxyWithGrant();
    const good = eip3009(10_000n);
    const mutate = (fn: (td: any) => void) => {
      const td = JSON.parse(json(eip3009(10_000n)));
      fn(td);
      return td;
    };
    const cases: unknown[] = [
      [],
      'x',
      null,
      { ...good, message: null },
      { ...good, types: null },
      { ...good, domain: 'x' },
      { ...good, primaryType: { toString: 'x' } },
      mutate((td) => (td.message.value = '-1')),
      mutate((td) => (td.message.value = '1e3')),
      mutate((td) => (td.message.value = 1.5)),
      mutate((td) => (td.message.value = '010000')),
      mutate((td) => (td.message.value = { hex: '0x1' })),
      mutate((td) => (td.message.value = '0x' + 'f'.repeat(65))),
      mutate((td) => (td.message.nonce = '0x01')),
      mutate((td) => (td.message.nonce = 7)),
      mutate((td) => delete td.message.validBefore),
      mutate((td) => (td.message.to = '0x123')),
      mutate((td) => (td.domain.chainId = 0)),
      mutate((td) => (td.domain.chainId = '-5')),
      mutate((td) => delete td.domain.verifyingContract),
      mutate((td) => (td.types.TransferWithAuthorization = 'nope')),
      mutate((td) => (td.types.EIP712Domain = [{ name: 'name', type: 'string' }])),
      mutate((td) => (td.primaryType = 'Permit')),
      mutate((td) => (td.primaryType = '__proto__')),
    ];
    for (const typedData of cases) {
      const res = await sign({ typedData, budget: { reservationId: 'x', host: 'api.seller.test' } });
      const body = await res.json();
      expect(res.status, json(typedData).slice(0, 80)).toBeGreaterThanOrEqual(400);
      expect(res.status, json(typedData).slice(0, 80)).toBeLessThan(500);
      expect(body.signature).toBeUndefined();
    }
  });

  it('odd budget fields are ignored or bounded, not stored verbatim', async () => {
    const { sign, proxy } = await proxyWithGrant();
    const huge = 'r'.repeat(100_000);
    const res = await sign({ typedData: eip3009(10_000n), budget: { reservationId: huge, host: 'api.seller.test' } });
    expect(res.status).toBe(200);
    expect(json(proxy.store.ledger.state).length).toBeLessThan(10_000);
    const weird = await sign({ typedData: eip3009(10_000n), budget: { reservationId: { a: 1 }, host: ['api.seller.test'], decimals: '6' } });
    expect(weird.status).toBe(403); // host missing → the grant lists hosts
    expect(await (await sign('{not json')).json()).toMatchObject({ error: {} });
  });

  it('hostile /grants requests are refused without crashing', async () => {
    const { proxy } = await proxyWithGrant();
    const signed = await signGrant(baseGrant({ nonce: '2' }));
    const bodies: unknown[] = [
      null,
      [],
      {},
      { grant: null, signature: '0x' },
      { grant: signed.grant, signature: 'zz' },
      { grant: signed.grant, signature: '0x' + '00'.repeat(65) },
      { grant: { ...signed.grant, nonce: '9'.repeat(90) }, signature: signed.signature },
      { grant: { ...signed.grant, allow: null }, signature: signed.signature },
      { grant: { ...signed.grant, totalLimit: 100 }, signature: signed.signature },
      { grant: { ...signed.grant, expiresAt: -1 }, signature: signed.signature },
    ];
    for (const b of bodies) {
      const res = await proxy.fetch(`${proxy.url}/grants`, { method: 'PUT', body: json(b) });
      expect(res.status, json(b).slice(0, 80)).toBeGreaterThanOrEqual(400);
      expect(res.status).toBeLessThan(500);
    }
    for (const path of ['/grants/%E0%A4%A/revoke', '/grants/%E0%A4%A', '/grants/a/b/c', '/grants/g-1/revoke']) {
      const res = await proxy.fetch(`${proxy.url}${path}`, { method: path.endsWith('revoke') ? 'POST' : 'GET', body: path.endsWith('revoke') ? json({ revocation: { grantId: 'g-1', owner: owner.address, revokedAt: -3 }, signature: '0x00' }) : undefined });
      expect(res.status, path).toBeGreaterThanOrEqual(400);
      expect(res.status, path).toBeLessThan(500);
    }
    expect((await proxy.gate.activeGrant(AGENT))?.grant.nonce).toBe('1');
  });
});

describe('randomized ledger invariant', () => {
  it('spent + reserved never exceeds the installed limit, across payments, replacements, commits and releases', async () => {
    let seed = 0x5eed;
    const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff), seed % n);
    for (let round = 0; round < 20; round++) {
      const store = new budget.MemoryBudgetStore();
      const clock = { now: 1_900_000_000 };
      const gate = budget.createBudgetGate({ store, domain: DOMAIN, ownerFor: () => owner.address, now: () => clock.now, releaseGraceSeconds: 0, permit2: { contracts: ['0x000000000000000000000000000000000000a002'], spenders: ['0x000000000000000000000000000000000000a003'] } });
      let nonce = 1;
      let limit = budget.parseUsd('0.50');
      await gate.installGrant(await signGrant(baseGrant({ totalLimit: '0.50', nonce: String(nonce) })));
      const used = new Set<string>();
      for (let step = 0; step < 60; step++) {
        const op = rnd(10);
        if (op < 6) {
          const amount = BigInt(1 + rnd(120_000));
          const td = rnd(2) ? eip3009(amount, { validBefore: clock.now + 30 + rnd(300) }) : permit2(amount, { deadline: clock.now + 30 + rnd(300) });
          const batch = Array.from({ length: 1 + rnd(4) }, () => gate.authorizeTypedData({ agent: AGENT, wallet: wallet.address, typedData: td, host: 'api.seller.test', reservationId: rnd(3) ? undefined : `r${rnd(5)}` }));
          for (const d of await Promise.all(batch)) {
            if (!d.allow) continue;
            await gate.finishSigning(d.reservationId!, true);
            if (rnd(2)) used.add(d.reservationId!);
          }
        } else if (op === 6) {
          nonce += 1;
          const next = ['0.50', '0.80', '1.20'][rnd(3)];
          const r = await gate.installGrant(await signGrant(baseGrant({ totalLimit: next, nonce: String(nonce) })));
          if (r.ok && budget.parseUsd(next) > limit) limit = budget.parseUsd(next);
        } else if (op === 7) {
          const ids = Object.keys(store.ledger.state.reservations);
          if (ids.length) await gate.commit(ids[rnd(ids.length)], AGENT);
        } else if (op === 8) {
          clock.now += rnd(200);
          await gate.releaseExpired(async (r) => used.has(r.reservationId));
        } else {
          // A day passes; compaction must not change any total. Sometimes a signer fails first.
          const ids = Object.keys(store.ledger.state.reservations);
          if (ids.length && rnd(2)) {
            const id = ids[rnd(ids.length)];
            if (!used.has(id)) await gate.finishSigning(id, false);
          }
          clock.now += 86_400 * (1 + rnd(2));
          const before = await store.totals('g-1', clock.now);
          await gate.compact();
          expect(await store.totals('g-1', clock.now)).toEqual(before);
        }
        const t = await store.totals('g-1', clock.now);
        // Limits only ever went up in this run, so the high-water limit bounds all spending.
        expect(budget.parseUsd(t.spentUsd) + budget.parseUsd(t.reservedUsd)).toBeLessThanOrEqual(limit);
      }
      // Nothing the chain "used" was ever released.
      for (const id of used) expect(store.ledger.state.reservations[id]?.status ?? 'compacted-after-commit').not.toBe('released');
    }
  });
});

describe('hostile /grants paths and bodies', () => {
  it('grant ids that name Object.prototype members answer 401 or 404, never crash', async () => {
    const { proxy } = await proxyWithGrant();
    for (const id of ['constructor', '__proto__', 'toString']) {
      const read = await proxy.fetch(`${proxy.url}/grants/${id}`, { headers: { authorization: `Bearer ${TOKEN}` } });
      expect(read.status).toBe(404);
      const anon = await proxy.fetch(`${proxy.url}/grants/${id}`);
      expect(anon.status).toBe(401);
      const revoke = await proxy.fetch(`${proxy.url}/grants/${id}/revoke`, { method: 'POST', body: json({ revocation: { grantId: id, owner: owner.address, revokedAt: 1 }, signature: '0x' + '00'.repeat(65) }) });
      expect(revoke.status).toBe(404);
    }
  });

  it('a body over the limit is refused with 413', async () => {
    const { proxy } = await proxyWithGrant();
    const big = json({ grant: { pad: 'x'.repeat(20_000) }, signature: '0x' });
    expect((await proxy.fetch(`${proxy.url}/grants`, { method: 'PUT', body: big })).status).toBe(413);
  });
});
