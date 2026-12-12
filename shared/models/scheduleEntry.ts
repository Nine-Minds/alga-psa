/**
 * Schedule Entry Model
 *
 * Data access layer for schedule entry entities.
 * Migrated from server/src/lib/models/scheduleEntry.ts
 *
 * Key changes from original:
 * - Tenant is an explicit parameter (not from getCurrentTenantId)
 * - This decouples the model from Next.js runtime
 * - Class converted to object with methods for consistency
 * - Event publishing removed (should be handled by calling code)
 */

import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { assertHumanWorkAssignee } from '../lib/humanWork/assertHumanWorkAssignee';
import type {
  IScheduleEntry,
  IRecurrencePattern,
  IEditScope,
  IHoliday,
  CreateScheduleEntryOptions,
} from '@alga-psa/types';
import { v4 as uuidv4, validate as isUuid } from 'uuid';
import { toCalendarDateString } from '@alga-psa/core';
import { generateOccurrences, MAX_CALENDAR_RECURRENCE_WORK, MAX_CALENDAR_RECURRENCE_WORK_PER_MASTER, RecurrenceOccurrenceLimitError, ScheduleReadLimitError, validateCalendarRange, type RecurrenceWorkBudget } from '../utils/recurrenceUtils';

/** All-day dates use UTC-midnight boundaries and an exclusive end date. */
export function validateAllDayInterval(entry: Pick<IScheduleEntry, 'is_all_day' | 'scheduled_start' | 'scheduled_end'>): void {
  if (!entry.is_all_day) return;
  if (entry.scheduled_start == null || entry.scheduled_end == null) {
    throw new Error('All-day schedule entries require both date boundaries');
  }
  const start = new Date(entry.scheduled_start).getTime();
  const end = new Date(entry.scheduled_end).getTime();
  const dayMs = 24 * 60 * 60 * 1000;
  if (!Number.isFinite(start) || !Number.isFinite(end) || start % dayMs !== 0 || end % dayMs !== 0 || end <= start) {
    throw new Error('All-day schedule entries require UTC-midnight boundaries and an exclusive end after the start');
  }
}

function tenantScopedTable(
  knexOrTrx: Knex | Knex.Transaction,
  table: string,
  tenant: string
): Knex.QueryBuilder {
  return tenantDb(knexOrTrx, tenant).table(table);
}

/**
 * Optional SQL visibility filter for schedule entry reads. When supplied, only
 * entries assigned to one of `userIds`, placed on one of `calendarIds`, or
 * (optionally) unassigned appointment requests are returned. Entries placed on
 * `excludeCalendarIds` (e.g. archived group calendars) are always dropped.
 * Omitting the filter returns every entry in the tenant (admin view).
 */
export interface ScheduleEntryVisibilityFilter {
  userIds: string[];
  calendarIds: string[];
  includeUnassignedAppointmentRequests: boolean;
  excludeCalendarIds?: string[];
}

export interface ScheduleCalendarCandidateOptions {
  start: Date;
  end: Date;
  afterEntryId?: string;
  resumeEntryId?: string;
  technicianIds?: string[];
  calendarIds?: string[];
  includeUnassignedAppointmentRequests: boolean;
  visibility?: ScheduleEntryVisibilityFilter;
  limit: number;
}

const MAX_CALENDAR_ASSIGNEES_PER_ENTRY = 100;
const MAX_SCHEDULE_CANDIDATES = 500;
const MAX_SCHEDULE_RESULTS = 2000;

function applyVisibilityFilter(
  knexOrTrx: Knex | Knex.Transaction,
  query: Knex.QueryBuilder,
  tenant: string,
  filter: ScheduleEntryVisibilityFilter | undefined
): Knex.QueryBuilder {
  const excluded = filter?.excludeCalendarIds ?? [];
  if (excluded.length > 0) {
    query.where(function () {
      this.whereNull('schedule_entries.calendar_id')
        .orWhereNotIn('schedule_entries.calendar_id', excluded);
    });
  }
  if (!filter) return query;

  const db = tenantDb(knexOrTrx, tenant);
  const assigneeSubquery = (alias: string) => {
    const sub = db.subquery(`schedule_entry_assignees as ${alias}`)
      .select(knexOrTrx.raw('1'))
      .whereRaw('?? = ??', [`${alias}.entry_id`, 'schedule_entries.entry_id']);
    db.tenantWhereColumn(sub, `${alias}.tenant`, 'schedule_entries.tenant');
    return sub;
  };

  return query.where(function () {
    // Always a valid predicate even when every list is empty.
    this.whereRaw('false');
    if (filter.userIds.length > 0) {
      this.orWhereExists(assigneeSubquery('sea_visible').whereIn('sea_visible.user_id', filter.userIds));
    }
    if (filter.calendarIds.length > 0) {
      this.orWhereIn('schedule_entries.calendar_id', filter.calendarIds);
    }
    if (filter.includeUnassignedAppointmentRequests) {
      this.orWhere(function () {
        this.where('schedule_entries.work_item_type', 'appointment_request')
          .whereNotExists(assigneeSubquery('sea_any'));
      });
    }
  });
}

/**
 * Schedule Entry model with tenant-explicit methods.
 * All methods require an explicit tenant parameter for multi-tenant safety.
 */
const ScheduleEntry = {
  /** Select a bounded, deterministic calendar candidate page before recurrence work. */
  getCalendarCandidates: async (
    knexOrTrx: Knex | Knex.Transaction,
    tenant: string,
    options: ScheduleCalendarCandidateOptions
  ): Promise<{ entries: IScheduleEntry[]; hasMore: boolean }> => {
    if (!tenant || !Number.isSafeInteger(options.limit) || options.limit < 1 || options.limit > 500) {
      throw new Error('Invalid calendar candidate page.');
    }
    const query = tenantScopedTable(knexOrTrx, 'schedule_entries', tenant);
    applyVisibilityFilter(knexOrTrx, query, tenant, options.visibility);
    query.whereNull('original_entry_id').where('scheduled_start', '<', options.end)
      .andWhere(function () {
        this.where(function () {
          this.where('is_recurring', true).whereNotNull('recurrence_pattern')
            .andWhere(function () {
              // endDate bounds the final occurrence's start. Keep a master
              // eligible when that occurrence's stored duration overlaps the
              // requested window (the projection uses strict end > start).
              this.whereRaw("((((recurrence_pattern->>'endDate')::date + ((scheduled_start AT TIME ZONE 'UTC')::time)) + (scheduled_end - scheduled_start)) AT TIME ZONE 'UTC') > ?", [options.start])
                .orWhereRaw("(recurrence_pattern->>'endDate') IS NULL");
            });
        }).orWhere(function () {
          this.where(function () { this.where('is_recurring', false).orWhereNull('is_recurring'); })
            .where('scheduled_end', '>', options.start);
        });
      });
    if (options.resumeEntryId) query.where('entry_id', '>=', options.resumeEntryId);
    else if (options.afterEntryId) query.where('entry_id', '>', options.afterEntryId);
    if (options.calendarIds?.length || options.technicianIds?.length) {
      const db = tenantDb(knexOrTrx, tenant);
      query.where(function () {
        if (options.technicianIds?.length) {
          this.whereExists(db.subquery('schedule_entry_assignees as calendar_assignee')
            .select(knexOrTrx.raw('1')).whereRaw('calendar_assignee.entry_id = schedule_entries.entry_id')
            .whereIn('calendar_assignee.user_id', options.technicianIds));
          if (options.includeUnassignedAppointmentRequests) this.orWhere(function () {
            this.where('work_item_type', 'appointment_request').whereNotExists(
              db.subquery('schedule_entry_assignees as any_calendar_assignee').select(knexOrTrx.raw('1'))
                .whereRaw('any_calendar_assignee.entry_id = schedule_entries.entry_id')
            );
          });
        }
        if (options.calendarIds?.length) this.orWhereIn('calendar_id', options.calendarIds);
      });
    }
    const rows = await query.orderBy('entry_id', 'asc').limit(options.limit + 1).select('*') as unknown as IScheduleEntry[];
    const hasMore = rows.length > options.limit;
    const entries = rows.slice(0, options.limit);
    const assigneeRows = entries.length ? await tenantScopedTable(knexOrTrx, 'schedule_entry_assignees', tenant)
      .whereIn('entry_id', entries.map(entry => entry.entry_id)).orderBy('entry_id').orderBy('user_id')
      .limit(options.limit * MAX_CALENDAR_ASSIGNEES_PER_ENTRY + 1).select('entry_id', 'user_id') as Array<{ entry_id: string; user_id: string }> : [];
    if (assigneeRows.length > options.limit * MAX_CALENDAR_ASSIGNEES_PER_ENTRY) throw new ScheduleReadLimitError('Schedule assignees exceeded the calendar work limit.');
    const assignments: Record<string, string[]> = {};
    for (const row of assigneeRows) {
      const list = assignments[row.entry_id] ?? (assignments[row.entry_id] = []);
      if (list.length >= MAX_CALENDAR_ASSIGNEES_PER_ENTRY) throw new ScheduleReadLimitError('A schedule entry exceeds the assignee limit.');
      list.push(row.user_id);
    }
    return { entries: entries.map(entry => ({ ...entry, assigned_user_ids: assignments[entry.entry_id] ?? [] })), hasMore };
  },
  /**
   * Helper method to fetch assigned user IDs for schedule entries.
   */
  getAssignedUserIds: async (
    knexOrTrx: Knex | Knex.Transaction,
    tenant: string,
    entryIds: (string | undefined)[],
    maxAssignees = Number.MAX_SAFE_INTEGER
  ): Promise<Record<string, string[]>> => {
    if (!tenant) {
      throw new Error('Tenant context is required for getting schedule entry assignees');
    }

    const validEntryIds = entryIds.filter((id): id is string => id !== undefined);

    if (validEntryIds.length === 0) {
      return {};
    }

    // Verify entries exist in the correct tenant
    const validEntries = await tenantScopedTable(knexOrTrx, 'schedule_entries', tenant)
      .whereIn('entry_id', validEntryIds)
      .select('entry_id');

    const validEntrySet = new Set(validEntries.map((e: { entry_id: string }) => e.entry_id));
    const invalidEntryIds = validEntryIds.filter(id => !validEntrySet.has(id));

    if (invalidEntryIds.length > 0) {
      throw new Error(`Schedule entries ${invalidEntryIds.join(', ')} not found in tenant ${tenant}`);
    }

    const db = tenantDb(knexOrTrx, tenant);
    const assignmentsQuery = db.table('schedule_entry_assignees')
      .whereIn('entry_id', validEntryIds);
    db.tenantJoin(assignmentsQuery, 'users', 'schedule_entry_assignees.user_id', 'users.user_id');
    if (maxAssignees !== Number.MAX_SAFE_INTEGER) assignmentsQuery.limit(maxAssignees + 1);
    const assignments = await assignmentsQuery.select({
        entry_id: 'schedule_entry_assignees.entry_id',
        user_id: 'schedule_entry_assignees.user_id',
      });
    if (assignments.length > maxAssignees) throw new ScheduleReadLimitError('Schedule assignees exceeded the calendar work limit.');

    // Group by entry_id
    return assignments.reduce(
      (acc: Record<string, string[]>, curr: { entry_id: string; user_id: string }) => {
        if (!acc[curr.entry_id]) {
          acc[curr.entry_id] = [];
        }
        acc[curr.entry_id].push(curr.user_id);
        if (maxAssignees !== Number.MAX_SAFE_INTEGER && acc[curr.entry_id].length > MAX_CALENDAR_ASSIGNEES_PER_ENTRY) {
          throw new ScheduleReadLimitError('A schedule entry exceeds the assignee limit.');
        }
        return acc;
      },
      {}
    );
  },

  /**
   * Helper method to update assignee records for a schedule entry.
   */
  updateAssignees: async (
    knexOrTrx: Knex | Knex.Transaction,
    tenant: string,
    entry_id: string,
    userIds: string[]
  ): Promise<void> => {
    if (!tenant) {
      throw new Error('Tenant context is required for updating schedule entry assignees');
    }

    // Verify entry exists in the correct tenant
    const entryExists = await tenantScopedTable(knexOrTrx, 'schedule_entries', tenant)
      .where('entry_id', entry_id)
      .first();

    if (!entryExists) {
      throw new Error(`Schedule entry ${entry_id} not found in tenant ${tenant}`);
    }

    // Validate that every assignee exists in the tenant BEFORE the human-work guard, so a
    // missing user keeps surfacing as "not found" rather than as a guard error.
    if (userIds.length > 0) {
      const validUsers = await tenantScopedTable(knexOrTrx, 'users', tenant)
        .whereIn('user_id', userIds)
        .select('user_id');

      const validUserIds = validUsers.map((u: { user_id: string }) => u.user_id);
      const invalidUserIds = userIds.filter(id => !validUserIds.includes(id));

      if (invalidUserIds.length > 0) {
        throw new Error(`Users ${invalidUserIds.join(', ')} not found in tenant ${tenant}`);
      }
    }

    // Human-work guard (after existence/tenant validation): validate only assignees this
    // write adds, so legacy assignees (e.g. a former agent user) that are kept never block the edit.
    const existingAssignees = await tenantScopedTable(knexOrTrx, 'schedule_entry_assignees', tenant)
      .where('entry_id', entry_id)
      .select('user_id');
    const existingAssigneeIds = new Set(existingAssignees.map((row: { user_id: string }) => row.user_id));
    await assertHumanWorkAssignee(
      knexOrTrx,
      tenant,
      userIds.filter((id) => !existingAssigneeIds.has(id))
    );

    // Delete existing assignments
    await tenantScopedTable(knexOrTrx, 'schedule_entry_assignees', tenant)
      .where('entry_id', entry_id)
      .del();

    // Insert new assignments
    if (userIds.length > 0) {
      const assignments = userIds.map(
        (user_id): { tenant: string; entry_id: string; user_id: string } => ({
          tenant,
          entry_id,
          user_id,
        })
      );
      await tenantScopedTable(knexOrTrx, 'schedule_entry_assignees', tenant).insert(assignments);
    }
  },

  /**
   * Gets recurring entries within a date range by calculating virtual instances
   * from master recurring entries and their recurrence patterns.
   */
  getRecurringEntriesInRange: async (
    knexOrTrx: Knex | Knex.Transaction,
    tenant: string,
    start: Date,
    end: Date,
    visibility?: ScheduleEntryVisibilityFilter
  ): Promise<IScheduleEntry[]> => {
    if (!tenant) {
      throw new Error('Tenant context is required for getting recurring entries');
    }
    const range = validateCalendarRange(start, end);
    start = range.start;
    end = range.end;

    // Load holidays for the tenant (unified holidays table - shared with SLA system)
    // Include global holidays (schedule_id IS NULL) that apply to all schedules
    const startDateStr = start.toISOString().split('T')[0];
    const endDateStr = end.toISOString().split('T')[0];
    let holidays: IHoliday[] = [];
    try {
      const holidayRows = await tenantScopedTable(knexOrTrx, 'holidays', tenant)
        .whereNull('schedule_id') // Only global holidays (not schedule-specific SLA holidays)
        .where(function () {
          this.whereBetween('holiday_date', [startDateStr, endDateStr])
            .orWhere('is_recurring', true);
        })
        .orderBy('holiday_id', 'asc')
        .limit(501)
        .select('*') as Array<Omit<IHoliday, 'holiday_date'> & { holiday_date: string | Date }>;
      if (holidayRows.length > 500) throw new RecurrenceOccurrenceLimitError(500, holidayRows.length);
      holidays = holidayRows.flatMap((holiday) => {
        let holidayDate: string | null;
        try {
          holidayDate = toCalendarDateString(holiday.holiday_date);
        } catch {
          holidayDate = null;
        }
        // LEVERAGE: pattern holiday-date-normalize — schedule-entry loader keeps the same DB boundary conversion.
        return holidayDate ? [{ ...holiday, holiday_date: holidayDate } as IHoliday] : [];
      });
    } catch (error) {
      if (error instanceof RecurrenceOccurrenceLimitError) throw error;
      // holidays table may not exist yet — proceed without holiday filtering
    }

    // Get master recurring entries that might have occurrences in the range
    const masterQuery = tenantScopedTable(knexOrTrx, 'schedule_entries', tenant);
    applyVisibilityFilter(knexOrTrx, masterQuery, tenant, visibility);
    const masterEntries = await masterQuery
      .where('is_recurring', true)
      .whereNotNull('recurrence_pattern')
      .whereNull('original_entry_id')
      .where('scheduled_start', '<=', end)
      .andWhere(function () {
        this.where('scheduled_end', '>=', start)
          .orWhereRaw("(recurrence_pattern->>'endDate')::date >= ?", [start])
          .orWhereRaw("(recurrence_pattern->>'endDate') IS NULL");
      })
      .orderBy('entry_id', 'asc')
      .limit(MAX_SCHEDULE_CANDIDATES + 1)
      .select('*') as unknown as IScheduleEntry[];

    if (masterEntries.length > MAX_SCHEDULE_CANDIDATES) {
      throw new Error('Schedule recurrence candidates exceeded the calendar work limit.');
    }

    if (masterEntries.length === 0) return [];

    // Only return virtual instances — master entries are already included in getAll()
    const entries = await ScheduleEntry.getRecurringEntriesWithAssignments(knexOrTrx, tenant, masterEntries, start, end, holidays,
      { remaining: MAX_CALENDAR_RECURRENCE_WORK });
    if (entries.length > MAX_SCHEDULE_RESULTS) throw new Error('Schedule results exceeded the calendar output limit.');
    return entries;
  },

  /**
   * Private helper: generates virtual recurring entries with user assignments.
   */
  getRecurringEntriesWithAssignments: async (
    knexOrTrx: Knex | Knex.Transaction,
    tenant: string,
    entries: IScheduleEntry[],
    start: Date,
    end: Date,
    holidays: IHoliday[] = [],
    workBudget: RecurrenceWorkBudget = { remaining: MAX_CALENDAR_RECURRENCE_WORK }
  ): Promise<IScheduleEntry[]> => {
    if (entries.length > MAX_SCHEDULE_CANDIDATES) throw new Error('Schedule recurrence candidates exceeded the calendar work limit.');
    const result: IScheduleEntry[] = [];

    // Get assigned user IDs for all master entries
    const entryIds = entries.map((e): string => e.entry_id);
    const assignedUserIds = await ScheduleEntry.getAssignedUserIds(knexOrTrx, tenant, entryIds,
      entries.length * MAX_CALENDAR_ASSIGNEES_PER_ENTRY);

    for (const entry of entries) {
      if (!entry.recurrence_pattern) continue;

      try {
        // If recurrence_pattern is a string (from DB), parse it
        if (typeof entry.recurrence_pattern === 'string') {
          const pattern = JSON.parse(entry.recurrence_pattern) as IRecurrencePattern;
          if (!pattern || Object.keys(pattern).length === 0) continue;

          pattern.startDate = new Date(pattern.startDate);
          if (entry.is_all_day) pattern.startDate.setUTCHours(0, 0, 0, 0);
          else pattern.startDate.setHours(0, 0, 0, 0);

          if (pattern.endDate) {
            pattern.endDate = new Date(pattern.endDate);
            if (pattern.endDate < start) continue;
          }
          if (pattern.exceptions) {
            pattern.exceptions = (pattern.exceptions || []).map((d): Date => new Date(d));
          }
          entry.recurrence_pattern = pattern;
        }

        // Calculate occurrences within the range, respecting endDate
        const effectiveEnd =
          entry.recurrence_pattern.endDate && entry.recurrence_pattern.endDate < end
            ? entry.recurrence_pattern.endDate
            : end;
        const occurrences = generateOccurrences(entry, start, effectiveEnd, {
          holidays,
          maxOccurrences: MAX_CALENDAR_RECURRENCE_WORK_PER_MASTER,
          workBudget,
          // getAll excludes stored recurring masters, so all-day series must
          // materialize their first date too (including newly split masters).
          includeMaster: entry.is_all_day === true,
        });

        // Create virtual entries for each occurrence
        const duration =
          new Date(entry.scheduled_end).getTime() - new Date(entry.scheduled_start).getTime();
        const virtualEntries = occurrences
          .filter((occurrence) => {
            const utcDate = new Date(occurrence);
            utcDate.setUTCHours(0, 0, 0, 0);
            return !entry.recurrence_pattern?.exceptions?.some((ex) => {
              const exDate = new Date(ex);
              exDate.setUTCHours(0, 0, 0, 0);
              return exDate.getTime() === utcDate.getTime();
            });
          })
          .map(
            (occurrence): IScheduleEntry => ({
              ...entry,
              entry_id: `${entry.entry_id}_${occurrence.getTime()}`,
              scheduled_start: occurrence,
              scheduled_end: new Date(occurrence.getTime() + duration),
              is_recurring: true,
              original_entry_id: entry.entry_id,
              assigned_user_ids: assignedUserIds[entry.entry_id] || [],
            })
          );

        result.push(...virtualEntries);
        if (result.length > MAX_SCHEDULE_RESULTS) throw new Error('Schedule results exceeded the calendar output limit.');
      } catch (error) {
        if (error instanceof RecurrenceOccurrenceLimitError) throw error;
        console.error('Error processing recurring entry:', error);
        continue;
      }
    }

    return result;
  },

  /**
   * Get all schedule entries within a date range, including virtual recurring instances.
   */
  getAll: async (
    knexOrTrx: Knex | Knex.Transaction,
    tenant: string,
    start: Date,
    end: Date,
    visibility?: ScheduleEntryVisibilityFilter
  ): Promise<IScheduleEntry[]> => {
    if (!tenant) {
      throw new Error('Tenant context is required for getting schedule entries');
    }
    const range = validateCalendarRange(start, end);
    start = range.start;
    end = range.end;

    // Get all non-virtual, non-recurring-master entries.
    // Recurring masters are excluded here because they are represented
    // by the virtual instances generated below — including them would
    // cause a duplicate on the first occurrence day.
    const regularQuery = tenantScopedTable(knexOrTrx, 'schedule_entries', tenant);
    applyVisibilityFilter(knexOrTrx, regularQuery, tenant, visibility);
    const regularEntries = (await regularQuery
      .whereNull('original_entry_id')
      .andWhere(function () {
        this.where('is_recurring', false).orWhereNull('is_recurring');
      })
      .andWhere(function () {
        this.whereBetween('scheduled_start', [start, end]).orWhereBetween('scheduled_end', [
          start,
          end,
        ]);
      })
      .select('*')
      .orderBy('scheduled_start', 'asc')
      .limit(MAX_SCHEDULE_RESULTS + 1)) as unknown as IScheduleEntry[];
    if (regularEntries.length > MAX_SCHEDULE_RESULTS) throw new Error('Schedule results exceeded the calendar output limit.');

    // Get recurring virtual instances
    const virtualEntries = await ScheduleEntry.getRecurringEntriesInRange(
      knexOrTrx,
      tenant,
      start,
      end,
      visibility
    );

    const allEntries = [...regularEntries, ...virtualEntries];
    if (allEntries.length > MAX_SCHEDULE_RESULTS) throw new Error('Schedule results exceeded the calendar output limit.');
    if (allEntries.length === 0) return allEntries;

    // Get assigned user IDs for all non-virtual entries
    const entryIds = regularEntries.map((e): string => e.entry_id);
    const assignedUserIds = await ScheduleEntry.getAssignedUserIds(knexOrTrx, tenant, entryIds,
      entryIds.length * MAX_CALENDAR_ASSIGNEES_PER_ENTRY);

    // Merge assigned user IDs into entries
    return allEntries.map(
      (entry): IScheduleEntry => ({
        ...entry,
        assigned_user_ids: entry.assigned_user_ids || assignedUserIds[entry.entry_id] || [],
      })
    );
  },

  /**
   * Get the earliest schedule entry.
   */
  getEarliest: async (
    knexOrTrx: Knex | Knex.Transaction,
    tenant: string
  ): Promise<IScheduleEntry | undefined> => {
    if (!tenant) {
      throw new Error('Tenant context is required for getting earliest schedule entry');
    }

    const entry = (await tenantScopedTable(knexOrTrx, 'schedule_entries', tenant)
      .orderBy('scheduled_start', 'asc')
      .first()) as (IScheduleEntry & { entry_id: string }) | undefined;

    if (!entry) return undefined;

    if (entry.entry_id) {
      const assignedUserIds = await ScheduleEntry.getAssignedUserIds(knexOrTrx, tenant, [
        entry.entry_id,
      ]);
      return {
        ...entry,
        assigned_user_ids: assignedUserIds[entry.entry_id] || [],
      };
    }

    return {
      ...entry,
      assigned_user_ids: [],
    };
  },

  /**
   * Get a single schedule entry by ID.
   */
  get: async (
    knexOrTrx: Knex | Knex.Transaction,
    tenant: string,
    entry_id: string
  ): Promise<IScheduleEntry | undefined> => {
    if (!tenant) {
      throw new Error('Tenant context is required for getting schedule entry');
    }

    const entry = (await tenantScopedTable(knexOrTrx, 'schedule_entries', tenant)
      .where('entry_id', entry_id)
      .first()) as (IScheduleEntry & { entry_id: string }) | undefined;

    if (!entry) return undefined;

    if (entry && entry_id) {
      const assignedUserIds = await ScheduleEntry.getAssignedUserIds(knexOrTrx, tenant, [entry_id]);
      return {
        ...entry,
        assigned_user_ids: assignedUserIds[entry_id] || [],
      };
    }

    return entry;
  },

  /**
   * Create a new schedule entry.
   */
  create: async (
    knexOrTrx: Knex | Knex.Transaction,
    tenant: string,
    entry: Omit<IScheduleEntry, 'entry_id' | 'created_at' | 'updated_at' | 'tenant'>,
    options: CreateScheduleEntryOptions
  ): Promise<IScheduleEntry> => {
    if (!tenant) {
      throw new Error('Tenant context is required for creating schedule entry');
    }

    validateAllDayInterval(entry);
    if (options.entryId !== undefined && !isUuid(options.entryId)) throw new Error('Invalid reserved schedule entry ID');
    const entry_id = options.entryId ?? uuidv4();

    // Prepare entry data
    const entryData = {
      entry_id,
      title: entry.title,
      scheduled_start: entry.scheduled_start,
      scheduled_end: entry.scheduled_end,
      notes: entry.notes,
      status: entry.status || 'scheduled',
      work_item_id: entry.work_item_type === 'ad_hoc' ? null : entry.work_item_id,
      work_item_type: entry.work_item_type,
      tenant,
      recurrence_pattern:
        entry.recurrence_pattern &&
        typeof entry.recurrence_pattern === 'object' &&
        Object.keys(entry.recurrence_pattern).length > 0
          ? JSON.stringify(entry.recurrence_pattern)
          : null,
      is_recurring: !!(
        entry.recurrence_pattern &&
        typeof entry.recurrence_pattern === 'object' &&
        Object.keys(entry.recurrence_pattern).length > 0
      ),
      // Group calendar entries are never private.
      is_private: entry.calendar_id ? false : (entry.is_private || false),
      is_all_day: entry.is_all_day ?? false,
      calendar_id: entry.calendar_id ?? null,
    };

    // Create main entry
    const [createdEntry] = await tenantScopedTable(knexOrTrx, 'schedule_entries', tenant)
      .insert(entryData)
      .returning('*');

    // Create assignee records
    await ScheduleEntry.updateAssignees(knexOrTrx, tenant, createdEntry.entry_id, options.assignedUserIds);

    return {
      ...createdEntry,
      assigned_user_ids: options.assignedUserIds,
    };
  },

  /**
   * Update an existing schedule entry with recurrence scope support.
   *
   * updateType controls how recurring entries are modified:
   * - SINGLE: Extract virtual instance to standalone entry, add exception to master
   * - FUTURE: Split series at this point — truncate master, create new master for future
   * - ALL: Update the master entry directly, preserving exceptions
   *
   * For non-recurring entries, updateType is ignored and a simple update is performed.
   */
  update: async (
    knexOrTrx: Knex | Knex.Transaction,
    tenant: string,
    entry_id: string,
    entry: Partial<IScheduleEntry> & { assigned_user_ids?: string[] },
    updateType?: IEditScope
  ): Promise<IScheduleEntry | undefined> => {
    if (!tenant) {
      throw new Error('Tenant context is required for updating schedule entry');
    }

    // Parse entry ID to determine if it's a virtual instance
    const isVirtualId = entry_id.includes('_');
    const [masterId, timestamp] = isVirtualId ? entry_id.split('_') : [entry_id, null];
    const masterEntryId = masterId;
    const virtualTimestamp = timestamp ? new Date(parseInt(timestamp, 10)) : undefined;

    // Get the master entry
    const originalEntry = await tenantScopedTable(knexOrTrx, 'schedule_entries', tenant)
      .where('entry_id', masterEntryId)
      .first();

    if (!originalEntry) {
      return undefined;
    }

    const isFutureSplit = updateType === 'future' && originalEntry.recurrence_pattern && virtualTimestamp;
    const futureStart = entry.scheduled_start !== undefined ? entry.scheduled_start : virtualTimestamp;
    const futureEnd = entry.scheduled_end !== undefined ? entry.scheduled_end :
      (isFutureSplit && futureStart != null
        ? new Date(new Date(futureStart).getTime() +
          new Date(originalEntry.scheduled_end).getTime() - new Date(originalEntry.scheduled_start).getTime())
        : originalEntry.scheduled_end);

    validateAllDayInterval({
      is_all_day: entry.is_all_day ?? originalEntry.is_all_day,
      scheduled_start: entry.scheduled_start !== undefined ? entry.scheduled_start :
        (isFutureSplit ? virtualTimestamp : originalEntry.scheduled_start),
      scheduled_end: isFutureSplit ? futureEnd :
        (entry.scheduled_end !== undefined ? entry.scheduled_end : originalEntry.scheduled_end),
    });

    // Handle recurring entries with scope
    if (originalEntry.recurrence_pattern && updateType) {
      const originalPattern = ScheduleEntry.parseRecurrencePattern(originalEntry.recurrence_pattern);

      if (originalPattern) {
        switch (updateType) {
          case 'single': {
            // SINGLE: Create a standalone concrete entry and add exception to master
            const assignedUserIds = await ScheduleEntry.getAssignedUserIds(
              knexOrTrx,
              tenant,
              [masterEntryId]
            );

            const standaloneId = uuidv4();
            await tenantScopedTable(knexOrTrx, 'schedule_entries', tenant).insert({
              entry_id: standaloneId,
              title: entry.title || originalEntry.title,
              scheduled_start: entry.scheduled_start || originalEntry.scheduled_start,
              scheduled_end: entry.scheduled_end || originalEntry.scheduled_end,
              notes: entry.notes || originalEntry.notes,
              status: entry.status || originalEntry.status,
              work_item_id: entry.work_item_id || originalEntry.work_item_id,
              work_item_type: entry.work_item_type || originalEntry.work_item_type,
              tenant,
              is_recurring: false,
              original_entry_id: null,
              recurrence_pattern: null,
              is_private: entry.is_private !== undefined ? entry.is_private : originalEntry.is_private,
              is_all_day: entry.is_all_day ?? originalEntry.is_all_day,
              calendar_id: entry.calendar_id !== undefined ? entry.calendar_id : (originalEntry.calendar_id ?? null),
            });

            // Copy assignments from master to standalone entry
            await ScheduleEntry.updateAssignees(
              knexOrTrx,
              tenant,
              standaloneId,
              entry.assigned_user_ids || assignedUserIds[masterEntryId] || []
            );

            // Add exception for the occurrence being extracted, not necessarily the
            // occurrence's new target date. Virtual recurring ids carry the
            // original occurrence timestamp; using a rescheduled start here would
            // leave the original generated occurrence visible alongside the
            // standalone override.
            const exceptionDate = virtualTimestamp
              ? new Date(virtualTimestamp)
              : new Date(entry.scheduled_start || originalEntry.scheduled_start);
            exceptionDate.setUTCHours(0, 0, 0, 0);
            const updatedPattern = {
              ...originalPattern,
              exceptions: [...(originalPattern.exceptions || []), exceptionDate],
            };

            await tenantScopedTable(knexOrTrx, 'schedule_entries', tenant)
              .where('entry_id', masterEntryId)
              .update({
                recurrence_pattern: JSON.stringify(updatedPattern),
              });

            return {
              ...originalEntry,
              entry_id: standaloneId,
              title: entry.title || originalEntry.title,
              scheduled_start: entry.scheduled_start || originalEntry.scheduled_start,
              scheduled_end: entry.scheduled_end || originalEntry.scheduled_end,
              notes: entry.notes || originalEntry.notes,
              status: entry.status || originalEntry.status,
              work_item_id: entry.work_item_id || originalEntry.work_item_id,
              work_item_type: entry.work_item_type || originalEntry.work_item_type,
              is_recurring: false,
              original_entry_id: null,
              is_private: entry.is_private !== undefined ? entry.is_private : originalEntry.is_private,
              is_all_day: entry.is_all_day ?? originalEntry.is_all_day,
              calendar_id: entry.calendar_id !== undefined ? entry.calendar_id : (originalEntry.calendar_id ?? null),
              assigned_user_ids: entry.assigned_user_ids || assignedUserIds[masterEntryId] || [],
            };
          }

          case 'future': {
            // FUTURE: Split the recurrence into two series
            if (!virtualTimestamp) {
              throw new Error('Virtual timestamp is required for future updates');
            }

            const newMasterId = uuidv4();

            // Truncate original master to end before the current instance
            const originalEndDate = new Date(virtualTimestamp);
            if (originalEntry.is_all_day) {
              originalEndDate.setUTCDate(originalEndDate.getUTCDate() - 1);
              originalEndDate.setUTCHours(23, 59, 59, 999);
            } else {
              originalEndDate.setDate(originalEndDate.getDate() - 1);
              originalEndDate.setHours(23, 59, 59, 999);
            }

            const futureOriginalPattern = {
              ...originalPattern,
              endDate: originalEndDate,
              exceptions: originalPattern.exceptions?.filter(
                (d) => new Date(d) < virtualTimestamp
              ),
            };

            await tenantScopedTable(knexOrTrx, 'schedule_entries', tenant)
              .where('entry_id', masterEntryId)
              .update({
                recurrence_pattern: JSON.stringify(futureOriginalPattern),
              });

            // Create new master starting at the current instance
            const newStartDate = futureStart!;
            const newPattern = entry.recurrence_pattern
              ? {
                  ...entry.recurrence_pattern,
                  startDate: newStartDate,
                  exceptions: [],
                }
              : {
                  ...originalPattern,
                  startDate: newStartDate,
                  endDate: originalPattern.endDate,
                  exceptions: originalPattern.exceptions?.filter(
                    (d) => new Date(d) >= virtualTimestamp
                  ),
                };

            const newMasterEntry = {
              entry_id: newMasterId,
              title: entry.title || originalEntry.title,
              scheduled_start: newStartDate,
              scheduled_end: futureEnd,
              notes: entry.notes || originalEntry.notes,
              status: entry.status || originalEntry.status,
              work_item_id: entry.work_item_id || originalEntry.work_item_id,
              work_item_type: entry.work_item_type || originalEntry.work_item_type,
              tenant,
              recurrence_pattern: JSON.stringify(newPattern),
              is_recurring: true,
              original_entry_id: null,
              is_private: entry.is_private !== undefined ? entry.is_private : originalEntry.is_private,
              is_all_day: entry.is_all_day ?? originalEntry.is_all_day,
              calendar_id: entry.calendar_id !== undefined ? entry.calendar_id : (originalEntry.calendar_id ?? null),
            };

            await tenantScopedTable(knexOrTrx, 'schedule_entries', tenant).insert(newMasterEntry);

            const masterAssignees = await ScheduleEntry.getAssignedUserIds(
              knexOrTrx,
              tenant,
              [masterEntryId]
            );
            await ScheduleEntry.updateAssignees(
              knexOrTrx,
              tenant,
              newMasterId,
              entry.assigned_user_ids || masterAssignees[masterEntryId] || []
            );

            return {
              ...newMasterEntry,
              assigned_user_ids:
                entry.assigned_user_ids || masterAssignees[masterEntryId] || [],
            } as unknown as IScheduleEntry;
          }

          case 'all': {
            // ALL: Update the master entry directly, preserving exceptions
            const allUpdatePattern = entry.recurrence_pattern
              ? {
                  frequency: entry.recurrence_pattern.frequency,
                  interval: entry.recurrence_pattern.interval,
                  startDate: originalPattern.startDate,
                  endDate: entry.recurrence_pattern.endDate || originalPattern.endDate,
                  exceptions: originalPattern.exceptions || [],
                  daysOfWeek: entry.recurrence_pattern.daysOfWeek || originalPattern.daysOfWeek,
                  dayOfMonth: entry.recurrence_pattern.dayOfMonth || originalPattern.dayOfMonth,
                  monthOfYear:
                    entry.recurrence_pattern.monthOfYear || originalPattern.monthOfYear,
                  count: entry.recurrence_pattern.count || originalPattern.count,
                }
              : originalPattern;

            const [updatedMasterEntry] = await tenantScopedTable(knexOrTrx, 'schedule_entries', tenant)
              .where('entry_id', masterEntryId)
              .update({
                title: entry.title || originalEntry.title,
                scheduled_start: entry.scheduled_start || originalEntry.scheduled_start,
                scheduled_end: entry.scheduled_end || originalEntry.scheduled_end,
                notes: entry.notes || originalEntry.notes,
                status: entry.status || originalEntry.status,
                work_item_id: entry.work_item_id || originalEntry.work_item_id,
                work_item_type: entry.work_item_type || originalEntry.work_item_type,
                recurrence_pattern: JSON.stringify(allUpdatePattern),
                is_recurring: true,
                is_all_day: entry.is_all_day ?? originalEntry.is_all_day,
                calendar_id: entry.calendar_id !== undefined ? entry.calendar_id : (originalEntry.calendar_id ?? null),
              })
              .returning('*');

            if (entry.assigned_user_ids) {
              await ScheduleEntry.updateAssignees(
                knexOrTrx,
                tenant,
                masterEntryId,
                entry.assigned_user_ids
              );
            }

            const finalAssignees = entry.assigned_user_ids ||
              (await ScheduleEntry.getAssignedUserIds(knexOrTrx, tenant, [masterEntryId]))[
                masterEntryId
              ] || [];

            return {
              ...updatedMasterEntry,
              assigned_user_ids: finalAssignees,
            };
          }
        }
      }
    }

    // Non-recurring path (or recurring without updateType): simple field update
    // Check if we're removing recurrence from a recurring entry
    const isRemovingRecurrence =
      originalEntry.is_recurring &&
      entry.recurrence_pattern !== undefined &&
      (!entry.recurrence_pattern || Object.keys(entry.recurrence_pattern).length === 0);

    // Build update data
    // Calendar sync uses this version to detect edits that still need exporting,
    // including retries after a provider write fails. Never reuse a UI timestamp.
    const updateData: Record<string, unknown> = { updated_at: new Date() };

    if (isRemovingRecurrence) {
      updateData.recurrence_pattern = null;
      updateData.is_recurring = false;
    }

    if (entry.title !== undefined) updateData.title = entry.title;
    if (entry.scheduled_start !== undefined) updateData.scheduled_start = entry.scheduled_start;
    if (entry.scheduled_end !== undefined) updateData.scheduled_end = entry.scheduled_end;
    if (entry.notes !== undefined) updateData.notes = entry.notes;
    if (entry.status !== undefined) updateData.status = entry.status;
    if (entry.work_item_id !== undefined) updateData.work_item_id = entry.work_item_id;
    if (entry.work_item_type !== undefined) updateData.work_item_type = entry.work_item_type;
    if (entry.is_private !== undefined) updateData.is_private = entry.is_private;
    if (entry.is_all_day !== undefined) updateData.is_all_day = entry.is_all_day;
    if (entry.calendar_id !== undefined) updateData.calendar_id = entry.calendar_id;
    if (updateData.calendar_id || (updateData.calendar_id === undefined && originalEntry.calendar_id)) {
      // Group calendar entries are never private.
      if (updateData.is_private) updateData.is_private = false;
    }

    if (entry.recurrence_pattern !== undefined && !isRemovingRecurrence) {
      updateData.recurrence_pattern =
        entry.recurrence_pattern &&
        typeof entry.recurrence_pattern === 'object' &&
        Object.keys(entry.recurrence_pattern).length > 0
          ? JSON.stringify(entry.recurrence_pattern)
          : null;
      updateData.is_recurring = !!(
        entry.recurrence_pattern &&
        typeof entry.recurrence_pattern === 'object' &&
        Object.keys(entry.recurrence_pattern).length > 0
      );
    }

    // Update the entry
    const [updatedEntry] = await tenantScopedTable(knexOrTrx, 'schedule_entries', tenant)
      .where('entry_id', masterEntryId)
      .update(updateData)
      .returning('*');

    // Update assignees if provided
    if (entry.assigned_user_ids) {
      await ScheduleEntry.updateAssignees(knexOrTrx, tenant, masterEntryId, entry.assigned_user_ids);
      updatedEntry.assigned_user_ids = entry.assigned_user_ids;
    } else {
      const assignedUserIds = await ScheduleEntry.getAssignedUserIds(knexOrTrx, tenant, [
        masterEntryId,
      ]);
      updatedEntry.assigned_user_ids = assignedUserIds[masterEntryId] || [];
    }

    return updatedEntry;
  },

  /**
   * Delete a schedule entry with recurrence scope support.
   *
   * deleteType controls how recurring entries are removed:
   * - SINGLE (virtual): Add exception date to master pattern
   * - SINGLE (master): Create new master from next occurrence, delete original
   * - FUTURE (virtual): Truncate master series end date to before this instance
   * - FUTURE (master): Delete the entire series
   * - ALL: Delete the master entry entirely
   *
   * For non-recurring entries, deleteType is ignored.
   */
  delete: async (
    knexOrTrx: Knex | Knex.Transaction,
    tenant: string,
    entry_id: string,
    deleteType?: IEditScope
  ): Promise<boolean> => {
    if (!tenant) {
      throw new Error('Tenant context is required for deleting schedule entry');
    }

    // Parse entry ID to determine if it's a virtual instance
    const isVirtualId = entry_id.includes('_');
    const [masterId, timestamp] = isVirtualId ? entry_id.split('_') : [entry_id, null];
    const masterEntryId = masterId;
    const virtualTimestamp = timestamp ? new Date(parseInt(timestamp, 10)) : undefined;

    // Get the master entry
    const originalEntry = await tenantScopedTable(knexOrTrx, 'schedule_entries', tenant)
      .where('entry_id', masterEntryId)
      .first();

    if (!originalEntry) {
      return false;
    }

    // Handle recurring entries with scope
    if (originalEntry.recurrence_pattern && deleteType) {
      const originalPattern = ScheduleEntry.parseRecurrencePattern(
        originalEntry.recurrence_pattern
      );

      if (originalPattern) {
        switch (deleteType) {
          case 'single': {
            if (virtualTimestamp) {
              // Virtual instance: add exception date to master pattern
              const exceptionDate = new Date(virtualTimestamp);
              exceptionDate.setUTCHours(0, 0, 0, 0);
              const updatedPattern = {
                ...originalPattern,
                exceptions: [...(originalPattern.exceptions || []), exceptionDate],
              };

              await tenantScopedTable(knexOrTrx, 'schedule_entries', tenant)
                .where('entry_id', masterEntryId)
                .update({
                  recurrence_pattern: JSON.stringify(updatedPattern),
                });

              return true;
            } else {
              // Master entry: create new master from next occurrence, delete original
              const now = new Date();
              const futureDate = new Date(now);
              futureDate.setFullYear(futureDate.getFullYear() + 1);

              const occurrences = generateOccurrences(
                { ...originalEntry, recurrence_pattern: originalPattern } as IScheduleEntry,
                originalEntry.scheduled_start,
                futureDate
              );

              const masterStartTime = new Date(originalEntry.scheduled_start).getTime();
              const nextOccurrence = occurrences.find(
                (occ) => occ.getTime() > masterStartTime
              );

              if (nextOccurrence) {
                const newMasterId = uuidv4();
                const duration =
                  new Date(originalEntry.scheduled_end).getTime() -
                  new Date(originalEntry.scheduled_start).getTime();

                const exceptionDate = new Date(originalEntry.scheduled_start);
                exceptionDate.setUTCHours(0, 0, 0, 0);

                const newPattern = {
                  ...originalPattern,
                  startDate: nextOccurrence,
                  exceptions: [...(originalPattern.exceptions || []), exceptionDate],
                };

                await tenantScopedTable(knexOrTrx, 'schedule_entries', tenant).insert({
                  entry_id: newMasterId,
                  title: originalEntry.title,
                  scheduled_start: nextOccurrence,
                  scheduled_end: new Date(nextOccurrence.getTime() + duration),
                  notes: originalEntry.notes,
                  status: originalEntry.status,
                  work_item_id: originalEntry.work_item_id,
                  work_item_type: originalEntry.work_item_type,
                  tenant,
                  recurrence_pattern: JSON.stringify(newPattern),
                  is_recurring: true,
                  is_private: originalEntry.is_private,
                  calendar_id: originalEntry.calendar_id ?? null,
                  is_all_day: originalEntry.is_all_day,
                });

                // Copy assignees to new master
                const assignedUserIds = await ScheduleEntry.getAssignedUserIds(
                  knexOrTrx,
                  tenant,
                  [masterEntryId]
                );
                await ScheduleEntry.updateAssignees(
                  knexOrTrx,
                  tenant,
                  newMasterId,
                  assignedUserIds[masterEntryId] || []
                );
              }

              // Delete assignees then original master
              await tenantScopedTable(knexOrTrx, 'schedule_entry_assignees', tenant)
                .where('entry_id', masterEntryId)
                .del();

              await tenantScopedTable(knexOrTrx, 'schedule_entries', tenant)
                .where('entry_id', masterEntryId)
                .del();

              return true;
            }
          }

          case 'future': {
            if (virtualTimestamp) {
              // Truncate series to end before this instance
              const endDate = new Date(virtualTimestamp);
              if (originalEntry.is_all_day) {
                endDate.setUTCDate(endDate.getUTCDate() - 1);
                endDate.setUTCHours(23, 59, 59, 999);
              } else {
                endDate.setDate(endDate.getDate() - 1);
                endDate.setHours(23, 59, 59, 999);
              }

              const updatedPattern = {
                ...originalPattern,
                endDate,
                exceptions:
                  originalPattern.exceptions?.filter(
                    (d) => new Date(d) < virtualTimestamp
                  ) || [],
              };

              await tenantScopedTable(knexOrTrx, 'schedule_entries', tenant)
                .where('entry_id', masterEntryId)
                .update({
                  recurrence_pattern: JSON.stringify(updatedPattern),
                });

              return true;
            } else {
              // Master entry in FUTURE mode = delete entire series
              await tenantScopedTable(knexOrTrx, 'schedule_entry_assignees', tenant)
                .where('entry_id', masterEntryId)
                .del();

              await tenantScopedTable(knexOrTrx, 'schedule_entries', tenant)
                .where('entry_id', masterEntryId)
                .del();

              return true;
            }
          }

          case 'all': {
            // Delete assignees first, then the master entry
            await tenantScopedTable(knexOrTrx, 'schedule_entry_assignees', tenant)
              .where('entry_id', masterEntryId)
              .del();

            const deletedCount = await tenantScopedTable(knexOrTrx, 'schedule_entries', tenant)
              .where('entry_id', masterEntryId)
              .del();

            return deletedCount > 0;
          }
        }
      }
    }

    // Non-recurring path: simple delete
    await tenantScopedTable(knexOrTrx, 'schedule_entry_assignees', tenant)
      .where('entry_id', entry_id)
      .del();

    const deletedCount = await tenantScopedTable(knexOrTrx, 'schedule_entries', tenant)
      .where('entry_id', entry_id)
      .del();

    return deletedCount > 0;
  },

  /**
   * Get schedule entries by work item.
   */
  getByWorkItem: async (
    knexOrTrx: Knex | Knex.Transaction,
    tenant: string,
    workItemId: string,
    workItemType: string
  ): Promise<IScheduleEntry[]> => {
    if (!tenant) {
      throw new Error('Tenant context is required for getting schedule entries by work item');
    }

    const entries = (await tenantScopedTable(knexOrTrx, 'schedule_entries', tenant)
      .where({
        work_item_id: workItemId,
        work_item_type: workItemType,
      })
      .select('*')
      .orderBy('scheduled_start', 'asc')) as unknown as IScheduleEntry[];

    if (entries.length === 0) return entries;

    // Get assigned user IDs
    const entryIds = entries.map((e): string => e.entry_id);
    const assignedUserIds = await ScheduleEntry.getAssignedUserIds(knexOrTrx, tenant, entryIds);

    return entries.map(
      (entry): IScheduleEntry => ({
        ...entry,
        assigned_user_ids: assignedUserIds[entry.entry_id] || [],
      })
    );
  },

  /**
   * Get schedule entries by user.
   */
  getByUser: async (
    knexOrTrx: Knex | Knex.Transaction,
    tenant: string,
    userId: string,
    start?: Date,
    end?: Date
  ): Promise<IScheduleEntry[]> => {
    if (!tenant) {
      throw new Error('Tenant context is required for getting schedule entries by user');
    }

    // Get entry IDs assigned to this user
    const assignmentQuery = tenantScopedTable(knexOrTrx, 'schedule_entry_assignees', tenant)
      .where('user_id', userId)
      .select('entry_id');

    const assignmentResult = await assignmentQuery;
    const entryIds = assignmentResult.map((a: { entry_id: string }) => a.entry_id);

    if (entryIds.length === 0) return [];

    // Get the actual entries
    let entriesQuery = tenantScopedTable(knexOrTrx, 'schedule_entries', tenant)
      .whereIn('entry_id', entryIds);

    if (start && end) {
      entriesQuery = entriesQuery.andWhere(function () {
        this.whereBetween('scheduled_start', [start, end]).orWhereBetween('scheduled_end', [
          start,
          end,
        ]);
      });
    }

    const entries = (await entriesQuery
      .select('*')
      .orderBy('scheduled_start', 'asc')) as unknown as IScheduleEntry[];

    if (entries.length === 0) return entries;

    // Get all assigned user IDs
    const allEntryIds = entries.map((e): string => e.entry_id);
    const assignedUserIds = await ScheduleEntry.getAssignedUserIds(knexOrTrx, tenant, allEntryIds);

    return entries.map(
      (entry): IScheduleEntry => ({
        ...entry,
        assigned_user_ids: assignedUserIds[entry.entry_id] || [],
      })
    );
  },

  /**
   * Parse recurrence pattern from string or object.
   */
  parseRecurrencePattern: (
    pattern: string | IRecurrencePattern | null
  ): IRecurrencePattern | null => {
    if (!pattern) return null;
    if (typeof pattern === 'object') return pattern as IRecurrencePattern;
    try {
      return JSON.parse(pattern) as IRecurrencePattern;
    } catch (error) {
      console.error('Error parsing recurrence pattern:', error);
      return null;
    }
  },
};

export default ScheduleEntry;
