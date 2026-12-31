import type { Knex } from 'knex';
import type { AuthorizationRecord, AuthorizationSubject } from '@alga-psa/authorization';
import { tenantDb, withTransaction } from '@alga-psa/db';
import { generateOccurrences, MAX_CALENDAR_WINDOW_MS, MAX_CALENDAR_RECURRENCE_WORK, MAX_CALENDAR_RECURRENCE_WORK_PER_MASTER, RecurrenceOccurrenceLimitError, validateCalendarRange } from '@alga-psa/shared/utils/recurrenceUtils';
import { createScheduleReadCursor, readScheduleReadCursor, type ScheduleReadPosition } from '@alga-psa/shared/utils/scheduleReadCursor';
import { getRelevantScheduleHolidays } from '@alga-psa/shared/utils/scheduleHolidayRead';
import { retainCoManagedWorkspace } from './nativeWorkspace';
import { lockCoManagedLocalAuthentication, snapshotCoManagedAuthenticatedActor, type CoManagedAuthenticatedActor } from './localAuthentication';
import { authorizeCoManagedLocalRecord, CoManagedSharedWorkError, isCoManagedUuid, type CoManagedHomeActor } from './sharedWorkIdentity';
import { hasCoManagedLocalPermission } from './localPermission';
import { isCoManagedReadFieldHidden } from './sharedWorkRedaction';

const MAX_SCHEDULE_CANDIDATES = 500;
const MAX_SCHEDULE_RESULTS = 2000;
const MAX_SCHEDULE_ASSIGNEES = 100;
const MAX_SCHEDULE_TECHNICIANS = 100;

class CoManagedScheduleLimitError extends CoManagedSharedWorkError {
  constructor() {
    super();
    this.message = 'Schedule results exceeded the recurrence or projection work limit.';
    this.name = 'NativeScheduleLimitError';
  }
}

export interface ScheduleSource { record: AuthorizationRecord; fields: readonly string[]; workItem: { id: string; type: string; title: string } | null }

// LEVERAGE: pattern native-operational-source-admission — time and schedule read the same work roots; keep schedule authority independent of time-entry permissions.
export async function retainScheduleSource(trx: Knex.Transaction, actor: CoManagedHomeActor, subject: AuthorizationSubject,
  entry: { work_item_type: string; work_item_id: string | null; entry_id?: string }, writing = false): Promise<ScheduleSource> {
  const owner = tenantDb(trx, actor.tenant), id = entry.work_item_id;
  if (['ad_hoc', 'non_billable_category'].includes(entry.work_item_type) && (!id || id === '__non_billable__')) return { record: {}, fields: [], workItem: null };
  if (!isCoManagedUuid(id)) throw new CoManagedSharedWorkError();
  let resource: string, record: AuthorizationRecord, title: string;
  if (entry.work_item_type === 'project_task') {
    const locate = owner.table('project_tasks as task').where('task.task_id', id);
    owner.tenantJoin(locate, 'project_phases as phase', 'task.phase_id', 'phase.phase_id');
    const hint = await locate.first('phase.project_id');
    if (!hint) throw new CoManagedSharedWorkError();
    const project = await owner.table('projects').where('project_id', hint.project_id).forShare().first('project_id', 'client_id', 'assigned_to');
    const query = owner.table('project_tasks as task').where('task.task_id', id);
    owner.tenantJoin(query, 'project_phases as phase', 'task.phase_id', 'phase.phase_id');
    const task = await query.forShare('task', 'phase').first('task.task_name', 'phase.project_id');
    if (!project || !task || task.project_id !== project.project_id) throw new CoManagedSharedWorkError();
    resource = 'project'; title = task.task_name;
    record = { id: project.project_id, clientId: project.client_id, assignedUserIds: project.assigned_to ? [project.assigned_to] : [], teamIds: [] };
  } else if (entry.work_item_type === 'ticket') {
    const ticket = await owner.table('tickets').where('ticket_id', id).forShare().first('ticket_id', 'title', 'client_id', 'board_id', 'assigned_to', 'entered_by');
    if (!ticket) throw new CoManagedSharedWorkError();
    resource = 'ticket'; title = ticket.title;
    record = { id, clientId: ticket.client_id, boardId: ticket.board_id, ownerUserId: ticket.entered_by, assignedUserIds: ticket.assigned_to ? [ticket.assigned_to] : [], teamIds: [] };
  } else if (entry.work_item_type === 'interaction') {
    const interaction = await owner.table('interactions').where('interaction_id', id).forShare().first('title', 'client_id', 'user_id');
    if (!interaction) throw new CoManagedSharedWorkError();
    resource = 'interaction'; title = interaction.title;
    record = { id, clientId: interaction.client_id, ownerUserId: interaction.user_id };
  } else if (entry.work_item_type === 'appointment_request') {
    const hint = await owner.table('appointment_requests').where('appointment_request_id', id).first('ticket_id');
    if (!hint) throw new CoManagedSharedWorkError();
    const source = hint.ticket_id ? await retainScheduleSource(trx, actor, subject, { work_item_type: 'ticket', work_item_id: hint.ticket_id }) : { record: {}, fields: [], workItem: null };
    const requestQuery = owner.table('appointment_requests').where('appointment_request_id', id);
    if (writing) requestQuery.forUpdate(); else requestQuery.forShare();
    const request = await requestQuery.first('ticket_id', 'client_id', 'schedule_entry_id');
    if (!request || request.ticket_id !== hint.ticket_id || (entry.entry_id && request.schedule_entry_id && request.schedule_entry_id !== entry.entry_id)) throw new CoManagedSharedWorkError();
    // Appointment requests use user_schedule authority, evaluated below against
    // the actual schedule and assignments, plus their linked ticket's scope.
    return { record: { ...source.record, clientId: request.client_id ?? source.record.clientId }, fields: source.fields, workItem: { id: id!, type: entry.work_item_type, title: source.workItem?.title ?? '' } };
  } else throw new CoManagedSharedWorkError();
  const fields = (await authorizeCoManagedLocalRecord(trx, actor, subject, resource, 'read', record)).redactedFields;
  const sourceId = entry.work_item_type === 'project_task' ? 'task_id' : entry.work_item_type === 'ticket' ? 'ticket_id' : 'interaction_id';
  if (isCoManagedReadFieldHidden(fields, ['schedule_entries', 'work_item_id', sourceId, `values.${sourceId}`])) throw new CoManagedSharedWorkError();
  const hiddenTitle = isCoManagedReadFieldHidden(fields, ['name', 'title', 'task_name', 'values.title', 'values.task_name', 'project_tasks.task_name', 'tickets.title', 'interactions.title']);
  return { record, fields, workItem: { id: id!, type: entry.work_item_type, title: hiddenTitle ? '' : title } };
}

export function isScheduleFieldHidden(fields: readonly string[], names: readonly string[]) {
  return isCoManagedReadFieldHidden(fields, names.flatMap(name => [name, `values.${name}`, `schedule_entries.${name}`]));
}

export function scheduleView(row: any, assignments: string[], actor: CoManagedHomeActor, fields: readonly string[], source: ScheduleSource) {
  const hidden = (...names: string[]) => isScheduleFieldHidden(fields, names);
  // `is_all_day` belongs with the timestamps, not with content: it says how
  // scheduled_start/scheduled_end are to be read (exclusive UTC-midnight
  // boundaries, per hasAllDayDates), so projecting the pair without it turns
  // an all-day entry into a timed one. It is also required by
  // scheduleEntryResponseSchema, so omitting it makes the API response fail
  // its own contract.
  if (hidden('tenant', 'entry_id', 'scheduled_start', 'scheduled_end', 'is_all_day', 'assigned_user_ids', 'assigned_users', 'is_private')) throw new CoManagedSharedWorkError();
  const privateBusy = row.is_private && !assignments.includes(actor.userId);
  const contentHidden = privateBusy || source.fields.length > 0;
  const start = new Date(row.scheduled_start).toISOString(), end = new Date(row.scheduled_end).toISOString();
  const view: any = { tenant: row.tenant, entry_id: row.entry_id, scheduled_start: start, scheduled_end: end,
    assigned_user_ids: assignments, assigned_users: assignments.map(user_id => ({ user_id })),
    title: hidden('title') ? '' : privateBusy ? 'Busy' : contentHidden ? '' : row.title,
    notes: contentHidden || hidden('notes') ? '' : row.notes ?? '',
    work_item_id: contentHidden || hidden('work_item_id', 'work_item') ? null : source.workItem?.id ?? null,
    work_item_type: contentHidden || hidden('work_item_type', 'work_item') ? 'ad_hoc' : row.work_item_type,
    work_item: contentHidden || hidden('work_item', 'work_item_id', 'work_item_type') ? null : source.workItem,
    is_private: !!row.is_private,
    is_all_day: !!row.is_all_day,
    status: privateBusy || hidden('status') ? '' : row.status,
    recurrence_pattern: contentHidden || hidden('recurrence_pattern') ? null : row.recurrence_pattern ?? null };
  for (const field of ['created_by', 'original_entry_id', 'is_recurring']) if (!contentHidden && !hidden(field) && row[field] != null) view[field] = row[field];
  for (const field of ['created_at', 'updated_at']) if (!hidden(field) && row[field]) view[field] = new Date(row[field]).toISOString();
  if (!hidden('duration_hours')) view.duration_hours = Math.round((Date.parse(end) - Date.parse(start)) / 36000) / 100;
  if (!hidden('is_current')) view.is_current = Date.parse(start) <= Date.now() && Date.now() < Date.parse(end);
  return view;
}

export interface ScheduleEntrySourceRef {
  entry_id: string;
  work_item_type: string;
  work_item_id: string | null;
}

export async function retainNativeScheduleEntryRead(
  trx: Knex.Transaction,
  actor: CoManagedHomeActor,
  subject: AuthorizationSubject,
  hint: ScheduleEntrySourceRef,
  { canReadOthers, skipLockedAssignments = false }: { canReadOthers: boolean; skipLockedAssignments?: boolean },
) {
  const owner = tenantDb(trx, actor.tenant);
  const source = await retainScheduleSource(trx, actor, subject, hint);
  const row = await owner.table('schedule_entries').where('entry_id', hint.entry_id).forShare().first();
  if (!row || row.work_item_id !== hint.work_item_id || row.work_item_type !== hint.work_item_type) throw new CoManagedSharedWorkError();
  const assignmentQuery = owner.table('schedule_entry_assignees').where('entry_id', row.entry_id)
    .orderBy('user_id').select('user_id');
  const expected = skipLockedAssignments ? await assignmentQuery.clone() : undefined;
  assignmentQuery.forShare();
  if (skipLockedAssignments) assignmentQuery.skipLocked();
  const assignments = (await assignmentQuery).map((item) => item.user_id);
  if (expected && (expected.length !== assignments.length ||
    expected.some(({ user_id }, index) => user_id !== assignments[index]))) throw new CoManagedSharedWorkError();
  if (!canReadOthers && !assignments.includes(actor.userId)) throw new CoManagedSharedWorkError();
  const { redactedFields } = await authorizeCoManagedLocalRecord(trx, actor, subject, 'user_schedule', 'read', {
    ...source.record, id: row.entry_id, ownerUserId: assignments.length === 1 ? assignments[0] : undefined, assignedUserIds: assignments,
  });
  return { row, assignments, source, redactedFields };
}

/** API and native detail readers share actual schedule, assignee and source
 * admission. Collection filters run after projection, so hidden fields cannot
 * become a membership oracle. Calendar occurrences inherit actual master and
 * linked-source authority; raw recurrence data stays inside the transaction. */
export async function readCoManagedNativeSchedules(db: Knex, tenant: string, identify: () => Promise<CoManagedAuthenticatedActor>,
  options: { id?: string; occurrenceStart?: string; start?: string; end?: string; userId?: string; afterEntryId?: string; calendar?: { start: string; end: string; technicianIds?: string[]; calendarIds?: string[]; afterEntryId?: string } } = {}
): Promise<{ handled: false } | { handled: true; entries: any[]; hasMore: boolean; nextCursor: string | null }> {
  options = { ...options, calendar: options.calendar ? { ...options.calendar, technicianIds: options.calendar.technicianIds ? [...options.calendar.technicianIds] : undefined } : undefined };
  if (!isCoManagedUuid(tenant) || (options.id && !isCoManagedUuid(options.id)) || (options.userId && !isCoManagedUuid(options.userId)) ||
    (options.afterEntryId !== undefined && !isCoManagedUuid(options.afterEntryId))) throw new CoManagedSharedWorkError();
  const start = options.start ? new Date(options.start).getTime() : null, end = options.end ? new Date(options.end).getTime() : null;
  const occurrenceStart = options.occurrenceStart === undefined ? null : Date.parse(options.occurrenceStart);
  if (options.occurrenceStart !== undefined && (!Number.isFinite(occurrenceStart) || new Date(occurrenceStart!).toISOString() !== options.occurrenceStart)) throw new CoManagedSharedWorkError();
  if ((start !== null && !Number.isFinite(start)) || (end !== null && !Number.isFinite(end))) throw new CoManagedSharedWorkError();
  const calendarStart = options.calendar ? Date.parse(options.calendar.start) : null, calendarEnd = options.calendar ? Date.parse(options.calendar.end) : null;
  if (options.calendar) {
    try { validateCalendarRange(options.calendar.start, options.calendar.end); }
    catch { throw new CoManagedSharedWorkError(); }
  }
  if (
    (options.calendar && (options.id || options.occurrenceStart !== undefined || !Number.isFinite(calendarStart) || !Number.isFinite(calendarEnd) || calendarEnd! <= calendarStart! || calendarEnd! - calendarStart! > MAX_CALENDAR_WINDOW_MS || (options.calendar.technicianIds !== undefined && (options.calendar.technicianIds.length > MAX_SCHEDULE_TECHNICIANS || !options.calendar.technicianIds.every(isCoManagedUuid))) || (options.calendar.calendarIds !== undefined && (options.calendar.calendarIds.length > MAX_SCHEDULE_TECHNICIANS || !options.calendar.calendarIds.every(isCoManagedUuid))))) ||
    (options.occurrenceStart !== undefined && (!options.id || options.start !== undefined || options.end !== undefined || options.afterEntryId !== undefined))
  ) throw new CoManagedSharedWorkError();
  const technicianIds = options.calendar?.technicianIds ? new Set(options.calendar.technicianIds) : undefined;
  const calendarIds = options.calendar?.calendarIds ? new Set(options.calendar.calendarIds) : undefined;
  const calendarScope = options.calendar ? [tenant, new Date(calendarStart!).toISOString(), new Date(calendarEnd!).toISOString(),
    [...(options.calendar.technicianIds ?? [])].sort(), [...(options.calendar.calendarIds ?? [])].sort()] : null;
  let continuation: ScheduleReadPosition | null = null;
  if (options.calendar) {
    try { continuation = readScheduleReadCursor(options.calendar.afterEntryId, calendarScope); }
    catch { throw new CoManagedSharedWorkError(); }
    if (continuation && !isCoManagedUuid(continuation.entryId)) throw new CoManagedSharedWorkError();
  }
  return withTransaction(db, async trx => {
    if (!await retainCoManagedWorkspace(trx, tenant)) return { handled: false };
    const actor = snapshotCoManagedAuthenticatedActor(await identify());
    if (actor.tenant !== tenant) throw new CoManagedSharedWorkError();
    const credential = await lockCoManagedLocalAuthentication(trx, actor);
    if (!await hasCoManagedLocalPermission(trx, actor, 'user_schedule', 'read', true)) throw new CoManagedSharedWorkError();
    const canReadOthers = await hasCoManagedLocalPermission(trx, actor, 'user_schedule', 'update', true), owner = tenantDb(trx, tenant);
    const query = owner.table('schedule_entries').orderBy('entry_id');
    if (options.id) query.where('entry_id', options.id);
    if (options.calendar) {
      query.whereNull('original_entry_id').where('scheduled_start', '<', new Date(calendarEnd!))
        .where(query => query.where('is_recurring', true).orWhere('scheduled_end', '>', new Date(calendarStart!)));
      if (continuation) query.where('entry_id', continuation.occurrenceStart === undefined && !continuation.resumeCandidate ? '>' : '>=', continuation.entryId);
      // Technician eligibility is part of candidate selection. Unassigned
      // appointment requests remain visible to schedule managers as before.
      if (technicianIds?.size || calendarIds?.size) query.where(builder => {
        if (technicianIds?.size) {
          builder.whereExists(trx('schedule_entry_assignees as eligible_assignee').select(trx.raw('1'))
            .where('eligible_assignee.tenant', tenant).whereRaw('eligible_assignee.entry_id = schedule_entries.entry_id')
            .whereIn('eligible_assignee.user_id', [...technicianIds]));
          if (canReadOthers) builder.orWhere(eligibleRequest => eligibleRequest.where('work_item_type', 'appointment_request')
            .whereNotExists(trx('schedule_entry_assignees as any_assignee').select(trx.raw('1')).where('any_assignee.tenant', tenant)
              .whereRaw('any_assignee.entry_id = schedule_entries.entry_id')));
        }
        if (calendarIds?.size) builder.orWhereIn('calendar_id', [...calendarIds]);
      });
    }
    // The list reader accepts optional caller bounds too. Apply them before
    // the bounded candidate page, while keeping masters eligible if their
    // recurrence can overlap the requested interval.
    if (!options.calendar && (start !== null || end !== null)) {
      if (end !== null) query.where('scheduled_start', '<=', new Date(end));
      query.where(builder => builder.where('is_recurring', true).orWhere(regular => {
        if (start !== null) regular.where('scheduled_start', '>=', new Date(start));
        if (end !== null) regular.where('scheduled_end', '<=', new Date(end));
      }));
    }
    const afterEntryId = options.calendar?.afterEntryId ?? options.afterEntryId;
    if (afterEntryId && !options.calendar) query.where('entry_id', '>', afterEntryId);
    const hints = await query.limit(MAX_SCHEDULE_CANDIDATES + 1).select('entry_id', 'work_item_id', 'work_item_type',
      'is_recurring', 'scheduled_start', 'scheduled_end', 'recurrence_pattern'), entries: any[] = [];
    const hasMore = hints.length > MAX_SCHEDULE_CANDIDATES;
    const pageHints = hints.slice(0, MAX_SCHEDULE_CANDIDATES);
    let holidays: any[] | undefined, pagePosition: ScheduleReadPosition | null = null;
    let outputBoundaryHasMore = false;
    const recurrenceWork = { remaining: MAX_CALENDAR_RECURRENCE_WORK };
    const recurrenceHints = pageHints.filter((hint: any) => hint.is_recurring && hint.recurrence_pattern);
    if (recurrenceHints.length > 0 && (options.calendar || occurrenceStart !== null)) {
      const windowStart = options.calendar ? calendarStart! : occurrenceStart!;
      const windowEnd = options.calendar ? calendarEnd! : occurrenceStart! + 1;
      let earliestOverlapStart = windowStart;
      for (const hint of recurrenceHints) {
        const duration = new Date(hint.scheduled_end).getTime() - new Date(hint.scheduled_start).getTime();
        if (!Number.isFinite(duration) || duration <= 0) throw new CoManagedSharedWorkError();
        const resumedAt = continuation && continuation.entryId === hint.entry_id ? continuation.occurrenceStart : undefined;
        const candidateStart = Math.max(windowStart - duration,
          resumedAt === undefined ? new Date(hint.scheduled_start).getTime() : resumedAt);
        earliestOverlapStart = Math.min(earliestOverlapStart, candidateStart);
      }
      try {
        holidays = await getRelevantScheduleHolidays(owner.table('holidays'), new Date(earliestOverlapStart), new Date(windowEnd));
      } catch (error) {
        if (error instanceof Error && error.message.startsWith('Schedule holiday')) throw new CoManagedScheduleLimitError();
        throw error;
      }
    }
    const calendarRows = async (row: any, masterBudget: { remaining: number }) => {
      if ((!options.calendar && occurrenceStart === null) || !row.is_recurring || !row.recurrence_pattern) return [row];
      const pattern = typeof row.recurrence_pattern === 'string' ? JSON.parse(row.recurrence_pattern) : row.recurrence_pattern;
      const duration = new Date(row.scheduled_end).getTime() - new Date(row.scheduled_start).getTime();
      if (!Number.isFinite(duration) || duration <= 0) throw new CoManagedSharedWorkError();
      // Include occurrences beginning before the range whose duration crosses
      // into it. Final overlap filtering uses the actual occurrence timestamps.
      const rangeStart = occurrenceStart === null ? calendarStart! : occurrenceStart;
      const rangeEnd = occurrenceStart === null ? calendarEnd! : occurrenceStart + 1;
      const resumedAt = continuation?.entryId === row.entry_id ? continuation?.occurrenceStart : undefined;
      const from = new Date(Math.max(rangeStart - duration, resumedAt === undefined ? new Date(row.scheduled_start).getTime() : resumedAt));
      const occurrences = generateOccurrences({ ...row, recurrence_pattern: pattern }, from, new Date(rangeEnd), {
        holidays: holidays ?? [], includeMaster: true, maxOccurrences: MAX_CALENDAR_RECURRENCE_WORK_PER_MASTER, workBudget: masterBudget,
      });
      return occurrences.filter(occurrence => resumedAt === undefined || occurrence.getTime() > resumedAt).map(occurrence => ({
        ...row, entry_id: `${row.entry_id}_${occurrence.getTime()}`, original_entry_id: row.entry_id,
        scheduled_start: occurrence, scheduled_end: new Date(occurrence.getTime() + duration), recurrence_pattern: pattern,
      }));
    };
    candidateLoop: for (let hintIndex = 0; hintIndex < pageHints.length; hintIndex++) {
      const hint = pageHints[hintIndex];
      if (options.calendar && recurrenceWork.remaining < MAX_CALENDAR_RECURRENCE_WORK_PER_MASTER) {
        pagePosition = { entryId: hint.entry_id, resumeCandidate: true };
        outputBoundaryHasMore = true;
        break;
      }
      try {
        const row = await owner.table('schedule_entries').where('entry_id', hint.entry_id).forShare().first();
        if (!row || row.work_item_id !== hint.work_item_id || row.work_item_type !== hint.work_item_type) throw new CoManagedSharedWorkError();
        if ((options.calendar || occurrenceStart !== null) && row.original_entry_id) continue;
        const assignmentRows = await owner.table('schedule_entry_assignees').where('entry_id', row.entry_id).orderBy('user_id').limit(MAX_SCHEDULE_ASSIGNEES + 1).forShare().select('user_id');
        if (assignmentRows.length > MAX_SCHEDULE_ASSIGNEES) throw new CoManagedScheduleLimitError();
        const assignments = assignmentRows.map(item => item.user_id);
        const source = await retainScheduleSource(trx, actor, credential.subject, hint);
        if (!canReadOthers && !assignments.includes(actor.userId)) throw new CoManagedSharedWorkError();
        const policy = await authorizeCoManagedLocalRecord(trx, actor, credential.subject, 'user_schedule', 'read', {
          ...source.record, id: row.entry_id, ownerUserId: assignments.length === 1 ? assignments[0] : undefined, assignedUserIds: assignments,
        });
        // Admit critical fields before expanding. An explicit recurrence-field
        // restriction also withholds derived occurrences; private Busy entries
        // still disclose their authorized occupancy without the stored pattern.
        scheduleView(row, assignments, actor, policy.redactedFields, source);
        if ((options.calendar || occurrenceStart !== null) && row.is_recurring && isScheduleFieldHidden([...policy.redactedFields, ...source.fields], ['recurrence_pattern', 'is_recurring', 'original_entry_id'])) continue;
        let projected: any[];
        try {
          const masterBudget = { remaining: options.calendar ? MAX_CALENDAR_RECURRENCE_WORK_PER_MASTER : recurrenceWork.remaining };
          projected = await calendarRows(row, masterBudget);
          if (options.calendar) recurrenceWork.remaining -= MAX_CALENDAR_RECURRENCE_WORK_PER_MASTER - masterBudget.remaining;
        }
        catch (error) {
          if (error instanceof RecurrenceOccurrenceLimitError) throw new CoManagedScheduleLimitError();
          throw error;
        }
        for (let occurrenceIndex = 0; occurrenceIndex < projected.length; occurrenceIndex++) {
          const occurrence = projected[occurrenceIndex];
          const view = scheduleView(occurrence, assignments, actor, policy.redactedFields, source);
          if (occurrenceStart !== null && Date.parse(occurrence.scheduled_start) !== occurrenceStart) continue;
          if (options.calendar) {
            if (Date.parse(view.scheduled_start) >= calendarEnd! || Date.parse(view.scheduled_end) <= calendarStart!) continue;
            if (technicianIds?.size && !assignments.some(id => technicianIds.has(id)) && !(canReadOthers && assignments.length === 0 && row.work_item_type === 'appointment_request') &&
              !(calendarIds?.size && row.calendar_id && calendarIds.has(row.calendar_id))) continue;
          }
          if ((!options.userId || view.assigned_user_ids.includes(options.userId)) && (start === null || Date.parse(view.scheduled_start) >= start) && (end === null || Date.parse(view.scheduled_end) <= end)) {
            entries.push(view);
            if (options.calendar) {
              pagePosition = { entryId: row.entry_id, ...(row.is_recurring ? { occurrenceStart: Date.parse(view.scheduled_start) } : {}) };
              if (entries.length >= MAX_SCHEDULE_RESULTS) {
                outputBoundaryHasMore = occurrenceIndex < projected.length - 1 || hintIndex < pageHints.length - 1 || hasMore;
                break candidateLoop;
              }
            }
          }
        }
      } catch (error) {
        if (error instanceof CoManagedScheduleLimitError || !(error instanceof CoManagedSharedWorkError) || options.id) throw error;
      }
    }
    await credential.assertCurrent();
    entries.sort((a, b) => a.scheduled_start.localeCompare(b.scheduled_start) || a.entry_id.localeCompare(b.entry_id));
    if (options.calendar && hasMore && !outputBoundaryHasMore) {
      pagePosition = { entryId: pageHints[pageHints.length - 1].entry_id };
    }
    const more = outputBoundaryHasMore || (options.calendar !== undefined && hasMore);
    return { handled: true, entries, hasMore: options.calendar ? more : hasMore,
      nextCursor: options.calendar ? (more && pagePosition ? createScheduleReadCursor(calendarScope, pagePosition) : null)
        : hasMore ? pageHints[pageHints.length - 1]?.entry_id ?? null : null };
  });
}
