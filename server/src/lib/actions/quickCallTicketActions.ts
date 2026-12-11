'use server';

/**
 * The quick call ticket: one screen a technician can finish while the caller is
 * still on the line (#alga-2026-0003510).
 *
 * It creates nothing of its own. The ticket goes through `addTicket`, the time
 * entry through `saveTimeEntry`, the close through `updateTicketWithCache` —
 * each with its own validation — so this module is sequencing and the claim
 * that stops the automatic ticket from duplicating the technician's work.
 *
 * Saving is several steps, and a later step may fail after the ticket exists.
 * The result therefore reports exactly which steps are done, and a retry with
 * the same claim re-runs only what is left: the claim is the idempotency key,
 * so a second click can never make a second ticket.
 */

import { withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import logger from '@alga-psa/core/logger';
import { createTenantKnex, tenantDb } from '@alga-psa/db';
import { authorizeTicketRecordAccess } from '@alga-psa/authorization/ticketRecordAuthorization';
import { normalizeToE164 } from '@alga-psa/telephony/lib/phoneNumbers';
import { resolveTenantPhoneCountryCode } from '@alga-psa/telephony';
import { addTicket } from '@alga-psa/tickets/actions/ticketActions';
import {
  addTicketCommentWithCache,
  updateTicketWithCache,
} from '@alga-psa/tickets/actions/optimizedTicketActions';
import { saveTimeEntry, fetchOrCreateTimeSheet } from '@alga-psa/scheduling/actions/timeEntryActions';
import { getErrorMessage, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';

export interface QuickCallClaimResult {
  success: boolean;
  error?: string;
  claimId?: string;
  /** Set when the automatic ticket already won this call: use it, do not add another. */
  existingTicketId?: string | null;
}

export type QuickCallStep = 'ticket' | 'call' | 'time' | 'close';

export interface QuickCallSaveResult {
  success: boolean;
  error?: string;
  /** Present as soon as the ticket exists, even when a later step failed. */
  ticketId?: string;
  ticketNumber?: string;
  /** Steps that are done; a retry runs only what is missing. */
  completed?: QuickCallStep[];
  /** The step that failed, when one did. */
  failedStep?: QuickCallStep;
}

export interface QuickCallSaveInput {
  claimId?: string | null;
  provider?: string | null;
  callId?: string | null;
  numberE164?: string | null;
  direction?: 'inbound' | 'outbound' | 'missed';
  ringAt?: string | null;
  clientId: string;
  contactId?: string | null;
  title: string;
  description?: string | null;
  boardId: string;
  statusId: string;
  priorityId: string;
  assignedTo?: string | null;
  /** Talk time in minutes, as the technician edited it. Absent: no time entry. */
  timeMinutes?: number | null;
  timeServiceId?: string | null;
  timeStartedAt?: string | null;
  /** Save and close: the status to close with. */
  closeStatusId?: string | null;
}

function isClientPortalUser(user: { user_type?: string }): boolean {
  return user?.user_type === 'client';
}

function actionError(value: unknown): string | null {
  return isActionMessageError(value) || isActionPermissionError(value) ? getErrorMessage(value) : null;
}

/**
 * Claims the call for the ticket the technician is about to write. Opening the
 * form is the earliest honest moment to say "a human is handling this": the
 * hangup can land while they are still typing.
 */
export const openQuickCallClaim = withAuth(async (
  user,
  { tenant },
  input: {
    provider?: string | null;
    callId?: string | null;
    numberE164?: string | null;
    direction?: string | null;
    clientId?: string | null;
    contactId?: string | null;
    ringAt?: string | null;
    source?: 'card' | 'link';
  },
): Promise<QuickCallClaimResult> => {
  if (isClientPortalUser(user as any)) {
    return { success: false, error: 'Forbidden' };
  }
  const { knex } = await createTenantKnex();
  if (!(await hasPermission(user as any, 'ticket', 'create', knex))) {
    return { success: false, error: 'Permission denied: Cannot create ticket' };
  }

  const telephony = await import('@alga-psa/telephony');
  const defaultCountryCode = await resolveTenantPhoneCountryCode(knex, tenant);
  const numberE164 = input.numberE164
    ? normalizeToE164(input.numberE164, { defaultCountryCode }) ?? input.numberE164
    : null;

  try {
    const claim = await telephony.openCallTicketClaim({
      tenantId: tenant,
      provider: input.provider || 'manual',
      providerCallId: input.callId ?? null,
      phoneNumberE164: numberE164,
      direction: input.direction ?? 'inbound',
      userId: (user as any).user_id,
      clientId: input.clientId ?? null,
      contactId: input.contactId ?? null,
      ringAt: input.ringAt ?? null,
      source: input.source ?? 'card',
      knex,
    });
    return { success: true, claimId: claim.claim_id, existingTicketId: claim.ticket_id ?? null };
  } catch (error) {
    // A read-only (co-managed) workspace refuses the write; the form still
    // opens read-only and the ticket path will explain the refusal on save.
    logger.warn('[Telephony] Could not open a call ticket claim', {
      tenant,
      error: error instanceof Error ? error.message : String(error),
    });
    return { success: true };
  }
});

/** Abandoning the form releases the call, so the automatic ticket is owed again. */
export const cancelQuickCallClaim = withAuth(async (
  user,
  { tenant },
  input: { claimId: string },
): Promise<{ success: boolean }> => {
  if (isClientPortalUser(user as any)) {
    return { success: false };
  }
  const { knex } = await createTenantKnex();
  const telephony = await import('@alga-psa/telephony');
  const claim = await telephony.getCallTicketClaim(tenant, input.claimId, knex);
  if (!claim || claim.user_id !== (user as any).user_id) {
    return { success: false };
  }
  await telephony.cancelCallTicketClaim({ tenantId: tenant, claimId: input.claimId, knex });

  // Re-check now rather than at the claim's expiry: the technician told us they
  // are not writing this one.
  const record = await callRecordForClaim(knex, tenant, claim);
  if (record) {
    const { recheckDeferredAutoTicketForCall } = await import(
      '@alga-psa/jobs/handlers/telephonyDeferredAutoTicketHandler'
    );
    await recheckDeferredAutoTicketForCall({ tenantId: tenant, callRecordId: record.call_record_id });
  }
  return { success: true };
});

async function callRecordForClaim(
  knex: any,
  tenant: string,
  claim: { provider: string; provider_call_id: string | null; phone_number_e164: string | null },
): Promise<{ call_record_id: string } | null> {
  const query = tenantDb(knex, tenant).table('telephony_call_records').where({ provider: claim.provider });
  if (claim.provider_call_id) {
    query.where({ provider_call_id: claim.provider_call_id });
  } else if (claim.phone_number_e164) {
    query.where((builder: any) =>
      builder
        .where({ caller_number_e164: claim.phone_number_e164 })
        .orWhere({ callee_number_e164: claim.phone_number_e164 }));
  } else {
    return null;
  }
  const row = await query.orderBy('created_at', 'desc').first('call_record_id');
  return row ?? null;
}

/**
 * Creates (or re-uses) the ticket for a call, files the call and the notes on
 * it, logs the time, and optionally closes it — in that order, so a failure
 * late in the sequence never costs the technician the ticket they already have.
 */
export const saveQuickCallTicket = withAuth(async (
  user,
  { tenant },
  input: QuickCallSaveInput,
): Promise<QuickCallSaveResult> => {
  if (isClientPortalUser(user as any)) {
    return { success: false, error: 'Forbidden' };
  }
  const { knex } = await createTenantKnex();
  const telephony = await import('@alga-psa/telephony');
  const completed: QuickCallStep[] = [];

  const claim = input.claimId ? await telephony.getCallTicketClaim(tenant, input.claimId, knex) : null;
  if (input.claimId && (!claim || claim.user_id !== (user as any).user_id)) {
    return { success: false, error: 'This call is being handled elsewhere. Reload the call and try again.' };
  }

  // Step 1 — the ticket. A claim that already carries one (a retry, a second
  // click, or the automatic ticket having won) is re-used, never duplicated.
  let ticketId = claim?.ticket_id ?? null;
  let ticketNumber: string | undefined;
  if (ticketId) {
    try {
      const existing = await authorizeTicketRecordAccess({
        trx: knex,
        tenant,
        user: user as any,
        ticketId,
        action: 'read',
      });
      ticketNumber = (existing as { ticket_number?: string }).ticket_number;
    } catch {
      return { success: false, error: 'That ticket is no longer available to you.', failedStep: 'ticket' };
    }
  } else {
    const form = new FormData();
    form.set('title', input.title);
    form.set('client_id', input.clientId);
    if (input.contactId) form.set('contact_name_id', input.contactId);
    form.set('description', input.description ?? '');
    form.set('board_id', input.boardId);
    form.set('status_id', input.statusId);
    form.set('priority_id', input.priorityId);
    form.set('assigned_to', input.assignedTo ?? (user as any).user_id);

    const created = await addTicket(form);
    const createError = actionError(created);
    if (createError || !created || !('ticket_id' in (created as object))) {
      return { success: false, error: createError ?? 'The ticket could not be created.', failedStep: 'ticket' };
    }
    ticketId = (created as { ticket_id: string }).ticket_id;
    ticketNumber = (created as { ticket_number?: string }).ticket_number;
  }
  completed.push('ticket');

  // Step 2 — the call. Settling the claim is what makes this ticket the call's
  // ticket, and what the auto-ticket tail reads to stand down.
  if (claim) {
    await telephony.settleCallTicketClaim({
      tenantId: tenant,
      claimId: claim.claim_id,
      ticketId,
      contactId: input.contactId ?? null,
      clientId: input.clientId,
      knex,
    });
    const record = await callRecordForClaim(knex, tenant, claim);
    if (record) {
      const attached = await telephony.attachClaimTicketToCall({
        tenantId: tenant,
        callRecordId: record.call_record_id,
        ticketId,
        knex,
      });
      if (!attached.wonRace) {
        // The automatic ticket got there first. Say so rather than leave two
        // tickets for one call: the notes and time go on the one that exists.
        ticketId = attached.ticketId;
      }
    }
    completed.push('call');
  }

  const notes = (input.description ?? '').trim();
  if (claim && notes && claim.ticket_id && claim.ticket_id === ticketId) {
    // Re-using an existing ticket: the notes belong in a comment, since the
    // description they would have seeded is already written.
    const comment = await addTicketCommentWithCache(ticketId, notes, true, false);
    const commentError = actionError(comment);
    if (commentError) {
      return { success: false, error: commentError, ticketId, ticketNumber, completed, failedStep: 'call' };
    }
  }

  // Step 3 — the time entry, only for a technician who may log time and only
  // for a call that actually had talk time.
  const minutes = Math.max(0, Math.round(input.timeMinutes ?? 0));
  if (minutes > 0) {
    if (!(await hasPermission(user as any, 'time_entry', 'create', knex))) {
      return {
        success: false,
        error: 'Permission denied: Cannot log time. The ticket was saved without a time entry.',
        ticketId,
        ticketNumber,
        completed,
        failedStep: 'time',
      };
    }
    const startedAt = input.timeStartedAt ? new Date(input.timeStartedAt) : new Date(Date.now() - minutes * 60_000);
    const endedAt = new Date(startedAt.getTime() + minutes * 60_000);
    const sheet = await resolveTimeSheet(tenant, user as any, startedAt);
    const sheetError = actionError(sheet);
    if (sheetError) {
      return { success: false, error: sheetError, ticketId, ticketNumber, completed, failedStep: 'time' };
    }

    const saved = await saveTimeEntry({
      work_item_id: ticketId,
      work_item_type: 'ticket',
      start_time: startedAt.toISOString(),
      end_time: endedAt.toISOString(),
      billable_duration: minutes,
      notes: notes || input.title,
      user_id: (user as any).user_id,
      approval_status: 'DRAFT',
      ...(input.timeServiceId ? { service_id: input.timeServiceId } : {}),
      ...(sheet ? { time_sheet_id: (sheet as { id: string }).id } : {}),
    } as any);
    const timeError = actionError(saved);
    if (timeError) {
      return { success: false, error: timeError, ticketId, ticketNumber, completed, failedStep: 'time' };
    }
    completed.push('time');
  }

  // Step 4 — the close, through the same path (and the same close rules) the
  // ticket screen uses. A refusal leaves an open ticket and says why.
  if (input.closeStatusId) {
    const closed = await updateTicketWithCache(ticketId, { status_id: input.closeStatusId } as any);
    const closeError = actionError(closed);
    if (closeError) {
      return { success: false, error: closeError, ticketId, ticketNumber, completed, failedStep: 'close' };
    }
    completed.push('close');
  }

  return { success: true, ticketId, ticketNumber, completed };
});

/** The technician's own sheet for the call's day, or the action error explaining why not. */
async function resolveTimeSheet(tenant: string, user: { user_id: string }, startedAt: Date): Promise<unknown> {
  const { knex } = await createTenantKnex();
  const workDate = startedAt.toISOString().slice(0, 10);
  const period = await tenantDb(knex, tenant).table('time_periods')
    .where('start_date', '<=', workDate)
    .andWhere('end_date', '>=', workDate)
    .first('period_id');
  if (!period) {
    return { message: `No time period covers ${workDate}. The ticket was saved without a time entry.` };
  }
  return fetchOrCreateTimeSheet(user.user_id, period.period_id);
}
