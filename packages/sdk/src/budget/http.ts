/**
 * The HTTP contract for owner-locked budgets, on web-standard `Request` / `Response` (no I/O of
 * its own). The wallet proxy mounts it; the SDK and CLI tests run the same code in process.
 *
 *   PUT  /grants                 { grant, signature, ifAbsent? }   owner signature only
 *   POST /grants/{id}/revoke     { revocation, signature }   owner signature only
 *   GET  /grants/{id}            agent credential, or an owner read signature in
 *                                `X-Radius-Owner-Read: <readAt>.<signature>`
 *
 * The agent's credential is never consulted on a write: a request carrying it and no valid owner
 * signature is refused exactly like any other. Nothing here, and nothing in the proxy, lets an
 * agent raise, extend or redirect a grant.
 *
 * Refusals to sign are `403 { error: { code: 'BUDGET_REFUSED', message, reason, remainingUsd,
 * grantId, reservationId } }`; grant writes refused are `403 { error: { code: 'GRANT_REFUSED', … } }`.
 */
import { verifyGrantRead } from './grant.js';
import type { BudgetDomainConfig } from './types.js';
import type { BudgetGate, GateDecision, GrantView } from './gate.js';

export interface GrantRoutesOptions {
  gate: BudgetGate;
  domain: BudgetDomainConfig;
  ownerFor(agent: string): `0x${string}` | undefined;
  /** Did the request present a valid agent credential? Only consulted for reads. */
  isAgentAuthorized(request: Request): boolean;
  /** Unix seconds (default: the clock). */
  now?: () => number;
  /** How old an owner read signature may be, in seconds (default 300). */
  readMaxAgeSeconds?: number;
  /** Largest request body accepted, in bytes (default 16384). A larger one is refused with 413. */
  maxBodyBytes?: number;
}

/** The JSON body of a `BUDGET_REFUSED` answer. */
export function budgetRefusal(decision: GateDecision): { error: Record<string, unknown> } {
  return {
    error: {
      code: 'BUDGET_REFUSED',
      message: decision.message ?? `refused by the owner's spending grant: ${decision.reason}`,
      reason: decision.reason,
      remainingUsd: decision.remainingUsd,
      grantId: decision.grantId,
      ...(decision.reservationId ? { reservationId: decision.reservationId } : {}),
    },
  };
}

/** What an allowed signature reports back, under `budget` in the response. */
export function budgetReport(decision: GateDecision): { grantId: string; remainingUsd: string; reservationId?: string } | undefined {
  if (!decision.budgeted || !decision.grantId) return undefined;
  return { grantId: decision.grantId, remainingUsd: decision.remainingUsd, ...(decision.reservationId ? { reservationId: decision.reservationId } : {}) };
}

/** Handle a `/grants` route, or return undefined when the path is not one. */
export async function handleGrantRoutes(request: Request, options: GrantRoutesOptions): Promise<Response | undefined> {
  const url = new URL(request.url);
  const parts = url.pathname.split('/').filter(Boolean);
  if (parts[0] !== 'grants') return undefined;
  const now = options.now ?? (() => Math.floor(Date.now() / 1000));
  const { gate } = options;
  const maxBody = options.maxBodyBytes ?? 16_384;

  if (parts.length === 1 && request.method === 'PUT') {
    const body = await readJson(request, maxBody);
    if (body === TOO_LARGE) return error(413, 'BODY_TOO_LARGE', `request body is over ${maxBody} bytes`);
    if (!body || !isRecord(body.grant) || typeof body.signature !== 'string') return error(400, 'INVALID_REQUEST', 'PUT /grants needs { grant, signature }');
    // `ifAbsent` lets a client that believes it is creating a grant fail instead of silently
    // replacing one it could not read. It can only block an install, never cause one.
    if (body.ifAbsent === true && typeof body.grant.grantId === 'string' && (await gate.readGrant(body.grant.grantId))) {
      return error(409, 'GRANT_EXISTS', 'a grant with this id is already installed');
    }
    const r = await gate.installGrant({ grant: body.grant as never, signature: body.signature as `0x${string}` });
    if (!r.ok) return error(403, 'GRANT_REFUSED', r.message ?? 'grant refused', { reason: r.reason });
    return json(200, { grant: r.view, ...(r.replaced ? { replaced: r.replaced } : {}) });
  }

  if (parts.length === 3 && parts[2] === 'revoke' && request.method === 'POST') {
    const grantId = safeDecode(parts[1]);
    if (grantId === undefined) return error(400, 'INVALID_REQUEST', 'malformed grant id');
    const body = await readJson(request, maxBody);
    if (body === TOO_LARGE) return error(413, 'BODY_TOO_LARGE', `request body is over ${maxBody} bytes`);
    if (!body || !isRecord(body.revocation) || typeof body.signature !== 'string') return error(400, 'INVALID_REQUEST', 'POST /grants/{id}/revoke needs { revocation, signature }');
    if (body.revocation.grantId !== grantId) return error(400, 'INVALID_REQUEST', 'revocation.grantId does not match the path');
    const r = await gate.revokeGrant({ revocation: body.revocation as never, signature: body.signature as `0x${string}` });
    if (!r.ok) return r.reason === 'not_found' ? error(404, 'GRANT_NOT_FOUND', 'unknown grant id') : error(403, 'GRANT_REFUSED', r.message ?? 'revocation refused', { reason: r.reason });
    return json(200, { grant: r.view });
  }

  if (parts.length === 2 && request.method === 'GET') {
    const grantId = safeDecode(parts[1]);
    if (grantId === undefined) return error(400, 'INVALID_REQUEST', 'malformed grant id');
    const v = await gate.readGrant(grantId);
    const authorized = options.isAgentAuthorized(request) || (v ? await ownerRead(request, v, grantId, options, now()) : false);
    if (!authorized) return error(401, 'UNAUTHORIZED', 'reading a grant needs the agent credential or an owner read signature');
    if (!v) return error(404, 'GRANT_NOT_FOUND', 'unknown grant id');
    return json(200, { grant: v });
  }

  return error(404, 'NOT_FOUND', 'Not found');
}

async function ownerRead(request: Request, v: GrantView, grantId: string, options: GrantRoutesOptions, now: number): Promise<boolean> {
  const header = request.headers.get('x-radius-owner-read');
  const m = header ? /^([0-9]{1,12})\.(0x[0-9a-fA-F]+)$/.exec(header) : null;
  if (!m) return false;
  const readAt = Number(m[1]);
  if (Math.abs(now - readAt) > (options.readMaxAgeSeconds ?? 300)) return false;
  const owner = options.ownerFor(v.grant.agent);
  if (!owner) return false;
  return verifyGrantRead({ grantId, owner, readAt }, m[2] as `0x${string}`, { domain: options.domain, owner });
}

function safeDecode(part: string): string | undefined {
  try {
    return decodeURIComponent(part);
  } catch {
    return undefined;
  }
}

const TOO_LARGE = Symbol('too large');

/** Read a JSON object body, stopping as soon as it passes `maxBytes`. */
async function readJson(request: Request, maxBytes: number): Promise<Record<string, unknown> | undefined | typeof TOO_LARGE> {
  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) return TOO_LARGE;
  if (!request.body) return undefined;
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return TOO_LARGE;
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(size);
    let at = 0;
    for (const c of chunks) {
      bytes.set(c, at);
      at += c.byteLength;
    }
    const v: unknown = JSON.parse(new TextDecoder().decode(bytes));
    return isRecord(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function error(status: number, code: string, message: string, extra: Record<string, unknown> = {}): Response {
  return json(status, { error: { code, message, ...extra } });
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
