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
  /** Translation key for `error`, resolved by the action boundary. */
  messageKey?: string;
  messageParams?: Record<string, string | number>;
  claimId?: string;
  /** Set when the automatic ticket already won this call: use it, do not add another. */
  existingTicketId?: string | null;
}

export type QuickCallStep = 'ticket' | 'call' | 'time' | 'close';

export interface QuickCallSaveResult {
  success: boolean;
  error?: string;
  /** Translation key for `error`, resolved by the action boundary. */
  messageKey?: string;
  messageParams?: Record<string, string | number>;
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

/** A keyed failure, so `withAuth` can answer in the technician's own language. */
interface QuickCallFailure {
  error: string;
  messageKey?: string;
  messageParams?: Record<string, string | number>;
}

const failure = (
  error: string,
  messageKey?: string,
  messageParams?: Record<string, string | number>,
): QuickCallFailure => ({ error, ...(messageKey ? { messageKey } : {}), ...(messageParams ? { messageParams } : {}) });

/**
 * A nested action's refusal, with its own translation key carried through: the
 * ticket, time-entry and close paths all key their messages, and this screen
 * renders them, so dropping the key here would be the one English sentence on
 * a translated page.
 */
function actionError(value: unknown): QuickCallFailure | null {
  if (!isActionMessageError(value) && !isActionPermissionError(value)) return null;
  const keyed = value as { messageKey?: unknown; messageParams?: unknown };
  return {
    error: getErrorMessage(value),
    ...(typeof keyed.messageKey === 'string' ? { messageKey: keyed.messageKey } : {}),
    ...(keyed.messageParams && typeof keyed.messageParams === 'object'
      ? { messageParams: keyed.messageParams as Record<string, string | number> }
      : {}),
  };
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
    return {
      success: false,
      ...failure(
        'You do not have permission to create tickets.',
        'msp/core:telephony.quickCall.errors.noTicketPermission',
      ),
    };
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
    // The other order of the race: the hangup already landed and the automatic
    // ticket exists. Point the claim at it now, so the screen opens as "add to
    // this ticket" instead of writing a second ticket for one call.
    const existingTicketId = claim.ticket_id
      ?? (await adoptAutoTicketForClaim(telephony, knex, tenant, claim));
    return { success: true, claimId: claim.claim_id, existingTicketId };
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

/**
 * The journaled call this claim is for, through the shared claim-matching rule
 * — which knows that most providers' card call id is not the id the hangup
 * journals under, and that a claim's call is only one inside the call window.
 */
async function callRecordForClaim(
  knex: any,
  tenant: string,
  claim: Parameters<
    typeof import('@alga-psa/telephony').findCallRecordForClaim
  >[0]['claim'],
): Promise<{ call_record_id: string } | null> {
  const { findCallRecordForClaim } = await import('@alga-psa/telephony');
  return findCallRecordForClaim({ knex, tenantId: tenant, claim });
}

/**
 * The ticket the automatic path already made for this claim's call, adopted by
 * the claim so every later step re-uses it. Returns null while the call has no
 * ticket — which is the ordinary case, the technician getting there first.
 */
async function adoptAutoTicketForClaim(
  telephony: typeof import('@alga-psa/telephony'),
  knex: any,
  tenant: string,
  claim: { claim_id: string } & Parameters<
    typeof import('@alga-psa/telephony').findCallTicketForClaim
  >[0]['claim'],
): Promise<string | null> {
  const found = await telephony.findCallTicketForClaim({ knex, tenantId: tenant, claim });
  if (!found?.ticketId) return null;
  await telephony.settleCallTicketClaim({
    tenantId: tenant,
    claimId: claim.claim_id,
    ticketId: found.ticketId,
    knex,
  });
  return found.ticketId;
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
    return {
      success: false,
      ...failure(
        'This call is being handled elsewhere. Reload the call and try again.',
        'msp/core:telephony.quickCall.errors.claimElsewhere',
      ),
    };
  }

  // Step 1 — the ticket. A claim that already carries one (a retry, a second
  // click, or the automatic ticket having won) is re-used, never duplicated.
  let ticketId = claim?.ticket_id ?? null;
  // Asked again here, not only when the screen opened: the hangup — and with
  // it the automatic ticket — may have landed while the technician was typing.
  // Reading it under the call record's lock is what makes "exactly one ticket
  // per call" true in both orders.
  if (!ticketId && claim) {
    ticketId = await adoptAutoTicketForClaim(telephony, knex, tenant, claim);
  }
  const reusingTicket = Boolean(ticketId);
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
      return {
        success: false,
        ...failure(
          'That ticket is no longer available to you.',
          'msp/core:telephony.quickCall.errors.ticketUnavailable',
        ),
        failedStep: 'ticket',
      };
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
      return {
        success: false,
        ...(createError
          ?? failure('The ticket could not be created.', 'msp/core:telephony.quickCall.errors.ticketNotCreated')),
        failedStep: 'ticket',
      };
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
        // Another ticket already owns this call (an abandoned claim whose
        // deferral was re-checked, or a second technician linking it). The
        // notes and time follow the call rather than stand alone.
        if (!reusingTicket) {
          logger.warn('[Telephony] A call was ticketed twice over; the later notes follow the call', {
            tenant,
            claimId: claim.claim_id,
            callTicketId: attached.ticketId,
            writtenTicketId: ticketId,
          });
        }
        ticketId = attached.ticketId;
      }
    }
    completed.push('call');
  }

  const notes = (input.description ?? '').trim();
  if (claim && notes && reusingTicket) {
    // Re-using an existing ticket: the notes belong in a comment, since the
    // description they would have seeded is already written.
    const comment = await addTicketCommentWithCache(ticketId, notes, true, false);
    const commentError = actionError(comment);
    if (commentError) {
      return { success: false, ...commentError, ticketId, ticketNumber, completed, failedStep: 'call' };
    }
  }

  // Step 3 — the time entry, only for a technician who may log time and only
  // for a call that actually had talk time.
  const minutes = Math.max(0, Math.round(input.timeMinutes ?? 0));
  if (minutes > 0) {
    if (!(await hasPermission(user as any, 'time_entry', 'create', knex))) {
      return {
        success: false,
        ...failure(
          'You do not have permission to log time. The ticket was saved without a time entry.',
          'msp/core:telephony.quickCall.errors.noTimePermission',
        ),
        ticketId,
        ticketNumber,
        completed,
        failedStep: 'time',
      };
    }
    const startedAt = input.timeStartedAt ? new Date(input.timeStartedAt) : new Date(Date.now() - minutes * 60_000);
    const endedAt = new Date(startedAt.getTime() + minutes * 60_000);
    const sheet = await resolveTimeSheet(tenant, user as any, startedAt);
    if ('failure' in sheet) {
      return { success: false, ...sheet.failure, ticketId, ticketNumber, completed, failedStep: 'time' };
    }

    // The service the time is booked to: the form resolves the client's (or
    // tenant's) configured default the same way the ticket's time dialog does,
    // because a commercial time entry without one is refused on save.
    const serviceId = input.timeServiceId
      ?? (await resolveTimeEntryService(tenant, input.clientId, startedAt));

    const saved = await saveTimeEntry({
      work_item_id: ticketId,
      work_item_type: 'ticket',
      start_time: startedAt.toISOString(),
      end_time: endedAt.toISOString(),
      billable_duration: minutes,
      notes: notes || input.title,
      user_id: (user as any).user_id,
      approval_status: 'DRAFT',
      ...(serviceId ? { service_id: serviceId } : {}),
      ...(sheet.sheetId ? { time_sheet_id: sheet.sheetId } : {}),
    } as any);
    const timeError = actionError(saved);
    if (timeError) {
      return { success: false, ...timeError, ticketId, ticketNumber, completed, failedStep: 'time' };
    }
    completed.push('time');
  }

  // Step 4 — the close, through the same path (and the same close rules) the
  // ticket screen uses. A refusal leaves an open ticket and says why.
  if (input.closeStatusId) {
    const closed = await updateTicketWithCache(ticketId, { status_id: input.closeStatusId } as any);
    const closeError = actionError(closed);
    if (closeError) {
      return { success: false, ...closeError, ticketId, ticketNumber, completed, failedStep: 'close' };
    }
    completed.push('close');
  }

  return { success: true, ticketId, ticketNumber, completed };
});

/** The technician's own sheet for the call's day, or why there cannot be one. */
async function resolveTimeSheet(
  tenant: string,
  user: { user_id: string },
  startedAt: Date,
): Promise<{ sheetId: string | null } | { failure: QuickCallFailure }> {
  const { knex } = await createTenantKnex();
  const workDate = startedAt.toISOString().slice(0, 10);
  const period = await tenantDb(knex, tenant).table('time_periods')
    .where('start_date', '<=', workDate)
    .andWhere('end_date', '>=', workDate)
    .first('period_id');
  if (!period) {
    return {
      failure: failure(
        `No time period covers ${workDate}. The ticket was saved without a time entry.`,
        'msp/core:telephony.quickCall.errors.noTimePeriod',
        { date: workDate },
      ),
    };
  }
  const sheet = await fetchOrCreateTimeSheet(user.user_id, period.period_id);
  const sheetError = actionError(sheet);
  if (sheetError) return { failure: sheetError };
  return { sheetId: (sheet as { id?: string } | null)?.id ?? null };
}

/**
 * The configured default service for this client's ticket time, when the form
 * did not send one (an older client, or a technician who never touched the
 * picker). Null when nothing validates — the save then fails with the time
 * path's own "select a service" message rather than writing a bad entry.
 */
async function resolveTimeEntryService(
  tenant: string,
  clientId: string,
  startedAt: Date,
): Promise<string | null> {
  try {
    const { resolveDefaultTicketTimeEntryService } = await import(
      '@alga-psa/scheduling/actions/timeEntryActions'
    );
    const resolved = await resolveDefaultTicketTimeEntryService({
      clientId,
      effectiveDate: startedAt.toISOString(),
    });
    return resolved && typeof resolved === 'object' && 'serviceId' in resolved
      ? (resolved as { serviceId: string | null }).serviceId ?? null
      : null;
  } catch (error) {
    logger.info('[Telephony] No default time entry service for the quick call screen', {
      tenant,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}
