import type { Knex } from 'knex';
import { computeWorkDateFields, resolveUserTimeZone, tenantDb, truncateToMinute } from '@alga-psa/db';
import { hasPermission } from '@alga-psa/auth';
import { actionError } from '@alga-psa/ui/lib/errorHandling';
import type { ITimeEntry, IUser, TicketCommentTimeEntryInput } from '@alga-psa/types';
import { TimeSheetResolutionError, timeSheetActionErrorFrom, type TimeSheetActionError } from '../actions/timeSheetActionErrors';
import { persistTimeEntry, publishPersistedTimeEntryEvents, type PersistedTimeEntry } from './timeEntryWriteCore';
import { prepareTimeEntryForSave } from './timeEntrySavePreparation';
import { zonedWorkDayCalendar } from './timeEntryPeriodSelection';
import { resolveTimeSheetForWorkDate } from './timeSheetResolution';
import { getSession, logSession, StopwatchError } from './stopwatch/stopwatchCore';
import { toEntryPlan } from './stopwatch/stopwatchMath';

export interface LogTimeForTicketCommentParams {
  tenant: string;
  /** The comment's author: the time is always their own. */
  actor: IUser;
  ticketId: string;
  commentId: string;
  input: TicketCommentTimeEntryInput;
  /** Null when the comment supplies none; a stopwatch session then keeps its own draft notes. */
  notes: string | null;
}

export interface LoggedCommentTime {
  entryIds: string[];
  /** Run only after the caller's transaction committed. */
  publishEvents: () => Promise<void>;
}

const MINUTE_MS = 60_000;

/** The refusal to show the comment's author, or null when the error is not an expected one. */
export function commentTimeEntryErrorFrom(error: unknown): TimeSheetActionError | null {
  // TimeEntryBillingModeError: a seat technician's save carried a service. Mapped here, not in the shared
  // mapper: the time entry form and stopwatch actions let this code through.
  if ((error as { code?: string } | null)?.code === 'OPERATIONAL_TIME_COMMERCIAL_FIELDS') {
    return actionError(
      'Your time is recorded without a service or billing details. Please refresh the page and try again.',
      'msp/time-entry:errors.timeEntry.operationalNoBilling',
    );
  }
  return timeSheetActionErrorFrom(error);
}

function spanFrom(start: Date, durationMinutes: number, timeZone: string): { start: string; end: string; workDate: string } {
  const end = new Date(start.getTime() + durationMinutes * MINUTE_MS);
  const { work_date: workDate } = computeWorkDateFields(start, timeZone);
  if (computeWorkDateFields(end, timeZone).work_date !== workDate) {
    throw new TimeSheetResolutionError(
      'Comment time entry crosses midnight',
      actionError('Duration must end on the same day', 'msp/time-entry:timeEntryForm.validation.durationSameDay'),
    );
  }
  return { start: start.toISOString(), end: end.toISOString(), workDate };
}

/** The start the author chose, or null when the entry simply ends now. */
function requestedStart({ startTime }: TicketCommentTimeEntryInput): Date | null {
  if (!startTime) return null;
  const start = new Date(startTime);
  if (Number.isNaN(start.getTime())) {
    throw new TimeSheetResolutionError(
      'Comment time entry has an invalid start',
      actionError('Enter a valid time range', 'msp/time-entry:timeEntryForm.validation.invalidTimeRange'),
    );
  }
  return truncateToMinute(start);
}

async function persistManualEntry(
  trx: Knex.Transaction,
  { tenant, actor, ticketId, input, notes }: LogTimeForTicketCommentParams,
  timeZone: string,
): Promise<PersistedTimeEntry[]> {
  const now = new Date();
  const start = requestedStart(input)
    ?? new Date(truncateToMinute(now).getTime() - input.durationMinutes * MINUTE_MS);
  const span = spanFrom(start, input.durationMinutes, timeZone);
  const { mode, requestCache, validatedTimeEntry } = await prepareTimeEntryForSave(trx, tenant, actor, {
    work_item_id: ticketId,
    work_item_type: 'ticket',
    start_time: span.start,
    end_time: span.end,
    created_at: now.toISOString(),
    updated_at: now.toISOString(),
    billable_duration: input.isBillable === false ? 0 : input.durationMinutes,
    notes: notes ?? '',
    user_id: actor.user_id,
    service_id: input.serviceId ?? undefined,
  } as Omit<ITimeEntry, 'tenant' | 'approval_status'>);
  const { timeSheetId } = await resolveTimeSheetForWorkDate(trx, tenant, actor.user_id, span.workDate);
  return [await persistTimeEntry(trx, {
    tenant,
    actor,
    entry: { ...validatedTimeEntry, time_sheet_id: timeSheetId },
    requestCache,
    ...(mode === 'operational' ? { mode } : {}),
  })];
}

async function persistStopwatchEntries(
  trx: Knex.Transaction,
  { tenant, actor, ticketId, input, notes }: LogTimeForTicketCommentParams,
  sessionId: string,
  timeZone: string,
): Promise<PersistedTimeEntry[]> {
  if (!await hasPermission(actor, 'time_entry', 'create', trx)) {
    throw new Error('Permission denied: Cannot create time entries');
  }
  const session = await getSession(trx, tenant, actor.user_id, sessionId);
  if (!session || session.work_item_type !== 'ticket' || session.work_item_id !== ticketId) {
    throw new StopwatchError('notFound');
  }
  // A one-day session takes the times the author saw (and may have corrected) in the composer. Over several
  // days one number cannot say which day it belongs to, so logSession derives each day from the segments.
  const plan = toEntryPlan(session.segments, session.server_now, zonedWorkDayCalendar(timeZone));
  const span = plan.length === 1 ? spanFrom(requestedStart(input) ?? plan[0].start, input.durationMinutes, timeZone) : null;
  const { persisted } = await logSession(trx, tenant, actor, sessionId, {
    ...(span ? { start_time: span.start, end_time: span.end } : {}),
    service_id: input.serviceId ?? undefined,
    is_billable: input.isBillable !== false,
    notes: notes ?? undefined,
  });
  return persisted;
}

/**
 * Log time for a ticket comment on the comment's own transaction. Everything that can refuse a normal
 * time entry (permission, service, period, sheet state, delegation, record scope) throws here too, so
 * the caller's transaction takes the comment down with it.
 */
export async function logTimeForTicketComment(
  trx: Knex.Transaction,
  params: LogTimeForTicketCommentParams,
): Promise<LoggedCommentTime> {
  const { tenant, actor, commentId, input } = params;
  if (!Number.isInteger(input.durationMinutes) || input.durationMinutes < 1) {
    throw new TimeSheetResolutionError(
      'Comment time entry has no duration',
      actionError('Duration must be at least 1 minute', 'msp/time-entry:timeEntryForm.validation.durationMinimum'),
    );
  }

  const timeZone = await resolveUserTimeZone(trx, tenant, actor.user_id);
  const persisted = input.stopwatchSessionId
    ? await persistStopwatchEntries(trx, params, input.stopwatchSessionId, timeZone)
    : await persistManualEntry(trx, params, timeZone);

  const entryIds = persisted.map(({ entry }) => entry.entry_id as string);
  await tenantDb(trx, tenant).table('comment_time_entries').insert(
    entryIds.map((entryId) => ({ tenant, comment_id: commentId, entry_id: entryId })),
  );

  return {
    entryIds,
    publishEvents: async () => {
      for (const item of persisted) await publishPersistedTimeEntryEvents(item);
    },
  };
}
