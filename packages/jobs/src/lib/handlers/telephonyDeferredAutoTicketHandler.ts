import logger from '@alga-psa/core/logger';
import { createTenantKnex, runWithTenant, tenantDb } from '@alga-psa/db';
import { runTelephonyAutoTicketTail } from './telephonyPostIngest';
import { telephonyAutoTicketDeps } from './telephonyAutoTicketPolicy';

export const TELEPHONY_DEFERRED_AUTO_TICKET_JOB = 'sweep-telephony-deferred-auto-tickets';

export interface TelephonyDeferredAutoTicketJobData extends Record<string, unknown> {
  tenantId: string;
}

/**
 * The other half of auto-ticket suppression: a call whose automatic ticket was
 * deferred because a technician was writing one by hand must still get a
 * ticket if they never finish. This retires expired claims, then creates the
 * automatic ticket for every deferred call that no longer has a pending claim
 * and still has no ticket.
 *
 * Idempotent by construction: `autoCreateTicketForCall` takes the call record
 * `FOR UPDATE` and compare-and-sets `ticket_id`, so a Save landing at the same
 * moment wins or loses cleanly and there is never a second ticket.
 */
export async function recheckDeferredAutoTickets(
  data: TelephonyDeferredAutoTicketJobData,
): Promise<{ examined: number; created: number }> {
  return runWithTenant(data.tenantId, async () => {
    const telephony = await import('@alga-psa/telephony');
    const { knex } = await createTenantKnex(data.tenantId);

    await telephony.expireCallTicketClaims({ tenantId: data.tenantId, knex });
    const owed = await telephony.listCallsOwedAnAutoTicket({ tenantId: data.tenantId, knex });
    let created = 0;

    for (const call of owed) {
      const provider = await providerForCall(knex, data.tenantId, call.callRecordId);
      if (!provider) continue;
      const before = await ticketIdFor(knex, data.tenantId, call.callRecordId);
      await runTelephonyAutoTicketTail(
        data.tenantId,
        { status: 'ingested', created: true, matchStatus: 'matched', callRecordId: call.callRecordId },
        telephonyAutoTicketDeps(data.tenantId, provider),
        call.direction,
      );
      const after = await ticketIdFor(knex, data.tenantId, call.callRecordId);
      if (after && after !== before) created += 1;
      // Either a ticket exists now or the policy declined it; both end the deferral.
      await tenantDb(knex, data.tenantId)
        .table('telephony_call_records')
        .where({ call_record_id: call.callRecordId, auto_ticket_state: 'deferred' })
        .update({ auto_ticket_state: after ? 'done' : 'skipped', updated_at: knex.fn.now() });
    }

    if (owed.length > 0) {
      logger.info('[Telephony] Deferred automatic tickets re-checked', {
        tenantId: data.tenantId,
        examined: owed.length,
        created,
      });
    }
    return { examined: owed.length, created };
  });
}

/** Re-check for one call, used the moment a technician cancels their claim. */
export async function recheckDeferredAutoTicketForCall(input: {
  tenantId: string;
  callRecordId: string;
}): Promise<void> {
  await runWithTenant(input.tenantId, async () => {
    const { knex } = await createTenantKnex(input.tenantId);
    const db = tenantDb(knex, input.tenantId);
    const record = await db.table('telephony_call_records')
      .where({ call_record_id: input.callRecordId })
      .first('provider', 'direction', 'ticket_id', 'auto_ticket_state');
    if (!record || record.ticket_id || record.auto_ticket_state !== 'deferred') return;

    await runTelephonyAutoTicketTail(
      input.tenantId,
      { status: 'ingested', created: true, matchStatus: 'matched', callRecordId: input.callRecordId },
      telephonyAutoTicketDeps(input.tenantId, record.provider),
      record.direction,
    );
    const after = await ticketIdFor(knex, input.tenantId, input.callRecordId);
    await db.table('telephony_call_records')
      .where({ call_record_id: input.callRecordId, auto_ticket_state: 'deferred' })
      .update({ auto_ticket_state: after ? 'done' : 'skipped', updated_at: knex.fn.now() });
  });
}

async function providerForCall(knex: any, tenantId: string, callRecordId: string): Promise<string | null> {
  const row = await tenantDb(knex, tenantId)
    .table('telephony_call_records')
    .where({ call_record_id: callRecordId })
    .first('provider');
  return row?.provider ?? null;
}

async function ticketIdFor(knex: any, tenantId: string, callRecordId: string): Promise<string | null> {
  const row = await tenantDb(knex, tenantId)
    .table('telephony_call_records')
    .where({ call_record_id: callRecordId })
    .first('ticket_id');
  return row?.ticket_id ?? null;
}
