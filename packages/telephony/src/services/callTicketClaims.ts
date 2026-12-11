import logger from '@alga-psa/core/logger';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';

/**
 * Claims: "a human is making the ticket for this call, do not make it for them".
 *
 * The race this exists for runs both ways. The agent may open the quick call
 * screen while the call is still up (the claim lands first, the hangup finds
 * it) or hang up first and start the ticket from the wrap-up card (the ledger
 * row lands first, the claim compare-and-sets its ticket). Either way the call
 * must end with exactly one ticket, so both directions meet on the call
 * record's `ticket_id` under a row lock.
 *
 * A claim is never the end of the story: if the agent walks away, the deferred
 * automatic ticket is created at the claim's expiry instead of being lost.
 */

export const CLAIM_TABLE = 'telephony_call_ticket_claims';

/** How long a claim suppresses the automatic ticket before it is re-checked. */
export const CLAIM_TTL_MS = 30 * 60_000;

/**
 * How far a call's start may sit from the claim's ring time and still be the
 * same call. Wide enough for clock skew and a delayed CDR, far narrower than
 * the gap between two calls from one person.
 */
export const CLAIM_CALL_WINDOW_MS = 5 * 60_000;

/** Settled claims are kept this long for support questions, then purged. */
export const CLAIM_RETENTION_DAYS = 7;

export type CallTicketClaimStatus = 'pending' | 'linked' | 'cancelled' | 'expired';

export interface CallTicketClaimRow {
  tenant: string;
  claim_id: string;
  provider: string;
  provider_call_id: string | null;
  phone_number_e164: string | null;
  direction: string;
  user_id: string;
  client_id: string | null;
  contact_id: string | null;
  ticket_id: string | null;
  status: CallTicketClaimStatus;
  source: 'card' | 'link';
  ring_at: string | Date | null;
  expires_at: string | Date;
  settled_at: string | Date | null;
  created_at: string | Date;
  updated_at: string | Date;
}

export interface OpenCallTicketClaimInput {
  tenantId: string;
  provider: string;
  providerCallId?: string | null;
  phoneNumberE164?: string | null;
  direction?: string;
  userId: string;
  clientId?: string | null;
  contactId?: string | null;
  ringAt?: string | null;
  source?: 'card' | 'link';
  ttlMs?: number;
  knex?: any;
}

function toMs(value: string | Date | null | undefined): number | null {
  if (!value) return null;
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Opens (or re-uses) the claim for one call. Several browser tabs show the same
 * card, so a second tab must join the first tab's claim rather than open a
 * competing one — which the partial unique index also enforces.
 */
export async function openCallTicketClaim(
  input: OpenCallTicketClaimInput,
): Promise<CallTicketClaimRow> {
  const knex = input.knex ?? (await createTenantKnex(input.tenantId)).knex;
  const now = new Date();
  const expiresAt = new Date(now.getTime() + (input.ttlMs ?? CLAIM_TTL_MS));

  return withTransaction(knex, async (trx: any) => {
    const db = tenantDb(trx, input.tenantId);

    if (input.providerCallId) {
      const existing: CallTicketClaimRow | undefined = await db.table(CLAIM_TABLE)
        .where({ provider: input.provider, provider_call_id: input.providerCallId })
        .whereIn('status', ['pending', 'linked'])
        .orderBy('created_at', 'desc')
        .first();
      if (existing) {
        // Re-opening extends the window and refreshes who/what it is for; a
        // linked claim is left alone, its ticket already exists.
        if (existing.status === 'pending') {
          await db.table(CLAIM_TABLE)
            .where({ claim_id: existing.claim_id })
            .update({
              user_id: input.userId,
              client_id: input.clientId ?? existing.client_id,
              contact_id: input.contactId ?? existing.contact_id,
              expires_at: expiresAt,
              updated_at: now,
            });
          return { ...existing, expires_at: expiresAt };
        }
        return existing;
      }
    }

    const [created] = await db.table(CLAIM_TABLE)
      .insert({
        tenant: input.tenantId,
        provider: input.provider,
        provider_call_id: input.providerCallId ?? null,
        phone_number_e164: input.phoneNumberE164 ?? null,
        direction: input.direction ?? 'inbound',
        user_id: input.userId,
        client_id: input.clientId ?? null,
        contact_id: input.contactId ?? null,
        status: 'pending',
        source: input.source ?? 'card',
        ring_at: input.ringAt ?? now,
        expires_at: expiresAt,
        created_at: now,
        updated_at: now,
      } as any)
      .returning('*');

    return created as CallTicketClaimRow;
  });
}

export async function getCallTicketClaim(
  tenantId: string,
  claimId: string,
  knex?: any,
): Promise<CallTicketClaimRow | null> {
  const conn = knex ?? (await createTenantKnex(tenantId)).knex;
  const row = await tenantDb(conn, tenantId).table(CLAIM_TABLE).where({ claim_id: claimId }).first();
  return (row as CallTicketClaimRow | undefined) ?? null;
}

/** Marks the claim as the ticket's own, and files the call on that ticket. */
export async function settleCallTicketClaim(input: {
  tenantId: string;
  claimId: string;
  ticketId: string;
  contactId?: string | null;
  clientId?: string | null;
  knex?: any;
}): Promise<void> {
  const knex = input.knex ?? (await createTenantKnex(input.tenantId)).knex;
  const now = new Date();
  await tenantDb(knex, input.tenantId).table(CLAIM_TABLE)
    .where({ claim_id: input.claimId })
    .update({
      ticket_id: input.ticketId,
      status: 'linked',
      ...(input.contactId !== undefined ? { contact_id: input.contactId } : {}),
      ...(input.clientId !== undefined ? { client_id: input.clientId } : {}),
      settled_at: now,
      updated_at: now,
    });
}

/** Records the agent's pick, so the journaled call lands on the right party. */
export async function setCallTicketClaimParty(input: {
  tenantId: string;
  claimId: string;
  contactId: string | null;
  clientId: string | null;
  knex?: any;
}): Promise<void> {
  const knex = input.knex ?? (await createTenantKnex(input.tenantId)).knex;
  await tenantDb(knex, input.tenantId).table(CLAIM_TABLE)
    .where({ claim_id: input.claimId })
    .update({ contact_id: input.contactId, client_id: input.clientId, updated_at: new Date() });
}

/** Abandoning the form releases the call: the automatic ticket is owed again. */
export async function cancelCallTicketClaim(input: {
  tenantId: string;
  claimId: string;
  knex?: any;
}): Promise<CallTicketClaimRow | null> {
  const knex = input.knex ?? (await createTenantKnex(input.tenantId)).knex;
  const now = new Date();
  const [updated] = await tenantDb(knex, input.tenantId).table(CLAIM_TABLE)
    .where({ claim_id: input.claimId, status: 'pending' })
    .update({ status: 'cancelled', settled_at: now, updated_at: now })
    .returning('*');
  return (updated as CallTicketClaimRow | undefined) ?? null;
}

export interface MatchCallTicketClaimInput {
  trx: any;
  tenantId: string;
  provider: string;
  providerCallId?: string | null;
  phoneNumberE164: string | null;
  userId?: string | null;
  startedAt?: string | null;
  now?: Date;
}

/**
 * The claim that belongs to this call, or null.
 *
 * An exact `provider_call_id` is proof (Yeastar's ring and CDR share the id).
 * Without one we accept a single unambiguous claim for the same number whose
 * ring time sits inside the call window — and refuse to guess when two claims
 * could fit, because attaching the call to the wrong one of two near-identical
 * calls is worse than letting the automatic ticket happen.
 */
export async function matchCallTicketClaim(
  input: MatchCallTicketClaimInput,
): Promise<CallTicketClaimRow | null> {
  const db = tenantDb(input.trx, input.tenantId);
  const now = input.now ?? new Date();

  if (input.providerCallId) {
    const exact: CallTicketClaimRow | undefined = await db.table(CLAIM_TABLE)
      .where({ provider: input.provider, provider_call_id: input.providerCallId })
      .whereIn('status', ['pending', 'linked'])
      .orderBy('created_at', 'desc')
      .first();
    if (exact) return exact;
  }

  if (!input.phoneNumberE164) return null;
  const startedAt = toMs(input.startedAt ?? null);
  if (startedAt === null) return null;

  const rows: CallTicketClaimRow[] = await db.table(CLAIM_TABLE)
    .where({ provider: input.provider, phone_number_e164: input.phoneNumberE164 })
    .whereNull('provider_call_id')
    .whereIn('status', ['pending', 'linked'])
    .orderBy('created_at', 'desc')
    .limit(20);

  const eligible = rows.filter((row) => {
    const expiresAt = toMs(row.expires_at);
    if (row.status === 'pending' && expiresAt !== null && expiresAt < now.getTime()) return false;
    const ringAt = toMs(row.ring_at) ?? toMs(row.created_at);
    if (ringAt === null) return false;
    // One claim, one call: the same caller's next call must not consume it.
    return Math.abs(ringAt - startedAt) <= CLAIM_CALL_WINDOW_MS;
  });

  // Consumed once. A claim whose ticket is already on a call record has done
  // its job; without this, two calls from one number minutes apart would both
  // be filed on the ticket the technician wrote for the first.
  const unconsumed: CallTicketClaimRow[] = [];
  for (const row of eligible) {
    if (row.ticket_id) {
      const already = await db.table('telephony_call_records')
        .where({ ticket_id: row.ticket_id })
        .first('call_record_id');
      if (already) continue;
    }
    unconsumed.push(row);
  }

  if (unconsumed.length === 0) return null;
  if (input.userId) {
    const mine = unconsumed.filter((row) => row.user_id === input.userId);
    if (mine.length === 1) return mine[0];
    if (mine.length > 1) return null;
  }
  // Two claims could fit: do not guess. The automatic ticket is the safe answer.
  return unconsumed.length === 1 ? unconsumed[0] : null;
}

/**
 * Attaches a claim's ticket to a call record that already exists, without ever
 * overwriting a ticket the automatic path won. Returns the ticket the call ends
 * up on, which is what the quick form must then file its notes and time against.
 */
export async function attachClaimTicketToCall(input: {
  tenantId: string;
  callRecordId: string;
  ticketId: string;
  knex?: any;
}): Promise<{ ticketId: string; wonRace: boolean }> {
  const knex = input.knex ?? (await createTenantKnex(input.tenantId)).knex;

  return withTransaction(knex, async (trx: any) => {
    const db = tenantDb(trx, input.tenantId);
    const record = await db.table('telephony_call_records')
      .where({ call_record_id: input.callRecordId })
      .forUpdate()
      .first('call_record_id', 'ticket_id', 'interaction_id');
    if (!record) {
      return { ticketId: input.ticketId, wonRace: true };
    }
    if (record.ticket_id) {
      return { ticketId: record.ticket_id as string, wonRace: record.ticket_id === input.ticketId };
    }
    await db.table('telephony_call_records')
      .where({ call_record_id: input.callRecordId })
      .whereNull('ticket_id')
      .update({ ticket_id: input.ticketId, auto_ticket_state: 'skipped', updated_at: trx.fn.now() });
    if (record.interaction_id) {
      await db.table('interactions')
        .where({ interaction_id: record.interaction_id })
        .update({ ticket_id: input.ticketId });
    }
    return { ticketId: input.ticketId, wonRace: true };
  });
}

/**
 * Retires claims whose window closed, and purges settled ones. Returns the
 * call records whose deferred automatic ticket is now owed, so the caller can
 * re-check them (the automatic ticket must not be lost with the claim).
 */
export async function expireCallTicketClaims(input: {
  tenantId: string;
  knex?: any;
  now?: Date;
}): Promise<{ expired: number; purged: number }> {
  const knex = input.knex ?? (await createTenantKnex(input.tenantId)).knex;
  const now = input.now ?? new Date();
  const db = tenantDb(knex, input.tenantId);

  const expired = await db.table(CLAIM_TABLE)
    .where({ status: 'pending' })
    .andWhere('expires_at', '<', now)
    .update({ status: 'expired', settled_at: now, updated_at: now });

  const purgeBefore = new Date(now.getTime() - (CLAIM_RETENTION_DAYS * 24 * 60 * 60_000));
  const purged = await db.table(CLAIM_TABLE)
    .whereIn('status', ['linked', 'cancelled', 'expired'])
    .andWhere('updated_at', '<', purgeBefore)
    .del();

  if (expired > 0 || purged > 0) {
    logger.info('[Telephony] Call ticket claims swept', { tenantId: input.tenantId, expired, purged });
  }
  return { expired, purged };
}

/**
 * Call records whose automatic ticket was deferred for a claim that is no
 * longer pending. These are the calls that would otherwise end with no ticket.
 */
export async function listCallsOwedAnAutoTicket(input: {
  tenantId: string;
  knex?: any;
  limit?: number;
}): Promise<Array<{ callRecordId: string; direction: string }>> {
  const knex = input.knex ?? (await createTenantKnex(input.tenantId)).knex;
  const db = tenantDb(input.knex ?? knex, input.tenantId);

  const deferred: Array<{
    call_record_id: string;
    direction: string;
    provider: string;
    provider_call_id: string;
    caller_number_e164: string | null;
    callee_number_e164: string | null;
  }> = await db.table('telephony_call_records')
    .where({ auto_ticket_state: 'deferred' })
    .whereNull('ticket_id')
    .orderBy('updated_at', 'asc')
    .limit(input.limit ?? 50)
    .select(
      'call_record_id',
      'direction',
      'provider',
      'provider_call_id',
      'caller_number_e164',
      'callee_number_e164',
    );
  if (deferred.length === 0) return [];

  // Correlating this against the claims table in SQL would be an EXISTS over
  // two distributed tables; the pending set is tiny, so it is matched here.
  const pending: CallTicketClaimRow[] = await db.table(CLAIM_TABLE).where({ status: 'pending' });

  const stillClaimed = (record: (typeof deferred)[number]): boolean =>
    pending.some((claim) => {
      if (claim.provider !== record.provider) return false;
      if (claim.provider_call_id) return claim.provider_call_id === record.provider_call_id;
      if (!claim.phone_number_e164) return false;
      return (
        claim.phone_number_e164 === record.caller_number_e164 ||
        claim.phone_number_e164 === record.callee_number_e164
      );
    });

  return deferred
    .filter((record) => !stillClaimed(record))
    .map((record) => ({ callRecordId: record.call_record_id, direction: record.direction }));
}
