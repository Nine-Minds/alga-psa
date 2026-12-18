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
import { createTenantKnex, resolveUserTimeZone, tenantDb } from '@alga-psa/db';
import { RequestLocalAuthorizationCache } from '@alga-psa/authorization/kernel';
import { authorizeTicketRecordAccess } from '@alga-psa/authorization/ticketRecordAuthorization';
import { normalizeToE164 } from '@alga-psa/telephony/lib/phoneNumbers';
import { resolveTenantPhoneCountryCode } from '@alga-psa/telephony';
import { authorizeCallParty } from '@/lib/telephony/callPartyScope';
import { addTicket } from '@alga-psa/tickets/actions/ticketActions';
import {
  addTicketCommentWithCache,
  updateTicketWithCache,
} from '@alga-psa/tickets/actions/optimizedTicketActions';
import { saveTimeEntry, fetchOrCreateTimeSheet } from '@alga-psa/scheduling/actions/timeEntryActions';
import {
  dateToPlainDate,
  periodForWorkDate,
  workDateInTimeZone,
} from '@alga-psa/scheduling/lib/timeEntryPeriodSelection';
import { resolveTimeEntryMode, serviceRequiredForTimeEntry } from '@alga-psa/scheduling/lib/timeEntryMode';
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
  /** The ticket is saved, but the call belongs to another client and stays there. */
  callNotLinked?: boolean;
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
  /**
   * Steps an earlier attempt already finished, so a retry after a failed time
   * or close step re-runs only what is left. Without it the notes would be
   * filed a second time on a ticket that already carries them.
   */
  completed?: QuickCallStep[] | null;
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

/** A surface this principal has no business on at all; keyed like every other refusal. */
const accessDenied = (): QuickCallFailure => failure('Access denied', 'common:errors.auth.accessDenied');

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
    return { success: false, ...accessDenied() };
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

  // The claim's party outlives this request: ingestion files the call and its
  // interaction on it with no acting user left to check. So the ids the browser
  // sent are re-checked here against this technician's own client access, and a
  // record they could not open is refused rather than quietly stored.
  const party = await authorizeCallParty({
    knex,
    tenant,
    user,
    contactId: input.contactId,
    clientId: input.clientId,
  });
  if (!party) {
    return {
      success: false,
      ...failure(
        'That contact or client is not available to you.',
        'msp/core:telephony.quickCall.errors.partyUnavailable',
      ),
    };
  }

  try {
    const claim = await telephony.openCallTicketClaim({
      tenantId: tenant,
      provider: input.provider || 'manual',
      providerCallId: input.callId ?? null,
      phoneNumberE164: numberE164,
      direction: input.direction ?? 'inbound',
      userId: (user as any).user_id,
      clientId: party.clientId,
      contactId: party.contactId,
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
    return { success: false, ...accessDenied() };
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

  // The party the claim will carry into ingestion, checked before anything is
  // written: `addTicket` guards its own creation, but a save that re-uses an
  // existing ticket never reaches that guard, and the claim's party is what the
  // journaled call and its interaction are filed on.
  const party = claim
    ? await authorizeCallParty({ knex, tenant, user, contactId: input.contactId, clientId: input.clientId })
    : { contactId: input.contactId ?? null, clientId: input.clientId ?? null };
  if (!party) {
    return {
      success: false,
      ...failure(
        'That contact or client is not available to you.',
        'msp/core:telephony.quickCall.errors.partyUnavailable',
      ),
      failedStep: 'ticket',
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
  let callNotLinked = false;

  // Step 2 — the call. Settling the claim is what makes this ticket the call's
  // ticket, and what the auto-ticket tail reads to stand down.
  if (claim) {
    await telephony.settleCallTicketClaim({
      tenantId: tenant,
      claimId: claim.claim_id,
      ticketId,
      // Only what this technician may name is written; anything else leaves the
      // party the claim already carries (the caller they picked on the card).
      contactId: party.contactId ?? undefined,
      clientId: party.clientId ?? undefined,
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
      if (attached.refused) {
        callNotLinked = true;
      } else if (!attached.wonRace) {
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
    } else {
      // Counts too while the hangup is still to come.
      callNotLinked = await telephony.claimClientConflictsWithNumber({
        knex,
        tenantId: tenant,
        provider: claim.provider,
        phoneNumberE164: claim.phone_number_e164,
        clientId: party.clientId,
      });
    }
    completed.push('call');
  }

  const notes = (input.description ?? '').trim();
  // A retry after a failed time or close step finds the claim carrying the
  // ticket it just made, which looks exactly like re-using someone else's —
  // so the earlier attempt's own report of what it finished is what says the
  // notes are already filed. Posting them twice would leave the description in
  // the ticket body *and* as a comment.
  const notesAlreadyFiled = (input.completed ?? []).includes('call');
  if (claim && notes && reusingTicket && !notesAlreadyFiled) {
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
    // because a commercial time entry without one is refused on save. A seat
    // technician's time is operational and must carry no service at all — the
    // write core rejects a commercial field on one rather than dropping it.
    const serviceId = (await timeEntryNeedsService(knex, tenant, (user as any).user_id))
      ? input.timeServiceId ?? (await resolveTimeEntryService(tenant, input.clientId, startedAt))
      : null;

    // `created_at`/`updated_at` are part of the save contract every other
    // caller passes (the entry dialog, the sheet, the stopwatch); the schema
    // requires both, and the server — not the browser — owns their values.
    const stamped = new Date().toISOString();
    let saved: unknown;
    try {
      saved = await saveTimeEntry({
        work_item_id: ticketId,
        work_item_type: 'ticket',
        start_time: startedAt.toISOString(),
        end_time: endedAt.toISOString(),
        created_at: stamped,
        updated_at: stamped,
        billable_duration: minutes,
        notes: notes || input.title,
        user_id: (user as any).user_id,
        approval_status: 'DRAFT',
        ...(serviceId ? { service_id: serviceId } : {}),
        ...(sheet.sheetId ? { time_sheet_id: sheet.sheetId } : {}),
      } as any);
    } catch (error) {
      // The ticket exists and the call is already filed on it. An unexpected
      // throw must say so — escaping the action would cost the technician the
      // ticket number and send them round the save again.
      logger.error('[Telephony] The quick call screen could not log the time', {
        tenant,
        ticketId,
        error: error instanceof Error ? error.message : String(error),
      });
      return {
        success: false,
        ...failure(
          'The ticket was saved, but the time could not be logged.',
          'msp/core:telephony.quickCall.errors.timeNotLogged',
        ),
        ticketId,
        ticketNumber,
        completed,
        failedStep: 'time',
      };
    }
    const timeError = actionError(saved);
    if (timeError) {
      return { success: false, ...timeError, ticketId, ticketNumber, completed, failedStep: 'time' };
    }
    completed.push('time');
  }

  // Step 4 — the close, through the same path (and the same close rules) the
  // ticket screen uses. A refusal leaves an open ticket and says why.
  if (input.closeStatusId) {
    let closed: unknown;
    try {
      closed = await updateTicketWithCache(ticketId, { status_id: input.closeStatusId } as any);
    } catch (error) {
      logger.error('[Telephony] The quick call screen could not close the ticket', {
        tenant,
        ticketId,
        error: error instanceof Error ? error.message : String(error),
      });
      return {
        success: false,
        ...failure(
          'The ticket was saved, but it could not be closed.',
          'msp/core:telephony.quickCall.errors.notClosed',
        ),
        ticketId,
        ticketNumber,
        completed,
        failedStep: 'close',
      };
    }
    const closeError = actionError(closed);
    if (closeError) {
      return { success: false, ...closeError, ticketId, ticketNumber, completed, failedStep: 'close' };
    }
    completed.push('close');
  }

  return { success: true, ticketId, ticketNumber, completed, ...(callNotLinked ? { callNotLinked } : {}) };
});

/** A period row's date column as a calendar date, whether pg gave a Date or a string. */
function periodDate(value: string | Date): string {
  return value instanceof Date ? dateToPlainDate(value) : String(value).slice(0, 10);
}

/**
 * The technician's own sheet for the call's day, or why there cannot be one.
 *
 * Two rules decide which sheet, and both have to match the write core or the
 * entry is refused after the ticket already exists. The day is the technician's
 * own calendar day (their timezone, not the server's), and periods are
 * half-open `[start_date, end_date)` — so the day a period ends belongs to the
 * next one. The query deliberately admits both neighbours at a boundary and
 * lets the shared rule pick, rather than depending on row order.
 */
async function resolveTimeSheet(
  tenant: string,
  user: { user_id: string },
  startedAt: Date,
): Promise<{ sheetId: string | null } | { failure: QuickCallFailure }> {
  const { knex } = await createTenantKnex();
  const timeZone = await resolveUserTimeZone(knex, tenant, user.user_id);
  const workDate = workDateInTimeZone(startedAt, timeZone);
  const rows: Array<{ period_id: string; start_date: string | Date; end_date: string | Date }> =
    await tenantDb(knex, tenant).table('time_periods')
      .where('start_date', '<=', workDate)
      .andWhere('end_date', '>=', workDate)
      .select('period_id', 'start_date', 'end_date');
  const period = periodForWorkDate(
    rows.map((row) => ({
      period_id: row.period_id,
      start_date: periodDate(row.start_date),
      end_date: periodDate(row.end_date),
    })),
    workDate,
  );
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
 * Whether this technician's time needs a service. Decided from the principal,
 * exactly as the quick call screen decides whether to offer the picker: a seat
 * technician writes operational time, which carries no commercial field.
 */
async function timeEntryNeedsService(knex: any, tenant: string, userId: string): Promise<boolean> {
  const mode = await resolveTimeEntryMode(knex, tenant, userId, new RequestLocalAuthorizationCache());
  return serviceRequiredForTimeEntry({ participates: mode === 'operational', mode });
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
