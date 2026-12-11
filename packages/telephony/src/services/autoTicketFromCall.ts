import logger from '@alga-psa/core/logger';
import { WorkflowEventPublisher } from '@alga-psa/shared/workflow/adapters/workflowEventPublisher';
import { contactSuppressedTicketCreation } from '@alga-psa/shared/lib/tickets/ticketLifecycleEvents';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import type { TelephonyCallRecordRow } from '../types';
import { buildCallInteractionNotes, buildCallInteractionTitle } from '../lib/callInteractions';
import { matchCallTicketClaim } from './callTicketClaims';

export interface TicketCreationDefaults {
  boardId: string | null;
  statusId: string | null;
  priorityId: string | null;
}

export interface AutoTicketFromCallInput {
  tenantId: string;
  callRecordId: string;
  /** Resolved by the caller so the core stays free of provider/edition imports. */
  defaults: TicketCreationDefaults;
  knex?: any;
}

export type AutoTicketFromCallOutcome =
  | {
      status: 'skipped';
      reason: 'not_found' | 'already_ticketed' | 'unmatched' | 'no_defaults' | 'claimed';
    }
  | { status: 'created'; ticketId: string; ticketNumber: string };

/**
 * Per-tenant auto-ticket policy (off by default). Only *matched* calls qualify:
 * an auto-created ticket on the wrong client is a support incident, so an
 * ambiguous call waits for a human in the unmatched queue.
 */
export async function autoCreateTicketForCall(
  input: AutoTicketFromCallInput,
): Promise<AutoTicketFromCallOutcome> {
  if (!input.defaults.boardId || !input.defaults.statusId || !input.defaults.priorityId) {
    return { status: 'skipped', reason: 'no_defaults' };
  }

  const knex = input.knex ?? (await createTenantKnex(input.tenantId)).knex;

  return withTransaction(knex, async (trx: any) => {
    const db = tenantDb(trx, input.tenantId);
    // Locked, not just read: the technician's Save and this tail can run at the
    // same instant, and only one of them may mint the ticket.
    const record: TelephonyCallRecordRow | undefined = await db.table('telephony_call_records')
      .where({ call_record_id: input.callRecordId })
      .forUpdate()
      .first();

    if (!record) {
      return { status: 'skipped' as const, reason: 'not_found' as const };
    }
    if (record.ticket_id) {
      return { status: 'skipped' as const, reason: 'already_ticketed' as const };
    }
    if (!record.matched_client_id) {
      return { status: 'skipped' as const, reason: 'unmatched' as const };
    }

    // The agent is mid-form for this call. Defer rather than skip: if they
    // abandon the form, the re-check owes this call its automatic ticket.
    const claim = await matchCallTicketClaim({
      trx,
      tenantId: input.tenantId,
      provider: record.provider,
      providerCallId: record.provider_call_id,
      phoneNumberE164: record.direction === 'outbound' ? record.callee_number_e164 : record.caller_number_e164,
      startedAt: toIsoString(record.started_at),
    });
    if (claim && claim.status === 'pending' && !claim.ticket_id) {
      await db.table('telephony_call_records')
        .where({ call_record_id: input.callRecordId })
        .update({ auto_ticket_state: 'deferred', updated_at: trx.fn.now() });
      logger.info('[Telephony] Automatic ticket deferred: a technician is writing one for this call', {
        tenantId: input.tenantId,
        callRecordId: input.callRecordId,
        claimId: claim.claim_id,
      });
      return { status: 'skipped' as const, reason: 'claimed' as const };
    }
    if (claim?.ticket_id) {
      await db.table('telephony_call_records')
        .where({ call_record_id: input.callRecordId })
        .whereNull('ticket_id')
        .update({ ticket_id: claim.ticket_id, auto_ticket_state: 'skipped', updated_at: trx.fn.now() });
      // The call's interaction belongs on the technician's ticket too, or the
      // call never shows on the ticket it was written for.
      if (record.interaction_id) {
        await db.table('interactions')
          .where({ interaction_id: record.interaction_id })
          .whereNull('ticket_id')
          .update({ ticket_id: claim.ticket_id });
      }
      return { status: 'skipped' as const, reason: 'already_ticketed' as const };
    }

    const titleInput = {
      direction: record.direction,
      callerNumberE164: record.caller_number_e164,
      callerNumberRaw: record.caller_number_raw,
      calleeNumberE164: record.callee_number_e164,
      calleeNumberRaw: record.callee_number_raw,
    };

    const { TicketModel } = await import('@alga-psa/shared/models/ticketModel');
    const created = await TicketModel.createTicketWithRetry(
      {
        title: buildCallInteractionTitle(titleInput),
        description: buildCallInteractionNotes({
          ...titleInput,
          provider: record.provider,
          durationSeconds: record.duration_seconds,
        }),
        client_id: record.matched_client_id,
        contact_id: record.matched_contact_id ?? undefined,
        board_id: input.defaults.boardId!,
        status_id: input.defaults.statusId!,
        priority_id: input.defaults.priorityId!,
        source: 'telephony',
      } as any,
      input.tenantId,
      trx,
      // R6: a call never loses its ticket — a configured priority that does not fit the board is
      // replaced by the board's default (R7) instead of refused.
      { boardFieldPolicy: 'fallback' },
      contactSuppressedTicketCreation(
        new WorkflowEventPublisher({ transaction: trx }),
        'auto-created telephony tickets never sent a client-facing new-ticket notification before TICKET_CREATED became mandatory'
      ),
      undefined,
      undefined,
      3,
    );

    if (record.interaction_id) {
      await db.table('interactions')
        .where({ interaction_id: record.interaction_id })
        .update({ ticket_id: created.ticket_id });
    }
    await db.table('telephony_call_records')
      .where({ call_record_id: input.callRecordId })
      .whereNull('ticket_id')
      .update({ ticket_id: created.ticket_id, auto_ticket_state: 'done', updated_at: trx.fn.now() });

    logger.info('[Telephony] Auto-created a ticket from a matched call', {
      tenantId: input.tenantId,
      callRecordId: input.callRecordId,
      ticketNumber: created.ticket_number,
    });

    return { status: 'created' as const, ticketId: created.ticket_id, ticketNumber: created.ticket_number };
  });
}

function toIsoString(value: string | Date | null | undefined): string | null {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}
