/**
 * Generic acceptance engine (S30, F032). Subject-agnostic: a request is "this recipient is
 * asked to accept this agreement text for (subject_kind, subject_id)". Nothing calls it yet;
 * checkouts (S31) and the public page (S33) will.
 *
 * Lives in @alga-psa/db because assets and billing both already depend on it and it depends
 * on neither (importing from either would risk a package cycle).
 *
 * Security model (copied from quoteAccessLinks)
 *  - Token = 32 random bytes, base64url (43 chars). Only sha256 hex is stored. The raw token
 *    is returned exactly once, by `issueLink`; nothing here logs or persists it.
 *  - Token lookup does one tenantless hash -> tenant query; everything after is tenant-scoped.
 *  - Attempt limiting is in-memory and per-process.
 *
 * Decisions: `recordDecision` runs in one transaction holding a row lock on the request. The
 * UNIQUE (tenant, request_id) on acceptance_decisions is the backstop; a repeated call returns
 * the existing decision and writes nothing.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { Knex } from 'knex';
import { tenantDb } from '../../lib/tenantDb';

export const ACCEPTANCE_TOKEN_LENGTH = 43;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const DEFAULT_VALIDITY_MS = 30 * DAY_MS;
const MAX_VALIDITY_MS = 90 * DAY_MS;
const MIN_VALIDITY_MS = DAY_MS;

const TOKEN_DISCOVERY_TENANT = 'acceptance-token-discovery';
const TOKEN_DISCOVERY_REASON = 'public acceptance token lookup before tenant is known';

export type AcceptanceRequestState = 'pending' | 'accepted' | 'declined' | 'cancelled';
export type AcceptanceDecisionValue = 'accepted' | 'declined';
export type AcceptanceDecisionMethod = 'email_link' | 'portal' | 'msp_marked';
export type AcceptanceLinkRevokeReason = 'superseded' | 'cancelled' | 'manual';

export interface IAcceptanceRequest {
  tenant: string;
  request_id: string;
  subject_kind: string;
  subject_id: string;
  contact_id: string | null;
  user_id: string | null;
  recipient_email: string;
  agreement_text: string;
  agreement_version: string;
  agreement_hash: string;
  state: AcceptanceRequestState;
  expires_at: Date;
  created_by: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface IAcceptanceLink {
  tenant: string;
  link_id: string;
  request_id: string;
  token_hash: string;
  expires_at: Date;
  revoked_at: Date | null;
  revoked_reason: string | null;
  consumed_at: Date | null;
  use_count: number;
  last_used_at: Date | null;
  created_by: string | null;
  created_at: Date;
}

export interface IAcceptanceDecision {
  tenant: string;
  decision_id: string;
  request_id: string;
  link_id: string | null;
  decision: AcceptanceDecisionValue;
  method: AcceptanceDecisionMethod;
  actor_user_id: string | null;
  contact_id: string | null;
  signer_name: string | null;
  signer_email: string | null;
  comment: string | null;
  agreement_hash: string;
  agreement_version: string;
  ip: string | null;
  user_agent: string | null;
  decided_at: Date;
}

export interface CreateAcceptanceRequestInput {
  subjectKind: string;
  subjectId: string;
  /** Exactly one of contactId / userId. */
  recipient: { contactId?: string | null; userId?: string | null; email: string };
  agreementText: string;
  agreementVersion: string;
  expiresAt?: Date | null;
  createdBy?: string | null;
}

export interface IssueAcceptanceLinkInput {
  requestId: string;
  createdBy?: string | null;
  /** Shorter lifetime than the request; never extends past the request expiry. */
  lifetimeHours?: number | null;
}

export type AcceptanceResolveFailure = 'invalid' | 'expired' | 'revoked' | 'used' | 'decided' | 'rate_limited';

export type AcceptanceResolveResult =
  | { status: 'ok'; tenant: string; request: IAcceptanceRequest; link: IAcceptanceLink }
  | { status: AcceptanceResolveFailure };

export interface RecordAcceptanceDecisionInput {
  /** Identify the request by token (public link) or by tenant + requestId (portal / MSP). */
  token?: string;
  tenant?: string;
  requestId?: string;
  decision: AcceptanceDecisionValue;
  method: AcceptanceDecisionMethod;
  signer?: { name?: string | null; email?: string | null };
  comment?: string | null;
  ip?: string | null;
  userAgent?: string | null;
  /** Hash of the agreement text the signer was shown; must equal the request's. */
  agreementHash: string;
  actorUserId?: string | null;
  contactId?: string | null;
}

export type AcceptanceErrorCode =
  | 'invalid_input'
  | 'not_found'
  | AcceptanceResolveFailure
  | 'not_pending'
  | 'agreement_mismatch';

export class AcceptanceError extends Error {
  constructor(public readonly code: AcceptanceErrorCode, message?: string) {
    super(message ?? code);
    this.name = 'AcceptanceError';
  }
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

export const hashAgreementText = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
export const generateAcceptanceToken = (): string => randomBytes(32).toString('base64url');
export const hashAcceptanceToken = (token: string): string => createHash('sha256').update(token, 'utf8').digest('hex');
export const isWellFormedAcceptanceToken = (token: unknown): token is string =>
  typeof token === 'string' && TOKEN_PATTERN.test(token);

/** Default now+30d; floored at now+24h, capped at now+90d. */
export function computeAcceptanceExpiry(requested: Date | null | undefined, now: Date = new Date()): Date {
  const nowMs = now.getTime();
  const wanted = requested && !Number.isNaN(requested.getTime()) ? requested.getTime() : nowMs + DEFAULT_VALIDITY_MS;
  return new Date(Math.max(Math.min(wanted, nowMs + MAX_VALIDITY_MS), nowMs + MIN_VALIDITY_MS));
}

// ---------------------------------------------------------------------------
// Attempt limiting (per-process, fixed window; keys are hashes/IPs, never raw tokens)
// ---------------------------------------------------------------------------

interface Bucket { count: number; resetAt: number }
const WINDOWS = { ip: { points: 30, ms: 5 * 60_000 }, token: { points: 60, ms: 60 * 60_000 } } as const;
let buckets: Record<'ip' | 'token', Map<string, Bucket>> = { ip: new Map(), token: new Map() };

/** Test hook: reset in-memory limiter state. */
export function resetAcceptanceRateLimiters(): void {
  buckets = { ip: new Map(), token: new Map() };
}

function consume(kind: 'ip' | 'token', key: string): boolean {
  const { points, ms } = WINDOWS[kind];
  const map = buckets[kind];
  const now = Date.now();
  if (map.size > 10_000) {
    for (const [k, b] of map) if (b.resetAt <= now) map.delete(k);
  }
  let bucket = map.get(key);
  if (!bucket || bucket.resetAt <= now) {
    bucket = { count: 0, resetAt: now + ms };
    map.set(key, bucket);
  }
  bucket.count += 1;
  return bucket.count <= points;
}

function consumeAttempt(tokenHash: string, ip?: string | null): boolean {
  if (ip && !consume('ip', ip)) return false;
  return consume('token', tokenHash);
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

type Conn = Knex | Knex.Transaction;
const requests = (c: Conn, tenant: string) => tenantDb(c, tenant).table<IAcceptanceRequest>('acceptance_requests');
const linksOf = (c: Conn, tenant: string) => tenantDb(c, tenant).table<IAcceptanceLink>('acceptance_links');
const decisionsOf = (c: Conn, tenant: string) => tenantDb(c, tenant).table<IAcceptanceDecision>('acceptance_decisions');

function requireTenant(tenant: string): void {
  if (!tenant) throw new AcceptanceError('invalid_input', 'Tenant context is required');
}

export async function createAcceptanceRequest(
  knexOrTrx: Conn,
  tenant: string,
  input: CreateAcceptanceRequestInput
): Promise<IAcceptanceRequest> {
  requireTenant(tenant);
  const contactId = input.recipient.contactId ?? null;
  const userId = input.recipient.userId ?? null;
  if ((contactId === null) === (userId === null)) {
    throw new AcceptanceError('invalid_input', 'Exactly one of recipient.contactId / recipient.userId is required');
  }
  if (!input.recipient.email?.trim() || !input.agreementText || !input.agreementVersion) {
    throw new AcceptanceError('invalid_input', 'recipient email, agreement text and agreement version are required');
  }
  const [row] = await requests(knexOrTrx, tenant)
    .insert({
      tenant,
      subject_kind: input.subjectKind,
      subject_id: input.subjectId,
      contact_id: contactId,
      user_id: userId,
      recipient_email: input.recipient.email.trim(),
      agreement_text: input.agreementText,
      agreement_version: input.agreementVersion,
      agreement_hash: hashAgreementText(input.agreementText),
      state: 'pending',
      expires_at: computeAcceptanceExpiry(input.expiresAt),
      created_by: input.createdBy ?? null,
    } as any)
    .returning('*');
  return row;
}

/** Mint a link for a pending, unexpired request. The raw token is returned only here. */
export async function issueLink(
  knexOrTrx: Conn,
  tenant: string,
  input: IssueAcceptanceLinkInput
): Promise<{ link: IAcceptanceLink; token: string }> {
  requireTenant(tenant);
  const request = await requests(knexOrTrx, tenant)
    .where({ request_id: input.requestId })
    .select('*', knexOrTrx.raw('(expires_at <= now()) as is_expired'))
    .first<IAcceptanceRequest & { is_expired: boolean }>();
  if (!request) throw new AcceptanceError('not_found');
  if (request.state !== 'pending') throw new AcceptanceError('not_pending');
  if (request.is_expired) throw new AcceptanceError('expired');

  const nowMs = Date.now();
  const requestEnd = new Date(request.expires_at).getTime();
  let end = requestEnd;
  if (typeof input.lifetimeHours === 'number' && Number.isFinite(input.lifetimeHours) && input.lifetimeHours > 0) {
    end = Math.min(end, nowMs + input.lifetimeHours * HOUR_MS);
  }
  end = Math.min(end, nowMs + MAX_VALIDITY_MS);

  const token = generateAcceptanceToken();
  const [link] = await linksOf(knexOrTrx, tenant)
    .insert({
      tenant,
      request_id: input.requestId,
      token_hash: hashAcceptanceToken(token),
      expires_at: new Date(end),
      created_by: input.createdBy ?? null,
    } as any)
    .returning('*');
  return { link, token };
}

export async function revokeLink(
  knexOrTrx: Conn,
  tenant: string,
  linkId: string,
  reason: AcceptanceLinkRevokeReason
): Promise<number> {
  requireTenant(tenant);
  const n = await linksOf(knexOrTrx, tenant)
    .where({ link_id: linkId })
    .whereNull('revoked_at')
    .update({ revoked_at: knexOrTrx.fn.now(), revoked_reason: reason } as any);
  return Number(n);
}

export async function revokeLinksForRequest(
  knexOrTrx: Conn,
  tenant: string,
  requestId: string,
  reason: AcceptanceLinkRevokeReason
): Promise<number> {
  requireTenant(tenant);
  const n = await linksOf(knexOrTrx, tenant)
    .where({ request_id: requestId })
    .whereNull('revoked_at')
    .update({ revoked_at: knexOrTrx.fn.now(), revoked_reason: reason } as any);
  return Number(n);
}

/** Cancel a pending request and revoke its live links. Returns false if it was not pending. */
export async function cancelAcceptanceRequest(knexOrTrx: Conn, tenant: string, requestId: string): Promise<boolean> {
  requireTenant(tenant);
  return runInTransaction(knexOrTrx, async (trx) => {
    const n = await requests(trx, tenant)
      .where({ request_id: requestId, state: 'pending' })
      .update({ state: 'cancelled', updated_at: trx.fn.now() } as any);
    if (!Number(n)) return false;
    await revokeLinksForRequest(trx, tenant, requestId, 'cancelled');
    return true;
  });
}

async function discoverTenant(knex: Conn, hash: string): Promise<string | null> {
  const row = await tenantDb(knex, TOKEN_DISCOVERY_TENANT)
    .unscoped('acceptance_links', TOKEN_DISCOVERY_REASON)
    .select('tenant')
    .where('token_hash', hash)
    .first<{ tenant: string }>();
  return row?.tenant ?? null;
}

type LinkWithClock = IAcceptanceLink & { is_expired: boolean };

/** Map a link + request to a failure status, or null when the link is usable. */
function linkFailure(link: LinkWithClock, request: IAcceptanceRequest & { is_expired?: boolean }): AcceptanceResolveFailure | null {
  if (link.revoked_at || request.state === 'cancelled') return 'revoked';
  if (link.consumed_at) return 'used';
  if (request.state !== 'pending') return 'decided';
  if (link.is_expired || request.is_expired) return 'expired';
  return null;
}

/**
 * Resolve a public token. Distinct failures: invalid, expired, revoked, used, decided.
 * A usable link has its use_count / last_used_at bumped atomically.
 */
export async function resolveToken(
  token: string,
  ctx: { ip?: string | null } = {},
  knex: Conn
): Promise<AcceptanceResolveResult> {
  const hash = hashAcceptanceToken(typeof token === 'string' ? token : '');
  if (!consumeAttempt(hash, ctx.ip)) return { status: 'rate_limited' };
  if (!isWellFormedAcceptanceToken(token)) return { status: 'invalid' };

  const tenant = await discoverTenant(knex, hash);
  if (!tenant) return { status: 'invalid' };

  return runInTransaction(knex, async (trx): Promise<AcceptanceResolveResult> => {
    const link = await linksOf(trx, tenant)
      .select('*', trx.raw('(expires_at <= now()) as is_expired'))
      .where({ token_hash: hash })
      .first<LinkWithClock>();
    if (!link) return { status: 'invalid' };
    const request = await requests(trx, tenant)
      .select('*', trx.raw('(expires_at <= now()) as is_expired'))
      .where({ request_id: link.request_id })
      .first<IAcceptanceRequest & { is_expired: boolean }>();
    if (!request) return { status: 'invalid' };

    const failure = linkFailure(link, request);
    if (failure) return { status: failure };

    // Guarded claim: rechecks revocation/consumption/expiry after any row-lock wait.
    const [claimed] = await linksOf(trx, tenant)
      .where({ link_id: link.link_id })
      .whereNull('revoked_at')
      .whereNull('consumed_at')
      .whereRaw('expires_at > now()')
      .update({ last_used_at: trx.fn.now(), use_count: trx.raw('use_count + 1') } as any)
      .returning('*');
    if (!claimed) {
      const current = await linksOf(trx, tenant)
        .select('*', trx.raw('(expires_at <= now()) as is_expired'))
        .where({ link_id: link.link_id })
        .first<LinkWithClock>();
      return { status: (current && linkFailure(current, request)) || 'invalid' };
    }
    return { status: 'ok', tenant, request: stripClock(request), link: claimed };
  });
}

function stripClock<T extends { is_expired?: boolean }>(row: T): T {
  const { is_expired: _ignored, ...rest } = row as any;
  return rest;
}

/** Run `work` in a transaction (a savepoint when already inside one). */
function runInTransaction<T>(conn: Conn, work: (trx: Knex.Transaction) => Promise<T>): Promise<T> {
  return (conn as Knex).transaction(work);
}

/**
 * Record the single decision for a request. Idempotent: if a decision exists it is returned
 * unchanged (`created: false`) and nothing is written. Otherwise the request must be pending,
 * unexpired and the agreement hash must match; the decision insert, the request state flip
 * and the link consumption happen in one transaction under a row lock on the request.
 */
export async function recordDecision(
  knex: Conn,
  input: RecordAcceptanceDecisionInput
): Promise<{ decision: IAcceptanceDecision; created: boolean }> {
  if (input.decision !== 'accepted' && input.decision !== 'declined') {
    throw new AcceptanceError('invalid_input', 'decision must be accepted or declined');
  }
  if (!input.agreementHash) throw new AcceptanceError('invalid_input', 'agreementHash is required');
  if (input.method === 'msp_marked' && !input.actorUserId) {
    throw new AcceptanceError('invalid_input', 'msp_marked decisions need actorUserId');
  }
  if ((input.method === 'email_link') !== (input.token !== undefined)) {
    throw new AcceptanceError('invalid_input', 'a token is required for, and only valid with, the email_link method');
  }

  let tenant: string;
  let requestId: string;
  let tokenHash: string | null = null;
  if (input.token !== undefined) {
    tokenHash = hashAcceptanceToken(typeof input.token === 'string' ? input.token : '');
    if (!isWellFormedAcceptanceToken(input.token)) throw new AcceptanceError('invalid');
    const found = await discoverTenant(knex, tokenHash);
    if (!found) throw new AcceptanceError('invalid');
    tenant = found;
    requestId = '';
  } else {
    if (!input.tenant || !input.requestId) throw new AcceptanceError('invalid_input', 'tenant and requestId are required');
    tenant = input.tenant;
    requestId = input.requestId;
  }

  return runInTransaction(knex, async (trx) => {
    let link: LinkWithClock | undefined;
    if (tokenHash) {
      link = await linksOf(trx, tenant)
        .select('*', trx.raw('(expires_at <= now()) as is_expired'))
        .where({ token_hash: tokenHash })
        .first<LinkWithClock>();
      if (!link) throw new AcceptanceError('invalid');
      requestId = link.request_id;
    }

    // Row lock: serialises concurrent decisions, resends and cancellations for this request.
    const request = await requests(trx, tenant)
      .select('*', trx.raw('(expires_at <= now()) as is_expired'))
      .where({ request_id: requestId })
      .forUpdate()
      .first<IAcceptanceRequest & { is_expired: boolean }>();
    if (!request) throw new AcceptanceError(tokenHash ? 'invalid' : 'not_found');

    // Idempotency: an existing decision wins over every other check.
    const existing = await decisionsOf(trx, tenant).where({ request_id: requestId }).first();
    if (existing) return { decision: existing, created: false };

    if (request.state !== 'pending') throw new AcceptanceError('not_pending');
    if (request.is_expired) throw new AcceptanceError('expired');
    if (input.agreementHash !== request.agreement_hash) throw new AcceptanceError('agreement_mismatch');
    if (link) {
      // Re-read under the request lock so a concurrent revoke is observed.
      const live = await linksOf(trx, tenant)
        .select('*', trx.raw('(expires_at <= now()) as is_expired'))
        .where({ link_id: link.link_id })
        .forUpdate()
        .first<LinkWithClock>();
      const failure = live ? linkFailure(live, request) : 'invalid';
      if (failure) throw new AcceptanceError(failure);
    }

    const inserted = await decisionsOf(trx, tenant)
      .insert({
        tenant,
        request_id: requestId,
        link_id: link?.link_id ?? null,
        decision: input.decision,
        method: input.method,
        actor_user_id: input.actorUserId ?? null,
        contact_id: input.contactId ?? (input.method === 'msp_marked' ? null : request.contact_id),
        signer_name: input.signer?.name ?? null,
        signer_email: input.signer?.email ?? null,
        comment: input.comment ?? null,
        agreement_hash: request.agreement_hash,
        agreement_version: request.agreement_version,
        ip: input.ip ?? null,
        user_agent: input.userAgent ?? null,
      } as any)
      .onConflict(['tenant', 'request_id'])
      .ignore()
      .returning('*');

    if (!inserted.length) {
      // Lost a race despite the lock (e.g. another path): return the winner, write nothing.
      const winner = await decisionsOf(trx, tenant).where({ request_id: requestId }).first();
      if (!winner) throw new AcceptanceError('not_pending');
      return { decision: winner, created: false };
    }

    await requests(trx, tenant)
      .where({ request_id: requestId })
      .update({ state: input.decision, updated_at: trx.fn.now() } as any);
    if (link) {
      await linksOf(trx, tenant)
        .where({ link_id: link.link_id })
        .update({ consumed_at: trx.fn.now(), last_used_at: trx.fn.now() } as any);
    }
    return { decision: inserted[0], created: true };
  });
}

export const AcceptanceEngine = {
  createAcceptanceRequest,
  issueLink,
  revokeLink,
  revokeLinksForRequest,
  cancelAcceptanceRequest,
  resolveToken,
  recordDecision,
};
