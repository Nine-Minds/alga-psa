/**
 * Quote access links: per-recipient, unauthenticated links to a quote.
 *
 * Security model
 *  - The token is 256 bits from crypto.randomBytes, base64url encoded.
 *  - Only sha256(token) (lowercase hex) is stored. There is no raw-token column.
 *  - The raw token is returned exactly once, by `mint`. No other function
 *    returns it, and nothing here logs it.
 *  - `resolve` performs exactly one tenantless query (hash -> tenant, selecting
 *    `tenant` only). Everything after it is tenant-scoped through tenantDb.
 *
 * Design decision (read-only after decision): accepted / rejected / converted
 * quotes stay viewable through the link, read-only, until `expires_at`. That
 * lets the signer reopen the quote, and the signed copy (card 6) is served
 * through the same link. Decisions therefore do NOT revoke links. The `decided`
 * status is reserved for decided quotes that must not be viewable at all; it is
 * part of the result type but is not currently produced.
 *
 * Attempt limiting is in-memory (RateLimiterMemory), so it is per-process: with
 * N server replicas the effective ceiling is N times the configured limit. The
 * 256-bit token space makes guessing infeasible regardless; the limiter exists
 * to bound abuse/DoS on the lookup.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { Knex } from 'knex';
import { RateLimiterMemory } from 'rate-limiter-flexible';
import { isQuoteExternallyViewable } from '@alga-psa/shared/lib/quotes/quoteStatusTransitions';
import { getConnection, tenantDb } from '@alga-psa/db';
import type { IQuote } from '@alga-psa/types';

const TABLE = 'quote_access_links';
const TOKEN_BYTES = 32;
/** base64url of 32 bytes, no padding. */
export const QUOTE_ACCESS_TOKEN_LENGTH = 43;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_VALIDITY_MS = 30 * DAY_MS;
const MAX_VALIDITY_MS = 90 * DAY_MS;
const MIN_VALIDITY_MS = DAY_MS;

const TOKEN_DISCOVERY_TENANT = 'quote-access-token-discovery';
const TOKEN_DISCOVERY_REASON = 'public quote access token lookup before tenant is known';

export type QuoteAccessLinkRevokeReason = 'superseded' | 'cancelled' | 'manual';

export interface IQuoteAccessLink {
  tenant: string;
  link_id: string;
  quote_id: string;
  contact_id: string | null;
  recipient_email: string;
  token_hash: string;
  expires_at: Date;
  revoked_at: Date | null;
  revoked_reason: string | null;
  last_used_at: Date | null;
  use_count: number;
  created_by: string | null;
  created_at: Date;
}

export type QuoteAccessResolveFailure =
  | 'not_found'
  | 'expired'
  | 'revoked'
  | 'superseded'
  /** Reserved: decided quotes that must not be viewable at all. Not produced today. */
  | 'decided'
  | 'rate_limited';

export type QuoteAccessResolveResult =
  | {
      status: 'ok';
      tenant: string;
      quote: IQuote;
      link: IQuoteAccessLink;
      recipient: { contactId: string | null; email: string };
      readOnly: boolean;
    }
  | { status: QuoteAccessResolveFailure };

export interface MintQuoteAccessLinkInput {
  quote: Pick<IQuote, 'quote_id' | 'valid_until'>;
  recipient: { contactId?: string | null; email: string };
  createdBy?: string | null;
  /**
   * Tenant-configured lifetime. When set it replaces the valid_until / 30-day
   * default; the 24h floor and 90-day cap still apply.
   */
  lifetimeHours?: number | null;
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

export function generateQuoteAccessToken(): string {
  return randomBytes(TOKEN_BYTES).toString('base64url');
}

export function hashQuoteAccessToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export function isWellFormedQuoteAccessToken(token: unknown): token is string {
  return typeof token === 'string' && TOKEN_PATTERN.test(token);
}

const HOUR_MS = 60 * 60 * 1000;

/**
 * expires_at = min(valid_until ?? now+30d, now+90d), floored at now+24h.
 * valid_until is treated as the end of that UTC day (the quote is valid through
 * the whole day, matching isExpiredOnAccess), i.e. the start of the next UTC day.
 * A finite positive `lifetimeHours` replaces that default candidate (now + hours);
 * the same floor and cap apply.
 */
export function computeQuoteAccessExpiry(
  validUntil: string | Date | null | undefined,
  now: Date = new Date(),
  lifetimeHours?: number | null
): Date {
  const nowMs = now.getTime();
  let candidate = nowMs + DEFAULT_VALIDITY_MS;

  if (typeof lifetimeHours === 'number' && Number.isFinite(lifetimeHours) && lifetimeHours > 0) {
    candidate = nowMs + lifetimeHours * HOUR_MS;
  } else if (validUntil) {
    const parsed = new Date(validUntil);
    if (!Number.isNaN(parsed.getTime())) {
      candidate = Date.UTC(parsed.getUTCFullYear(), parsed.getUTCMonth(), parsed.getUTCDate() + 1);
    }
  }

  const capped = Math.min(candidate, nowMs + MAX_VALIDITY_MS);
  return new Date(Math.max(capped, nowMs + MIN_VALIDITY_MS));
}

// ---------------------------------------------------------------------------
// Attempt limiting (per-process; see file header)
// ---------------------------------------------------------------------------

function createLimiters() {
  return {
    ip: new RateLimiterMemory({ keyPrefix: 'quote_access_ip', points: 30, duration: 5 * 60 }),
    token: new RateLimiterMemory({ keyPrefix: 'quote_access_token', points: 60, duration: 60 * 60 }),
  };
}

let limiters = createLimiters();

/** Test hook: reset in-memory limiter state. */
export function resetQuoteAccessRateLimiters(): void {
  limiters = createLimiters();
}

/** Returns true if the attempt is allowed. Keys are hashes, never raw tokens. */
async function consumeAttempt(tokenHash: string, ip?: string | null): Promise<boolean> {
  try {
    if (ip) {
      await limiters.ip.consume(ip);
    }
    await limiters.token.consume(tokenHash);
    return true;
  } catch {
    // RateLimiterMemory rejects with RateLimiterRes when the limit is exceeded.
    return false;
  }
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

function links(conn: Knex | Knex.Transaction, tenant: string) {
  return tenantDb(conn, tenant).table<IQuoteAccessLink>(TABLE);
}

export async function mint(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  input: MintQuoteAccessLinkInput
): Promise<{ link: IQuoteAccessLink; token: string }> {
  if (!tenant) {
    throw new Error('Tenant context is required for minting a quote access link');
  }
  const token = generateQuoteAccessToken();
  const expiresAt = computeQuoteAccessExpiry(input.quote.valid_until, new Date(), input.lifetimeHours);

  const [link] = await links(knexOrTrx, tenant)
    .insert({
      tenant,
      quote_id: input.quote.quote_id,
      contact_id: input.recipient.contactId ?? null,
      recipient_email: input.recipient.email.trim(),
      token_hash: hashQuoteAccessToken(token),
      expires_at: expiresAt,
      created_by: input.createdBy ?? null,
    } as any)
    .returning('*');

  return { link, token };
}

export async function replaceLiveQuoteAccessLink(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: MintQuoteAccessLinkInput,
): ReturnType<typeof mint> {
  for (let attempt = 0; ; attempt++) {
    try {
      // Knex starts a savepoint when called with a transaction. Retry after it
      // rolls back so a conflict never leaves the caller in an aborted transaction.
      return await conn.transaction(async (trx) => {
        const quote = await tenantDb(trx, tenant).table<IQuote>('quotes')
          .where({ quote_id: input.quote.quote_id }).forUpdate().first();
        if (!quote || quote.is_template || quote.status !== 'sent') {
          throw new Error('Only sent quotes can have their review link replaced');
        }
        await revoke(trx, tenant, { quoteId: quote.quote_id, recipientEmail: input.recipient.email }, 'superseded');
        return mint(trx, tenant, { ...input, quote });
      });
    } catch (error) {
      const conflict = error as { code?: string; constraint?: string };
      if (attempt >= 2 || conflict.code !== '23505'
          || !/^quote_access_links_one_live_recipient(?:_[0-9]+)?$/.test(conflict.constraint ?? '')) {
        throw error;
      }
    }
  }
}

export async function resolve(
  token: string,
  ctx: { ip?: string | null; lockQuoteForDecision?: boolean } = {},
  knexOverride?: Knex | Knex.Transaction
): Promise<QuoteAccessResolveResult> {
  const hash = hashQuoteAccessToken(typeof token === 'string' ? token : '');

  // 1. Rate limit (keyed on the hash, never the raw token).
  if (!(await consumeAttempt(hash, ctx.ip))) {
    return { status: 'rate_limited' };
  }

  // 2. Malformed tokens never reach the database.
  if (!isWellFormedQuoteAccessToken(token)) {
    return { status: 'not_found' };
  }

  const knex = knexOverride ?? (await getConnection());

  // 3. The single tenantless query: hash -> tenant, selecting tenant only.
  const discovery = await tenantDb(knex, TOKEN_DISCOVERY_TENANT)
    .unscoped(TABLE, TOKEN_DISCOVERY_REASON)
    .select('tenant')
    .where('token_hash', hash)
    .first<{ tenant: string }>();
  if (!discovery?.tenant) {
    return { status: 'not_found' };
  }
  const tenant = discovery.tenant;

  // 4. Tenant-scoped reads. expiry is evaluated on the DB clock.
  const db = tenantDb(knex, tenant);
  const candidate = await db
    .table<IQuoteAccessLink & { is_expired: boolean }>(TABLE)
    .select('*', knex.raw('(expires_at <= now()) as is_expired'))
    .where({ token_hash: hash })
    .first();
  if (!candidate) {
    return { status: 'not_found' };
  }

  const quoteQuery = db.table<IQuote>('quotes').where({ quote_id: candidate.quote_id });
  if (ctx.lockQuoteForDecision) {
    if (!knexOverride?.isTransaction) throw new Error('Quote decision resolution requires a transaction');
    // Lifecycle and link writers lock the quote before touching its links.
    quoteQuery.forUpdate();
  }
  const visibleQuote = await quoteQuery.first();
  if (!visibleQuote || !isQuoteExternallyViewable(visibleQuote)) return { status: 'not_found' };

  // 5. Claim a usage atomically before authorizing the link. The guarded UPDATE
  // takes the link row lock and rechecks revocation/expiry after any lock wait.
  // This orders resolution against resend/reminder revocation: whichever write
  // gets the row lock first determines whether this request may proceed.
  const [link] = await db
    .table<IQuoteAccessLink>(TABLE)
    .where({ link_id: candidate.link_id })
    .whereNull('revoked_at')
    .whereRaw('expires_at > now()')
    .update({ last_used_at: knex.fn.now(), use_count: knex.raw('use_count + 1') })
    .returning('*');

  if (!link) {
    // The candidate may have been revoked or expired while the UPDATE waited.
    const current = await db
      .table<IQuoteAccessLink & { is_expired: boolean }>(TABLE)
      .select('*', knex.raw('(expires_at <= now()) as is_expired'))
      .where({ link_id: candidate.link_id })
      .first();
    const currentQuote = await db.table<IQuote>('quotes').where({ quote_id: candidate.quote_id }).first();
    if (!current || !currentQuote || !isQuoteExternallyViewable(currentQuote)) return { status: 'not_found' };
    if (current.is_expired) return { status: 'expired' };
    if (current.revoked_at && current.revoked_reason === 'superseded') return { status: 'superseded' };
    if (current.revoked_at) return { status: 'revoked' };
    return { status: 'not_found' };
  }

  // The UPDATE predicate itself evaluates expiry on the database clock and has
  // just succeeded while holding the row lock.
  const quote = await db.table<IQuote>('quotes').where({ quote_id: link.quote_id }).first();
  if (!quote) return { status: 'not_found' };

  // 6. Status mapping, using the row returned by the guarded UPDATE.
  if (link.revoked_at && link.revoked_reason === 'superseded') {
    return { status: 'superseded' };
  }
  if (!isQuoteExternallyViewable(quote)) return { status: 'not_found' };
  if (link.revoked_at) {
    return { status: 'revoked' };
  }

  const readOnly = quote.status === 'accepted' || quote.status === 'rejected' || quote.status === 'converted';

  return {
    status: 'ok',
    tenant,
    quote,
    link,
    recipient: { contactId: link.contact_id ?? null, email: link.recipient_email },
    readOnly,
  };
}

export async function revoke(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  target: { quoteId: string } | { linkId: string } | { quoteId: string; recipientEmail: string },
  reason: QuoteAccessLinkRevokeReason
): Promise<number> {
  if (!tenant) {
    throw new Error('Tenant context is required for revoking quote access links');
  }
  let query = links(knexOrTrx, tenant);
  if ('linkId' in target) {
    query = query.where({ link_id: target.linkId });
  } else {
    query = query.where({ quote_id: target.quoteId });
    if ('recipientEmail' in target) {
      // Recipient match is case-insensitive; other recipients' links are untouched.
      query = query.whereRaw('lower(recipient_email) = ?', [target.recipientEmail.trim().toLowerCase()]);
    }
  }
  const count = await query
    .whereNull('revoked_at')
    .update({ revoked_at: knexOrTrx.fn.now(), revoked_reason: reason } as any);
  return Number(count);
}

export const QuoteAccessLinks = { mint, resolve, revoke };
