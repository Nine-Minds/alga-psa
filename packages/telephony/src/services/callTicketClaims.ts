import logger from '@alga-psa/core/logger';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import { matchCallParty } from '../lib/callMatching';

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

/**
 * The provider of a claim opened without one: the softphone link carries a
 * number, not a PBX. Such a claim is matched against any provider's call,
 * because the call it is for is the one the technician just answered on
 * whatever phone system the tenant runs.
 */
export const MANUAL_CALL_PROVIDER = 'manual';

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
 *
 * Reading before inserting is not enough on its own: two tabs (or two agents of
 * one ring group) pressing "New ticket" in the same instant both read nothing
 * and both insert, and the loser's insert hits the index. A caller left without
 * a claim would write the second ticket the claim exists to prevent, so the
 * loser reads the winner's claim and joins it instead.
 */
export async function openCallTicketClaim(
  input: OpenCallTicketClaimInput,
): Promise<CallTicketClaimRow> {
  const knex = input.knex ?? (await createTenantKnex(input.tenantId)).knex;
  try {
    return await insertOrJoinClaim(knex, input);
  } catch (error) {
    // Only the one conflict this is a race on, and only when the call has an id
    // the index covers; anything else is a real failure and stays one.
    if (String((error as { code?: unknown } | null)?.code ?? '') !== '23505' || !input.providerCallId) {
      throw error;
    }
    logger.info('[Telephony] A call was claimed twice at once; joining the first claim', {
      tenant: input.tenantId,
      provider: input.provider,
    });
    // A fresh attempt, so a fresh transaction: the losing insert aborted its own.
    return insertOrJoinClaim(knex, input);
  }
}

async function insertOrJoinClaim(
  knex: any,
  input: OpenCallTicketClaimInput,
): Promise<CallTicketClaimRow> {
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

/** One call, as a claim is matched against it. */
export interface ClaimCallFacts {
  provider: string;
  providerCallId?: string | null;
  /** Both ends of the call: a claim's number may be either, depending on direction. */
  phoneNumbers: Array<string | null | undefined>;
  startedAt?: string | Date | null;
}

export type ClaimCallMatch = 'exact' | 'number' | null;

/**
 * How (and whether) one claim belongs to one call. Pure, so the rule is the
 * same wherever it is asked: at ingest, in the deferred re-check, and when the
 * quick form looks for the ledger row to stamp.
 *
 * `exact` is proof: the claim carries the provider's own call id and it is this
 * call's. Only some providers can give the card that id — Yeastar's ring and
 * CDR share one, while 3CX's ReportCall id is a hash of the finished call that
 * no ring-time event could know — so a claim's call id is a *card*-side id
 * until proven otherwise, and the number plus the call window is what matches
 * those. A claim opened from the softphone link has no provider at all, so it
 * matches whichever provider journaled the call.
 */
export function claimMatchesCall(
  claim: Pick<
    CallTicketClaimRow,
    'provider' | 'provider_call_id' | 'phone_number_e164' | 'ring_at' | 'created_at'
  >,
  call: ClaimCallFacts,
  windowMs: number = CLAIM_CALL_WINDOW_MS,
): ClaimCallMatch {
  if (claim.provider !== call.provider && claim.provider !== MANUAL_CALL_PROVIDER) return null;
  if (claim.provider_call_id && call.providerCallId && claim.provider_call_id === call.providerCallId) {
    return 'exact';
  }
  if (!claim.phone_number_e164) return null;
  if (!call.phoneNumbers.some((number) => number === claim.phone_number_e164)) return null;

  const startedAt = toMs(typeof call.startedAt === 'string' || call.startedAt instanceof Date ? call.startedAt : null);
  if (startedAt === null) return null;
  const ringAt = toMs(claim.ring_at) ?? toMs(claim.created_at);
  if (ringAt === null) return null;
  // One claim, one call: the same caller's next call must not consume it.
  return Math.abs(ringAt - startedAt) <= windowMs ? 'number' : null;
}

/**
 * Has this claim already been filed on a call?
 *
 * Asked of the calls that carry the claim's ticket. Only a call the claim
 * itself matches counts: a ticket the technician linked the call to usually has
 * call history of its own already, and treating *any* of it as proof would make
 * the claim invisible to ingestion — the automatic ticket would then add a
 * second one and the call would never reach the ticket the technician chose.
 * The calls that do count are the same caller inside the claim's window, which
 * is what stops the next call from that number from being filed on this one's
 * ticket.
 */
export function claimAlreadyFiled(
  claim: Pick<
    CallTicketClaimRow,
    'provider' | 'provider_call_id' | 'phone_number_e164' | 'ring_at' | 'created_at'
  >,
  calls: readonly ClaimCallFacts[],
): boolean {
  return calls.some((call) => claimMatchesCall(claim, call) !== null);
}

/** A pending claim whose window has closed no longer suppresses anything. */
function claimIsLive(claim: CallTicketClaimRow, now: Date): boolean {
  if (claim.status !== 'pending') return true;
  const expiresAt = toMs(claim.expires_at);
  return expiresAt === null || expiresAt >= now.getTime();
}

/**
 * The claim that belongs to this call, or null.
 *
 * An exact `provider_call_id` is taken first. Everything else is matched on the
 * number inside the call window, including a claim that carries a call id of
 * its own — which for most providers is the card's id, not the ledger's. The
 * one case that must not be confused is a claim whose call id *is* a ledger id
 * for another call: that claim belongs to that call, so it is skipped here.
 *
 * Two claims that could both fit are refused rather than guessed at: attaching
 * a call to the wrong one of two near-identical calls is worse than letting the
 * automatic ticket happen.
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
  if (toMs(input.startedAt ?? null) === null) return null;

  const rows: CallTicketClaimRow[] = await db.table(CLAIM_TABLE)
    .whereIn('provider', [input.provider, MANUAL_CALL_PROVIDER])
    .where({ phone_number_e164: input.phoneNumberE164 })
    .whereIn('status', ['pending', 'linked'])
    .orderBy('created_at', 'desc')
    .limit(20);

  const call: ClaimCallFacts = {
    provider: input.provider,
    providerCallId: input.providerCallId ?? null,
    phoneNumbers: [input.phoneNumberE164],
    startedAt: input.startedAt ?? null,
  };

  const candidates: CallTicketClaimRow[] = [];
  for (const row of rows) {
    if (!claimIsLive(row, now)) continue;
    if (claimMatchesCall(row, call) !== 'number') continue;
    // A claim whose call id is some other call's ledger id is that call's.
    if (row.provider_call_id && row.provider_call_id !== input.providerCallId) {
      const otherCall = await db.table('telephony_call_records')
        .where({ provider: row.provider, provider_call_id: row.provider_call_id })
        .first('call_record_id');
      if (otherCall) continue;
    }
    // Consumed once: a claim already filed on one call must not be filed on the
    // next one from the same number. Only a call the claim itself matches is
    // proof of that — a ticket the agent linked this call to may have older
    // call history, and counting that would hide the claim from ingestion.
    if (row.ticket_id) {
      const filedOn: Array<{
        provider: string;
        provider_call_id: string | null;
        caller_number_e164: string | null;
        callee_number_e164: string | null;
        started_at: string | Date | null;
      }> = await db.table('telephony_call_records')
        .where({ ticket_id: row.ticket_id })
        .orderBy('created_at', 'desc')
        .limit(10)
        .select(
          'provider',
          'provider_call_id',
          'caller_number_e164',
          'callee_number_e164',
          'started_at',
        );
      const consumed = claimAlreadyFiled(
        row,
        filedOn.map((record) => ({
          provider: record.provider,
          providerCallId: record.provider_call_id,
          phoneNumbers: [record.caller_number_e164, record.callee_number_e164],
          startedAt: record.started_at,
        })),
      );
      if (consumed) continue;
    }
    candidates.push(row);
  }

  if (candidates.length === 0) return null;
  if (input.userId) {
    const mine = candidates.filter((row) => row.user_id === input.userId);
    if (mine.length === 1) return mine[0];
    if (mine.length > 1) return null;
  }
  // Two claims could fit: do not guess. The automatic ticket is the safe answer.
  return candidates.length === 1 ? candidates[0] : null;
}

/**
 * The journaled call a claim is for, or null when the hangup has not landed
 * yet. The same rule as `matchCallTicketClaim`, read from the other end: the
 * quick form and "log this call here" need the ledger row to stamp their
 * ticket on, and must never stamp an older unticketed call from the same
 * number (which the call window is what prevents).
 *
 * The client it is attributed to comes back with it: once a call is journaled,
 * its interaction belongs to that client, so a ticket of another one cannot be
 * linked to it without splitting the two apart.
 */
export async function findCallRecordForClaim(input: {
  knex: any;
  tenantId: string;
  claim: Pick<
    CallTicketClaimRow,
    'provider' | 'provider_call_id' | 'phone_number_e164' | 'ring_at' | 'created_at'
  >;
}): Promise<{ call_record_id: string; matched_client_id: string | null } | null> {
  const db = tenantDb(input.knex, input.tenantId);
  const claim = input.claim;

  if (claim.provider_call_id && claim.provider !== MANUAL_CALL_PROVIDER) {
    const exact = await db.table('telephony_call_records')
      .where({ provider: claim.provider, provider_call_id: claim.provider_call_id })
      .first('call_record_id', 'matched_client_id');
    if (exact) {
      return { call_record_id: exact.call_record_id, matched_client_id: exact.matched_client_id ?? null };
    }
  }
  if (!claim.phone_number_e164) return null;

  const query = db.table('telephony_call_records')
    .where((builder: any) =>
      builder
        .where({ caller_number_e164: claim.phone_number_e164 })
        .orWhere({ callee_number_e164: claim.phone_number_e164 }));
  if (claim.provider !== MANUAL_CALL_PROVIDER) {
    query.where({ provider: claim.provider });
  }
  const rows: Array<{
    call_record_id: string;
    provider: string;
    provider_call_id: string | null;
    caller_number_e164: string | null;
    callee_number_e164: string | null;
    started_at: string | Date | null;
    matched_client_id: string | null;
  }> = await query
    .orderBy('created_at', 'desc')
    .limit(10)
    .select(
      'call_record_id',
      'provider',
      'provider_call_id',
      'caller_number_e164',
      'callee_number_e164',
      'started_at',
      'matched_client_id',
    );

  for (const row of rows) {
    const match = claimMatchesCall(claim, {
      provider: row.provider,
      providerCallId: row.provider_call_id,
      phoneNumbers: [row.caller_number_e164, row.callee_number_e164],
      startedAt: row.started_at,
    });
    if (match) {
      return { call_record_id: row.call_record_id, matched_client_id: row.matched_client_id ?? null };
    }
  }
  return null;
}

/**
 * The ticket already on this claim's journaled call, if there is one.
 *
 * This is the other order of the race: the hangup landed first, the automatic
 * ticket was created, and only then did the technician ask for the quick
 * screen. Without this read they would write a second ticket for one call —
 * the thing claims exist to prevent.
 *
 * Read under the record's lock, so a tail that is mid-creation is waited out
 * rather than read as "no ticket yet".
 */
export async function findCallTicketForClaim(input: {
  knex: any;
  tenantId: string;
  claim: Pick<
    CallTicketClaimRow,
    'provider' | 'provider_call_id' | 'phone_number_e164' | 'ring_at' | 'created_at'
  >;
}): Promise<{ callRecordId: string; ticketId: string | null } | null> {
  const record = await findCallRecordForClaim(input);
  if (!record) return null;
  const locked = await tenantDb(input.knex, input.tenantId)
    .table('telephony_call_records')
    .where({ call_record_id: record.call_record_id })
    .forUpdate()
    .first('call_record_id', 'ticket_id');
  return {
    callRecordId: record.call_record_id,
    ticketId: (locked?.ticket_id as string | null | undefined) ?? null,
  };
}

/**
 * Will ingestion drop a claim for this client? Zoom Phone media follows the
 * call, so a call still to be journaled goes to the client its number matches.
 * Asked before the hangup, while the technician can still be told.
 */
export async function claimClientConflictsWithNumber(input: {
  knex: any;
  tenantId: string;
  provider: string;
  phoneNumberE164: string | null;
  clientId: string | null;
}): Promise<boolean> {
  if (input.provider !== 'zoom-phone' || !input.phoneNumberE164 || !input.clientId) return false;
  const match = await matchCallParty({
    knex: input.knex, tenantId: input.tenantId, phoneNumber: input.phoneNumberE164,
  });
  return Boolean(match.clientId && match.clientId !== input.clientId);
}

/**
 * Attaches a claim's ticket to a call record that already exists, without ever
 * overwriting a ticket the automatic path won. Returns the ticket the call ends
 * up on, which is what the quick form must then file its notes and time against.
 *
 * A Zoom Phone call is never linked across clients, because its voicemail and
 * recordings follow it. `refused` leaves the call with its own client and the
 * technician on their own ticket.
 */
export async function attachClaimTicketToCall(input: {
  tenantId: string;
  callRecordId: string;
  ticketId: string;
  knex?: any;
}): Promise<{ ticketId: string; wonRace: boolean; refused?: 'client_mismatch' }> {
  const knex = input.knex ?? (await createTenantKnex(input.tenantId)).knex;

  return withTransaction(knex, async (trx: any) => {
    const db = tenantDb(trx, input.tenantId);
    const record = await db.table('telephony_call_records')
      .where({ call_record_id: input.callRecordId })
      .forUpdate()
      .first('call_record_id', 'ticket_id', 'interaction_id', 'provider', 'matched_client_id');
    if (!record) {
      return { ticketId: input.ticketId, wonRace: true };
    }
    if (record.provider === 'zoom-phone' && record.matched_client_id) {
      const ticketIds = [...new Set([input.ticketId, record.ticket_id ?? input.ticketId])];
      const tickets: Array<{ client_id: string | null }> = await db.table('tickets')
        .whereIn('ticket_id', ticketIds).orderBy('ticket_id').forUpdate().select('client_id');
      if (tickets.length !== ticketIds.length
        || tickets.some((ticket) => ticket.client_id !== record.matched_client_id)) {
        // The technician has written their ticket, so none is owed. A call
        // left deferred would be ticketed again once the claim is purged.
        await db.table('telephony_call_records')
          .where({ call_record_id: input.callRecordId, auto_ticket_state: 'deferred' })
          .update({ auto_ticket_state: 'skipped', updated_at: trx.fn.now() });
        return { ticketId: input.ticketId, wonRace: false, refused: 'client_mismatch' as const };
      }
    }
    if (record.ticket_id) {
      return { ticketId: record.ticket_id as string, wonRace: record.ticket_id === input.ticketId };
    }
    await db.table('telephony_call_records')
      .where({ call_record_id: input.callRecordId })
      .whereNull('ticket_id')
      .update({ ticket_id: input.ticketId, auto_ticket_state: 'skipped', updated_at: trx.fn.now() });
    if (record.interaction_id) {
      // Only an interaction nobody has filed yet, exactly as the automatic
      // path does it: a call someone already moved onto another ticket by hand
      // stays where they put it.
      await db.table('interactions')
        .where({ interaction_id: record.interaction_id })
        .whereNull('ticket_id')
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
    started_at: string | Date | null;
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
      'started_at',
    );
  if (deferred.length === 0) return [];

  // Correlating this against the claims table in SQL would be an EXISTS over
  // two distributed tables; the pending set is tiny, so it is matched here —
  // through the same rule ingestion used to defer the call in the first place.
  const pending: CallTicketClaimRow[] = await db.table(CLAIM_TABLE).where({ status: 'pending' });

  const stillClaimed = (record: (typeof deferred)[number]): boolean =>
    pending.some((claim) =>
      claimMatchesCall(claim, {
        provider: record.provider,
        providerCallId: record.provider_call_id,
        phoneNumbers: [record.caller_number_e164, record.callee_number_e164],
        startedAt: record.started_at,
      }) !== null);

  return deferred
    .filter((record) => !stillClaimed(record))
    .map((record) => ({ callRecordId: record.call_record_id, direction: record.direction }));
}
