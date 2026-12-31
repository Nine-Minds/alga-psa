'use server'
import ScheduleEntry from '@alga-psa/shared/models/scheduleEntry';
import { scheduleSeam } from '../lib/sharedWorkScheduling';
import { publishScheduleEvent, resolveSharedWorkBrowserActor } from '../lib/sharedWorkActor';
import { IScheduleEntry, IEditScope, DeletionValidationResult } from '@alga-psa/types';
import { WorkItemType } from '@alga-psa/types';
import { withAuth, hasPermission } from '@alga-psa/auth';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import { Knex } from 'knex';
import { generateOccurrences, MAX_CALENDAR_RECURRENCE_WORK, MAX_CALENDAR_RECURRENCE_WORK_PER_MASTER, RecurrenceOccurrenceLimitError, ScheduleReadLimitError, validateCalendarRange } from '@alga-psa/shared/utils/recurrenceUtils';
import { createScheduleReadCursor, isScheduleReadUuid, readScheduleReadCursor, type ScheduleReadPosition } from '@alga-psa/shared/utils/scheduleReadCursor';
import { getRelevantScheduleHolidays } from '@alga-psa/shared/utils/scheduleHolidayRead';
import { publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import { deleteEntityWithValidation } from '@alga-psa/core/server';
import {
  buildAppointmentAssignedPayload,
  buildAppointmentCanceledPayload,
  buildAppointmentCompletedPayload,
  buildAppointmentCreatedPayload,
  buildAppointmentNoShowPayload,
  buildAppointmentRescheduledPayload,
  getSingleUserAssigneeId,
  getTicketIdFromScheduleEntry,
  isAppointmentCanceledStatus,
  isAppointmentCompletedStatus,
  isAppointmentNoShowStatus,
  isAppointmentRescheduled,
  shouldEmitAppointmentEvents,
} from '@alga-psa/workflow-streams';
import {
  buildScheduleEntryCreatedPayload,
  buildScheduleEntryDeletedPayload,
  buildScheduleEntryUpdatedPayload,
  buildScheduleBlockCreatedPayload,
  buildScheduleBlockDeletedPayload,
  isScheduleBlockEntry,
} from '@alga-psa/workflow-streams';
import {
  buildTechnicianArrivedPayload,
  buildTechnicianCheckedOutPayload,
  buildTechnicianDispatchedPayload,
  buildTechnicianEnRoutePayload,
  getTechnicianUserIds,
  isTechnicianArrivedStatus,
  isTechnicianCheckedOutStatus,
  isTechnicianEnRouteStatus,
  shouldEmitTechnicianDispatchEvents,
} from '@alga-psa/workflow-streams';
import { maybePublishCapacityThresholdReached } from '../lib/capacityThresholdWorkflowEvents';
import { resolveTeamsMeetingService } from '../lib/teamsMeetingService';
import {
  actionError,
  permissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { resolveAppointmentTeamsMeetingContext } from '../lib/teamsMeetingContent';
import {
  applyEntryAccess,
  assertEditableGroupCalendar,
  buildVisibilityFilter,
  canAssignUser,
  evaluateEntryAccess,
  levelAtLeast,
  maskEntry,
  resolveCalendarAccess,
  type CalendarAccess,
} from '../lib/calendarAccess';
import { RequestLocalAuthorizationCache } from '@alga-psa/authorization/kernel';
import { createScheduleEntryReadScope } from '@alga-psa/authorization/scheduleEntryReadAuthorization';
import { delegatedViewAccess, maskEntriesOutsideReadScope } from '../lib/scheduleEntryReadMask';
import {
  projectStoredScheduleEntryForViewer,
} from '../lib/scheduleReadPipeline';
import {
  authorizeScheduleEntryMutation,
  type ScheduleMutationAuthorizationResult,
} from '../lib/scheduleMutationAuthorization';

class ScheduleMutationAuthorizationError extends Error {
  readonly authz: Extract<ScheduleMutationAuthorizationResult, { allowed: false }>;

  constructor(authz: Extract<ScheduleMutationAuthorizationResult, { allowed: false }>) {
    super(authz.error);
    this.name = 'ScheduleMutationAuthorizationError';
    this.authz = authz;
  }
}

export type ScheduleActionResult<T> =
  | { success: true; entries: T; error?: never; hasMore?: boolean; nextCursor?: string | null }
  | { success: false; error: string; entries?: never }

type ScheduleActionError = ActionMessageError | ActionPermissionError;

function scheduleActionErrorMessage(error: unknown, fallback: string): string {
  // Provider-side errors are matched by discriminator; native code never imports the provider package.
  if (error instanceof Error && error.name === 'ScheduleOccurrenceChangedError') return error.message;
  if (error instanceof Error && (error.name === 'NativeScheduleError' || error.name === 'NativeScheduleRelationError' || error.name === 'NativeScheduleLimitError')) return error.message;
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';

  if (message.startsWith('Permission denied')) {
    return message;
  }

  if (message === 'Schedule entry not found' || /^Schedule entry .+ not found/.test(message)) {
    return 'Schedule entry not found.';
  }

  if (/^Users .+ not found/.test(message)) {
    return 'One or more assigned users could not be found.';
  }

  if (message === 'Virtual timestamp is required for future updates') {
    return 'Select a recurrence occurrence before updating future schedule entries.';
  }

  return fallback;
}

function scheduleActionErrorFrom(error: unknown): ScheduleActionError | null {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  if (error instanceof Error && error.name === 'ScheduleOccurrenceChangedError') return actionError(message, 'msp/schedule:errors.entry.invalid');

  if (message.startsWith('Permission denied')) {
    return permissionError(message);
  }

  if (message === 'Schedule entry not found' || /^Schedule entry .+ not found/.test(message)) {
    return actionError('Schedule entry not found.', 'msp/schedule:errors.entry.notFound');
  }

  if (/^Users .+ not found/.test(message)) {
    return actionError('One or more assigned users could not be found.', 'msp/schedule:errors.entry.assigneesMissing');
  }

  const dbError = error as { code?: string };
  if (dbError?.code === '22P02') {
    return actionError('The selected schedule entry is invalid. Please refresh and try again.', 'msp/schedule:errors.entry.invalid');
  }

  return null;
}

async function getTicketIdForAppointmentRequest(
  db: Knex,
  tenant: string,
  appointmentRequestId: string
): Promise<string | undefined> {
  const row = await withTransaction(db, async (trx: Knex.Transaction) => {
    return await (tenantDb(trx, tenant) as any).table('appointment_requests')
      .where({ appointment_request_id: appointmentRequestId })
      .select('ticket_id')
      .first();
  });
  return row?.ticket_id || undefined;
}

function nativeScheduleView(entry: any): IScheduleEntry {
  const pattern = typeof entry.recurrence_pattern === 'string' ? JSON.parse(entry.recurrence_pattern) : entry.recurrence_pattern;
  return { ...entry, scheduled_start: new Date(entry.scheduled_start), scheduled_end: new Date(entry.scheduled_end),
    ...(entry.created_at ? { created_at: new Date(entry.created_at) } : {}),
    ...(entry.updated_at ? { updated_at: new Date(entry.updated_at) } : {}),
    recurrence_pattern: pattern ? { ...pattern, startDate: new Date(pattern.startDate),
      ...(pattern.endDate ? { endDate: new Date(pattern.endDate) } : {}),
      ...(pattern.exceptions ? { exceptions: pattern.exceptions.map((value: string | Date) => new Date(value)) } : {}),
    } : null,
  };
}

/**
 * Fetches schedule entries visible to the viewer for a date range.
 *
 * Visibility comes from the shared-calendar resolver (lib/calendarAccess):
 * the viewer's own entries, entries on personal calendars shared with them,
 * entries on group calendars they belong to, and — for `user_schedule:update`
 * holders — everyone's entries. Busy-level entries are masked server-side and
 * every returned entry carries `access` and `can_edit`.
 *
 * `technicianIds` / `calendarIds` optionally narrow the result to specific
 * people and group calendars (the schedule page's overlay selection).
 */
export const getScheduleEntries = withAuth(async (
  user,
  { tenant },
  start: Date,
  end: Date,
  technicianIds?: string[],
  calendarIds?: string[],
  afterEntryId?: string
): Promise<ScheduleActionResult<IScheduleEntry[]>> => {
  try {
    const range = validateCalendarRange(start, end);
    const rangeStart = range.start, rangeEnd = range.end;
    if ((technicianIds && (technicianIds.length > 100 || !technicianIds.every(isScheduleReadUuid))) ||
      (calendarIds && (calendarIds.length > 100 || !calendarIds.every(isScheduleReadUuid)))) {
      throw new Error('Calendar filters are invalid or exceed the supported limit.');
    }
    const scope = [tenant, rangeStart.toISOString(), rangeEnd.toISOString(), [...(technicianIds ?? [])].sort(), [...(calendarIds ?? [])].sort()];
    const position = readScheduleReadCursor(afterEntryId, scope);
    const { knex: db } = await createTenantKnex();

    const current = await scheduleSeam.delegate(tenant, p => p.readSchedules(db, tenant, () => resolveSharedWorkBrowserActor(user, tenant), {
      calendar: { start: rangeStart.toISOString(), end: rangeEnd.toISOString(), technicianIds, calendarIds, afterEntryId },
    }));
    if (current.handled) {
      const entries = current.entries.length === 0 ? [] : await withTransaction(db, async (trx: Knex.Transaction) =>
        maskEntriesOutsideReadScope(trx, await createScheduleEntryReadScope(trx, tenant, user),
          current.entries.map(nativeScheduleView), delegatedViewAccess(user.user_id)));
      return { success: true, entries, hasMore: current.hasMore, nextCursor: current.nextCursor };
    }

    const canRead = await hasPermission(user, 'user_schedule', 'read', db);
    if (!canRead) {
        console.warn(`User ${user.user_id} lacks user_schedule:read permission.`);
        return { success: true, entries: [] };
    }

    // `user_schedule:update` keeps implicit view/edit of every calendar.
    const canUpdate = await hasPermission(user, 'user_schedule', 'update', db);

    const page = await withTransaction(db, async (trx: Knex.Transaction) => {
      const access = await resolveCalendarAccess(trx, tenant, user, canUpdate);
      const narrowByPeople = technicianIds && technicianIds.length > 0;
      const narrowByCalendars = calendarIds && calendarIds.length > 0;
      const candidates = await ScheduleEntry.getCalendarCandidates(trx, tenant, {
        start: rangeStart, end: rangeEnd,
        afterEntryId: position?.occurrenceStart === undefined && !position?.resumeCandidate ? position?.entryId : undefined,
        resumeEntryId: position?.occurrenceStart === undefined && !position?.resumeCandidate ? undefined : position.entryId,
        technicianIds: narrowByPeople ? technicianIds : undefined, calendarIds: narrowByCalendars ? calendarIds : undefined,
        includeUnassignedAppointmentRequests: canUpdate && !!narrowByPeople,
        visibility: buildVisibilityFilter(access), limit: 500,
      });
      const needsHolidays = candidates.entries.some(candidate => candidate.is_recurring && candidate.recurrence_pattern);
      const holidayStart = needsHolidays ? new Date(candidates.entries.reduce((earliest, candidate) => {
        if (!candidate.is_recurring || !candidate.recurrence_pattern) return earliest;
        const duration = new Date(candidate.scheduled_end).getTime() - new Date(candidate.scheduled_start).getTime();
        return Number.isFinite(duration) && duration > 0 ? Math.min(earliest, rangeStart.getTime() - duration) : earliest;
      }, rangeStart.getTime())) : rangeStart;
      const holidays = needsHolidays ? await getRelevantScheduleHolidays((tenantDb(trx, tenant) as any).table('holidays'),
        holidayStart, rangeEnd) : [];
      const budget = { remaining: MAX_CALENDAR_RECURRENCE_WORK };
      const projected: IScheduleEntry[] = [];
      let cursorPosition: ScheduleReadPosition | null = null;
      let outputBoundaryHasMore = false;
      for (let index = 0; index < candidates.entries.length; index++) {
        const candidate = candidates.entries[index];
        if (candidate.is_recurring && budget.remaining < MAX_CALENDAR_RECURRENCE_WORK_PER_MASTER) {
          cursorPosition = { entryId: candidate.entry_id, resumeCandidate: true };
          outputBoundaryHasMore = true;
          break;
        }
        const admitted = applyEntryAccess([candidate], access);
        if (!admitted.length) continue;
        const assignments = candidate.assigned_user_ids ?? [];
        const duration = new Date(candidate.scheduled_end).getTime() - new Date(candidate.scheduled_start).getTime();
        let occurrences: Date[];
        if (!candidate.is_recurring || !candidate.recurrence_pattern) {
          occurrences = [new Date(candidate.scheduled_start)];
        } else {
          if (!Number.isFinite(duration) || duration <= 0) throw new Error('Recurring schedule has an invalid duration.');
          const pattern = typeof candidate.recurrence_pattern === 'string' ? JSON.parse(candidate.recurrence_pattern) : candidate.recurrence_pattern;
          const resumeAt = position?.entryId === candidate.entry_id ? position.occurrenceStart : undefined;
          const from = new Date(Math.max(rangeStart.getTime() - duration, new Date(candidate.scheduled_start).getTime(), resumeAt ?? -8640000000000000));
          const masterBudget = { remaining: MAX_CALENDAR_RECURRENCE_WORK_PER_MASTER };
          occurrences = generateOccurrences({ ...candidate, recurrence_pattern: pattern }, from, rangeEnd, {
            holidays, includeMaster: true, maxOccurrences: MAX_CALENDAR_RECURRENCE_WORK_PER_MASTER, workBudget: masterBudget,
          }).filter(value => resumeAt === undefined || value.getTime() > resumeAt);
          budget.remaining -= MAX_CALENDAR_RECURRENCE_WORK_PER_MASTER - masterBudget.remaining;
        }
        for (let occurrenceIndex = 0; occurrenceIndex < occurrences.length; occurrenceIndex++) {
          const occurrence = occurrences[occurrenceIndex];
          const endAt = new Date(occurrence.getTime() + Math.max(duration, 0));
          if (occurrence >= rangeEnd || endAt <= rangeStart) continue;
          const virtual = candidate.is_recurring ? { ...candidate, entry_id: `${candidate.entry_id}_${occurrence.getTime()}`,
            original_entry_id: candidate.entry_id, scheduled_start: occurrence, scheduled_end: endAt, assigned_user_ids: assignments } : candidate;
          const selected = !narrowByPeople && !narrowByCalendars ||
            (!!narrowByPeople && assignments.some((id: string) => technicianIds!.includes(id))) ||
            (!!narrowByCalendars && !!candidate.calendar_id && calendarIds!.includes(candidate.calendar_id)) ||
            (canUpdate && assignments.length === 0 && candidate.work_item_type === 'appointment_request');
          if (!selected) continue;
          const visible = applyEntryAccess([virtual], access);
          if (!visible.length) continue;
          projected.push(visible[0]);
          cursorPosition = { entryId: candidate.entry_id, ...(candidate.is_recurring ? { occurrenceStart: occurrence.getTime() } : {}) };
          if (projected.length >= 2000) {
            outputBoundaryHasMore = occurrenceIndex < occurrences.length - 1 || index < candidates.entries.length - 1 || candidates.hasMore;
            break;
          }
        }
        if (projected.length >= 2000) break;
      }
      if (candidates.hasMore && !outputBoundaryHasMore) cursorPosition = { entryId: candidates.entries[candidates.entries.length - 1].entry_id };
      const hasMore = outputBoundaryHasMore || (candidates.hasMore && projected.length < 2000);
      const entries = projected.length === 0 ? [] : await maskEntriesOutsideReadScope(
        trx, await createScheduleEntryReadScope(trx, tenant, user), projected, access);
      return { entries, hasMore, nextCursor: hasMore && cursorPosition ? createScheduleReadCursor(scope, cursorPosition) : null };
    });

    return { success: true, ...page };
  } catch (error) {
    if (!(error instanceof RecurrenceOccurrenceLimitError) && !(error instanceof Error && error.name === 'NativeScheduleLimitError')) {
      console.error('Error fetching schedule entries:', error);
    }
    const message = error instanceof RecurrenceOccurrenceLimitError ? 'Schedule results exceeded the recurrence work limit.'
      : error instanceof Error && (error.message.startsWith('Calendar range') || error.message.startsWith('Invalid or mismatched schedule continuation') ||
        error.message.startsWith('Schedule holiday') || error.message.startsWith('Schedule assignees') || error.message.startsWith('A schedule entry exceeds'))
        ? error.message : scheduleActionErrorMessage(error, 'Failed to fetch schedule entries');
    return { success: false, error: message };
  }
});

// Removed getScheduleEntriesByUser and getCurrentUserScheduleEntries as getScheduleEntries now handles permissions.

export const addScheduleEntry = withAuth(async (
  user,
  { tenant },
  entry: Omit<IScheduleEntry, 'entry_id' | 'created_at' | 'updated_at' | 'tenant'>,
  options?: {
    assignedUserIds?: string[];
  }
) => {
  try {
    const { knex: db } = await createTenantKnex();

    const current = await scheduleSeam.delegate(tenant, p => p.commandSchedule(db, tenant, { action: 'create', data: { ...entry,
      assigned_user_ids: entry.assigned_user_ids?.length ? entry.assigned_user_ids : options?.assignedUserIds?.length ? options.assignedUserIds : [user.user_id],
    } }, () => resolveSharedWorkBrowserActor(user, tenant), publishScheduleEvent));
    if (current.handled) return { success: true, entry: nativeScheduleView(current.entry) };

    // Basic check: Must have at least read permission to add own entry
    const canRead = await hasPermission(user, 'user_schedule', 'read', db);
    if (!canRead) {
        return { success: false, error: 'Permission denied to add schedule entries.' };
    }

    // Validate work item ID based on type
    if (entry.work_item_type === 'ad_hoc') {
      // For ad-hoc entries, ensure work_item_id is null
      entry.work_item_id = null;
      entry.status = entry.status || 'scheduled'; // Ensure status is set for ad-hoc entries
    } else if (!entry.work_item_id) {
      return {
        success: false,
        error: 'Non-ad-hoc entries must have a valid work item ID'
      };
    }

    // Ensure work_item_type is preserved for ticket and project_task entries
    if (entry.work_item_id && !entry.work_item_type) {
      return {
        success: false,
        error: 'Work item type must be specified for entries with a work item ID'
      };
    }

    const canUpdate = await hasPermission(user, 'user_schedule', 'update', db);
    const access = await withTransaction(db, async (trx: Knex.Transaction) =>
      resolveCalendarAccess(trx, tenant, user, canUpdate)
    );

    // Group calendar placement: must be an editable, non-archived group
    // calendar; group entries are never private.
    const calendarId = entry.calendar_id || null;
    if (calendarId) {
      const calendarError = await withTransaction(db, async (trx: Knex.Transaction) =>
        assertEditableGroupCalendar(trx, tenant, calendarId, access)
      );
      if (calendarError) {
        return { success: false, error: calendarError };
      }
      entry.calendar_id = calendarId;
      entry.is_private = false;
    } else {
      entry.calendar_id = null;
    }

    // Determine final assignedUserIds, preferring entry.assigned_user_ids, then options.
    // Personal entries default to the current user; group calendar entries may be unassigned.
    let assignedUserIds: string[];
    if (entry.assigned_user_ids && entry.assigned_user_ids.length > 0) {
      assignedUserIds = entry.assigned_user_ids;
    } else if (options?.assignedUserIds && options.assignedUserIds.length > 0) {
      assignedUserIds = options.assignedUserIds;
    } else if (calendarId) {
      assignedUserIds = [];
    } else {
      assignedUserIds = [user.user_id];
    }

    // --- Permission Check ---
    // Without user_schedule:update a viewer may only assign themselves and
    // users whose calendars they have edit access to.
    if (assignedUserIds.some(id => !canAssignUser(id, access))) {
      return {
        success: false,
        error: 'Permission denied to assign schedule entries to other users.'
      };
    }
    // --- End Permission Check ---

    const createdEntry = await withTransaction(db, async (trx: Knex.Transaction) => {
      return await ScheduleEntry.create(trx, tenant, entry, {
        assignedUserIds,
        assignedByUserId: user.user_id
      });
    });

    try {
      await publishWorkflowEvent({ eventType: 'SCHEDULE_ENTRY_CREATED', payload: buildScheduleEntryCreatedPayload({ userId: user.user_id, entryId: createdEntry.entry_id, changes: {
            after: sanitizeScheduleEntryForEvent(createdEntry),
            assignedUserIds,
          } }), ctx: { tenantId: tenant, actor: { actorType: 'USER', actorUserId: user.user_id } } });
    } catch (eventError) {
      console.error('[ScheduleActions] Failed to publish SCHEDULE_ENTRY_CREATED event', eventError);
    }

    if (isScheduleBlockEntry(createdEntry)) {
      const ctx = {
        tenantId: tenant,
        actor: { actorType: 'USER' as const, actorUserId: user.user_id },
      };

      try {
        await publishWorkflowEvent({
          eventType: 'SCHEDULE_BLOCK_CREATED',
          ctx,
          payload: buildScheduleBlockCreatedPayload({ entry: createdEntry, timezone: 'UTC' }),
        });
      } catch (eventError) {
        console.error('[ScheduleActions] Failed to publish SCHEDULE_BLOCK_CREATED workflow event', eventError);
      }
    }

    if (shouldEmitAppointmentEvents(createdEntry)) {
      const timezone = 'UTC';
      const ticketId =
        getTicketIdFromScheduleEntry(createdEntry) ||
        (createdEntry.work_item_type === 'appointment_request' && createdEntry.work_item_id
          ? await getTicketIdForAppointmentRequest(db, tenant, createdEntry.work_item_id)
          : undefined);

      const ctx = {
        tenantId: tenant,
        actor: { actorType: 'USER' as const, actorUserId: user.user_id },
      };

      try {
        await publishWorkflowEvent({
          eventType: 'APPOINTMENT_CREATED',
          ctx,
          payload: buildAppointmentCreatedPayload({
            entry: createdEntry,
            ticketId,
            timezone,
            createdByUserId: user.user_id,
          }),
        });

        const assigneeId = getSingleUserAssigneeId(createdEntry);
        if (assigneeId) {
          await publishWorkflowEvent({
            eventType: 'APPOINTMENT_ASSIGNED',
            ctx,
            payload: buildAppointmentAssignedPayload({
              appointmentId: createdEntry.entry_id,
              ticketId,
              newAssigneeId: assigneeId,
            }),
          });
        }
      } catch (eventError) {
        console.error('[ScheduleActions] Failed to publish APPOINTMENT_* workflow events', eventError);
      }

      if (shouldEmitTechnicianDispatchEvents(createdEntry)) {
        try {
          const technicianUserIds = getTechnicianUserIds({ ...createdEntry, assigned_user_ids: assignedUserIds });
          for (const technicianUserId of technicianUserIds) {
            await publishWorkflowEvent({
              eventType: 'TECHNICIAN_DISPATCHED',
              ctx,
              payload: buildTechnicianDispatchedPayload({
                appointmentId: createdEntry.entry_id,
                ticketId,
                technicianUserId,
                dispatchedByUserId: user.user_id,
              }),
            });
          }
        } catch (eventError) {
          console.error('[ScheduleActions] Failed to publish TECHNICIAN_DISPATCHED workflow event', eventError);
        }
      }
    }

    try {
      await maybePublishCapacityThresholdReached({
        db,
        tenantId: tenant,
        actorUserId: user.user_id,
        after: createdEntry,
      });
    } catch (eventError) {
      console.error('[ScheduleActions] Failed to publish CAPACITY_THRESHOLD_REACHED workflow event', eventError);
    }

    return { success: true, entry: createdEntry };
  } catch (error) {
    console.error('Error creating schedule entry:', error);
    const message = scheduleActionErrorMessage(error, 'Failed to create schedule entry');
    return { success: false, error: message };
  }
});

/**
 * Keeps an appointment's linked Teams meeting in sync when the schedule entry
 * is rescheduled directly on the calendar (drag/edit) — not just through the
 * appointment-request reschedule action. PATCHes the Graph event with the new
 * times plus refreshed subject/attendees so attendees receive an updated
 * calendar invite, then moves the online_meetings row. Best-effort and
 * post-commit (never rolls back the schedule change); returns a warning string
 * when the Graph update could not be applied.
 */
async function syncTeamsMeetingForRescheduledEntry(
  db: Knex,
  tenant: string,
  updatedEntry: IScheduleEntry,
): Promise<string | undefined> {
  if (updatedEntry.work_item_type !== 'appointment_request' || !updatedEntry.work_item_id) {
    return syncTeamsMeetingForRescheduledEntryLink(db, tenant, updatedEntry);
  }

  const scopedDb = tenantDb(db, tenant) as any;
  const request = await scopedDb.table('appointment_requests')
    .where({ appointment_request_id: updatedEntry.work_item_id, tenant })
    .first();
  if (!request) {
    return undefined;
  }

  const onlineMeeting = await scopedDb.table('online_meetings')
    .where({ appointment_request_id: request.appointment_request_id })
    .first();

  const provider = onlineMeeting?.provider ?? request.online_meeting_provider;
  const providerMeetingId = onlineMeeting?.provider_meeting_id ?? request.online_meeting_id;
  const liveStatuses = ['scheduled', 'recording_pending', 'recording_ready', 'ended', 'no_recording'];
  const meetingIsLive = onlineMeeting ? liveStatuses.includes(onlineMeeting.status) : true;
  if (provider !== 'teams' || !providerMeetingId || !meetingIsLive) {
    return undefined;
  }

  const startDate = new Date(updatedEntry.scheduled_start as unknown as string);
  const endDate = new Date(updatedEntry.scheduled_end as unknown as string);
  if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime())) {
    return undefined;
  }

  const context = await resolveAppointmentTeamsMeetingContext({
    trx: db,
    tenant,
    request: {
      appointment_request_id: request.appointment_request_id,
      service_id: request.service_id,
      is_authenticated: request.is_authenticated,
      contact_id: request.contact_id,
      requester_email: request.requester_email,
      requester_name: request.requester_name,
      description: request.description,
      schedule_entry_id: updatedEntry.entry_id,
    },
  });

  const teamsMeetingService = await resolveTeamsMeetingService();
  const outcome = await teamsMeetingService.updateTeamsMeetingWithResult({
    tenantId: tenant,
    meetingId: providerMeetingId,
    eventId: onlineMeeting?.provider_event_id ?? null,
    startDateTime: startDate.toISOString(),
    endDateTime: endDate.toISOString(),
    subject: context.subject,
    attendees: context.attendees,
    bodyHtml: context.bodyHtml,
    appointmentRequestId: request.appointment_request_id,
  });

  if (outcome.status === 'skipped') {
    // Tenant not configured for Teams meetings — the local move stands; no invite change.
    return undefined;
  }

  if (outcome.status === 'failed') {
    return 'Appointment moved, but the Microsoft Teams meeting could not be rescheduled. Please update it manually in Teams.';
  }

  if (onlineMeeting) {
    await scopedDb.table('online_meetings')
      .where({ meeting_id: onlineMeeting.meeting_id })
      .update({ start_time: startDate, end_time: endDate, updated_at: new Date() });
  }

  return undefined;
}

/**
 * Same contract as syncTeamsMeetingForRescheduledEntry, for meetings attached
 * directly to a schedule entry (online_meetings.schedule_entry_id, created
 * from the calendar entry editor) rather than through an appointment request.
 * Subject follows the entry title; attendees are left untouched.
 */
async function syncTeamsMeetingForRescheduledEntryLink(
  db: Knex,
  tenant: string,
  updatedEntry: IScheduleEntry,
): Promise<string | undefined> {
  const scopedDb = tenantDb(db, tenant) as any;
  const onlineMeeting = await scopedDb.table('online_meetings')
    .where({ schedule_entry_id: updatedEntry.entry_id })
    .whereNull('appointment_request_id')
    .whereNot('status', 'cancelled')
    .first();

  if (!onlineMeeting || onlineMeeting.provider !== 'teams' || !onlineMeeting.provider_meeting_id) {
    return undefined;
  }

  const startDate = new Date(updatedEntry.scheduled_start as unknown as string);
  const endDate = new Date(updatedEntry.scheduled_end as unknown as string);
  if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime())) {
    return undefined;
  }

  const teamsMeetingService = await resolveTeamsMeetingService();
  const outcome = await teamsMeetingService.updateTeamsMeetingWithResult({
    tenantId: tenant,
    meetingId: onlineMeeting.provider_meeting_id,
    eventId: onlineMeeting.provider_event_id ?? null,
    startDateTime: startDate.toISOString(),
    endDateTime: endDate.toISOString(),
    subject: updatedEntry.title ?? null,
    attendees: null,
    bodyHtml: null,
    appointmentRequestId: null,
  });

  if (outcome.status === 'skipped') {
    return undefined;
  }

  if (outcome.status === 'failed') {
    return 'Entry moved, but the Microsoft Teams meeting could not be rescheduled. Please update it manually in Teams.';
  }

  await scopedDb.table('online_meetings')
    .where({ meeting_id: onlineMeeting.meeting_id })
    .update({
      start_time: startDate,
      end_time: endDate,
      subject: updatedEntry.title ?? onlineMeeting.subject,
      updated_at: new Date(),
    });

  return undefined;
}

export const updateScheduleEntry = withAuth(async (
  user,
  { tenant },
  entry_id: string,
  entry: Partial<IScheduleEntry>
) => {
  try {
    const { knex: db } = await createTenantKnex();
    const requestCache = new RequestLocalAuthorizationCache();

    // Mutating a schedule entry requires read (the floor for any schedule
    // access); whether the viewer may actually change *this* entry is decided
    // by authorizeScheduleEntryMutation (private rule, calendar edit access,
    // stored work-item read scope, added assignees, and target calendar) BEFORE
    // both delegated commands and native writes.
    const canReadSchedule = await hasPermission(user, 'user_schedule', 'read', db);
    if (!canReadSchedule) {
      return { success: false, error: 'Permission denied to update this schedule entry.' };
    }
    const canUpdateGlobally = await hasPermission(user, 'user_schedule', 'update', db);

    if (entry.calendar_id !== undefined) {
      entry.calendar_id = entry.calendar_id || null;
    }

    const authz = await withTransaction(db, async (trx: Knex.Transaction) =>
      authorizeScheduleEntryMutation(trx, {
        tenant,
        entryId: entry_id,
        originalEntryId: entry.original_entry_id,
        action: 'update',
        principal: user,
        canViewAll: canUpdateGlobally,
        proposed: {
          assigned_user_ids: entry.assigned_user_ids,
          calendar_id: entry.calendar_id,
        },
        requestCache,
      })
    );
    if (!authz.allowed && authz.code !== 'NOT_FOUND') {
      return { success: false, error: authz.error };
    }

    const current = await scheduleSeam.delegate(tenant, p => p.commandSchedule(db, tenant, { action: 'update', id: entry_id, data: entry, scope: entry.updateType },
      () => resolveSharedWorkBrowserActor(user, tenant), publishScheduleEvent));
    if (current.handled) {
      const [projected] = await withTransaction(db, async (trx: Knex.Transaction) => {
        const readScope = authz.allowed
          ? authz.readScope
          : await createScheduleEntryReadScope(trx, tenant, user, requestCache);
        return maskEntriesOutsideReadScope(
          trx,
          readScope,
          [nativeScheduleView(current.entry)],
          delegatedViewAccess(user.user_id)
        );
      });
      return { success: true, entry: projected };
    }

    if (!authz.allowed) {
      return { success: false, error: authz.error };
    }

    let teamsMeetingWarning: string | undefined;

    const writeResult = await withTransaction(db, async (trx: Knex.Transaction) => {
      const writeAuthz = await authorizeScheduleEntryMutation(trx, {
        tenant,
        entryId: entry_id,
        originalEntryId: entry.original_entry_id,
        action: 'update',
        principal: user,
        canViewAll: canUpdateGlobally,
        proposed: {
          assigned_user_ids: entry.assigned_user_ids,
          calendar_id: entry.calendar_id,
        },
        requestCache,
      });
      if (!writeAuthz.allowed) {
        return { allowed: false as const, error: writeAuthz.error };
      }

      const { existingEntry, access } = writeAuthz;

      // Group calendar entries are never private.
      const resultingCalendarId =
        entry.calendar_id !== undefined ? entry.calendar_id : existingEntry.calendar_id;

      // Prepare update data - use existing assignees if not provided in the update
      // and preserve work_item_type if not explicitly updated
      const updateData: Partial<IScheduleEntry> = {
        ...entry,
        ...(resultingCalendarId ? { is_private: false } : {}),
        ...(entry.work_item_id && !entry.work_item_type && existingEntry.work_item_type
          ? { work_item_type: existingEntry.work_item_type }
          : {}),
        assigned_user_ids: entry.assigned_user_ids // Let ScheduleEntry.update handle merging if needed based on updateType
      };

      const updatedEntry = await ScheduleEntry.update(trx, tenant, entry_id, updateData, entry.updateType);
      return { allowed: true as const, existingEntry, access, updatedEntry };
    });

    if (!writeResult.allowed) {
      return { success: false, error: writeResult.error };
    }

    const { existingEntry, access, updatedEntry } = writeResult;

    if (updatedEntry) {
      try {
        await publishWorkflowEvent({ eventType: 'SCHEDULE_ENTRY_UPDATED', payload: buildScheduleEntryUpdatedPayload({ userId: user.user_id, entryId: entry_id, changes: {
              before: sanitizeScheduleEntryForEvent(existingEntry),
              after: sanitizeScheduleEntryForEvent(updatedEntry),
              updateType: entry.updateType || IEditScope.SINGLE,
            } }), ctx: { tenantId: tenant, actor: { actorType: 'USER', actorUserId: user.user_id } } });
      } catch (eventError) {
        console.error('[ScheduleActions] Failed to publish SCHEDULE_ENTRY_UPDATED event', eventError);
      }

      const wasScheduleBlock = isScheduleBlockEntry(existingEntry);
      const isScheduleBlock = isScheduleBlockEntry(updatedEntry);
      if (!wasScheduleBlock && isScheduleBlock) {
        const ctx = {
          tenantId: tenant,
          actor: { actorType: 'USER' as const, actorUserId: user.user_id },
        };

        try {
          await publishWorkflowEvent({
            eventType: 'SCHEDULE_BLOCK_CREATED',
            ctx,
            payload: buildScheduleBlockCreatedPayload({ entry: updatedEntry, timezone: 'UTC' }),
          });
        } catch (eventError) {
          console.error('[ScheduleActions] Failed to publish SCHEDULE_BLOCK_CREATED workflow event', eventError);
        }
      } else if (wasScheduleBlock && !isScheduleBlock) {
        const ctx = {
          tenantId: tenant,
          actor: { actorType: 'USER' as const, actorUserId: user.user_id },
        };

        try {
          await publishWorkflowEvent({
            eventType: 'SCHEDULE_BLOCK_DELETED',
            ctx,
            payload: buildScheduleBlockDeletedPayload({
              scheduleBlockId: existingEntry.entry_id,
              reason: 'No longer private ad-hoc block',
            }),
          });
        } catch (eventError) {
          console.error('[ScheduleActions] Failed to publish SCHEDULE_BLOCK_DELETED workflow event', eventError);
        }
      }

      // Meetings attached directly to this entry (online_meetings.schedule_entry_id,
      // created from the calendar entry editor) must follow a reschedule too.
      // Appointment/ticket entries reach the same sync helper through the
      // appointment-events block below.
      if (
        !shouldEmitAppointmentEvents(existingEntry) &&
        !shouldEmitAppointmentEvents(updatedEntry) &&
        isAppointmentRescheduled(existingEntry, updatedEntry)
      ) {
        try {
          teamsMeetingWarning = await syncTeamsMeetingForRescheduledEntry(db, tenant, updatedEntry);
        } catch (teamsError) {
          console.error('[ScheduleActions] Failed to sync Teams meeting on reschedule', teamsError);
          teamsMeetingWarning = 'Entry moved, but the Microsoft Teams meeting could not be rescheduled. Please update it manually in Teams.';
        }
      }

      if (shouldEmitAppointmentEvents(existingEntry) || shouldEmitAppointmentEvents(updatedEntry)) {
        const timezone = 'UTC';
        const ticketId =
          getTicketIdFromScheduleEntry(updatedEntry) ||
          (updatedEntry.work_item_type === 'appointment_request' && updatedEntry.work_item_id
            ? await getTicketIdForAppointmentRequest(db, tenant, updatedEntry.work_item_id)
            : undefined);

        const ctx = {
          tenantId: tenant,
          actor: { actorType: 'USER' as const, actorUserId: user.user_id },
        };

        try {
          if (isAppointmentRescheduled(existingEntry, updatedEntry)) {
            await publishWorkflowEvent({
              eventType: 'APPOINTMENT_RESCHEDULED',
              ctx,
              payload: buildAppointmentRescheduledPayload({
                before: existingEntry,
                after: updatedEntry,
                ticketId,
                timezone,
              }),
            });

            // Keep the linked Teams meeting in sync with the calendar move so
            // attendees get an updated invite (best-effort, post-commit).
            try {
              teamsMeetingWarning = await syncTeamsMeetingForRescheduledEntry(db, tenant, updatedEntry);
            } catch (teamsError) {
              console.error('[ScheduleActions] Failed to sync Teams meeting on reschedule', teamsError);
              teamsMeetingWarning = 'Appointment moved, but the Microsoft Teams meeting could not be rescheduled. Please update it manually in Teams.';
            }
          }

          const previousAssigneeId = getSingleUserAssigneeId(existingEntry);
          const newAssigneeId = getSingleUserAssigneeId(updatedEntry);
          if (newAssigneeId && newAssigneeId !== previousAssigneeId) {
            await publishWorkflowEvent({
              eventType: 'APPOINTMENT_ASSIGNED',
              ctx,
              payload: buildAppointmentAssignedPayload({
                appointmentId: updatedEntry.entry_id,
                ticketId,
                previousAssigneeId,
                newAssigneeId,
              }),
            });
          }

          if (!isAppointmentCanceledStatus(existingEntry.status) && isAppointmentCanceledStatus(updatedEntry.status)) {
            await publishWorkflowEvent({
              eventType: 'APPOINTMENT_CANCELED',
              ctx,
              payload: buildAppointmentCanceledPayload({ appointmentId: updatedEntry.entry_id, ticketId }),
            });
          }

          if (!isAppointmentCompletedStatus(existingEntry.status) && isAppointmentCompletedStatus(updatedEntry.status)) {
            await publishWorkflowEvent({
              eventType: 'APPOINTMENT_COMPLETED',
              ctx,
              payload: buildAppointmentCompletedPayload({ appointmentId: updatedEntry.entry_id, ticketId }),
            });
          }

          if (!isAppointmentNoShowStatus(existingEntry.status) && isAppointmentNoShowStatus(updatedEntry.status)) {
            await publishWorkflowEvent({
              eventType: 'APPOINTMENT_NO_SHOW',
              ctx,
              payload: buildAppointmentNoShowPayload({ appointmentId: updatedEntry.entry_id, ticketId, party: 'customer' }),
            });
          }
        } catch (eventError) {
          console.error('[ScheduleActions] Failed to publish appointment workflow events', eventError);
        }

        if (shouldEmitTechnicianDispatchEvents(updatedEntry)) {
          try {
            const beforeTechs = new Set(getTechnicianUserIds(existingEntry));
            const afterTechs = getTechnicianUserIds(updatedEntry);
            const addedTechs = afterTechs.filter((id) => !beforeTechs.has(id));

            for (const technicianUserId of addedTechs) {
              await publishWorkflowEvent({
                eventType: 'TECHNICIAN_DISPATCHED',
                ctx,
                payload: buildTechnicianDispatchedPayload({
                  appointmentId: updatedEntry.entry_id,
                  ticketId,
                  technicianUserId,
                  dispatchedByUserId: user.user_id,
                }),
              });
            }

            const statusChanged = String(existingEntry.status ?? '') !== String(updatedEntry.status ?? '');
            if (statusChanged) {
              if (
                !isTechnicianEnRouteStatus(existingEntry.status) &&
                isTechnicianEnRouteStatus(updatedEntry.status)
              ) {
                for (const technicianUserId of afterTechs) {
                  await publishWorkflowEvent({
                    eventType: 'TECHNICIAN_EN_ROUTE',
                    ctx,
                    payload: buildTechnicianEnRoutePayload({
                      appointmentId: updatedEntry.entry_id,
                      ticketId,
                      technicianUserId,
                    }),
                  });
                }
              }

              if (
                !isTechnicianArrivedStatus(existingEntry.status) &&
                isTechnicianArrivedStatus(updatedEntry.status)
              ) {
                for (const technicianUserId of afterTechs) {
                  await publishWorkflowEvent({
                    eventType: 'TECHNICIAN_ARRIVED',
                    ctx,
                    payload: buildTechnicianArrivedPayload({
                      appointmentId: updatedEntry.entry_id,
                      ticketId,
                      technicianUserId,
                    }),
                  });
                }
              }

              const checkedOutByStatus =
                !isTechnicianCheckedOutStatus(existingEntry.status) &&
                isTechnicianCheckedOutStatus(updatedEntry.status);
              const checkedOutByCompletion =
                !isAppointmentCompletedStatus(existingEntry.status) &&
                isAppointmentCompletedStatus(updatedEntry.status);

              if (checkedOutByStatus || checkedOutByCompletion) {
                for (const technicianUserId of afterTechs) {
                  await publishWorkflowEvent({
                    eventType: 'TECHNICIAN_CHECKED_OUT',
                    ctx,
                    payload: buildTechnicianCheckedOutPayload({
                      appointmentId: updatedEntry.entry_id,
                      ticketId,
                      technicianUserId,
                    }),
                  });
                }
              }
            }
          } catch (eventError) {
            console.error(
              '[ScheduleActions] Failed to publish technician dispatch lifecycle workflow events',
              eventError
            );
          }
        }
      }
    }

    if (updatedEntry) {
      try {
        await maybePublishCapacityThresholdReached({
          db,
          tenantId: tenant,
          actorUserId: user.user_id,
          before: existingEntry,
          after: updatedEntry,
        });
      } catch (eventError) {
        console.error('[ScheduleActions] Failed to publish CAPACITY_THRESHOLD_REACHED workflow event', eventError);
      }
    }

    const projectedEntry = updatedEntry
      ? await withTransaction(db, async (trx: Knex.Transaction) =>
          projectStoredScheduleEntryForViewer(trx, tenant, user, updatedEntry, {
            canViewAll: canUpdateGlobally,
            access,
            requestCache,
          })
        )
      : updatedEntry;

    return { success: true, entry: projectedEntry, teamsMeetingWarning };
  } catch (error) {
    console.error('Error updating schedule entry:', error);
    const message = scheduleActionErrorMessage(error, 'Failed to update schedule entry');
    return { success: false, error: message };
  }
});

export const deleteScheduleEntry = withAuth(async (
  user,
  { tenant },
  entry_id: string,
  deleteType: IEditScope = IEditScope.SINGLE
): Promise<DeletionValidationResult & { success: boolean; deleted?: boolean; isPrivateError?: boolean; error?: string }> => {
  try {
    const { knex: db } = await createTenantKnex();
    const requestCache = new RequestLocalAuthorizationCache();

    // Read is the floor; authorizeScheduleEntryMutation enforces the private-entry
    // rule, calendar edit access, and stored work-item read scope BEFORE both
    // delegated commands and native deletes.
    if (!await hasPermission(user, 'user_schedule', 'read', db)) {
      const message = 'Permission denied to delete this schedule entry.';
      return {
        success: false,
        error: message,
        canDelete: false,
        code: 'PERMISSION_DENIED',
        message,
        dependencies: [],
        alternatives: [],
      };
    }
    const canUpdateGlobally = await hasPermission(user, 'user_schedule', 'update', db);

    const authz = await withTransaction(db, async (trx: Knex.Transaction) =>
      authorizeScheduleEntryMutation(trx, {
        tenant,
        entryId: entry_id,
        action: 'delete',
        principal: user,
        canViewAll: canUpdateGlobally,
        requestCache,
      })
    );
    if (!authz.allowed && authz.code !== 'NOT_FOUND') {
      return {
        success: false,
        error: authz.error,
        ...(authz.isPrivateError ? { isPrivateError: true } : {}),
        canDelete: false,
        code: 'PERMISSION_DENIED',
        message: authz.error,
        dependencies: [],
        alternatives: [],
      };
    }

    const current = await scheduleSeam.delegate(tenant, p => p.commandSchedule(db, tenant, { action: 'delete', id: entry_id, scope: deleteType },
      () => resolveSharedWorkBrowserActor(user, tenant), publishScheduleEvent));
    if (current.handled) return { success: true, deleted: true, canDelete: true, dependencies: [], alternatives: [] };

    if (!authz.allowed) {
      return {
        success: true,
        deleted: true,
        canDelete: true,
        dependencies: [],
        alternatives: []
      };
    }

    const { masterEntryId } = authz;
    const isVirtualId = entry_id.includes('_');

    let deletedEntry: IScheduleEntry = authz.existingEntry;
    let appointmentRequestRow: any = null;
    let onlineMeetingRow: any = null;

    let result: DeletionValidationResult & { deleted?: boolean };
    try {
      result = await deleteEntityWithValidation('schedule_entry', masterEntryId, db, tenant, async (trx, tenantId) => {
        const writeAuthz = await authorizeScheduleEntryMutation(trx, {
          tenant: tenantId,
          entryId: entry_id,
          action: 'delete',
          principal: user,
          canViewAll: canUpdateGlobally,
          requestCache,
        });
        if (!writeAuthz.allowed) {
          // Cast: ee/server compiles without strictNullChecks, where `allowed` does not narrow the union.
          throw new ScheduleMutationAuthorizationError(writeAuthz as Extract<ScheduleMutationAuthorizationResult, { allowed: false }>);
        }

        deletedEntry = writeAuthz.existingEntry;
        const scopedDb = tenantDb(trx, tenantId) as any;

        if (deletedEntry.work_item_type === 'appointment_request' && deletedEntry.work_item_id) {
          appointmentRequestRow = await scopedDb.table('appointment_requests')
            .where({
              appointment_request_id: deletedEntry.work_item_id,
              tenant: tenantId,
            })
            .first();
          if (appointmentRequestRow) {
            onlineMeetingRow = await scopedDb.table('online_meetings')
              .where({
                appointment_request_id: appointmentRequestRow.appointment_request_id,
              })
              .first();
          }
        }

        // Clean up schedule conflicts referencing this entry
        await scopedDb.table('schedule_conflicts')
          .where(function(this: any) {
            this.where('entry_id_1', masterEntryId).orWhere('entry_id_2', masterEntryId);
          })
          .del();

        const success = await ScheduleEntry.delete(trx, tenantId, entry_id, deleteType);
        if (!success) {
          throw new Error('Schedule entry not found');
        }

        // A deal step points at its calendar entry; deleting the entry here
        // must clear that pointer (and the step's timed flag) or the step's
        // next edit would resurrect the entry. Tenant-scoped knex keeps the
        // dependency direction clean — scheduling never imports opportunities.
        if (deletedEntry.work_item_type === 'opportunity_step') {
          await scopedDb.table('opportunity_steps')
            .where({ schedule_entry_id: masterEntryId })
            .update({
              schedule_entry_id: null,
              has_time: false,
              updated_at: new Date().toISOString(),
            });
        }
      });
    } catch (deleteError) {
      if (deleteError instanceof ScheduleMutationAuthorizationError) {
        const writeAuthz = deleteError.authz;
        if (writeAuthz.code === 'NOT_FOUND') {
          return {
            success: true,
            deleted: true,
            canDelete: true,
            dependencies: [],
            alternatives: [],
          };
        }
        return {
          success: false,
          error: writeAuthz.error,
          ...(writeAuthz.isPrivateError ? { isPrivateError: true } : {}),
          canDelete: false,
          code: 'PERMISSION_DENIED',
          message: writeAuthz.error,
          dependencies: [],
          alternatives: [],
        };
      }
      throw deleteError;
    }

    if (!result.deleted) {
      return {
        ...result,
        success: false,
        error: result.message ?? 'Failed to delete schedule entry'
      };
    }

    if (appointmentRequestRow) {
      await withTransaction(db, async (trx: Knex.Transaction) => {
        const scopedDb = tenantDb(trx, tenant) as any;
        const nextUpdate: Record<string, unknown> = {
          schedule_entry_id: null,
          online_meeting_provider: null,
          online_meeting_url: null,
          online_meeting_id: null,
          updated_at: new Date(),
        };

        if (appointmentRequestRow.status === 'approved') {
          nextUpdate.status = 'cancelled';
          nextUpdate.declined_reason = 'Cancelled by MSP';
        }

        await scopedDb.table('appointment_requests')
          .where({
            appointment_request_id: appointmentRequestRow.appointment_request_id,
            tenant,
          })
          .update(nextUpdate);

        await scopedDb.table('online_meetings')
          .where({
            appointment_request_id: appointmentRequestRow.appointment_request_id,
            tenant,
          })
          .update({
            status: 'cancelled',
            updated_at: new Date(),
          });
      });

      const teamsMeetingId = onlineMeetingRow?.provider_meeting_id ?? appointmentRequestRow.online_meeting_id;
      if ((onlineMeetingRow?.provider === 'teams' || appointmentRequestRow.online_meeting_provider === 'teams') && teamsMeetingId) {
        const teamsMeetingService = await resolveTeamsMeetingService();
        await teamsMeetingService.deleteTeamsMeeting({
          tenantId: tenant,
          meetingId: teamsMeetingId,
          eventId: onlineMeetingRow?.provider_event_id ?? null,
          appointmentRequestId: appointmentRequestRow.appointment_request_id,
        });
      }
    }

    // Meetings attached directly to this entry (online_meetings.schedule_entry_id,
    // created from the calendar entry editor) die with the entry: cancel the
    // active rows, then best-effort delete the Graph meetings so invites are
    // retracted. The Graph retraction deliberately includes rows already marked
    // cancelled: a local cancellation does not prove the external meeting was
    // retracted (migration 20260903160000 collapses duplicate rows locally
    // without touching Graph, and an earlier best-effort delete may have
    // failed). deleteTeamsMeeting treats an already-deleted meeting (Graph 404)
    // as success, so retrying here is safe and idempotent.
    const entryLinkedMeetings: Array<{
      meeting_id: string;
      provider: string;
      provider_meeting_id: string | null;
      provider_event_id: string | null;
      status: string;
    }> = await withTransaction(db, async (trx: Knex.Transaction) => {
      return await (tenantDb(trx, tenant) as any).table('online_meetings')
        .where({ schedule_entry_id: masterEntryId })
        .whereNull('appointment_request_id')
        .select('meeting_id', 'provider', 'provider_meeting_id', 'provider_event_id', 'status');
    });

    if (entryLinkedMeetings.length > 0) {
      const activeMeetings = entryLinkedMeetings.filter((meeting) => meeting.status !== 'cancelled');
      if (activeMeetings.length > 0) {
        await withTransaction(db, async (trx: Knex.Transaction) => {
          await (tenantDb(trx, tenant) as any).table('online_meetings')
            .whereIn('meeting_id', activeMeetings.map((meeting) => meeting.meeting_id))
            .update({ status: 'cancelled', updated_at: new Date() });
        });
      }

      const teamsMeetingService = await resolveTeamsMeetingService();
      for (const meeting of entryLinkedMeetings) {
        if (meeting.provider !== 'teams' || !meeting.provider_meeting_id) {
          continue;
        }
        await teamsMeetingService.deleteTeamsMeeting({
          tenantId: tenant,
          meetingId: meeting.provider_meeting_id,
          eventId: meeting.provider_event_id ?? null,
          appointmentRequestId: null,
        });
      }
    }

    try {
      await publishWorkflowEvent({ eventType: 'SCHEDULE_ENTRY_DELETED', payload: buildScheduleEntryDeletedPayload({ userId: user.user_id, entryId: masterEntryId, changes: {
            before: sanitizeScheduleEntryForEvent(deletedEntry),
            deleteType,
            ...(isVirtualId ? { occurrenceId: entry_id } : {}),
          } }), ctx: { tenantId: tenant, actor: { actorType: 'USER', actorUserId: user.user_id } } });
    } catch (eventError) {
      console.error('[ScheduleActions] Failed to publish SCHEDULE_ENTRY_DELETED event', eventError);
    }

    if (isScheduleBlockEntry(deletedEntry)) {
      const ctx = {
        tenantId: tenant,
        actor: { actorType: 'USER' as const, actorUserId: user.user_id },
      };

      try {
        await publishWorkflowEvent({
          eventType: 'SCHEDULE_BLOCK_DELETED',
          ctx,
          payload: buildScheduleBlockDeletedPayload({
            scheduleBlockId: deletedEntry.entry_id,
            reason: deleteType === IEditScope.ALL ? 'Deleted (all occurrences)' : 'Deleted',
          }),
        });
      } catch (eventError) {
        console.error('[ScheduleActions] Failed to publish SCHEDULE_BLOCK_DELETED workflow event', eventError);
      }
    }

    if (shouldEmitAppointmentEvents(deletedEntry)) {
      const ticketId =
        getTicketIdFromScheduleEntry(deletedEntry) ||
        (deletedEntry.work_item_type === 'appointment_request' && deletedEntry.work_item_id
          ? await getTicketIdForAppointmentRequest(db, tenant, deletedEntry.work_item_id)
          : undefined);

      const ctx = {
        tenantId: tenant,
        actor: { actorType: 'USER' as const, actorUserId: user.user_id },
      };

      try {
        await publishWorkflowEvent({
          eventType: 'APPOINTMENT_CANCELED',
          ctx,
          payload: buildAppointmentCanceledPayload({
            appointmentId: deletedEntry.entry_id,
            ticketId,
            reason: deleteType === IEditScope.ALL ? 'Deleted (all occurrences)' : 'Deleted',
          }),
        });
      } catch (eventError) {
        console.error('[ScheduleActions] Failed to publish APPOINTMENT_CANCELED workflow event', eventError);
      }
    }

    try {
      await maybePublishCapacityThresholdReached({
        db,
        tenantId: tenant,
        actorUserId: user.user_id,
        before: deletedEntry,
      });
    } catch (eventError) {
      console.error('[ScheduleActions] Failed to publish CAPACITY_THRESHOLD_REACHED workflow event', eventError);
    }

    return {
      ...result,
      success: true,
      deleted: true
    };
  } catch (error) {
    console.error('Error deleting schedule entry:', error);
    const message = scheduleActionErrorMessage(error, 'Failed to delete schedule entry');
    return {
      success: false,
      error: message,
      canDelete: false,
      code: 'VALIDATION_FAILED',
      message,
      dependencies: [],
      alternatives: []
    };
  }
});

/**
 * Get a schedule entry by ID
 * @param entryId The ID of the schedule entry to retrieve
 * @param user The authenticated user
 * @returns The schedule entry or null if not found
 */
export const getScheduleEntryById = withAuth(async (
  user,
  { tenant },
  entryId: string,
  occurrenceStart?: string
): Promise<IScheduleEntry | null | ScheduleActionError> => {
  try {
    const { knex: db } = await createTenantKnex();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(entryId) ||
      (occurrenceStart !== undefined && (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(occurrenceStart) || !Number.isFinite(Date.parse(occurrenceStart)) || new Date(occurrenceStart).toISOString() !== occurrenceStart))) {
      return null;
    }
    const current = await scheduleSeam.delegate(tenant, p => p.readSchedules(db, tenant, () => resolveSharedWorkBrowserActor(user, tenant), { id: entryId, occurrenceStart }));
    if (current.handled) {
      const entry = current.entries[0];
      if (!entry) return null;
      const [masked] = await withTransaction(db, async (trx: Knex.Transaction) =>
        maskEntriesOutsideReadScope(
          trx,
          await createScheduleEntryReadScope(trx, tenant, user),
          [nativeScheduleView(entry)],
          delegatedViewAccess(user.user_id)
        ));
      return masked;
    }
    const canRead = await hasPermission(user, 'user_schedule', 'read', db);
    if (!canRead) {
      return permissionError('Permission denied to view schedule entries.');
    }
    const canUpdate = await hasPermission(user, 'user_schedule', 'update', db);
    return withTransaction(db, async (trx: Knex.Transaction) => {
      const scopedDb = tenantDb(trx, tenant) as any;

      // Get the schedule entry
      const entry = await scopedDb.table('schedule_entries')
        .where({
          entry_id: entryId,
          tenant
        })
        .first();

      if (!entry) {
        return null;
      }

      // Get assigned users
      const assignees = await scopedDb.table('schedule_entry_assignees')
        .where({
          entry_id: entryId,
          tenant
        })
        .orderBy('user_id')
        .limit(101)
        .select('user_id');
      if (assignees.length > 100) throw new ScheduleReadLimitError('A schedule entry exceeds the assignee limit.');

      const assignedUserIds = assignees.map((a: any) => a.user_id);

      // Combine entry with assigned users
      const scheduleEntry: IScheduleEntry = {
        ...entry,
        assigned_user_ids: assignedUserIds || []
      };

      const access = await resolveCalendarAccess(trx, tenant, user, canUpdate);
      const decision = evaluateEntryAccess(scheduleEntry, access);
      if (decision.access === 'none') {
        return null;
      }
      let selected = scheduleEntry;
      if (occurrenceStart !== undefined) {
        const occurrenceTime = Date.parse(occurrenceStart);
        if (!entry.is_recurring || !entry.recurrence_pattern) {
          if (new Date(entry.scheduled_start).getTime() !== occurrenceTime) return null;
        } else {
          const pattern = typeof entry.recurrence_pattern === 'string' ? JSON.parse(entry.recurrence_pattern) : entry.recurrence_pattern;
          const duration = new Date(entry.scheduled_end).getTime() - new Date(entry.scheduled_start).getTime();
          if (!Number.isFinite(duration) || duration <= 0) return null;
          const holidays = await getRelevantScheduleHolidays(scopedDb.table('holidays'), new Date(occurrenceTime - duration), new Date(occurrenceTime + 1));
          const budget = { remaining: 2000 };
          const occurrences = generateOccurrences({ ...scheduleEntry, recurrence_pattern: pattern },
            new Date(Math.max(occurrenceTime - duration, new Date(entry.scheduled_start).getTime())),
            new Date(occurrenceTime + 1), { includeMaster: true, maxOccurrences: 2000, workBudget: budget, holidays });
          const occurrence = occurrences.find(value => value.getTime() === occurrenceTime);
          if (!occurrence) return null;
          selected = {
            ...scheduleEntry,
            entry_id: `${entryId}_${occurrenceTime}`,
            original_entry_id: entryId,
            scheduled_start: occurrence,
            scheduled_end: new Date(occurrenceTime + duration),
          };
        }
      }

      // Busy-only viewers still need occurrence membership checked before the
      // response is masked. Mask the projected occurrence so valid links show
      // its time, while off-pattern or excluded timestamps stay unavailable.
      if (decision.access === 'busy') {
        return maskEntry(selected, access);
      }

      const [masked] = await maskEntriesOutsideReadScope(trx, await createScheduleEntryReadScope(trx, tenant, user),
        [{ ...selected, access: 'full', can_edit: decision.canEdit }], access);
      return masked;
    });
  } catch (error) {
    console.error('Error fetching schedule entry by ID:', error);
    const expected = scheduleActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

function sanitizeScheduleEntryForEvent(entry: IScheduleEntry | null | undefined) {
  if (!entry) {
    return undefined;
  }

  const toIsoString = (value: unknown): string | null => {
    if (!value) {
      return null;
    }
    const date = value instanceof Date ? value : new Date(value as string);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  };

  return {
    id: entry.entry_id,
    title: entry.title,
    scheduledStart: toIsoString(entry.scheduled_start),
    scheduledEnd: toIsoString(entry.scheduled_end),
    status: entry.status,
    workItemId: entry.work_item_id,
    workItemType: entry.work_item_type,
    isRecurring: entry.is_recurring,
    recurrencePattern: entry.recurrence_pattern,
    assignedUserIds: entry.assigned_user_ids ?? [],
    isPrivate: entry.is_private,
  };
}
