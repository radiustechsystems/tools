/**
 * The budget ledger: grants, revocations and reservations, as a synchronous state machine over a
 * JSON-serializable state. Every mutation is one synchronous call, so a store that runs it under a
 * single-threaded owner (one JavaScript event loop, one Durable Object) is atomic: nothing can
 * interleave between "check the limits" and "record the reservation".
 *
 * `BudgetStore` is the async interface the proxy uses; `MemoryBudgetStore` implements it over a
 * ledger in memory (tests, demo), and the wallet proxy implements it over a Durable Object.
 */
import { formatUsd, parseUsd } from './usd.js';
import type { LedgerTotals, ReasonCode, Reservation, SignedGrant } from './types.js';

export interface GrantRecord extends SignedGrant {
  /** Unix seconds when it was installed. */
  installedAt: number;
  revoked?: { revokedAt: number; at: number };
  /** Dollars spent under this grant by committed reservations that compaction has since removed. */
  archivedSpentUsd?: string;
}

/** What compaction removed, so a store can delete the same records. */
export interface CompactResult {
  removedReservations: string[];
  removedResults: string[];
  touchedGrants: string[];
}

export interface LedgerState {
  grants: Record<string, GrantRecord>;
  /** agent → grantId of the installed grant. */
  active: Record<string, string>;
  /** agent → highest installed nonce (decimal string). */
  agentNonce: Record<string, string>;
  reservations: Record<string, Reservation>;
  /** reservationId → first result, for idempotent retries. */
  results: Record<string, { grantId: string; authorizationId: string; result: ReserveResult; at?: number; signed?: boolean }>;
}

export interface ReserveLimits {
  totalUsd: string;
  perDayUsd?: string;
}

export interface ReserveResult {
  ok: boolean;
  reason?: Extract<ReasonCode, 'over_total' | 'over_per_day' | 'reservation_conflict' | 'no_grant' | 'grant_revoked'>;
  reservation?: Reservation;
  remainingUsd: string;
  /** True when this is the stored result of an earlier call with the same reservationId. */
  replayed?: boolean;
}

export interface InstallResult {
  ok: boolean;
  reason?: Extract<ReasonCode, 'grant_revoked' | 'grant_nonce_stale'>;
  record?: GrantRecord;
  /** The grant it replaced, if any. */
  replaced?: string;
}

export interface ReleaseResult {
  released: string[];
  committed: string[];
}

/** Was this reservation's authorization used on chain? Injected (an RPC read in production). */
export type IsAuthorizationUsed = (reservation: Reservation) => Promise<boolean>;

export interface BudgetStore {
  installGrant(signed: SignedGrant, now: number): Promise<InstallResult>;
  revokeGrant(grantId: string, revokedAt: number, now: number): Promise<GrantRecord | undefined>;
  getGrant(grantId: string): Promise<GrantRecord | undefined>;
  activeGrant(agent: string): Promise<GrantRecord | undefined>;
  totals(grantId: string, now: number): Promise<LedgerTotals>;
  /**
   * Atomically reserve: only if spent + reserved + amount stays within every limit. A repeated
   * reservationId returns the first result; repeating it for a different authorization is a
   * `reservation_conflict`.
   */
  reserve(grantId: string, reservation: Reservation, limits: ReserveLimits): Promise<ReserveResult>;
  /**
   * Mark a reservation spent (settlement observed). With `agent`, only a reservation under one of
   * that agent's grants is committed, so one agent cannot pin another's reservations.
   */
  commit(reservationId: string, agent?: string): Promise<Reservation | undefined>;
  /** Release reservations past `releaseAfter` whose authorization was never used; commit the used ones. */
  releaseExpired(now: number, isAuthorizationUsed: IsAuthorizationUsed): Promise<ReleaseResult>;
  /**
   * Report how signing ended for a reservation. `signed: true` confirms it and returns false when
   * the reservation was cancelled meanwhile: the caller must then discard the signature.
   * `signed: false` (the signer failed, nothing was returned) gives the budget back, unless a
   * signature for it was already confirmed.
   */
  finishSigning(reservationId: string, signed: boolean): Promise<boolean>;
  /** Fold settled reservations from before today into their grant and drop them. Returns how many. */
  compact(now: number): Promise<number>;
}

const DAY = 86_400;

export function emptyLedgerState(): LedgerState {
  return { grants: {}, active: {}, agentNonce: {}, reservations: {}, results: {} };
}

export class BudgetLedger {
  constructor(readonly state: LedgerState = emptyLedgerState()) {}

  installGrant(signed: SignedGrant, now: number): InstallResult {
    const { grant } = signed;
    const existing = own(this.state.grants, grant.grantId);
    if (existing?.revoked) return { ok: false, reason: 'grant_revoked' };
    const current = own(this.state.agentNonce, grant.agent);
    if (current !== undefined && BigInt(grant.nonce) <= BigInt(current)) {
      const activeId = own(this.state.active, grant.agent);
      const active = activeId === undefined ? undefined : own(this.state.grants, activeId);
      // Re-sending the exact grant that is installed is a no-op, not an error.
      if (active && active.signature === signed.signature && active.grant.grantId === grant.grantId) return { ok: true, record: active };
      return { ok: false, reason: 'grant_nonce_stale' };
    }
    if (existing && existing.grant.agent !== grant.agent) return { ok: false, reason: 'grant_nonce_stale' };
    const replaced = own(this.state.active, grant.agent);
    const record: GrantRecord = { grant, signature: signed.signature, installedAt: now };
    // A new version of the same grant id keeps its ledger, including what compaction archived.
    if (existing?.archivedSpentUsd) record.archivedSpentUsd = existing.archivedSpentUsd;
    setOwn(this.state.grants, grant.grantId, record);
    setOwn(this.state.active, grant.agent, grant.grantId);
    setOwn(this.state.agentNonce, grant.agent, grant.nonce);
    return { ok: true, record, replaced: replaced && replaced !== grant.grantId ? replaced : undefined };
  }

  revokeGrant(grantId: string, revokedAt: number, now: number): GrantRecord | undefined {
    const record = own(this.state.grants, grantId);
    if (!record) return undefined;
    record.revoked ??= { revokedAt, at: now };
    return record;
  }

  getGrant(grantId: string): GrantRecord | undefined {
    return own(this.state.grants, grantId);
  }

  activeGrant(agent: string): GrantRecord | undefined {
    const id = own(this.state.active, agent);
    return id ? own(this.state.grants, id) : undefined;
  }

  totals(grantId: string, now: number): LedgerTotals {
    const t = this.sums(grantId, now);
    return { spentUsd: formatUsd(t.spent), reservedUsd: formatUsd(t.reserved), todayUsd: formatUsd(t.today) };
  }

  reserve(grantId: string, reservation: Reservation, limits: ReserveLimits): ReserveResult {
    const record = own(this.state.grants, grantId);
    // The installed grant is the source of truth. The caller read the grant before this call and
    // the owner may have lowered or replaced it since, so take the stricter of the two.
    const total = record ? minBig(parseUsd(limits.totalUsd), parseUsd(record.grant.totalLimit)) : parseUsd(limits.totalUsd);
    const perDay = strictestPerDay(limits.perDayUsd, record?.grant.perDayLimit);
    const prior = own(this.state.results, reservation.reservationId);
    if (prior) {
      if (prior.grantId !== grantId || prior.authorizationId !== reservation.authorizationId) {
        return { ok: false, reason: 'reservation_conflict', remainingUsd: this.remaining(grantId, total, reservation.createdAt) };
      }
      return { ...prior.result, replayed: true };
    }
    let result: ReserveResult;
    if (!record || own(this.state.active, record.grant.agent) !== grantId) {
      // Unknown, or no longer the agent's installed grant (the owner replaced it).
      result = { ok: false, reason: 'no_grant', remainingUsd: '0.00' };
    } else if (record.revoked) {
      result = { ok: false, reason: 'grant_revoked', remainingUsd: this.remaining(grantId, total, reservation.createdAt) };
    } else {
      const sums = this.sums(grantId, reservation.createdAt);
      const amount = parseUsd(reservation.amountUsd);
      const used = sums.spent + sums.reserved;
      if (perDay !== undefined && sums.today + amount > perDay) {
        result = { ok: false, reason: 'over_per_day', remainingUsd: formatUsd(nonNegative(total - used)) };
      } else if (used + amount > total) {
        result = { ok: false, reason: 'over_total', remainingUsd: formatUsd(nonNegative(total - used)) };
      } else {
        const stored: Reservation = { ...reservation, grantId, status: 'reserved' };
        setOwn(this.state.reservations, stored.reservationId, stored);
        result = { ok: true, reservation: stored, remainingUsd: formatUsd(total - used - amount) };
      }
    }
    setOwn(this.state.results, reservation.reservationId, { grantId, authorizationId: reservation.authorizationId, result, at: reservation.createdAt });
    return result;
  }

  commit(reservationId: string, agent?: string): Reservation | undefined {
    const r = own(this.state.reservations, reservationId);
    if (!r) return undefined;
    if (agent !== undefined && own(this.state.grants, r.grantId)?.grant.agent !== agent) return undefined;
    if (r.status === 'reserved') r.status = 'committed';
    return r;
  }

  release(reservationId: string): Reservation | undefined {
    const r = own(this.state.reservations, reservationId);
    if (r?.status === 'reserved') r.status = 'released';
    return r;
  }

  finishSigning(reservationId: string, signed: boolean): boolean {
    const memo = own(this.state.results, reservationId);
    const r = own(this.state.reservations, reservationId);
    if (signed) {
      // Confirm: only a live reservation backs a signature that leaves the proxy.
      if (!memo || !memo.result.ok || !r || r.status === 'released') return false;
      memo.signed = true;
      return true;
    }
    // The signer failed and returned nothing. If no signature was ever confirmed for this
    // reservation, it holds no budget; forget it so a retry reserves afresh.
    if (!memo || memo.signed) return true;
    if (r && r.status !== 'reserved') return true;
    delete this.state.reservations[reservationId];
    delete this.state.results[reservationId];
    return true;
  }

  /**
   * Drop reservations that are settled (committed or released) and were created before today
   * (UTC), adding committed amounts to the grant's archived spend so every total stays the same.
   * Today's records stay: the per-day total is computed from them. Idempotency results older than
   * a day with no reservation behind them (refusals) go too.
   */
  compact(now: number): CompactResult {
    const today = Math.floor(now / DAY);
    const out: CompactResult = { removedReservations: [], removedResults: [], touchedGrants: [] };
    for (const r of Object.values(this.state.reservations)) {
      if (r.status === 'reserved' || Math.floor(r.createdAt / DAY) >= today) continue;
      const grant = own(this.state.grants, r.grantId);
      if (r.status === 'committed') {
        if (!grant) continue; // never lose spend that has no grant to carry it
        grant.archivedSpentUsd = formatUsd(parseUsd(grant.archivedSpentUsd ?? '0') + parseUsd(r.amountUsd));
        if (!out.touchedGrants.includes(r.grantId)) out.touchedGrants.push(r.grantId);
      }
      delete this.state.reservations[r.reservationId];
      out.removedReservations.push(r.reservationId);
      if (own(this.state.results, r.reservationId)) {
        delete this.state.results[r.reservationId];
        out.removedResults.push(r.reservationId);
      }
    }
    for (const [id, memo] of Object.entries(this.state.results)) {
      if (own(this.state.reservations, id) || (memo.at ?? 0) > now - DAY) continue;
      delete this.state.results[id];
      out.removedResults.push(id);
    }
    return out;
  }

  /** Reservations whose authorization window has closed and that are still only reserved. */
  expiredReservations(now: number): Reservation[] {
    return Object.values(this.state.reservations).filter((r) => r.status === 'reserved' && r.releaseAfter < now);
  }

  private remaining(grantId: string, total: bigint, now: number): string {
    const s = this.sums(grantId, now);
    return formatUsd(nonNegative(total - s.spent - s.reserved));
  }

  private sums(grantId: string, now: number): { spent: bigint; reserved: bigint; today: bigint } {
    const day = Math.floor(now / DAY);
    const archived = own(this.state.grants, grantId)?.archivedSpentUsd;
    let spent = archived ? parseUsd(archived) : 0n;
    let reserved = 0n;
    let today = 0n;
    for (const r of Object.values(this.state.reservations)) {
      if (r.grantId !== grantId || r.status === 'released') continue;
      const amount = parseUsd(r.amountUsd);
      if (r.status === 'committed') spent += amount;
      else reserved += amount;
      if (Math.floor(r.createdAt / DAY) === day) today += amount;
    }
    return { spent, reserved, today };
  }
}

/**
 * Release or commit expired reservations against a ledger: the on-chain checks run first
 * (concurrently, outside any lock), then each outcome is applied only if the reservation is still
 * `reserved`. A failed check leaves the reservation reserved (fail closed: budget stays consumed).
 */
export async function releaseExpiredOn(ledger: BudgetLedger, now: number, isAuthorizationUsed: IsAuthorizationUsed, apply: (fn: () => void) => Promise<void> | void = (fn) => fn()): Promise<ReleaseResult> {
  const candidates = ledger.expiredReservations(now);
  const checks = await Promise.all(
    candidates.map(async (r) => {
      try {
        return { id: r.reservationId, used: await isAuthorizationUsed(r) };
      } catch {
        return { id: r.reservationId, used: undefined };
      }
    }),
  );
  const out: ReleaseResult = { released: [], committed: [] };
  await apply(() => {
    for (const { id, used } of checks) {
      if (used === undefined) continue;
      if (own(ledger.state.reservations, id)?.status !== 'reserved') continue;
      if (used) {
        ledger.commit(id);
        out.committed.push(id);
      } else {
        ledger.release(id);
        out.released.push(id);
      }
    }
  });
  return out;
}

/** A `BudgetStore` in memory. Each operation runs synchronously on one ledger, so it is atomic. */
export class MemoryBudgetStore implements BudgetStore {
  readonly ledger: BudgetLedger;
  constructor(state?: LedgerState) {
    this.ledger = new BudgetLedger(state);
  }
  async installGrant(signed: SignedGrant, now: number) {
    return this.ledger.installGrant(signed, now);
  }
  async revokeGrant(grantId: string, revokedAt: number, now: number) {
    return this.ledger.revokeGrant(grantId, revokedAt, now);
  }
  async getGrant(grantId: string) {
    return this.ledger.getGrant(grantId);
  }
  async activeGrant(agent: string) {
    return this.ledger.activeGrant(agent);
  }
  async totals(grantId: string, now: number) {
    return this.ledger.totals(grantId, now);
  }
  async reserve(grantId: string, reservation: Reservation, limits: ReserveLimits) {
    return this.ledger.reserve(grantId, reservation, limits);
  }
  async commit(reservationId: string, agent?: string) {
    return this.ledger.commit(reservationId, agent);
  }
  async releaseExpired(now: number, isAuthorizationUsed: IsAuthorizationUsed) {
    return releaseExpiredOn(this.ledger, now, isAuthorizationUsed);
  }
  async finishSigning(reservationId: string, signed: boolean) {
    return this.ledger.finishSigning(reservationId, signed);
  }
  async compact(now: number) {
    return this.ledger.compact(now).removedReservations.length;
  }
}

function minBig(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

function strictestPerDay(passed: string | undefined, stored: string | undefined): bigint | undefined {
  const values = [passed, stored].filter((v): v is string => Boolean(v)).map(parseUsd);
  return values.length === 0 ? undefined : values.reduce(minBig);
}

function nonNegative(v: bigint): bigint {
  return v > 0n ? v : 0n;
}

/**
 * Ledger maps are plain objects keyed by client-chosen strings (grant ids, reservation ids, agent
 * aliases). Read and write only own properties, so a key such as `__proto__` or `constructor`
 * neither finds `Object.prototype` members nor replaces an object's prototype.
 */
function own<T>(map: Record<string, T>, key: string): T | undefined {
  return Object.prototype.hasOwnProperty.call(map, key) ? map[key] : undefined;
}

function setOwn<T>(map: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(map, key, { value, writable: true, enumerable: true, configurable: true });
}
