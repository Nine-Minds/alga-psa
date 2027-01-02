/**
 * Time Sheet API Service
 * Handles all time sheet-related database operations for the REST API
 */

import { commercialTimeEntrySql } from '@alga-psa/types';
import { hasApiContextPermission } from '../middleware/apiContextPermission';
import { delegateRest } from '@alga-psa/scheduling/lib/timeSource';
import type { TimeSheetReadScope } from '@alga-psa/scheduling/lib/timeSource';
import { resolveTimeEntryReadScope } from '@alga-psa/scheduling/lib/timeEntryAuthorizationSql';
import { subjectFromServiceContext } from './serviceContextSubject';
import { v4 as uuidv4 } from 'uuid';
import { assertHumanWorkAssignee, assertHumanWorkOwner } from '@alga-psa/shared/lib/humanWork/assertHumanWorkAssignee';
import { Knex } from 'knex';
import { withTransaction } from '@alga-psa/db';
import { runWithTenant } from '../../db';
import { hasPermission } from '../../auth/rbac';
import { BaseService, ServiceContext, ListOptions, ListResult, tenantDb, withViaPrincipal, stampViaPrincipalRow } from '@alga-psa/db';
import { 
  CreateTimeSheetData,
  UpdateTimeSheetData,
  TimeSheetFilterData,
  CreateTimePeriodData,
  UpdateTimePeriodData,
  CreateTimePeriodSettingsData,
  UpdateTimePeriodSettingsData,
  CreateTimeSheetCommentData,
  SubmitTimeSheetData,
  ApproveTimeSheetData,
  RequestChangesTimeSheetData,
  BulkApproveTimeSheetData,
  ReverseApprovalData,
  TimeSheetSearchData,
  TimeSheetExportQuery,
  CreateScheduleEntryData,
  UpdateScheduleEntryData,
  ScheduleEntryFilters,
  CalendarResponse
} from '../schemas/timeSheet';
import {
  TIME_SHEET_LIST_DEFAULT_SORT,
  TIME_SHEET_LIST_SORT_ALIASES,
  TIME_SHEET_LIST_SORT_KEYS,
} from '../schemas/timeSheetSort';
import { publishUnregisteredEventType } from 'server/src/lib/eventBus/publishers';
import { publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import { buildScheduleEntryCreatedPayload, buildScheduleEntryDeletedPayload, buildScheduleEntryUpdatedPayload } from '@alga-psa/workflow-streams';
import { TimePeriod } from '@alga-psa/scheduling/models/timePeriod';
import type { ITimePeriodSettings } from '@alga-psa/types';
import { TimePeriodSettings, TimePeriodSettingsRuleError } from '@alga-psa/scheduling/models/timePeriodSettings';
import { ensureTimePeriodCoversDate } from '@alga-psa/scheduling/lib/timePeriodMaterialization';
import { Temporal } from '@js-temporal/polyfill';
import {
  assertEditableGroupCalendar,
  buildVisibilityFilter,
  canAssignUser,
  evaluateEntryAccess,
  levelAtLeast,
  resolveCalendarAccess,
  type CalendarAccess,
} from '@alga-psa/scheduling/lib/calendarAccess';
import { assertCanActOnBehalf, assertCanApproveSubject, resolveManagedSubjectUserIds } from '@alga-psa/scheduling/actions/timeEntryDelegationAuth';
import { runTimeSheetTransition, TimeSheetTransitionError, type TimeSheetLifecycleActor } from '@alga-psa/scheduling/lib/timeSheetApprovalTransition';
import { SeatTimeAccessError, assertTimesheetSubmissionAvailable } from '@alga-psa/scheduling/lib/seatTimeAccess';
import { loadVisibleCalendars } from '@alga-psa/scheduling/lib/visibleCalendars';
import type { IVisibleCalendar } from '@alga-psa/types';
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../middleware/apiMiddleware';

/**
 * Normalize a DATE column value to YYYY-MM-DD.
 * pg has no DATE (1082) parser, so the driver builds a Date at *server-local* midnight; local getters reverse that.
 * If a 1082 parser returning strings is ever added, the string branch handles it.
 */
// LEVERAGE: friction pg-date-parsing — DATE columns arrive as local-midnight Dates, so every reader re-derives the
// calendar date by hand. A global 1082 type parser would remove this (and the same bug in the TimePeriod model).
export function formatDbDate(value: string | Date): string {
  if (value instanceof Date) {
    const y = String(value.getFullYear()).padStart(4, '0');
    const m = String(value.getMonth() + 1).padStart(2, '0');
    const d = String(value.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  return String(value).slice(0, 10);
}

/** Shape a time_periods row for the API: YYYY-MM-DD dates, derived is_current and computed fields. */
export function toApiTimePeriod(row: any, today: string): any {
  const start = formatDbDate(row.start_date);
  const end = formatDbDate(row.end_date);
  const startDate = Temporal.PlainDate.from(start);
  const endDate = Temporal.PlainDate.from(end);
  const pastDaysOfYear = startDate.dayOfYear - 1;
  const firstDayOfWeek = startDate.with({ month: 1, day: 1 }).dayOfWeek % 7; // 0 = Sunday
  return {
    ...row,
    start_date: start,
    end_date: end,
    is_current: start <= today && today < end,
    is_closed: !!row.is_closed,
    duration_days: startDate.until(endDate, { largestUnit: 'days' }).days,
    week_number: Math.ceil((pastDaysOfYear + firstDayOfWeek + 1) / 7),
    month_name: new Intl.DateTimeFormat('en-US', { month: 'long', timeZone: 'UTC' }).format(
      new Date(Date.UTC(startDate.year, startDate.month - 1, startDate.day))
    ),
    year: startDate.year,
  };
}

function todayUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

const CLOSED_TIME_PERIOD_MESSAGE = 'Time period is closed; reopen it first';

function throwTimePeriodSettingsApiError(error: unknown): never {
  if (error instanceof TimePeriodSettingsRuleError) {
    if (error.kind === 'overlap') throw new ConflictError(error.message);
    if (error.kind === 'not_found') throw new NotFoundError(error.message);
    throw new BadRequestError(error.message);
  }

  const dbError = error as { code?: string; column?: string };

  if (dbError?.code === '22P02') {
    throw new BadRequestError('One of the time period setting identifiers is invalid');
  }
  if (dbError?.code === '23502') {
    throw new BadRequestError(`Missing required time period setting field${dbError.column ? `: ${dbError.column}` : ''}`);
  }
  if (dbError?.code === '23503') {
    throw new BadRequestError('The selected time period setting references a record that does not exist');
  }
  if (dbError?.code === '23505') {
    throw new ConflictError('A conflicting time period setting already exists');
  }

  throw error;
}

/** The REST contract carries effective dates as calendar dates (YYYY-MM-DD); the model returns midnight-UTC ISO strings. */
function toTimePeriodSettingsResponse(settings: ITimePeriodSettings): ITimePeriodSettings {
  return {
    ...settings,
    effective_from: settings.effective_from.slice(0, 10),
    effective_to: settings.effective_to ? settings.effective_to.slice(0, 10) : undefined,
  };
}

type TimeSheetSortSpec = { column: string; nullable?: boolean };

// LEVERAGE: pattern api-list-sort-allowlist — fifth hand-rolled list-sort allowlist (Ticket, Financial, ContractLine, Team, TimeSheet); a shared per-resource sort declaration is missing below.
const TIME_SHEET_LIST_SORT_SQL: Record<string, TimeSheetSortSpec> = {
  period_start: { column: 'time_periods.start_date' },
  period_end: { column: 'time_periods.end_date' },
  submitted_at: { column: 'time_sheets.submitted_at', nullable: true },
  approved_at: { column: 'time_sheets.approved_at', nullable: true },
  approval_status: { column: 'time_sheets.approval_status' },
};

export { TIME_SHEET_LIST_SORT_KEYS, TIME_SHEET_LIST_DEFAULT_SORT };

/**
 * Resolve a caller-supplied sort key to SQL. time_sheets has no created_at column, so
 * the shared list layer's injected 'created_at' is accepted as an alias of the default.
 */
export function resolveTimeSheetListSort(sort: string | undefined): { field: string; spec: TimeSheetSortSpec } {
  const requested = sort ?? TIME_SHEET_LIST_DEFAULT_SORT;
  const field = TIME_SHEET_LIST_SORT_ALIASES[requested] ?? requested;
  const spec = Object.prototype.hasOwnProperty.call(TIME_SHEET_LIST_SORT_SQL, field)
    ? TIME_SHEET_LIST_SORT_SQL[field]
    : undefined;
  if (!spec) {
    throw new ValidationError(
      `Unknown sort field: ${requested}. Supported values: ${[...TIME_SHEET_LIST_SORT_KEYS, ...Object.keys(TIME_SHEET_LIST_SORT_ALIASES)].join(', ')}`
    );
  }
  return { field, spec };
}

type StatusRequestPlan = {
  operation: 'submit' | 'approve' | 'requestChanges';
  options: { comment?: string; reason?: string; note?: Parameters<typeof runTimeSheetTransition>[0]['note'] };
};

export class TimeSheetService extends BaseService<any> {
  constructor() {
    super({
      tableName: 'time_sheets',
      primaryKey: 'id',
      tenantColumn: 'tenant',
      searchableFields: ['user_id', 'period_id', 'approval_status'],
      defaultSort: TIME_SHEET_LIST_DEFAULT_SORT,
      defaultOrder: 'desc',
      auditFields: {
        createdBy: 'created_by',
        updatedBy: 'updated_by',
        createdAt: 'created_at',
        updatedAt: 'updated_at'
      }
    });
  }

  /**
   * time_sheets has no created_at/updated_at, so the common created_ and
   * updated_ range keys are unsupported and rejected by `applyRangeFilters`. The
   * supported ranges map to the sheet's submitted/approved timestamps and, via
   * the time_periods join, the period window.
   */
  protected rangeFilterColumns(): Record<string, string | null> {
    return {
      // time_sheets has no created_at/updated_at: declare the common keys as
      // unsupported so they are rejected instead of silently ignored.
      created_from: null,
      created_to: null,
      updated_from: null,
      updated_to: null,
      submitted_from: `${this.tableName}.submitted_at`,
      submitted_to: `${this.tableName}.submitted_at`,
      approved_from: `${this.tableName}.approved_at`,
      approved_to: `${this.tableName}.approved_at`,
      period_start_from: 'time_periods.start_date',
      period_start_to: 'time_periods.start_date',
      period_end_from: 'time_periods.end_date',
      period_end_to: 'time_periods.end_date',
    };
  }

  /**
   * Shape a time_sheets row (plus the joins list()/getById() add) for the API.
   * pg hands back numeric aggregates as strings and DATE columns as Date objects.
   */
  private toApiTimeSheetRow(row: any): any {
    if (!row) return row;
    const out = { ...row };
    // The legacy column can still exist for rolling upgrades. Details attach history separately.
    delete out.notes;
    if ('period_start' in out && out.period_start != null) out.period_start = formatDbDate(out.period_start);
    if ('period_end' in out && out.period_end != null) out.period_end = formatDbDate(out.period_end);
    for (const key of ['total_hours', 'billable_hours', 'entry_count'] as const) {
      if (key in out) out[key] = out[key] == null ? 0 : Number(out[key]);
    }
    return out;
  }

  async list(options: ListOptions, context: ServiceContext, filters?: TimeSheetFilterData): Promise<ListResult<any>> {
    // Resolve authorization before provider selection; both read paths use this boundary.
    const readScope = await this.resolveTimeSheetReadScope(context);
    const delegated = await delegateRest({ tenant: context.tenant, userId: context.userId }, 'sheets', 'list', [options, context, filters], async () => readScope);
    if (delegated.handled) {
      const { field: sortField } = resolveTimeSheetListSort(options.sort);
      const effectiveFilters = filters ?? (options.filters as TimeSheetFilterData | undefined);
      const unsupportedRangeKeys: Array<keyof TimeSheetFilterData> = ['created_from', 'created_to', 'updated_from', 'updated_to'];
      if (unsupportedRangeKeys.some((key) => effectiveFilters?.[key] !== undefined && effectiveFilters[key] !== null)) {
        throw new ValidationError('Created and updated date filters are not supported for time sheets');
      }

      const timestampRanges: Partial<Record<keyof TimeSheetFilterData, 'submitted_at' | 'approved_at'>> = {
        submitted_from: 'submitted_at',
        submitted_to: 'submitted_at',
        approved_from: 'approved_at',
        approved_to: 'approved_at',
      };
      const periodRanges: Partial<Record<keyof TimeSheetFilterData, 'period_start' | 'period_end'>> = {
        period_start_from: 'period_start',
        period_start_to: 'period_start',
        period_end_from: 'period_end',
        period_end_to: 'period_end',
      };
      const filtered = (delegated.value as any[]).filter((row) => {
        if (effectiveFilters?.user_id && row.user_id !== effectiveFilters.user_id) return false;
        if (effectiveFilters?.period_id && row.period_id !== effectiveFilters.period_id) return false;
        if (effectiveFilters?.approval_status && row.approval_status !== effectiveFilters.approval_status) return false;
        if (effectiveFilters?.approved_by && row.approved_by !== effectiveFilters.approved_by) return false;
        if (effectiveFilters?.has_entries !== undefined && Boolean(row.time_entries?.length) !== effectiveFilters.has_entries) return false;
        if (effectiveFilters) {
          const ranges: Array<[keyof TimeSheetFilterData, unknown]> = [
            ['submitted_from', row.submitted_at], ['submitted_to', row.submitted_at],
            ['approved_from', row.approved_at], ['approved_to', row.approved_at],
            ['period_start_from', row.period_start], ['period_start_to', row.period_start],
            ['period_end_from', row.period_end], ['period_end_to', row.period_end],
          ];
          for (const [key] of ranges) {
            const expected = effectiveFilters[key];
            if (expected === undefined || expected === null) continue;
            const timestampField = timestampRanges[key];
            if (timestampField) {
              const actual = row[timestampField];
              if (actual == null) return false;
              const actualInstant = actual instanceof Date ? actual.getTime() : Date.parse(String(actual));
              const expectedInstant = Date.parse(String(expected));
              if (!Number.isFinite(actualInstant) || !Number.isFinite(expectedInstant)) return false;
              if (key.endsWith('_from') && actualInstant < expectedInstant) return false;
              if (key.endsWith('_to') && actualInstant > expectedInstant) return false;
              continue;
            }

            const periodField = periodRanges[key];
            if (periodField) {
              const actual = row[periodField];
              if (actual == null) return false;
              const actualDate = formatDbDate(actual);
              const expectedDate = String(expected).slice(0, 10);
              if (key.endsWith('_from') && actualDate < expectedDate) return false;
              if (key.endsWith('_to') && actualDate > expectedDate) return false;
            }
          }
        }
        return true;
      });
      const direction = options.order === 'asc' ? 1 : -1;
      const sortValue = (value: string | Date | null | undefined) => {
        if (value == null) return value;
        switch (sortField) {
          case 'period_start':
          case 'period_end':
            return formatDbDate(value);
          case 'submitted_at':
          case 'approved_at':
            return value instanceof Date ? value.getTime() : Date.parse(value);
          default:
            return value;
        }
      };
      filtered.sort((a, b) => {
        const left = sortValue(a[sortField]);
        const right = sortValue(b[sortField]);
        // Match SQL NULLS LAST independently of direction for nullable timestamp sorts.
        if (left == null || right == null) {
          if (left == null && right != null) return 1;
          if (right == null && left != null) return -1;
        }
        const comparison = left == null ? 0 : right == null ? 0 : typeof left === 'number' && typeof right === 'number'
          ? left - right
          : String(left).localeCompare(String(right), undefined, { numeric: true });
        return comparison === 0 ? String(a.id).localeCompare(String(b.id)) * direction : comparison * direction;
      });
      const page = options.page || 1;
      const limit = options.limit || 25;
      const pageRows = filtered.slice((page - 1) * limit, page * limit).map(({ time_entries: _timeEntries, entries: _entries, comments: _comments, summary: _summary, ...row }) => row);
      return { data: pageRows, total: filtered.length };
    }
      const { knex } = await this.getKnex();
      const db = tenantDb(knex, context.tenant);
      
      // Resolve the sort first so a bad key is rejected before touching the database.
      const { spec: sortSpec } = resolveTimeSheetListSort(options.sort);

      // The controller passes filters as options.filters; direct callers use the third argument.
      const effectiveFilters = filters ?? (options.filters as TimeSheetFilterData | undefined);

      // Every native entry read in this list is constrained to its sheet's tenant,
      // id, and owner before it can affect filters or returned aggregates.
      const entriesForSheet = () => tenantDb(knex, context.tenant).table('time_entries')
        .where('time_entries.time_sheet_id', knex.raw(`${this.tableName}.id`))
        .where('time_entries.user_id', knex.raw(`${this.tableName}.user_id`));
      // A time sheet belongs to its user, not to a client; what a client scope narrows is the entries on it. Every entry the
      // sheet shows, counts or sums is one the caller may read (the same scope the time sheet actions apply).
      const entryScope = await resolveTimeEntryReadScope(knex, context.tenant, subjectFromServiceContext(context));

      let query = this.buildTenantScopedQuery(knex, context);
      this.applyTimeSheetReadScope(query, readScope);

      // time_periods is joined exactly once: filters and ORDER BY both reference it.
      db.tenantJoin(query, 'time_periods', 'time_sheets.period_id', 'time_periods.period_id', { type: 'left' });

      // Apply filters
      if (effectiveFilters) {
        if (effectiveFilters.user_id) {
          query.where(`${this.tableName}.user_id`, effectiveFilters.user_id);
        }
        if (effectiveFilters.period_id) {
          query.where(`${this.tableName}.period_id`, effectiveFilters.period_id);
        }
        if (effectiveFilters.approval_status) {
          query.where(`${this.tableName}.approval_status`, effectiveFilters.approval_status);
        }
        if (effectiveFilters.approved_by) {
          query.where(`${this.tableName}.approved_by`, effectiveFilters.approved_by);
        }
        if (effectiveFilters.has_entries !== undefined) {
          const subquery = entriesForSheet().select(knex.raw('1'));
          entryScope.apply(subquery);
          
          if (effectiveFilters.has_entries) {
            query.whereExists(subquery);
          } else {
            query.whereNotExists(subquery);
          }
        }
      }
  
      // Add joins for additional data
      db.tenantJoin(query, 'users', 'time_sheets.user_id', 'users.user_id', { type: 'left' });
      db.tenantJoin(query, 'users as approvers', 'time_sheets.approved_by', 'approvers.user_id', { type: 'left' });

      // Range filters (submitted_*, approved_*, period_*) after the time_periods
      // join; unsupported keys such as created_from throw.
      if (effectiveFilters) {
        this.applyRangeFilters(query, effectiveFilters as Record<string, unknown>);
      }

      query.select(
          `${this.tableName}.*`,
          knex.raw(`CONCAT(users.first_name, ' ', users.last_name) as user_name`),
          knex.raw(`CONCAT(approvers.first_name, ' ', approvers.last_name) as approver_name`),
          'time_periods.start_date as period_start',
          'time_periods.end_date as period_end'
      );
  
      // Add computed fields
      // One correlated scalar subquery per aggregate (each selects exactly one column).
      const entryAggregate = (expression: string) => {
        const aggregate = entriesForSheet();
        entryScope.apply(aggregate);
        return aggregate.select(knex.raw(expression)).toQuery();
      };

      query.select([
        knex.raw(`(${entryAggregate('SUM(billable_duration) / 60.0')}) as total_hours`),
        knex.raw(`(${entryAggregate('SUM(CASE WHEN billable_duration > 0 THEN billable_duration ELSE 0 END) / 60.0')}) as billable_hours`),
        knex.raw(`(${entryAggregate('COUNT(*)')}) as entry_count`)
      ]);
  
      // Get total count for pagination
      const countQuery = query.clone().clearSelect().clearOrder().count('* as count');
  
      // Apply sorting
      const direction = options.order === 'asc' ? 'asc' : 'desc';
      query.orderBy(sortSpec.column, direction, sortSpec.nullable ? 'last' : undefined);
      query.orderBy('time_sheets.id', direction); // unique tie-break for stable pagination

      // Apply pagination
      const page = options.page || 1;
      const limit = options.limit || 25;
      const offset = (page - 1) * limit;
      query.limit(limit).offset(offset);
  
      const [data, [{ count }]] = await Promise.all([
        query,
        countQuery
      ]);
  
      return {
        data: data.map((row: any) => this.toApiTimeSheetRow(row)),
        total: parseInt(count as string)
      };
    }


  async getById(id: string, context: ServiceContext): Promise<any | null> {
    // Resolve authorization before provider selection; both read paths use this boundary.
    const readScope = await this.resolveTimeSheetReadScope(context);
    const delegated = await delegateRest({ tenant: context.tenant, userId: context.userId }, 'sheets', 'getById', [id, context], async () => readScope);
    if (delegated.handled) return (delegated.value as any[]).find((row) => row.id === id) ?? null;
      const { knex } = await this.getKnex();
      const db = tenantDb(knex, context.tenant);
      const query = this.buildTenantScopedQuery(knex, context);
      this.applyTimeSheetReadScope(query, readScope);

      db.tenantJoin(query, 'users', 'time_sheets.user_id', 'users.user_id', { type: 'left' });
      db.tenantJoin(query, 'users as approvers', 'time_sheets.approved_by', 'approvers.user_id', { type: 'left' });
      db.tenantJoin(query, 'time_periods', 'time_sheets.period_id', 'time_periods.period_id', { type: 'left' });
      
      const timeSheet = await query
        .where(`${this.tableName}.${this.primaryKey}`, id)
        .select(
          `${this.tableName}.*`,
          knex.raw(`CONCAT(users.first_name, ' ', users.last_name) as user_name`),
          knex.raw(`CONCAT(approvers.first_name, ' ', approvers.last_name) as approver_name`),
          'time_periods.start_date as period_start',
          'time_periods.end_date as period_end'
        )
        .first();
  
      return timeSheet ? this.toApiTimeSheetRow(timeSheet) : null;
    }


  async getWithDetails(id: string, context: ServiceContext): Promise<any | null> {
    // Resolve authorization before provider selection; both read paths use this boundary.
    const readScope = await this.resolveTimeSheetReadScope(context);
    const delegated = await delegateRest({ tenant: context.tenant, userId: context.userId }, 'sheets', 'getWithDetails', [id, context], async () => readScope);
    if (delegated.handled) return (delegated.value as any[]).find((row) => row.id === id) ?? null;
    const timeSheet = await this.getById(id, context);
    if (!timeSheet) return null;

    const [user, approvedByUser, timePeriod, timeEntries, comments, notes, summary] = await Promise.all([
      this.getTimeSheetUser(timeSheet.user_id, context),
      timeSheet.approved_by ? this.getTimeSheetUser(timeSheet.approved_by, context) : null,
      this.getTimePeriod(timeSheet.period_id, context),
      this.getTimeSheetEntries(id, context),
      this.getTimeSheetComments(id, context),
      this.getTimeSheetNotes(id, context),
      this.getTimeSheetSummary(id, context)
    ]);

    return {
      ...timeSheet,
      user,
      approved_by_user: approvedByUser,
      time_period: timePeriod,
      time_entries: timeEntries,
      comments,
      notes,
      summary
    };
  }

  async create(data: CreateTimeSheetData, context: ServiceContext): Promise<any> {
    // Time-source seam: a registered non-native source may own this call; native falls through untouched (0 statements).
    const delegated = await delegateRest({ tenant: context.tenant, userId: context.userId }, 'sheets', 'create', [data, context]);
    if (delegated.handled) return delegated.value;
      const { knex } = await this.getKnex();
      
      const created = await withTransaction(knex, async (trx) => {
        // Delegation guard: opening a sheet for someone else needs the same rights as acting
        // on that user's time elsewhere (time_sheet approve + read_all or manager-of-subject).
        if (data.user_id && data.user_id !== context.userId) {
          try {
            await assertCanActOnBehalf(context.user, context.tenant, data.user_id, trx);
          } catch (error) {
            if (error instanceof Error && error.message.includes('Permission denied:')) throw new ForbiddenError(error.message);
            throw error;
          }
        }
        if (data.user_id) await assertHumanWorkAssignee(trx, context.tenant, [data.user_id], { kind: 'unscoped', surface: 'time_sheet' });
        else await assertHumanWorkOwner(trx, context.tenant, context.userId, 'user_id');

        const ownerId = data.user_id ?? context.userId;
        const db = tenantDb(trx, context.tenant);
        const duplicate = () => new ConflictError('A time sheet already exists for this user and period');
        const existing = await db.table(this.tableName).where({ user_id: ownerId, period_id: data.period_id }).first();
        if (existing) throw duplicate();

        // time_sheets has exactly the lifecycle columns; caller fields cannot leak into SQL.
        const timeSheetData = {
          period_id: data.period_id,
          user_id: ownerId,
          approval_status: 'DRAFT',
          tenant: context.tenant
        };

        // Targeted insert-ignore closes the race a lookup cannot (the row does not exist yet to
        // lock) without raising 23505, which would abort this transaction. Empty result = a
        // concurrent writer won.
        const [timeSheet] = await db.table(this.tableName)
          .insert(timeSheetData)
          .onConflict(['tenant', 'user_id', 'period_id'])
          .ignore()
          .returning('*');

        if (!timeSheet) {
          throw duplicate();
        }

        return timeSheet;
      });

      // KNOWN DEFECT alga-2026-0002675: TIME_SHEET_CREATED is not in EVENT_TYPES, so the transport rejects this publish; behaviour kept as-is until the defect is fixed.
      await publishUnregisteredEventType({
        eventType: 'TIME_SHEET_CREATED',
        payload: {
          tenantId: context.tenant,
          timeSheetId: created.id,
          userId: context.userId,
          periodId: created.period_id,
          timestamp: new Date().toISOString()
        }
      });

      // Re-fetch after commit: getWithDetails runs on a pooled
      // (non-transaction) connection and must read the row post-commit.
      return this.getWithDetails(created.id, context);
    }


  async update(id: string, data: UpdateTimeSheetData, context: ServiceContext): Promise<any> {
    // approval_status is derived state: a supplied status is a *request* for a guarded transition, never a
    // column write. It runs through the same locked engine, permission, subject and self-approval checks as the
    // dedicated submit / approve / request-changes / reverse routes (see transitionTimeSheet).
    const { approval_status: requestedStatus, change_reason, detailed_feedback } = data;

    // Time-source seam: a registered non-native source may own this call (in particular, a delegated DRAFT update
    // may refer to an id that does not exist in the native time_sheets table); native falls through untouched.
    const delegated = await delegateRest({ tenant: context.tenant, userId: context.userId }, 'sheets', 'update', [id, data, context]);
    if (delegated.handled) return delegated.value;

      const { knex } = await this.getKnex();
      let requestedTransition: StatusRequestPlan | null = null as StatusRequestPlan | null;

      await withTransaction(knex, async (trx) => {
        const existing = await this.getSheetForUpdate(trx, id, context);
        if (!existing) {
          throw new NotFoundError('Time sheet not found');
        }

        // PUT keeps its own guard on top of the engine's: another user's sheet needs time_sheet:manage, and an
        // approved sheet is immutable here except to administrators.
        if (existing.user_id !== context.userId && !await this.canManageTimeSheets(context)) {
          throw new ForbiddenError('Permission denied: Cannot update this time sheet');
        }
        if (existing.approval_status === 'APPROVED' && !await this.canManageTimeSheets(context)) {
          throw new ConflictError('Cannot modify approved time sheets');
        }

        // An unchanged status is a no-op. A changed one is only a request: the engine (after this transaction
        // releases the row lock) applies its own permission, subject and self-approval checks.
        if (requestedStatus !== undefined && requestedStatus !== existing.approval_status) {
          requestedTransition = this.planStatusRequest(existing.approval_status, requestedStatus, { change_reason, detailed_feedback });
        }
      });

      if (requestedTransition) {
        const plan: StatusRequestPlan = requestedTransition;
        await this.transitionTimeSheet(id, plan.operation, context, plan.options);
      }

      // KNOWN DEFECT alga-2026-0002675: TIME_SHEET_UPDATED is not in EVENT_TYPES, so the transport rejects this publish; behaviour kept as-is until the defect is fixed.
      await publishUnregisteredEventType({
        eventType: 'TIME_SHEET_UPDATED',
        payload: {
          tenantId: context.tenant,
          timeSheetId: id,
          userId: context.userId,
          changes: data,
          timestamp: new Date().toISOString()
        }
      });

      // Re-fetch after commit: getById runs on a pooled (non-transaction)
      // connection and must read the row post-commit.
      return this.getById(id, context);
    }


  async delete(id: string, context: ServiceContext): Promise<void> {
    // Time-source seam: a registered non-native source may own this call; native falls through untouched (0 statements).
    const delegated = await delegateRest({ tenant: context.tenant, userId: context.userId }, 'sheets', 'delete', [id, context]);
    if (delegated.handled) return delegated.value;
      const { knex } = await this.getKnex();
      
      await withTransaction(knex, async (trx) => {
        const existing = await this.getById(id, context);
        if (!existing) {
          throw new NotFoundError('Time sheet not found');
        }
  
        // Check permissions
        if (existing.user_id !== context.userId && !await this.canManageTimeSheets(context)) {
          throw new ForbiddenError('Permission denied: Cannot delete this time sheet');
        }
  
        // Check if approved
        if (existing.approval_status === 'APPROVED') {
          throw new ConflictError('Cannot delete approved time sheets');
        }
  
        await this.buildTenantScopedQuery(trx, context)
          .where({ [this.primaryKey]: id })
          .del();
      });

      // KNOWN DEFECT alga-2026-0002675: TIME_SHEET_DELETED is not in EVENT_TYPES, so the transport rejects this publish; behaviour kept as-is until the defect is fixed.
      await publishUnregisteredEventType({
        eventType: 'TIME_SHEET_DELETED',
        payload: {
          tenantId: context.tenant,
          timeSheetId: id,
          userId: context.userId,
          timestamp: new Date().toISOString()
        }
      });
    }


  // Time sheet workflow operations

  // LEVERAGE: pattern lifecycle-actor — session, REST sheet and REST entry actors repeat the subject-rule → delegation helper mapping; differ only in RBAC resource and denial error.
  /** REST principal for the shared lifecycle engine: REST RBAC plus delegation, failing as 403. */
  private lifecycleActor(context: ServiceContext): TimeSheetLifecycleActor {
    return {
      userId: context.userId,
      viaPrincipalUserId: context.viaPrincipalUserId,
      hasPermission: async (permission, trx) => {
        if (permission === 'submit') {
          if (!await this.canSubmitTimeSheets(context, trx)) return false;
          // Operational (seat) time is never submitted: refused by principal, same as the submitTimeSheet action.
          try {
            await assertTimesheetSubmissionAvailable(trx, context.tenant, context.userId);
          } catch (error) {
            if (error instanceof SeatTimeAccessError) throw new ForbiddenError(error.message);
            throw error;
          }
          return true;
        }
        if (permission === 'approve') return this.canApproveTimeSheets(context, trx);
        return await this.canReverseTimeSheets(context, trx) && await this.canManageTimeSheets(context, trx);
      },
      assertSubject: async (rule, subjectUserId, trx, options) => {
        try {
          if (rule === 'approveSubject') {
            await assertCanApproveSubject(subjectFromServiceContext(context) as any, context.tenant, subjectUserId, trx, options);
          } else {
            await this.assertActsOnBehalf(context, subjectUserId, trx);
          }
        } catch {
          throw new ForbiddenError('Permission denied: Cannot act on this time sheet');
        }
      },
    };
  }

  /**
   * The UI's delegation rule for another user's sheet (assertCanActOnBehalf: approve or manage, plus read_all or
   * manager-of-subject), with the via principal held to the approve/manage half too so it cannot borrow the user's
   * authority. Self always passes. Throws Error('Permission denied: ...') like the shared helper.
   */
  private async assertActsOnBehalf(
    context: ServiceContext,
    ownerUserId: string,
    db: Knex | Knex.Transaction,
  ): Promise<void> {
    if (ownerUserId === context.userId) return;
    if (!await this.canApproveTimeSheets(context, db) && !await this.canManageTimeSheets(context, db)) {
      throw new Error('Permission denied: Cannot access other users time sheets');
    }
    await assertCanActOnBehalf(subjectFromServiceContext(context) as any, context.tenant, ownerUserId, db);
  }

  /**
   * Map a status requested through the generic update onto the lifecycle operation that performs it, with the
   * same history the dedicated routes write. Reversing an approval is never a status request (it has its own
   * route and permission); requests no operation can satisfy are refused as conflicts.
   */
  private planStatusRequest(
    current: string,
    requested: string,
    input: { change_reason?: string; detailed_feedback?: string },
  ): StatusRequestPlan {
    if (requested === 'SUBMITTED') {
      return { operation: 'submit', options: {} };
    }
    if (requested === 'APPROVED') {
      return { operation: 'approve', options: {} };
    }
    if (requested === 'CHANGES_REQUESTED') {
      const reason = input.change_reason?.trim();
      if (!reason) throw new ValidationError('change_reason is required to request changes');
      return {
        operation: 'requestChanges',
        options: {
          comment: `Changes requested: ${reason}${input.detailed_feedback ? `\n\nDetails: ${input.detailed_feedback}` : ''}`,
          note: { kind: 'request_changes', note: reason, detail: input.detailed_feedback ?? null },
        },
      };
    }
    throw new ConflictError(`Cannot transition time sheet from ${current} to ${requested}`);
  }

  /** Run a lifecycle operation through the shared row-locked engine, mapping its failures to HTTP errors. */
  private async transitionTimeSheet(
    id: string,
    operation: 'submit' | 'approve' | 'requestChanges' | 'reverse',
    context: ServiceContext,
    options: { comment?: string; reason?: string; note?: Parameters<typeof runTimeSheetTransition>[0]['note'] } = {},
  ): Promise<void> {
    const { knex } = await this.getKnex();
    try {
      await runTimeSheetTransition({
        knex,
        tenant: context.tenant,
        timeSheetId: id,
        operation,
        actor: this.lifecycleActor(context),
        ...options,
      });
    } catch (error) {
      if (!(error instanceof TimeSheetTransitionError)) throw error;
      if (error.reason === 'not_found') throw new NotFoundError(error.message);
      if (error.reason === 'forbidden') throw new ForbiddenError(error.message);
      if (error.reason === 'wrong_state' && operation !== 'reverse') {
        const target = { submit: 'SUBMITTED', approve: 'APPROVED', requestChanges: 'CHANGES_REQUESTED' }[operation];
        throw new ConflictError(`Cannot transition time sheet from ${error.currentState} to ${target}`);
      }
      throw new ConflictError(error.message);
    }
  }

  async submitTimeSheet(id: string, data: SubmitTimeSheetData, context: ServiceContext): Promise<any> {
    const delegated = await delegateRest({ tenant: context.tenant, userId: context.userId }, 'sheets', 'submitTimeSheet', [id, data, context]);
    if (delegated.handled) return delegated.value;
    await this.transitionTimeSheet(id, 'submit', context, {
      comment: data.submission_notes?.trim() ? data.submission_notes : undefined,
      note: data.submission_notes?.trim() ? { kind: 'submission', note: data.submission_notes } : undefined,
    });
    const result = await this.getById(id, context);
    // KNOWN DEFECT alga-2026-0002675: TIME_SHEET_SUBMITTED is not in EVENT_TYPES, so the transport rejects this publish; behaviour kept as-is until the defect is fixed.
    await publishUnregisteredEventType({ eventType: 'TIME_SHEET_SUBMITTED', payload: { tenantId: context.tenant, timeSheetId: id, userId: context.userId, timestamp: new Date().toISOString() } });
    return result;
  }


  async approveTimeSheet(id: string, data: ApproveTimeSheetData, context: ServiceContext): Promise<any> {
    const delegated = await delegateRest({ tenant: context.tenant, userId: context.userId }, 'sheets', 'approveTimeSheet', [id, data, context]);
    if (delegated.handled) return delegated.value;
    await this.transitionTimeSheet(id, 'approve', context, {
      comment: data.approval_notes || undefined,
      note: data.approval_notes ? { kind: 'approval', note: data.approval_notes } : undefined,
    });
    const result = await this.getById(id, context);
    // KNOWN DEFECT alga-2026-0002675: TIME_SHEET_APPROVED is not in EVENT_TYPES, so the transport rejects this publish; behaviour kept as-is until the defect is fixed.
    await publishUnregisteredEventType({ eventType: 'TIME_SHEET_APPROVED', payload: { tenantId: context.tenant, timeSheetId: id, approvedBy: context.userId, timestamp: new Date().toISOString() } });
    return result;
  }


  async requestChanges(id: string, data: RequestChangesTimeSheetData, context: ServiceContext): Promise<any> {
    const delegated = await delegateRest({ tenant: context.tenant, userId: context.userId }, 'sheets', 'requestChanges', [id, data, context]);
    if (delegated.handled) return delegated.value;
    await this.transitionTimeSheet(id, 'requestChanges', context, {
      comment: `Changes requested: ${data.change_reason}${data.detailed_feedback ? `\n\nDetails: ${data.detailed_feedback}` : ''}`,
      note: { kind: 'request_changes', note: data.change_reason, detail: data.detailed_feedback ?? null },
    });
    const result = await this.getById(id, context);
    // KNOWN DEFECT alga-2026-0002675: TIME_SHEET_CHANGES_REQUESTED is not in EVENT_TYPES, so the transport rejects this publish; behaviour kept as-is until the defect is fixed.
    await publishUnregisteredEventType({ eventType: 'TIME_SHEET_CHANGES_REQUESTED', payload: { tenantId: context.tenant, timeSheetId: id, requestedBy: context.userId, reason: data.change_reason, timestamp: new Date().toISOString() } });
    return result;
  }

  async rejectTimeSheet(id: string, notes: string, context: ServiceContext): Promise<any> {
    const delegated = await delegateRest({ tenant: context.tenant, userId: context.userId }, 'sheets', 'rejectTimeSheet', [id, notes, context]);
    if (delegated.handled) return delegated.value;
    await this.transitionTimeSheet(id, 'requestChanges', context, { comment: `Rejected: ${notes}` });
    const result = await this.getById(id, context);
    // KNOWN DEFECT alga-2026-0002675: TIME_SHEET_REJECTED is not in EVENT_TYPES, so the transport rejects this publish; behaviour kept as-is until the defect is fixed.
    await publishUnregisteredEventType({ eventType: 'TIME_SHEET_REJECTED', payload: { tenantId: context.tenant, timeSheetId: id, rejectedBy: context.userId, notes, timestamp: new Date().toISOString() } });
    return result;
  }


  async bulkApprove(data: BulkApproveTimeSheetData, context: ServiceContext): Promise<any[]> {
    // Time-source seam: a registered non-native source may own this call; native falls through untouched (0 statements).
    const delegated = await delegateRest({ tenant: context.tenant, userId: context.userId }, 'sheets', 'bulkApprove', [data, context]);
    if (delegated.handled) return delegated.value;
      const results: { success: boolean; error?: string; time_sheet_id: string; data?: any }[] = [];
      
      for (const timeSheetId of data.time_sheet_ids) {
        try {
          const result = await this.approveTimeSheet(timeSheetId, { approval_notes: data.approval_notes }, context);
          results.push({ success: true, time_sheet_id: timeSheetId, data: result });
        } catch (error: unknown) {
          const errorMessage = error instanceof Error ? error.message : 'Unknown error occurred';
          results.push({ success: false, error: errorMessage, time_sheet_id: timeSheetId });
        }
      }
  
      return results;
    }


  async reverseApproval(id: string, data: ReverseApprovalData, context: ServiceContext): Promise<any> {
    const delegated = await delegateRest({ tenant: context.tenant, userId: context.userId }, 'sheets', 'reverseApproval', [id, data, context]);
    if (delegated.handled) return delegated.value;
    await this.transitionTimeSheet(id, 'reverse', context, {
      reason: data.reversal_reason,
      note: { kind: 'reverse_approval', note: data.reversal_reason },
    });
    const result = await this.getById(id, context);
    // KNOWN DEFECT alga-2026-0002675: TIME_SHEET_APPROVAL_REVERSED is not in EVENT_TYPES, so the transport rejects this publish; behaviour kept as-is until the defect is fixed.
    await publishUnregisteredEventType({ eventType: 'TIME_SHEET_APPROVAL_REVERSED', payload: { tenantId: context.tenant, timeSheetId: id, reversedBy: context.userId, reason: data.reversal_reason, timestamp: new Date().toISOString() } });
    return result;
  }


  // Time sheet notes (submission / approval history)
  private async recordNote(
    trx: Knex.Transaction,
    timeSheetId: string,
    kind: 'submission' | 'approval' | 'request_changes' | 'reverse_approval',
    body: { note?: string | null; detail?: string | null },
    context: ServiceContext
  ): Promise<any> {
    const [note] = await tenantDb(trx, context.tenant).table('time_sheet_notes')
      .insert({
        tenant: context.tenant,
        time_sheet_id: timeSheetId,
        kind,
        note: body.note ?? null,
        detail: body.detail ?? null,
        created_by: context.userId,
        created_at: new Date()
      })
      .returning('*');
    return note;
  }

  async getTimeSheetNotes(timeSheetId: string, context: ServiceContext): Promise<any[]> {
    const { knex } = await this.getKnex();
    const db = tenantDb(knex, context.tenant);
    const query = db.table('time_sheet_notes');

    db.tenantJoin(query, 'users', 'time_sheet_notes.created_by', 'users.user_id', { type: 'left' });

    return query
      .where({ 'time_sheet_notes.time_sheet_id': timeSheetId })
      .select(
        'time_sheet_notes.*',
        knex.raw(`CONCAT(users.first_name, ' ', users.last_name) as user_name`)
      )
      .orderBy('time_sheet_notes.created_at', 'desc')
      .orderBy('time_sheet_notes.note_id', 'asc');
  }

  // Time sheet comments
  private async insertComment(
    trx: Knex | Knex.Transaction,
    id: string,
    data: CreateTimeSheetCommentData,
    context: ServiceContext,
    isApprover?: boolean
  ): Promise<any> {
    // time_sheet_comments columns: comment_id, time_sheet_id, user_id, comment, created_at, is_approver, tenant
    const [comment] = await tenantDb(trx, context.tenant).table('time_sheet_comments')
      .insert({
        time_sheet_id: id,
        comment: data.comment,
        user_id: context.userId,
        is_approver: isApprover ?? await this.canApproveTimeSheets(context),
        tenant: context.tenant,
        created_at: new Date()
      })
      .returning('*');
    return comment;
  }

  /**
   * Same rule as the addCommentToTimeSheet action: the owner always may; anyone else needs time_sheet:approve and
   * the delegation rule. Returns whether the comment is an approver's, never true on one's own sheet.
   */
  private async authorizeCommenter(
    trx: Knex.Transaction,
    ownerUserId: string,
    context: ServiceContext
  ): Promise<boolean> {
    if (ownerUserId === context.userId) return false;

    const forbiddenMessage = 'Permission denied: Cannot add comments to this time sheet';
    if (!await hasApiContextPermission(context, 'time_sheet', 'approve', trx)) {
      throw new ForbiddenError(forbiddenMessage);
    }
    try {
      await this.assertActsOnBehalf(context, ownerUserId, trx);
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('Permission denied:')) throw new ForbiddenError(forbiddenMessage);
      throw error;
    }

    try {
      await assertCanApproveSubject(subjectFromServiceContext(context), context.tenant, ownerUserId, trx);
      return true;
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('Permission denied:')) return false;
      throw error;
    }
  }

  async addComment(id: string, data: CreateTimeSheetCommentData, context: ServiceContext): Promise<any> {
    // Time-source seam: a registered non-native source may own this call; native falls through untouched (0 statements).
    const delegated = await delegateRest({ tenant: context.tenant, userId: context.userId }, 'sheets', 'addComment', [id, data, context]);
    if (delegated.handled) return delegated.value;
      const { knex } = await this.getKnex();
      
      return withTransaction(knex, async (trx) => {
        // Same read scope as details/entries/summary: a sheet outside it is 404, never a 403 that confirms it exists.
        const sheetQuery = tenantDb(trx, context.tenant).table('time_sheets').where({ id });
        await this.authorizeTimeSheetRead(sheetQuery, context, trx);
        const timeSheet = await sheetQuery.first('user_id');
        if (!timeSheet) {
          throw new NotFoundError('Time sheet not found');
        }

        const isApprover = await this.authorizeCommenter(trx, timeSheet.user_id, context);
        const comment = await this.insertComment(trx, id, data, context, isApprover);
  
        return {
          ...comment,
          user: await this.getTimeSheetUser(context.userId, context)
        };
      });
    }


  /** Comments of one sheet for GET /time-sheets/{id}/comments: the sheet's owner, or a caller who may act for them. */
  async getCommentsForCaller(id: string, context: ServiceContext): Promise<any[]> {
    const timeSheet = await this.getById(id, context);
    if (!timeSheet) {
      throw new NotFoundError('Time sheet not found');
    }
    const { knex } = await this.getKnex();
    try {
      await this.assertActsOnBehalf(context, timeSheet.user_id, knex);
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('Permission denied:')) {
        throw new ForbiddenError('Permission denied: Cannot read comments of this time sheet');
      }
      throw error;
    }
    return this.getTimeSheetComments(id, context);
  }


  async getTimeSheetComments(timeSheetId: string, context: ServiceContext): Promise<any[]> {
    // Resolve authorization before provider selection; both read paths use this boundary.
    const readScope = await this.resolveTimeSheetReadScope(context);
    const delegated = await delegateRest({ tenant: context.tenant, userId: context.userId }, 'sheets', 'getTimeSheetComments', [timeSheetId, context], async () => readScope);
    if (delegated.handled) {
      const sheet = (delegated.value as any[]).find((row) => row.id === timeSheetId);
      return sheet ? (sheet.comments ?? []) : [];
    }
      const { knex } = await this.getKnex();
      const db = tenantDb(knex, context.tenant);
      const visibleSheet = this.buildTenantScopedQuery(knex, context).where('time_sheets.id', timeSheetId);
      this.applyTimeSheetReadScope(visibleSheet, readScope);
      if (!await visibleSheet.first('time_sheets.id')) return [];
      const query = db.table('time_sheet_comments');
      
      db.tenantJoin(query, 'users', 'time_sheet_comments.user_id', 'users.user_id', { type: 'left' });

      const comments = await query
        .where({ 'time_sheet_comments.time_sheet_id': timeSheetId })
        .select(
          'time_sheet_comments.*',
          knex.raw(`CONCAT(users.first_name, ' ', users.last_name) as user_name`)
        )
        .orderBy('time_sheet_comments.created_at', 'desc');
  
      return comments;
    }


  // Time periods management
  async getTimePeriods(context: ServiceContext): Promise<any[]> {
    // Time-source seam: a registered non-native source may own this call; native falls through untouched (0 statements).
    const delegated = await delegateRest({ tenant: context.tenant, userId: context.userId }, 'sheets', 'getTimePeriods', [context]);
    if (delegated.handled) return delegated.value;
      const { knex } = await this.getKnex();
      const today = todayUtc();

      const rows = await tenantDb(knex, context.tenant).table('time_periods')
        .orderBy('start_date', 'desc');
      return rows.map((row: any) => toApiTimePeriod(row, today));
    }


  async getCurrentTimePeriod(context: ServiceContext, date?: string): Promise<any | null> {
    // Time-source seam: a registered non-native source may own this call; native falls through untouched (0 statements).
    const delegated = await delegateRest({ tenant: context.tenant, userId: context.userId }, 'sheets', 'getCurrentTimePeriod', [context, date]);
    if (delegated.handled) return delegated.value;
      const { knex } = await this.getKnex();

      const today = todayUtc();
      const targetDate = date ?? today;
      let period = await TimePeriod.findByDate(knex, context.tenant, targetDate);

      // Materialize the current period from the tenant's settings, but never for other dates.
      if (!period && targetDate === today) {
        await ensureTimePeriodCoversDate(knex, context.tenant, Temporal.PlainDate.from(today));
        period = await TimePeriod.findByDate(knex, context.tenant, targetDate);
      }

      return period ? this.getTimePeriod(period.period_id, context) : null;
    }


  async getTimePeriod(id: string, context: ServiceContext, db?: Knex | Knex.Transaction): Promise<any | null> {
      const conn = db ?? (await this.getKnex()).knex;

      const period = await tenantDb(conn, context.tenant).table('time_periods')
        .where({ period_id: id })
        .first();

      return period ? toApiTimePeriod(period, todayUtc()) : null;
    }


  async createTimePeriod(data: CreateTimePeriodData, context: ServiceContext): Promise<any> {
    // Time-source seam: a registered non-native source may own this call; native falls through untouched (0 statements).
    const delegated = await delegateRest({ tenant: context.tenant, userId: context.userId }, 'sheets', 'createTimePeriod', [data, context]);
    if (delegated.handled) return delegated.value;
      const { knex } = await this.getKnex();

      return withTransaction(knex, async (trx) => {
        // Dates are already normalized to YYYY-MM-DD by the schema; is_current is ignored (derived on read).
        const { start_date: startDate, end_date: endDate } = data;

        if (startDate >= endDate) {
          throw new BadRequestError('Start date must be before end date');
        }

        const overlappingPeriod = await TimePeriod.findOverlapping(trx, context.tenant, startDate, endDate);
        if (overlappingPeriod) {
          throw new ConflictError('Cannot create time period: overlaps with existing period');
        }

        const period = await TimePeriod.create(trx, context.tenant, { start_date: startDate, end_date: endDate });

        return this.getTimePeriod(period.period_id, context, trx);
      });
    }


  async updateTimePeriod(id: string, data: UpdateTimePeriodData, context: ServiceContext): Promise<any> {
    // Time-source seam: a registered non-native source may own this call; native falls through untouched (0 statements).
    const delegated = await delegateRest({ tenant: context.tenant, userId: context.userId }, 'sheets', 'updateTimePeriod', [id, data, context]);
    if (delegated.handled) return delegated.value;
      const { knex } = await this.getKnex();

      return withTransaction(knex, async (trx) => {
        const existingPeriod = await TimePeriod.findById(trx, context.tenant, id);

        if (!existingPeriod) {
          throw new NotFoundError('Time period not found');
        }

        if (existingPeriod.is_closed) {
          throw new ConflictError(CLOSED_TIME_PERIOD_MESSAGE);
        }

        // is_current is ignored; only the dates are editable.
        if (data.start_date === undefined && data.end_date === undefined) {
          return this.getTimePeriod(id, context, trx);
        }

        const nextStartDate = data.start_date ?? formatDbDate(existingPeriod.start_date as string | Date);
        const nextEndDate = data.end_date ?? formatDbDate(existingPeriod.end_date as string | Date);

        if (nextStartDate >= nextEndDate) {
          throw new BadRequestError('Start date must be before end date');
        }

        if (!(await TimePeriod.isEditable(trx, context.tenant, id))) {
          throw new ConflictError('Cannot change the dates of a time period that has associated time sheets');
        }

        const overlappingPeriod = await TimePeriod.findOverlapping(trx, context.tenant, nextStartDate, nextEndDate, id);
        if (overlappingPeriod) {
          throw new ConflictError('Cannot update time period: overlaps with existing period');
        }

        await TimePeriod.update(trx, context.tenant, id, {
          ...(data.start_date !== undefined ? { start_date: data.start_date } : {}),
          ...(data.end_date !== undefined ? { end_date: data.end_date } : {}),
        });

        return this.getTimePeriod(id, context, trx);
      });
    }


  async deleteTimePeriod(id: string, context: ServiceContext): Promise<void> {
    // Time-source seam: a registered non-native source may own this call; native falls through untouched (0 statements).
    const delegated = await delegateRest({ tenant: context.tenant, userId: context.userId }, 'sheets', 'deleteTimePeriod', [id, context]);
    if (delegated.handled) return delegated.value;
      const { knex } = await this.getKnex();
      
      return withTransaction(knex, async (trx) => {
        const period = await TimePeriod.findById(trx, context.tenant, id);

        if (!period) {
          throw new NotFoundError('Time period not found');
        }

        if (period.is_closed) {
          throw new ConflictError(CLOSED_TIME_PERIOD_MESSAGE);
        }

        // Check if period has time sheets
        const hasTimeSheets = await tenantDb(trx, context.tenant).table('time_sheets')
          .where({ period_id: id })
          .first();
  
        if (hasTimeSheets) {
          throw new ConflictError('Cannot delete time period that has associated time sheets');
        }
  
        const deletedCount = await tenantDb(trx, context.tenant).table('time_periods')
          .where({ period_id: id })
          .del();

        if (deletedCount === 0) {
          throw new NotFoundError('Time period not found');
        }
      });
    }


  async closeTimePeriod(id: string, context: ServiceContext): Promise<any> {
    // Time-source seam: a registered non-native source may own this call; native falls through untouched (0 statements).
    const delegated = await delegateRest({ tenant: context.tenant, userId: context.userId }, 'sheets', 'closeTimePeriod', [id, context]);
    if (delegated.handled) return delegated.value;
      return this.setTimePeriodClosed(id, true, context);
    }


  async reopenTimePeriod(id: string, context: ServiceContext): Promise<any> {
    // Time-source seam: a registered non-native source may own this call; native falls through untouched (0 statements).
    const delegated = await delegateRest({ tenant: context.tenant, userId: context.userId }, 'sheets', 'reopenTimePeriod', [id, context]);
    if (delegated.handled) return delegated.value;
      return this.setTimePeriodClosed(id, false, context);
    }


  private async setTimePeriodClosed(id: string, closed: boolean, context: ServiceContext): Promise<any> {
      const { knex } = await this.getKnex();

      return withTransaction(knex, async (trx) => {
        const period = await TimePeriod.setClosed(trx, context.tenant, id, closed);
        if (!period) {
          throw new NotFoundError('Time period not found');
        }
        return this.getTimePeriod(id, context, trx);
      });
    }


  // Time period settings
  // Business rules (effective_from default and hand-off, overlap rejection) live in the scheduling
  // TimePeriodSettings model, shared with the settings UI's server actions.
  async getTimePeriodSettings(context: ServiceContext): Promise<ITimePeriodSettings[]> {
    // A registered time source owns delegated calls; native settings use the shared rules model.
    const delegated = await delegateRest({ tenant: context.tenant, userId: context.userId }, 'sheets', 'getTimePeriodSettings', [context]);
    if (delegated.handled) return delegated.value;
    const { knex } = await this.getKnex();
    return (await TimePeriodSettings.list(knex, context.tenant)).map(toTimePeriodSettingsResponse);
  }

  async getTimePeriodSettingsById(id: string, context: ServiceContext): Promise<ITimePeriodSettings> {
    // A registered time source owns delegated calls; native settings use the shared rules model.
    const delegated = await delegateRest({ tenant: context.tenant, userId: context.userId }, 'sheets', 'getTimePeriodSettingsById', [id, context]);
    if (delegated.handled) return delegated.value;
    const { knex } = await this.getKnex();
    try {
      return toTimePeriodSettingsResponse(await TimePeriodSettings.getById(knex, context.tenant, id));
    } catch (error) {
      throwTimePeriodSettingsApiError(error);
    }
  }

  async createTimePeriodSettings(data: CreateTimePeriodSettingsData, context: ServiceContext): Promise<ITimePeriodSettings> {
    // A registered time source owns delegated calls; native settings use the shared rules model.
    const delegated = await delegateRest({ tenant: context.tenant, userId: context.userId }, 'sheets', 'createTimePeriodSettings', [data, context]);
    if (delegated.handled) return delegated.value;
    const { knex } = await this.getKnex();
    try {
      return toTimePeriodSettingsResponse(await TimePeriodSettings.create(knex, context.tenant, data, { userId: context.userId }));
    } catch (error) {
      throwTimePeriodSettingsApiError(error);
    }
  }

  async updateTimePeriodSettings(id: string, data: UpdateTimePeriodSettingsData, context: ServiceContext): Promise<ITimePeriodSettings> {
    // A registered time source owns delegated calls; native settings use the shared rules model.
    const delegated = await delegateRest({ tenant: context.tenant, userId: context.userId }, 'sheets', 'updateTimePeriodSettings', [id, data, context]);
    if (delegated.handled) return delegated.value;
    const { knex } = await this.getKnex();
    try {
      return toTimePeriodSettingsResponse(await TimePeriodSettings.update(knex, context.tenant, id, data));
    } catch (error) {
      throwTimePeriodSettingsApiError(error);
    }
  }

  async deleteTimePeriodSettings(id: string, context: ServiceContext): Promise<void> {
    // A registered time source owns delegated calls; native settings use the shared rules model.
    const delegated = await delegateRest({ tenant: context.tenant, userId: context.userId }, 'sheets', 'deleteTimePeriodSettings', [id, context]);
    if (delegated.handled) return delegated.value;
    const { knex } = await this.getKnex();
    try {
      await TimePeriodSettings.delete(knex, context.tenant, id);
    } catch (error) {
      throwTimePeriodSettingsApiError(error);
    }
  }

  // Schedule entries
  async getScheduleEntries(context: ServiceContext, filters?: ScheduleEntryFilters): Promise<any[]> {
      const { visible, access } = await this.loadVisibleScheduleEntries(context, filters);
      const results = await Promise.all(
        visible.map((candidate) => this.buildScheduleEntryResult(candidate, access, context))
      );
      return results.filter((entry) => entry !== null);
    }

  /**
   * Paginated variant of getScheduleEntries. Visibility (SQL filter plus the
   * per-entry access decision, which can hide an entry entirely) is resolved
   * for every candidate BEFORE counting, so `total` never includes hidden
   * entries. Only the requested page is then masked / enriched (work item
   * lookups), which is the expensive part.
   */
  async getScheduleEntriesPage(
    context: ServiceContext,
    filters: ScheduleEntryFilters,
    pagination: { page: number; limit: number }
  ): Promise<{ data: any[]; total: number }> {
      const { visible, access } = await this.loadVisibleScheduleEntries(context, filters);
      const offset = (pagination.page - 1) * pagination.limit;
      const pageRows = visible.slice(offset, offset + pagination.limit);
      const data = await Promise.all(
        pageRows.map((candidate) => this.buildScheduleEntryResult(candidate, access, context))
      );
      return { data: data.filter((entry) => entry !== null), total: visible.length };
    }

  private async loadVisibleScheduleEntries(context: ServiceContext, filters?: ScheduleEntryFilters) {
      const { knex } = await this.getKnex();
      const db = tenantDb(knex, context.tenant);
      
      let query = db.table('schedule_entries');
  
      // Apply date filters if provided
      if (filters?.start_date) {
        query = query.where('scheduled_start', '>=', filters.start_date);
      }
      if (filters?.end_date) {
        query = query.where('scheduled_end', '<=', filters.end_date);
      }
      // Date-only end_date arrives as an exclusive next-day bound (see ScheduleEntryFilters).
      if (filters?.end_before) {
        query = query.where('scheduled_end', '<', filters.end_before);
      }
      if (filters?.user_id) {
        query = db.tenantJoin(query, 'schedule_entry_assignees', 'schedule_entries.entry_id', 'schedule_entry_assignees.entry_id')
          .where('schedule_entry_assignees.user_id', filters.user_id);
      }
  
      // Visibility comes from the shared-calendar resolver: own entries,
      // shared personal calendars, group calendars, or everything for
      // user_schedule:update holders. Filtered in SQL, then masked per entry.
      const access = await resolveCalendarAccess(
        knex,
        context.tenant,
        { user_id: context.userId },
        await this.canViewAllSchedules(context)
      );
      const visibility = buildVisibilityFilter(access);
      if (visibility) {
        const visibleUserIds = visibility.userIds;
        const visibleCalendarIds = visibility.calendarIds;
        const assigneeVisibilityQuery = db.subquery('schedule_entry_assignees as sea')
          .select(knex.raw('1'))
          .whereRaw('?? = ??', ['sea.entry_id', 'schedule_entries.entry_id'])
          .whereIn('sea.user_id', visibleUserIds);
        db.tenantWhereColumn(assigneeVisibilityQuery, 'sea.tenant', 'schedule_entries.tenant');

        query = query.where(function() {
          this.whereExists(assigneeVisibilityQuery);
          if (visibleCalendarIds.length > 0) {
            this.orWhereIn('schedule_entries.calendar_id', visibleCalendarIds);
          }
        });
      }
      if (access.hiddenCalendarIds.length > 0) {
        query = query.where(function() {
          this.whereNull('schedule_entries.calendar_id')
            .orWhereNotIn('schedule_entries.calendar_id', access.hiddenCalendarIds);
        });
      }

      const entries = await query
        .select('schedule_entries.*')
        .distinct()
        .orderBy('scheduled_start')
        .orderBy('schedule_entries.entry_id');

      // Resolve assignees + access decision per entry; drop hidden entries.
      const candidates = await Promise.all(entries.map(async (entry: any) => {
        const assignedUsers = await this.getScheduleAssignees(entry.entry_id, context);
        const decision = evaluateEntryAccess(
          { ...entry, assigned_user_ids: assignedUsers.map((u: any) => u.user_id) },
          access
        );
        return decision.access === 'none' ? null : { entry, assignedUsers, decision };
      }));

      return { visible: candidates.filter((c) => c !== null) as any[], access };
    }

  private async buildScheduleEntryResult(
    { entry, assignedUsers, decision }: { entry: any; assignedUsers: any[]; decision: any },
    access: any,
    context: ServiceContext
  ): Promise<any> {
        const startTime = entry.scheduled_start ? new Date(entry.scheduled_start) : new Date();
        const endTime = entry.scheduled_end ? new Date(entry.scheduled_end) : new Date();
        const durationMs = endTime.getTime() - startTime.getTime();
        const durationHours = durationMs / (1000 * 60 * 60);
        const timing = {
          duration_hours: Math.round(durationHours * 100) / 100,
          is_current: startTime <= new Date() && endTime >= new Date(),
        };

        if (decision.access === 'busy') {
          return maskApiScheduleEntry({ ...entry, ...timing }, assignedUsers, access);
        }

        const workItem = entry.work_item_id ? await this.getWorkItemForSchedule(entry.work_item_id, entry.work_item_type, context) : null;
        return {
          ...entry,
          ...timing,
          assigned_users: assignedUsers,
          work_item: workItem,
          access: 'full',
          can_edit: decision.canEdit,
        };
    }


  async createScheduleEntry(data: CreateScheduleEntryData, context: ServiceContext): Promise<any> {
      const { knex } = await this.getKnex();
      const ScheduleEntry = (await import('@alga-psa/shared/models/scheduleEntry')).default;

      // Group calendar placement: same access path as the addScheduleEntry server action.
      // Failures throw (404/403); they never fall back to a personal entry.
      const calendarId = data.calendar_id ?? null;
      const assignedUserIds: string[] = data.assigned_user_ids || [];
      // Human-work guard: an entry with no assignee books the caller, who must be a human;
      // explicit assignees must be interactive users.
      if (assignedUserIds.length === 0) {
        await assertHumanWorkOwner(knex, context.tenant, context.userId, 'assigned_user_ids');
      } else {
        await assertHumanWorkAssignee(knex, context.tenant, assignedUserIds, { kind: 'unscoped', surface: 'schedule_entry' });
      }
      if (calendarId) {
        const access = await this.assertWritableGroupCalendar(knex, calendarId, context);
        if (assignedUserIds.some((userId) => !canAssignUser(userId, access))) {
          throw new ForbiddenError('Permission denied: Cannot assign schedules to other users');
        }
      }

      const entry = await withTransaction(knex, async (trx) => {
        // Map work_item_type to valid WorkItemType or default
        let workItemType: 'ticket' | 'project_task' | 'non_billable_category' | 'ad_hoc' | 'interaction';
        if (data.work_item_type === 'ticket' || data.work_item_type === 'project_task') {
          workItemType = data.work_item_type;
        } else {
          // Map other types to non_billable_category or ad_hoc
          workItemType = 'ad_hoc';
        }

        // Use ScheduleEntry.create() which handles ticket/task assignment notifications
        const entry = await ScheduleEntry.create(trx, context.tenant, {
          title: data.title,
          scheduled_start: new Date(data.scheduled_start),
          scheduled_end: new Date(data.scheduled_end),
          work_item_id: data.work_item_id ?? null,
          work_item_type: workItemType,
          notes: data.notes,
          is_private: data.is_private,
          is_all_day: data.is_all_day ?? false,
          recurrence_pattern: data.recurrence_pattern ? JSON.parse(data.recurrence_pattern) : null,
          assigned_user_ids: assignedUserIds,
          calendar_id: calendarId,
          status: 'scheduled'
        }, {
          assignedUserIds,
          assignedByUserId: context.userId
        });

        await stampViaPrincipalRow(trx, context, 'schedule_entries', { entry_id: entry.entry_id }, 'created_via_principal_id');

        return entry;
      });

      await publishWorkflowEvent({ eventType: 'SCHEDULE_ENTRY_CREATED', payload: buildScheduleEntryCreatedPayload({ userId: context.userId, entryId: entry.entry_id, changes: {
            after: entry,
            assignedUserIds,
          } }), ctx: { tenantId: context.tenant, actor: { actorType: 'USER', actorUserId: context.userId } } });

      // Re-fetch after commit: getScheduleEntry runs on a pooled
      // (non-transaction) connection and must read the row post-commit.
      return this.getScheduleEntry(entry.entry_id, context);
    }


  async updateScheduleEntry(id: string, data: UpdateScheduleEntryData, context: ServiceContext): Promise<any> {
      const { knex } = await this.getKnex();
      
      const result = await withTransaction(knex, async (trx) => {
        const existing = await tenantDb(trx, context.tenant).table('schedule_entries')
          .where({ entry_id: id })
          .first();
  
        if (!existing) {
          throw new NotFoundError('Schedule entry not found');
        }

        // Check permissions
        const assigneeIds = await tenantDb(trx, context.tenant).table('schedule_entry_assignees')
          .where({ entry_id: id })
          .pluck('user_id');
        // Same rule as the updateScheduleEntry server action and the REST controller.
        const access = await resolveCalendarAccess(
          trx,
          context.tenant,
          { user_id: context.userId },
          await this.canViewAllSchedules(context)
        );
        const isOwnEntry = assigneeIds.length === 1 && assigneeIds[0] === context.userId;
        if (existing.is_private && !existing.calendar_id && !isOwnEntry) {
          throw new ForbiddenError('Permission denied: Cannot update a private schedule entry');
        }
        const decision = evaluateEntryAccess({ ...existing, assigned_user_ids: assigneeIds }, access);
        if (decision.access === 'none') {
          throw new NotFoundError('Schedule entry not found');
        }
        if (!decision.canEdit) {
          throw new ForbiddenError('Permission denied: Cannot update this schedule entry');
        }
        const addedToEntry = (data.assigned_user_ids ?? []).filter((userId: string) => !assigneeIds.includes(userId));
        if (addedToEntry.some((userId: string) => !canAssignUser(userId, access))) {
          throw new ForbiddenError('Permission denied: Cannot assign schedules to other users');
        }

        // calendar_id: undefined = unchanged, null = move to the personal calendar (no target check,
        // same as the updateScheduleEntry server action; edit on the existing entry was checked above),
        // uuid = move onto that group calendar.
        // Moving onto a group calendar requires edit access there; never silently ignored.
        if (data.calendar_id && data.calendar_id !== existing.calendar_id) {
          const targetAccess = await this.assertWritableGroupCalendar(trx, data.calendar_id, context);
          const addedAssignees = (data.assigned_user_ids ?? []).filter((userId: string) => !assigneeIds.includes(userId));
          if (addedAssignees.some((userId: string) => !canAssignUser(userId, targetAccess))) {
            throw new ForbiddenError('Permission denied: Cannot assign schedules to other users');
          }
        }

        // assigned_user_ids lives in schedule_entry_assignees, not on schedule_entries.
        const { assigned_user_ids: _assignedUserIds, ...rowData } = data;
        const updateData = {
          ...rowData,
          // Group calendar entries are never private (same invariant as ScheduleEntry.create). Judged on
          // the resulting calendar, as the server action does; a move to personal (null) leaves is_private as sent.
          ...((data.calendar_id !== undefined ? data.calendar_id : existing.calendar_id) ? { is_private: false } : {}),
          updated_at: new Date()
        };

        const { validateAllDayInterval } = await import('@alga-psa/shared/models/scheduleEntry');
        validateAllDayInterval({
          is_all_day: data.is_all_day ?? existing.is_all_day,
          scheduled_start: data.scheduled_start === undefined ? existing.scheduled_start : new Date(data.scheduled_start),
          scheduled_end: data.scheduled_end === undefined ? existing.scheduled_end : new Date(data.scheduled_end),
        });

        await tenantDb(trx, context.tenant).table('schedule_entries')
          .where({ entry_id: id })
          .update(updateData);
  
        // Update assignees if provided
        if (data.assigned_user_ids !== undefined) {
          // Human-work guard: validate only assignees this write adds (legacy ones are kept).
          await assertHumanWorkAssignee(trx, context.tenant, addedToEntry, { kind: 'unscoped', surface: 'schedule_entry' });

          await tenantDb(trx, context.tenant).table('schedule_entry_assignees')
            .where({ entry_id: id })
            .del();
  
          if (data.assigned_user_ids.length > 0) {
            const assigneeData = data.assigned_user_ids.map((userId: string) => ({
              entry_id: id,
              user_id: userId,
              tenant: context.tenant
            }));
  
            await tenantDb(trx, context.tenant).table('schedule_entry_assignees').insert(assigneeData);
          }
        }

        const updated = await tenantDb(trx, context.tenant).table('schedule_entries')
          .where({ entry_id: id })
          .first();

        const finalAssigneeIds: string[] = data.assigned_user_ids !== undefined
          ? data.assigned_user_ids
          : assigneeIds;

        return {
          existing,
          updated,
          beforeAssigneeIds: assigneeIds as string[],
          afterAssigneeIds: finalAssigneeIds,
        };
      });

      await publishWorkflowEvent({ eventType: 'SCHEDULE_ENTRY_UPDATED', payload: buildScheduleEntryUpdatedPayload({ userId: context.userId, entryId: id, changes: {
            before: this.scheduleEntryEventSnapshot(result.existing, result.beforeAssigneeIds),
            after: this.scheduleEntryEventSnapshot(result.updated, result.afterAssigneeIds),
          } }), ctx: { tenantId: context.tenant, actor: { actorType: 'USER', actorUserId: context.userId } } });

      // Re-fetch after commit: getScheduleEntry runs on a pooled
      // (non-transaction) connection and must read the row post-commit.
      return this.getScheduleEntry(id, context);
    }


  /**
   * Calendars visible to the caller (GET /api/v1/calendars). Visibility is the same helper the
   * getCalendarsVisibleToMe server action uses, with canViewAll = the caller's user_schedule:update.
   */
  async listCalendars(
    context: ServiceContext,
    filters: { type?: 'personal' | 'group'; include_archived?: boolean } = {}
  ): Promise<CalendarResponse[]> {
    const { knex } = await this.getKnex();
    const canViewAll = await this.canViewAllSchedules(context);
    const visible = await loadVisibleCalendars(knex, context.tenant, { user_id: context.userId }, canViewAll);

    const toItem = (calendar: IVisibleCalendar): CalendarResponse => ({
      calendar_id: calendar.calendar_id,
      name: calendar.name,
      calendar_type: calendar.calendar_type,
      owner_user_id: calendar.owner_user_id,
      access_level: calendar.access_level,
      can_edit: levelAtLeast(calendar.access_level, 'edit'),
      is_archived: !!calendar.is_archived,
    });

    return [visible.me, ...visible.people, ...visible.groups]
      .map(toItem)
      .filter((item) => !filters.type || item.calendar_type === filters.type)
      .filter((item) => filters.include_archived || !item.is_archived);
  }

  async deleteScheduleEntry(id: string, context: ServiceContext): Promise<void> {
      const { knex } = await this.getKnex();
      
      const existing = await withTransaction(knex, async (trx) => {
        const existing = await tenantDb(trx, context.tenant).table('schedule_entries')
          .where({ entry_id: id })
          .first();
  
        if (!existing) {
          throw new NotFoundError('Schedule entry not found');
        }

        // Check permissions
        const assigneeIds = await tenantDb(trx, context.tenant).table('schedule_entry_assignees')
          .where({ entry_id: id })
          .pluck('user_id');
        // Same rule as the deleteScheduleEntry server action (which checks plain is_private).
        const isOwnEntry = assigneeIds.length === 1 && assigneeIds[0] === context.userId;
        if (existing.is_private && !isOwnEntry) {
          throw new ForbiddenError('Permission denied: Cannot delete a private schedule entry');
        }
        const access = await resolveCalendarAccess(
          trx,
          context.tenant,
          { user_id: context.userId },
          await this.canViewAllSchedules(context)
        );
        const decision = evaluateEntryAccess({ ...existing, assigned_user_ids: assigneeIds }, access);
        if (decision.access === 'none') {
          throw new NotFoundError('Schedule entry not found');
        }
        if (!decision.canEdit) {
          throw new ForbiddenError('Permission denied: Cannot delete this schedule entry');
        }

        await tenantDb(trx, context.tenant).table('schedule_entries')
          .where({ entry_id: id })
          .del();

        return existing;
      });

      await publishWorkflowEvent({ eventType: 'SCHEDULE_ENTRY_DELETED', payload: buildScheduleEntryDeletedPayload({ userId: context.userId, entryId: id, changes: {
            before: existing,
          } }), ctx: { tenantId: context.tenant, actor: { actorType: 'USER', actorUserId: context.userId } } });
    }


  // Search and statistics
  async search(searchData: TimeSheetSearchData, context: ServiceContext): Promise<any[]> {
    // Resolve authorization before provider selection; both read paths use this boundary.
    const readScope = await this.resolveTimeSheetReadScope(context);
    const delegated = await delegateRest({ tenant: context.tenant, userId: context.userId }, 'sheets', 'search', [searchData, context], async () => readScope);
    if (delegated.handled) {
      const query = (searchData.query ?? '').toLocaleLowerCase();
      return (delegated.value as any[])
        .filter((row) => {
          if (query && !String(row.user_name ?? '').toLocaleLowerCase().includes(query)) return false;
          if (searchData.approval_statuses?.length && !searchData.approval_statuses.includes(row.approval_status)) return false;
          if (searchData.user_ids?.length && !searchData.user_ids.includes(row.user_id)) return false;
          if (searchData.period_ids?.length && !searchData.period_ids.includes(row.period_id)) return false;
          if (searchData.date_from) {
            if (row.period_start == null || formatDbDate(row.period_start) < searchData.date_from) return false;
          }
          if (searchData.date_to) {
            if (row.period_end == null || formatDbDate(row.period_end) > searchData.date_to) return false;
          }
          return true;
        })
        .slice(0, searchData.limit || 25)
        .map((row) => searchData.include_entries
          ? row
          : (({ time_entries: _entries, entries: _sheetEntries, comments: _comments, summary: _summary, ...sheet }) => sheet)(row));
    }
      const { knex } = await this.getKnex();
      const db = tenantDb(knex, context.tenant);
      const tableName = this.tableName; // Capture tableName to use in callbacks
      
      const query = this.buildTenantScopedQuery(knex, context);
      this.applyTimeSheetReadScope(query, readScope);
  
      const fields = searchData.fields && searchData.fields.length > 0 ? searchData.fields : ['user_name', 'note'];
      const pattern = `%${searchData.query}%`;
      const noteMatches = tenantDb(knex, context.tenant).table('time_sheet_notes')
        .where('time_sheet_notes.time_sheet_id', knex.raw(`${tableName}.id`))
        .where('time_sheet_notes.note', 'ilike', pattern)
        .select(knex.raw('1'));
      db.tenantJoin(query, 'users', 'time_sheets.user_id', 'users.user_id', { type: 'left' });
      query.where(function() {
        for (const field of fields) {
          if (field === 'user_name') this.orWhere(knex.raw(`CONCAT(users.first_name, ' ', users.last_name)`), 'ilike', pattern);
          else if (field === 'note') this.orWhereExists(noteMatches);
        }
      });
      // Apply filters
      if (searchData.approval_statuses && searchData.approval_statuses.length > 0) {
        query.whereIn(`${tableName}.approval_status`, searchData.approval_statuses);
      }
      if (searchData.user_ids && searchData.user_ids.length > 0) {
        query.whereIn(`${tableName}.user_id`, searchData.user_ids);
      }
      if (searchData.period_ids && searchData.period_ids.length > 0) {
        query.whereIn(`${tableName}.period_id`, searchData.period_ids);
      }
      if (searchData.date_from) {
        db.tenantJoin(query, 'time_periods', 'time_sheets.period_id', 'time_periods.period_id')
          .where('time_periods.start_date', '>=', searchData.date_from);
      }
      if (searchData.date_to) {
        if (!query.toString().includes('time_periods')) {
          db.tenantJoin(query, 'time_periods', 'time_sheets.period_id', 'time_periods.period_id');
        }
        query.where('time_periods.end_date', '<=', searchData.date_to);
      }
  
      query.select(
          `${tableName}.tenant`,
          `${tableName}.id`,
          `${tableName}.user_id`,
          `${tableName}.period_id`,
          `${tableName}.approval_status`,
          `${tableName}.submitted_at`,
          `${tableName}.approved_at`,
          `${tableName}.approved_by`,
          `${tableName}.reversal_reason`,
          `${tableName}.reversed_at`,
          `${tableName}.reversed_by`,
          knex.raw(`CONCAT(users.first_name, ' ', users.last_name) as user_name`)
        )
        .limit(searchData.limit || 25);
  
      const timeSheets = (await query).map((row: any) => this.toApiTimeSheetRow(row));
  
      // Include entries if requested
      if (searchData.include_entries) {
        return Promise.all(timeSheets.map(async timeSheet => ({
          ...timeSheet,
          time_entries: await this.getTimeSheetEntries(timeSheet.id, context)
        })));
      }
  
      return timeSheets;
    }



  /**
   * Every time sheet matching the export filters — no pagination. Export is an offline dump,
   * so the caller gets the whole result set rather than page 1 of list().
   */
  // LEVERAGE: pattern time-sheet-list-query — list(), search() and exportTimeSheets() each rebuild the same
  // joins + computed-hours select over time_sheets; a shared query builder is missing below this layer.
  async exportTimeSheets(params: TimeSheetExportQuery, context: ServiceContext): Promise<any[]> {
      // Resolve authorization before provider selection; native and registered-source exports share it.
      const readScope = await this.resolveTimeSheetReadScope(context);
      const delegated = await delegateRest({ tenant: context.tenant, userId: context.userId }, 'sheets', 'exportTimeSheets', [params, context], async () => readScope);
      if (delegated.handled) {
        const dateOf = (value: unknown) => (value instanceof Date ? value.toISOString() : String(value ?? '')).slice(0, 10);
        const rows = (delegated.value as any[]).filter((row) => {
          if (params.approval_statuses?.length && !params.approval_statuses.includes(row.approval_status)) return false;
          if (params.user_ids?.length && !params.user_ids.includes(row.user_id)) return false;
          if (params.period_ids?.length && !params.period_ids.includes(row.period_id)) return false;
          if (params.date_from && (row.period_start == null || dateOf(row.period_start) < params.date_from.slice(0, 10))) return false;
          if (params.date_to && (row.period_end == null || dateOf(row.period_end) > params.date_to.slice(0, 10))) return false;
          return true;
        }).map((row) => {
          const { time_entries, comments, ...base } = row;
          return {
            ...base,
            ...(params.include_time_entries ? { time_entries: time_entries ?? [] } : {}),
            ...(params.include_comments ? { comments: comments ?? [] } : {}),
          };
        });
        return this.projectExportFields(rows, params.fields);
      }
      const { knex } = await this.getKnex();
      const db = tenantDb(knex, context.tenant);
      const tableName = this.tableName;
      const entryScope = await resolveTimeEntryReadScope(knex, context.tenant, subjectFromServiceContext(context));

      const query = this.buildTenantScopedQuery(knex, context);
      this.applyTimeSheetReadScope(query, readScope);

      if (params.approval_statuses && params.approval_statuses.length > 0) {
        query.whereIn(`${tableName}.approval_status`, params.approval_statuses);
      }
      if (params.user_ids && params.user_ids.length > 0) {
        query.whereIn(`${tableName}.user_id`, params.user_ids);
      }
      if (params.period_ids && params.period_ids.length > 0) {
        query.whereIn(`${tableName}.period_id`, params.period_ids);
      }

      db.tenantJoin(query, 'users', 'time_sheets.user_id', 'users.user_id', { type: 'left' });
      db.tenantJoin(query, 'users as approvers', 'time_sheets.approved_by', 'approvers.user_id', { type: 'left' });
      db.tenantJoin(query, 'time_periods', 'time_sheets.period_id', 'time_periods.period_id', { type: 'left' });

      if (params.date_from) {
        query.where('time_periods.start_date', '>=', params.date_from);
      }
      if (params.date_to) {
        query.where('time_periods.end_date', '<=', params.date_to);
      }

      // One correlated scalar subquery per aggregate (each selects exactly one column).
      const entryAggregate = (expression: string) => {
        const aggregate = tenantDb(knex, context.tenant).table('time_entries')
          .where('time_entries.time_sheet_id', knex.raw(`${tableName}.id`));
        entryScope.apply(aggregate);
        return aggregate.select(knex.raw(expression)).toQuery();
      };

      query.select(
          `${tableName}.*`,
          knex.raw(`CONCAT(users.first_name, ' ', users.last_name) as user_name`),
          knex.raw(`CONCAT(approvers.first_name, ' ', approvers.last_name) as approver_name`),
          'time_periods.start_date as period_start',
          'time_periods.end_date as period_end',
          knex.raw(`(${entryAggregate('SUM(billable_duration) / 60.0')}) as total_hours`),
          knex.raw(`(${entryAggregate('SUM(CASE WHEN billable_duration > 0 THEN billable_duration ELSE 0 END) / 60.0')}) as billable_hours`),
          knex.raw(`(${entryAggregate('COUNT(*)')}) as entry_count`)
      );
      query.orderBy('time_periods.start_date', 'desc').orderBy(`${tableName}.id`, 'asc');

      const rows = (await query).map((row: any) => this.toApiTimeSheetRow(row));

      if (!params.include_time_entries && !params.include_comments) {
        return this.projectExportFields(rows, params.fields);
      }
      const expandedRows = await Promise.all(rows.map(async (row: any) => ({
        ...row,
        ...(params.include_time_entries ? { time_entries: await this.getTimeSheetEntries(row.id, context) } : {}),
        ...(params.include_comments ? { comments: await this.getTimeSheetComments(row.id, context) } : {})
      })));
      return this.projectExportFields(expandedRows, params.fields);
    }

  private projectExportFields(rows: any[], fields?: string[]): any[] {
    if (!fields?.length) return rows;
    return rows.map((row) => Object.fromEntries(fields.filter((field) => Object.hasOwn(row, field)).map((field) => [field, row[field]])));
  }

  async getStatistics(context: ServiceContext, filters?: TimeSheetFilterData): Promise<any> {
    // Resolve authorization before provider selection; both read paths use this boundary.
    const readScope = await this.resolveTimeSheetReadScope(context);
    const delegated = await delegateRest({ tenant: context.tenant, userId: context.userId }, 'sheets', 'getStatistics', [context, filters], async () => readScope);
    if (delegated.handled) {
      const rows = (delegated.value as any[]).filter((row) => {
        if (filters?.user_id && row.user_id !== filters.user_id) return false;
        if (filters?.period_id && row.period_id !== filters.period_id) return false;
        if (filters?.approval_status && row.approval_status !== filters.approval_status) return false;
        return true;
      });
      return {
        total_time_sheets: rows.length,
        total_hours: rows.reduce((total, row) => total + Number(row.total_hours ?? row.hours ?? 0), 0),
        pending_approval: rows.filter((row) => row.approval_status === 'SUBMITTED').length,
        approved_this_period: rows.filter((row) => row.approval_status === 'APPROVED').length,
      };
    }
    // Implementation would return comprehensive time sheet statistics
    // Similar to other statistics methods in the pattern
    return {
      total_time_sheets: 0,
      pending_approval: 0,
      approved_this_period: 0,
      // ... other stats
    };
  }

  // Helper methods
  private async hasTimeEntries(timeSheetId: string, context: ServiceContext): Promise<boolean> {
      const { knex } = await this.getKnex();
      
      const entry = await tenantDb(knex, context.tenant).table('time_entries')
        .where({ time_sheet_id: timeSheetId })
        .first();
      return !!entry;
    }


  /** Resolve the one shared subject boundary used by native and registered-source reads. */
  private async resolveTimeSheetReadScope(
    context: ServiceContext,
    db?: Knex | Knex.Transaction,
  ): Promise<TimeSheetReadScope> {
    const knex = db ?? (await this.getKnex()).knex;
    if (context.user && context.user.user_id === context.userId &&
        await hasPermission(context.user, 'time_sheet', 'read_all', knex)) {
      return Object.freeze({ tenant: context.tenant, actorUserId: context.userId, subjectUserIds: null });
    }

    const ownerIds = new Set<string>([context.userId]);
    if (context.user && context.user.user_id === context.userId &&
        await hasPermission(context.user, 'time_sheet', 'approve', knex)) {
      const managedIds = await runWithTenant(context.tenant, () => resolveManagedSubjectUserIds(knex, context.tenant, subjectFromServiceContext(context) as any));
      const authorizedManagedIds = await runWithTenant(context.tenant, () => Promise.all(managedIds.map(async (userId) => {
        try {
          await assertCanActOnBehalf(subjectFromServiceContext(context) as any, context.tenant, userId, knex);
          return userId;
        } catch {
          return null;
        }
      })));
      for (const userId of authorizedManagedIds) {
        if (userId) ownerIds.add(userId);
      }
    }

    return Object.freeze({
      tenant: context.tenant,
      actorUserId: context.userId,
      subjectUserIds: Object.freeze(Array.from(ownerIds)),
    });
  }

  /** Apply the shared owner/delegate/read_all scope before counting, paging, or aggregation. */
  private async authorizeTimeSheetRead(query: any, context: ServiceContext, db: Knex | Knex.Transaction): Promise<void> {
    this.applyTimeSheetReadScope(query, await this.resolveTimeSheetReadScope(context, db));
  }

  private applyTimeSheetReadScope(query: any, scope: TimeSheetReadScope): void {
    if (scope.subjectUserIds !== null) query.whereIn('time_sheets.user_id', scope.subjectUserIds);
  }

  private async getSheetForUpdate(trx: Knex.Transaction, id: string, context: ServiceContext): Promise<any | null> {
    const query = tenantDb(trx, context.tenant).table('time_sheets').where({ id }).forUpdate();
    await this.authorizeTimeSheetRead(query, context, trx);
    return (await query.first()) ?? null;
  }

  /** REST RBAC for a time_sheet action: the principal's own permission and, when acting through a service principal, the principal's too. */
  private async hasTimeSheetPermission(
    context: ServiceContext,
    action: 'manage' | 'approve' | 'submit' | 'reverse',
    db?: Knex | Knex.Transaction,
  ): Promise<boolean> {
    if (!context.user) return false;
    return hasApiContextPermission(context, 'time_sheet', action, db ?? (await this.getKnex()).knex);
  }

  private async canManageTimeSheets(context: ServiceContext, db?: Knex | Knex.Transaction): Promise<boolean> {
    // 'manage' ("Administer timesheets on behalf of other users", catalog.cjs) -- NOT 'update', which every default
    // Technician holds and which only authorises acting on one's own sheet.
    return this.hasTimeSheetPermission(context, 'manage', db);
  }

  private async canApproveTimeSheets(context: ServiceContext, db?: Knex | Knex.Transaction): Promise<boolean> {
    return this.hasTimeSheetPermission(context, 'approve', db);
  }

  private async canSubmitTimeSheets(context: ServiceContext, db?: Knex | Knex.Transaction): Promise<boolean> {
    return this.hasTimeSheetPermission(context, 'submit', db);
  }

  private async canReverseTimeSheets(context: ServiceContext, db?: Knex | Knex.Transaction): Promise<boolean> {
    return this.hasTimeSheetPermission(context, 'reverse', db);
  }

  /**
   * Resolve the caller's calendar access and require an editable, non-archived group calendar.
   * 404 when the calendar is unavailable to the caller (missing, other tenant, personal, archived,
   * or not visible to them); 403 when they can see it but lack edit access.
   */
  private async assertWritableGroupCalendar(
    knexOrTrx: Knex | Knex.Transaction,
    calendarId: string,
    context: ServiceContext
  ): Promise<CalendarAccess> {
    const access = await resolveCalendarAccess(
      knexOrTrx,
      context.tenant,
      { user_id: context.userId },
      await this.canViewAllSchedules(context)
    );
    const error = await assertEditableGroupCalendar(knexOrTrx, context.tenant, calendarId, access);
    if (error) {
      // A group calendar the caller has some access to (but not edit) is a 403; one they cannot
      // see at all must be indistinguishable from a missing/other-tenant calendar (404).
      if (access.groupLevels.has(calendarId) && error.startsWith('Permission denied')) {
        throw new ForbiddenError(error);
      }
      throw new NotFoundError('The selected calendar is not available.');
    }
    return access;
  }

  /**
   * Same before/after shape the scheduleActions server action publishes (camelCase, with
   * assignedUserIds), which the calendar sync subscriber reads to decide per-user sync.
   */
  // LEVERAGE: pattern schedule-entry-event-snapshot — duplicates sanitizeScheduleEntryForEvent in scheduleActions.ts
  private scheduleEntryEventSnapshot(entry: any, assignedUserIds: string[]) {
    if (!entry) return undefined;
    const toIso = (value: unknown): string | null => {
      if (!value) return null;
      const date = value instanceof Date ? value : new Date(value as string);
      return Number.isNaN(date.getTime()) ? null : date.toISOString();
    };
    return {
      id: entry.entry_id,
      title: entry.title,
      scheduledStart: toIso(entry.scheduled_start),
      scheduledEnd: toIso(entry.scheduled_end),
      status: entry.status,
      workItemId: entry.work_item_id,
      workItemType: entry.work_item_type,
      isRecurring: entry.is_recurring,
      recurrencePattern: entry.recurrence_pattern,
      assignedUserIds,
      isPrivate: entry.is_private,
    };
  }

  private async canViewAllSchedules(context: ServiceContext): Promise<boolean> {
    if (!context.user) return false;
    const { knex } = await this.getKnex();
    return hasApiContextPermission(context, 'user_schedule', 'update', knex);
  }

  private async canManageSchedules(context: ServiceContext, action: 'update' | 'delete' = 'update'): Promise<boolean> {
    if (!context.user) return false;
    const { knex } = await this.getKnex();
    return hasApiContextPermission(context, 'user_schedule', action, knex);
  }

  private async getTimeSheetUser(userId: string, context: ServiceContext): Promise<any> {
      const { knex } = await this.getKnex();
      
      return tenantDb(knex, context.tenant).table('users')
        .where({ user_id: userId })
        .select('user_id', 'first_name', 'last_name', 'email')
        .first();
    }


  async getTimeSheetEntries(timeSheetId: string, context: ServiceContext): Promise<any[]> {
    // Resolve authorization before provider selection; both read paths use this boundary.
    const readScope = await this.resolveTimeSheetReadScope(context);
    const delegated = await delegateRest({ tenant: context.tenant, userId: context.userId }, 'sheets', 'getTimeSheetEntries', [timeSheetId, context], async () => readScope);
    if (delegated.handled) {
      const sheet = (delegated.value as any[]).find((row) => row.id === timeSheetId);
      return sheet ? (sheet.time_entries ?? sheet.entries ?? []) : [];
    }
      const { knex } = await this.getKnex();
      const visibleSheet = this.buildTenantScopedQuery(knex, context).where('time_sheets.id', timeSheetId);
      this.applyTimeSheetReadScope(visibleSheet, readScope);
      const authorizedSheet = await visibleSheet.first('time_sheets.user_id');
      if (!authorizedSheet) return [];
      
      // work_date is a DATE column; node-pg would turn it into a JS Date (serialized as an
      // ISO datetime), so format it in SQL. The later alias overrides the `*` value.
      const entriesQuery = tenantDb(knex, context.tenant).table('time_entries')
        .where({ time_sheet_id: timeSheetId, user_id: authorizedSheet.user_id });
      (await resolveTimeEntryReadScope(knex, context.tenant, subjectFromServiceContext(context))).apply(entriesQuery);
      return entriesQuery
        .select('time_entries.*', knex.raw("to_char(work_date, 'YYYY-MM-DD') as work_date"))
        .orderBy('start_time');
    }


  async getTimeSheetSummary(timeSheetId: string, context: ServiceContext): Promise<any> {
    // Resolve authorization before provider selection; both read paths use this boundary.
    const readScope = await this.resolveTimeSheetReadScope(context);
    const delegated = await delegateRest({ tenant: context.tenant, userId: context.userId }, 'sheets', 'getTimeSheetSummary', [timeSheetId, context], async () => readScope);
    if (delegated.handled) {
      const sheet = (delegated.value as any[]).find((row) => row.id === timeSheetId);
      return sheet ? (sheet.summary ?? null) : null;
    }
      const { knex } = await this.getKnex();
      const visibleSheet = this.buildTenantScopedQuery(knex, context).where('time_sheets.id', timeSheetId);
      this.applyTimeSheetReadScope(visibleSheet, readScope);
      const authorizedSheet = await visibleSheet.first('time_sheets.user_id');
      if (!authorizedSheet) return null;
      
      // worked_minutes is the real duration (end - start); billable_duration is the billed
      // subset in minutes, so non-billable hours are the difference. Billable minutes are
      // clamped to the entry's worked minutes (an entry with NULL start_time/end_time has 0
      // worked minutes but may still carry a billable_duration), so billable <= total and
      // non-billable >= 0 always hold.
      const summaryQuery = tenantDb(knex, context.tenant).table('time_entries')
        .where({ time_sheet_id: timeSheetId, user_id: authorizedSheet.user_id });
      (await resolveTimeEntryReadScope(knex, context.tenant, subjectFromServiceContext(context))).apply(summaryQuery);
      const rows = await summaryQuery
        .select([
          knex.raw("COALESCE(work_item_type, 'unknown') as work_item_type"),
          knex.raw("to_char(work_date, 'YYYY-MM-DD') as work_date"),
          knex.raw('COALESCE(EXTRACT(EPOCH FROM (end_time - start_time)) / 60.0, 0) as worked_minutes'),
          knex.raw(
            'LEAST(COALESCE(billable_duration, 0), COALESCE(EXTRACT(EPOCH FROM (end_time - start_time)) / 60.0, 0)) as billable_minutes'
          )
        ]) as any[];

      let workedMinutes = 0;
      let billableMinutes = 0;
      const entriesByType: Record<string, number> = {};
      const entriesByDay: Record<string, number> = {};
      for (const row of rows) {
        const worked = Number(row.worked_minutes);
        workedMinutes += worked;
        billableMinutes += Number(row.billable_minutes);
        entriesByType[row.work_item_type] = (entriesByType[row.work_item_type] ?? 0) + worked / 60;
        entriesByDay[row.work_date] = (entriesByDay[row.work_date] ?? 0) + worked / 60;
      }

      const totalHours = workedMinutes / 60;
      const billableHours = billableMinutes / 60;
  
      return {
        total_hours: totalHours,
        billable_hours: billableHours,
        non_billable_hours: totalHours - billableHours,
        entries_by_type: entriesByType,
        entries_by_day: entriesByDay,
        approval_ready: rows.length > 0
      };
    }



  async getScheduleEntry(id: string, context: ServiceContext): Promise<any> {
      const { knex } = await this.getKnex();
      
      const entry = await tenantDb(knex, context.tenant).table('schedule_entries')
        .where({ entry_id: id })
        .first();
  
      if (!entry) return null;
  
      const assignedUsers = await this.getScheduleAssignees(id, context);

      // Internal callers (e.g. update/delete permission lookups) pass no user;
      // REST reads always carry one and go through the shared-calendar resolver.
      if (context.user) {
        const access = await resolveCalendarAccess(
          knex,
          context.tenant,
          { user_id: context.userId },
          await this.canViewAllSchedules(context)
        );
        const decision = evaluateEntryAccess(
          { ...entry, assigned_user_ids: assignedUsers.map((u: any) => u.user_id) },
          access
        );
        if (decision.access === 'none') return null;
        if (decision.access === 'busy') {
          return maskApiScheduleEntry(entry, assignedUsers, access);
        }
        const workItem = entry.work_item_id ? await this.getWorkItemForSchedule(entry.work_item_id, entry.work_item_type, context) : null;
        return {
          ...entry,
          assigned_users: assignedUsers,
          work_item: workItem,
          access: 'full',
          can_edit: decision.canEdit,
        };
      }

      const workItem = entry.work_item_id ? await this.getWorkItemForSchedule(entry.work_item_id, entry.work_item_type, context) : null;
  
      return {
        ...entry,
        assigned_users: assignedUsers,
        work_item: workItem
      };
    }


  /**
   * Raw entry plus assigned_user_ids, for authorization only. getScheduleEntry cannot be used
   * for that: it returns null/masked data for viewers without full access and exposes
   * assigned_users, not the assigned_user_ids evaluateEntryAccess reads.
   */
  async getScheduleEntryForAccess(id: string, context: ServiceContext): Promise<any | null> {
      const { knex } = await this.getKnex();
      const db = tenantDb(knex, context.tenant);
      const entry = await db.table('schedule_entries').where({ entry_id: id }).first();
      if (!entry) return null;
      const assigned_user_ids: string[] = await db.table('schedule_entry_assignees')
        .where({ entry_id: id })
        .pluck('user_id');
      return { ...entry, assigned_user_ids };
    }

  private async getScheduleAssignees(entryId: string, context: ServiceContext): Promise<any[]> {
      const { knex } = await this.getKnex();
      const db = tenantDb(knex, context.tenant);
      const query = db.table('schedule_entry_assignees');
      
      db.tenantJoin(query, 'users', 'schedule_entry_assignees.user_id', 'users.user_id');

      return query
        .where({ 'schedule_entry_assignees.entry_id': entryId })
        .select('users.user_id', 'users.first_name', 'users.last_name', 'users.email');
    }


  private async getWorkItemForSchedule(workItemId: string, workItemType: string, context: ServiceContext): Promise<any> {
    // Similar to TimeEntryService implementation
    return { id: workItemId, title: 'Unknown Work Item', type: workItemType };
  }
}

/**
 * Busy view of a schedule entry for REST responses: timing only, with
 * assignees narrowed to calendars the viewer can see.
 */
function maskApiScheduleEntry(entry: any, assignedUsers: any[], access: CalendarAccess): any {
  return {
    ...entry,
    title: 'Busy',
    notes: '',
    work_item_id: null,
    work_item_type: 'ad_hoc',
    work_item: null,
    recurrence_pattern: null,
    assigned_users: assignedUsers.filter(
      (u: any) => u.user_id === access.viewerUserId || access.canViewAll || access.userLevels.has(u.user_id)
    ),
    access: 'busy',
    can_edit: false,
  };
}
