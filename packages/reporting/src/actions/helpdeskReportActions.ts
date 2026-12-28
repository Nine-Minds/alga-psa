'use server';

import { createTicketAuthorizationContext, toTicketAuthorizationRecord, type TicketRecordRow } from '@alga-psa/authorization/ticketRecordAuthorization';
import { RequestLocalAuthorizationCache } from '@alga-psa/authorization/kernel';
import { probeTenantAuthorizationScope } from '@alga-psa/authorization/subject';
import { projectReadableRecord } from '@alga-psa/authorization/recordProjection';
import { withAuth } from '@alga-psa/auth';
import { getReportExecutionClock } from '../lib/reportExecutionClock';
import { createTenantKnex, localDateForInstant, resolveEffectiveTimeZone } from '@alga-psa/db';
import { clientScopedTenantDb } from '../lib/reports/clientScope';
import { assertReportAccess, resolveRosterScope, type RosterScope } from '../catalog/assertReportAccess';
import type { ReportRosterScope } from '../catalog/reportCatalog';
import type { IUserWithRoles } from '@alga-psa/types';
import type { Knex } from 'knex';
import {
  reportingActionErrorFrom,
  type ReportingActionError,
} from './report-actions/reportingActionErrors';
import type { WorkScheduleDay } from '@alga-psa/core/workSchedule';
import {
  buildEmployeeUtilizationReport,
  type EmployeeUtilizationInputRow,
  type EmployeeUtilizationReport,
} from './employeeUtilization';
import {
  clampReportRangeToToday,
  dayRangeConditionSql,
  rangeConditionSql,
  resolveReportRange,
  type ReportDateRange,
  type ReportRangeInput,
  type ResolvedReportRange,
} from './reportRange';

export type { EmployeeUtilizationReport } from './employeeUtilization';
export type { ReportDateRange, ReportRangeDays, ReportRangeInput } from './reportRange';

export interface ReportBucket {
  label: string;
  labelKey?: string;
  count: number;
}

/** Window a report covered: a preset day count, plus the custom bounds when one was picked. */
export interface ReportRangeEcho {
  rangeDays: number;
  range: ReportDateRange | null;
}

export interface TicketWorkloadReport extends ReportRangeEcho {
  summary: {
    created: number;
    closed: number;
    open: number;
    awaitingCustomer: number;
    awaitingInternal: number;
  };
  byStatus: ReportBucket[];
  byPriority: ReportBucket[];
  byAssignee: ReportBucket[];
}

export interface TicketAgingReport extends ReportRangeEcho {
  summary: {
    open: number;
    under2Days: number;
    days2To7: number;
    days8To30: number;
    over30Days: number;
  };
  byAge: ReportBucket[];
  byResponseState: ReportBucket[];
  oldestOpenTickets: Array<{
    ticketId: string;
    ticketNumber?: string;
    title?: string;
    clientName?: string;
    enteredAt?: string;
    ageDays?: number;
  }>;
}

export interface EmailChannelHealthReport extends ReportRangeEcho {
  summary: {
    totalChannels: number;
    activeChannels: number;
    healthyChannels: number;
    problemChannels: number;
    processedEmails: number;
    ticketsCreated: number;
    failedEmails: number;
    avgProcessingMinutes: number | null;
    avgTicketCreationMinutes: number | null;
  };
  byStatus: ReportBucket[];
  channels: Array<{
    providerId: string;
    providerName: string;
    mailbox: string;
    providerType: string;
    isActive: boolean;
    status: string;
    processedEmails: number;
    ticketsCreated: number;
    failedEmails: number;
    avgTicketCreationMinutes: number | null;
    lastSyncAt: string;
  }>;
}

/**
 * Whose work the figures cover, when the caller may not see everyone's time.
 *
 * Echoed so the hub can mark a narrowed report as narrowed. `managed` matters as much as `self`: a
 * manager's team throughput is not the tenant's, and an unmarked summary would read as if it were.
 */
export interface RosterScopeEcho {
  rosterScope: ReportRosterScope;
}

export interface TimeUtilizationReport extends ReportRangeEcho, RosterScopeEcho {
  summary: {
    totalHours: number;
    billableHours: number;
    nonBillableHours: number;
    billablePercent: number;
    entries: number;
  };
  byUser: Array<{
    userId: string;
    name: string;
    nameKey?: string;
    totalHours: number;
    billableHours: number;
    entries: number;
  }>;
  byService: ReportBucket[];
  byWorkType: ReportBucket[];
}

export interface TeamPerformanceReport extends ReportRangeEcho, RosterScopeEcho {
  summary: {
    createdTickets: number;
    closedTickets: number;
    openAssignedTickets: number;
    activeAssignees: number;
    avgResolutionHours: number | null;
  };
  byAssignee: Array<{
    userId: string;
    name: string;
    nameKey?: string;
    createdTickets: number;
    closedTickets: number;
    openTickets: number;
    avgResolutionHours: number | null;
  }>;
  openByAssignee: ReportBucket[];
  closedByAssignee: ReportBucket[];
}

/** Narrow a query to the resolved window: a rolling preset, or both custom bounds. */
function withinRange(
  query: Knex.QueryBuilder,
  column: string,
  reportWindow: ResolvedReportRange,
  timeZone: string,
): Knex.QueryBuilder {
  const { sql, bindings } = rangeConditionSql(column, reportWindow, timeZone);
  return query.whereRaw(sql, bindings);
}

/**
 * Narrow time entries by their own calendar day (`work_date`) for a custom
 * window, so Time Utilization counts the same entries as Employee Utilization
 * over the same dates. Presets keep the rolling `start_time` window.
 */
function withinWorkDays(
  query: Knex.QueryBuilder,
  alias: string,
  reportWindow: ResolvedReportRange,
): Knex.QueryBuilder {
  const prefix = alias ? `${alias}.` : '';
  const { sql, bindings } = dayRangeConditionSql(`${prefix}work_date`, `${prefix}start_time`, reportWindow);
  return query.whereRaw(sql, bindings);
}

/**
 * Pin a custom window to the viewer's calendar: its days are days in the
 * viewer's effective timezone (user, then tenant, then UTC), and it ends no
 * later than today there, so the window the report echoes is the one its data
 * covers. A window that starts after today is refused. Presets stay rolling
 * windows and need neither.
 */
async function windowForViewer(
  knex: Knex,
  tenant: string,
  user: IUserWithRoles,
  requested: ResolvedReportRange,
): Promise<{ reportWindow: ResolvedReportRange; timeZone: string }> {
  if (!requested.range) return { reportWindow: requested, timeZone: 'UTC' };
  const executionClock = getReportExecutionClock(tenant);
  const timeZone = executionClock?.timeZone ?? requested.range.timeZone ?? await resolveEffectiveTimeZone(knex, tenant, user.user_id);
  const today = executionClock?.today ?? localDateForInstant(new Date(), timeZone).toString();
  return { reportWindow: clampReportRangeToToday(requested, today), timeZone };
}

function toCount(value: unknown): number {
  return Number(value ?? 0) || 0;
}

function toIsoString(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  return typeof value === 'string' ? value : '';
}

function toNullableNumber(value: unknown): number | null {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function minutesToHours(value: unknown): number {
  return Math.round(((Number(value ?? 0) || 0) / 60) * 10) / 10;
}

/**
 * A `roster-or-self` report limited to the people whose time the caller may see: everyone for a
 * tenant-wide approver, the people they manage for a team approver, and only themselves for anyone
 * else — rather than handing the whole roster's hours to anyone holding `reports:read`.
 */
function rosterFilter(roster: RosterScope, column: string) {
  return (query: Knex.QueryBuilder): Knex.QueryBuilder =>
    roster.userIds ? query.whereIn(column, roster.userIds) : query;
}

export const getTicketWorkloadReport = withAuth(
  async (user, { tenant }, rangeInput?: ReportRangeInput): Promise<TicketWorkloadReport | ReportingActionError> => {
    try {
      const requestedWindow = resolveReportRange(rangeInput);
      const { knex } = await createTenantKnex();
      const report = await assertReportAccess(user, tenant, 'ticket-workload', knex);
      const { reportWindow, timeZone } = await windowForViewer(knex, tenant, user, requestedWindow);
      const scopedDb = await clientScopedTenantDb(knex, tenant, user, { reportId: 'helpdesk.ticket_workload', dataResources: report.dataResources ?? {} });
      const withStatus = (query: Knex.QueryBuilder) =>
        scopedDb.tenantJoin(query, 'statuses as s', 't.status_id', 's.status_id');
      const withPriority = (query: Knex.QueryBuilder) =>
        scopedDb.tenantJoin(query, 'priorities as p', 't.priority_id', 'p.priority_id', { type: 'left' });
      const withAssignee = (query: Knex.QueryBuilder) =>
        scopedDb.tenantJoin(query, 'users as u', 't.assigned_to', 'u.user_id', { type: 'left' });

    const [
      createdRow,
      closedRow,
      openRow,
      awaitingCustomerRow,
      awaitingInternalRow,
      statusRows,
      priorityRows,
      assigneeRows,
    ] = await Promise.all([
      withinRange(scopedDb.table('tickets'), 'entered_at', reportWindow, timeZone)
        .count<{ count: string }[]>('* as count')
        .first(),
      withinRange(scopedDb.table('tickets').whereNotNull('closed_at'), 'closed_at', reportWindow, timeZone)
        .count<{ count: string }[]>('* as count')
        .first(),
      withStatus(scopedDb.table('tickets as t'))
        .where('s.is_closed', false)
        .count<{ count: string }[]>('* as count')
        .first(),
      withStatus(scopedDb.table('tickets as t'))
        .where('s.is_closed', false)
        .where('t.response_state', 'awaiting_client')
        .count<{ count: string }[]>('* as count')
        .first(),
      withStatus(scopedDb.table('tickets as t'))
        .where('s.is_closed', false)
        .where('t.response_state', 'awaiting_internal')
        .count<{ count: string }[]>('* as count')
        .first(),
      withStatus(scopedDb.table('tickets as t'))
        .where('s.is_closed', false)
        .select('s.name as label')
        .count<{ label: string | null; count: string }[]>('* as count')
        .groupBy('s.name')
        .orderBy('count', 'desc')
        .limit(8),
      withPriority(withStatus(scopedDb.table('tickets as t')))
        .where('s.is_closed', false)
        .select('p.priority_name as label')
        .count<{ label: string | null; count: string }[]>('* as count')
        .groupBy('p.priority_name')
        .orderBy('count', 'desc')
        .limit(8),
      withAssignee(withStatus(scopedDb.table('tickets as t')))
        .where('s.is_closed', false)
        .select(knex.raw("NULLIF(TRIM(CONCAT(u.first_name, ' ', u.last_name)), '') as label"))
        .count<{ label: string | null; count: string }[]>('* as count')
        .groupBy('u.first_name', 'u.last_name')
        .orderBy('count', 'desc')
        .limit(8),
    ]);

    const mapBuckets = (rows: Array<{ label: string | null; count: string }>, fallback = 'Unknown', labelKey = 'scheduledReports.labels.unknown'): ReportBucket[] =>
      rows.map((row) => ({
        label: row.label || fallback,
        ...(!row.label ? { labelKey } : {}),
        count: toCount(row.count),
      }));

      return {
        rangeDays: reportWindow.rangeDays,
        range: reportWindow.range,
        summary: {
          created: toCount(createdRow?.count),
          closed: toCount(closedRow?.count),
          open: toCount(openRow?.count),
          awaitingCustomer: toCount(awaitingCustomerRow?.count),
          awaitingInternal: toCount(awaitingInternalRow?.count),
        },
        byStatus: mapBuckets(statusRows),
        byPriority: mapBuckets(priorityRows, 'No priority', 'scheduledReports.labels.noPriority'),
        byAssignee: mapBuckets(assigneeRows, 'Unassigned', 'scheduledReports.labels.unassigned'),
      };
    } catch (error) {
      const expected = reportingActionErrorFrom(error);
      if (expected) return expected;
      throw error;
    }
  },
);

export const getTimeUtilizationReport = withAuth(
  async (user, { tenant }, rangeInput?: ReportRangeInput): Promise<TimeUtilizationReport | ReportingActionError> => {
    try {
      const requestedWindow = resolveReportRange(rangeInput);
      const { knex } = await createTenantKnex();
      const report = await assertReportAccess(user, tenant, 'time-utilization', knex);
      const roster = await resolveRosterScope(user, knex);
      const ownRows = rosterFilter(roster, 'user_id');
      const ownAliasedRows = rosterFilter(roster, 'te.user_id');
      const { reportWindow } = await windowForViewer(knex, tenant, user, requestedWindow);
      const scopedDb = await clientScopedTenantDb(knex, tenant, user, { reportId: 'helpdesk.time_utilization', dataResources: report.dataResources ?? {} });
      const withUser = (query: Knex.QueryBuilder) =>
        scopedDb.tenantJoin(query, 'users as u', 'te.user_id', 'u.user_id', { type: 'left' });
      const withService = (query: Knex.QueryBuilder) =>
        scopedDb.tenantJoin(query, 'service_catalog as sc', 'te.service_id', 'sc.service_id', { type: 'left' });

    const [summaryRow, userRows, serviceRows, workTypeRows] = await Promise.all([
      withinWorkDays(ownRows(scopedDb.table('time_entries')), '', reportWindow)
        .select(
          knex.raw('COUNT(*)::int as entries'),
          knex.raw('COALESCE(SUM(EXTRACT(EPOCH FROM (end_time - start_time)) / 60), 0) as total_minutes'),
          knex.raw('COALESCE(SUM(billable_duration), 0) as billable_minutes'),
        )
        .first(),
      withinWorkDays(ownAliasedRows(withUser(scopedDb.table('time_entries as te'))), 'te', reportWindow)
        .select(
          'te.user_id',
          knex.raw("NULLIF(TRIM(CONCAT(u.first_name, ' ', u.last_name)), '') as name"),
          knex.raw('COUNT(*)::int as entries'),
          knex.raw('COALESCE(SUM(EXTRACT(EPOCH FROM (te.end_time - te.start_time)) / 60), 0) as total_minutes'),
          knex.raw('COALESCE(SUM(te.billable_duration), 0) as billable_minutes'),
        )
        .groupBy('te.user_id', 'u.first_name', 'u.last_name')
        .orderBy('total_minutes', 'desc')
        .limit(10),
      withinWorkDays(ownAliasedRows(withService(scopedDb.table('time_entries as te'))), 'te', reportWindow)
        .select('sc.service_name as label')
        .sum<{ label: string | null; count: string }[]>({ count: 'te.billable_duration' })
        .groupBy('sc.service_name')
        .orderBy('count', 'desc')
        .limit(8),
      withinWorkDays(ownRows(scopedDb.table('time_entries')), '', reportWindow)
        .select(knex.raw("NULLIF(work_item_type, '') as label"))
        .count<{ label: string | null; count: string }[]>('* as count')
        .groupBy('work_item_type')
        .orderBy('count', 'desc')
        .limit(8),
    ]);

    const totalHours = minutesToHours((summaryRow as any)?.total_minutes);
    const billableHours = minutesToHours((summaryRow as any)?.billable_minutes);
    const nonBillableHours = Math.max(0, Math.round((totalHours - billableHours) * 10) / 10);

      return {
        rangeDays: reportWindow.rangeDays,
        range: reportWindow.range,
        rosterScope: roster.scope,
        summary: {
          totalHours,
          billableHours,
          nonBillableHours,
          billablePercent: totalHours > 0 ? Math.round((billableHours / totalHours) * 100) : 0,
          entries: toCount((summaryRow as any)?.entries),
        },
        byUser: userRows.map((row) => ({
          userId: row.user_id,
          name: row.name || 'Unknown user',
          ...(!row.name ? { nameKey: 'scheduledReports.labels.unknownUser' } : {}),
          totalHours: minutesToHours(row.total_minutes),
          billableHours: minutesToHours(row.billable_minutes),
          entries: toCount(row.entries),
        })),
        byService: serviceRows.map((row) => ({
          label: row.label || 'No service',
          ...(!row.label ? { labelKey: 'scheduledReports.labels.noService' } : {}),
          count: minutesToHours(row.count),
        })),
        byWorkType: workTypeRows.map((row) => ({
          label: row.label || 'No work type',
          labelKey: row.label ? `scheduledReports.workTypes.${row.label}` : 'scheduledReports.labels.noWorkType',
          count: toCount(row.count),
        })),
      };
    } catch (error) {
      const expected = reportingActionErrorFrom(error);
      if (expected) return expected;
      throw error;
    }
  },
);

export const getTeamPerformanceReport = withAuth(
  async (user, { tenant }, rangeInput?: ReportRangeInput): Promise<TeamPerformanceReport | ReportingActionError> => {
    try {
      const requestedWindow = resolveReportRange(rangeInput);
      const { knex } = await createTenantKnex();
      const report = await assertReportAccess(user, tenant, 'team-performance', knex);
      const roster = await resolveRosterScope(user, knex);
      // Without the roster permission the report is about the caller's own queue, so only tickets
      // assigned to them are counted — including in the summary aggregate.
      const ownAssigned = rosterFilter(roster, 't.assigned_to');
      const { reportWindow, timeZone } = await windowForViewer(knex, tenant, user, requestedWindow);
      const scopedDb = await clientScopedTenantDb(knex, tenant, user, { reportId: 'helpdesk.team_performance', dataResources: report.dataResources ?? {} });
      const withAssignee = (query: Knex.QueryBuilder) =>
        scopedDb.tenantJoin(query, 'users as u', 't.assigned_to', 'u.user_id', { type: 'left' });
      const withStatus = (query: Knex.QueryBuilder, type: 'inner' | 'left' = 'inner') =>
        scopedDb.tenantJoin(query, 'statuses as s', 't.status_id', 's.status_id', type === 'left' ? { type: 'left' } : undefined);
      const userNameExpression = knex.raw("NULLIF(TRIM(CONCAT(u.first_name, ' ', u.last_name)), '') as name");
      // The summary row counts both windows inside one aggregate, so it needs
      // the window as a fragment rather than a where clause.
      const enteredInRange = rangeConditionSql('t.entered_at', reportWindow, timeZone);
      const closedInRange = rangeConditionSql('t.closed_at', reportWindow, timeZone);

    const [createdRows, closedRows, openRows, summaryRow] = await Promise.all([
      withinRange(ownAssigned(withAssignee(scopedDb.table('tickets as t'))), 't.entered_at', reportWindow, timeZone)
        .select(
          knex.raw("COALESCE(t.assigned_to::text, 'unassigned') as user_id"),
          userNameExpression,
        )
        .count<{ user_id: string; name: string; count: string }[]>('* as count')
        .groupBy('t.assigned_to', 'u.first_name', 'u.last_name')
        .orderBy('count', 'desc')
        .limit(10),
      withinRange(ownAssigned(withAssignee(scopedDb.table('tickets as t')).whereNotNull('t.closed_at')), 't.closed_at', reportWindow, timeZone)
        .select(
          knex.raw("COALESCE(t.assigned_to::text, 'unassigned') as user_id"),
          userNameExpression,
          knex.raw('AVG(EXTRACT(EPOCH FROM (t.closed_at - t.entered_at)) / 3600) as avg_resolution_hours'),
        )
        .count<{ user_id: string; name: string; count: string; avg_resolution_hours: string | null }[]>('* as count')
        .groupBy('t.assigned_to', 'u.first_name', 'u.last_name')
        .orderBy('count', 'desc')
        .limit(10),
      ownAssigned(withAssignee(withStatus(scopedDb.table('tickets as t'))))
        .where('s.is_closed', false)
        .select(
          knex.raw("COALESCE(t.assigned_to::text, 'unassigned') as user_id"),
          userNameExpression,
        )
        .count<{ user_id: string; name: string; count: string }[]>('* as count')
        .groupBy('t.assigned_to', 'u.first_name', 'u.last_name')
        .orderBy('count', 'desc')
        .limit(10),
      ownAssigned(withStatus(scopedDb.table('tickets as t'), 'left'))
        .select(
          knex.raw(`SUM(CASE WHEN ${enteredInRange.sql} THEN 1 ELSE 0 END)::int as created_tickets`, enteredInRange.bindings),
          knex.raw(`SUM(CASE WHEN t.closed_at IS NOT NULL AND ${closedInRange.sql} THEN 1 ELSE 0 END)::int as closed_tickets`, closedInRange.bindings),
          knex.raw('SUM(CASE WHEN s.is_closed = false AND t.assigned_to IS NOT NULL THEN 1 ELSE 0 END)::int as open_assigned_tickets'),
          knex.raw(
            `COUNT(DISTINCT CASE WHEN ${enteredInRange.sql} OR (t.closed_at IS NOT NULL AND ${closedInRange.sql}) OR s.is_closed = false THEN t.assigned_to END)::int as active_assignees`,
            [...enteredInRange.bindings, ...closedInRange.bindings],
          ),
          knex.raw(
            `AVG(CASE WHEN t.closed_at IS NOT NULL AND ${closedInRange.sql} THEN EXTRACT(EPOCH FROM (t.closed_at - t.entered_at)) / 3600 END) as avg_resolution_hours`,
            closedInRange.bindings,
          ),
        )
        .first(),
    ]);

    const rowsByUser = new Map<string, TeamPerformanceReport['byAssignee'][number]>();
    const ensureUser = (userId: string, name: string): TeamPerformanceReport['byAssignee'][number] => {
      const existing = rowsByUser.get(userId);
      if (existing) return existing;
      const row = {
        userId,
        name: name || 'Unassigned',
        ...(!name ? { nameKey: 'scheduledReports.labels.unassigned' } : {}),
        createdTickets: 0,
        closedTickets: 0,
        openTickets: 0,
        avgResolutionHours: null,
      };
      rowsByUser.set(userId, row);
      return row;
    };

    for (const row of createdRows) {
      ensureUser(row.user_id, row.name).createdTickets = toCount(row.count);
    }
    for (const row of closedRows) {
      const user = ensureUser(row.user_id, row.name);
      user.closedTickets = toCount(row.count);
      user.avgResolutionHours = toNullableNumber(row.avg_resolution_hours);
    }
    for (const row of openRows) {
      ensureUser(row.user_id, row.name).openTickets = toCount(row.count);
    }

    const byAssignee = Array.from(rowsByUser.values())
      .sort((left, right) => (right.closedTickets + right.createdTickets + right.openTickets) - (left.closedTickets + left.createdTickets + left.openTickets))
      .slice(0, 10);

      return {
        rangeDays: reportWindow.rangeDays,
        range: reportWindow.range,
        rosterScope: roster.scope,
        summary: {
          createdTickets: toCount((summaryRow as any)?.created_tickets),
          closedTickets: toCount((summaryRow as any)?.closed_tickets),
          openAssignedTickets: toCount((summaryRow as any)?.open_assigned_tickets),
          activeAssignees: toCount((summaryRow as any)?.active_assignees),
          avgResolutionHours: toNullableNumber((summaryRow as any)?.avg_resolution_hours),
        },
        byAssignee,
        openByAssignee: openRows.map((row) => ({
          label: row.name || 'Unassigned',
          ...(!row.name ? { labelKey: 'scheduledReports.labels.unassigned' } : {}),
          count: toCount(row.count),
        })),
        closedByAssignee: closedRows.map((row) => ({
          label: row.name || 'Unassigned',
          ...(!row.name ? { labelKey: 'scheduledReports.labels.unassigned' } : {}),
          count: toCount(row.count),
        })),
      };
    } catch (error) {
      const expected = reportingActionErrorFrom(error);
      if (expected) return expected;
      throw error;
    }
  },
);

export const getEmailChannelHealthReport = withAuth(
  async (user, { tenant }, rangeInput?: ReportRangeInput): Promise<EmailChannelHealthReport | ReportingActionError> => {
    try {
      const requestedWindow = resolveReportRange(rangeInput);
      const { knex } = await createTenantKnex();
      const report = await assertReportAccess(user, tenant, 'email-channel-health', knex);
      const { reportWindow, timeZone } = await windowForViewer(knex, tenant, user, requestedWindow);
      const scopedDb = await clientScopedTenantDb(knex, tenant, user, { reportId: 'helpdesk.email_channel_health', dataResources: report.dataResources ?? {} });
      const withTicketFromProcessedMessage = (query: Knex.QueryBuilder) =>
        scopedDb.tenantJoin(query, 'tickets as t', 'epm.ticket_id', 't.ticket_id', { type: 'left' });
      // A left join keeps channels with no traffic, so the window has to ride
      // along as a join condition instead of a where clause.
      const processedInRange = rangeConditionSql('epm.processed_at', reportWindow, timeZone);
      const withRecentProcessedMessages = (query: Knex.QueryBuilder) =>
        scopedDb.tenantJoinSubquery(
          query,
          scopedDb.table('email_processed_messages as epm').whereRaw(processedInRange.sql, processedInRange.bindings).select('epm.*').as('epm'),
          'ep.id',
          'epm.provider_id',
          { type: 'left', rootTenantColumn: 'ep.tenant', joinedTenantColumn: 'epm.tenant' },
        );

    const [providerRows, summaryRow, statusRows, channelRows] = await Promise.all([
      scopedDb.table('email_providers')
        .select('id', 'is_active', 'status'),
      withinRange(withTicketFromProcessedMessage(scopedDb.table('email_processed_messages as epm')), 'epm.processed_at', reportWindow, timeZone)
        .select(
          knex.raw('COUNT(*)::int as processed_emails'),
          knex.raw('COUNT(epm.ticket_id)::int as tickets_created'),
          knex.raw("SUM(CASE WHEN epm.processing_status = 'failed' THEN 1 ELSE 0 END)::int as failed_emails"),
          knex.raw(
            'AVG(CASE WHEN epm.received_at IS NOT NULL AND epm.processed_at IS NOT NULL THEN GREATEST(EXTRACT(EPOCH FROM (epm.processed_at - epm.received_at)) / 60, 0) END) as avg_processing_minutes',
          ),
          knex.raw(
            'AVG(CASE WHEN epm.received_at IS NOT NULL AND t.entered_at IS NOT NULL THEN GREATEST(EXTRACT(EPOCH FROM (t.entered_at - epm.received_at)) / 60, 0) END) as avg_ticket_creation_minutes',
          ),
        )
        .first(),
      withinRange(scopedDb.table('email_processed_messages'), 'processed_at', reportWindow, timeZone)
        .select('processing_status as label')
        .count<{ label: string | null; count: string }[]>('* as count')
        .groupBy('processing_status')
        .orderBy('count', 'desc'),
      withTicketFromProcessedMessage(withRecentProcessedMessages(scopedDb.table('email_providers as ep')))
        .select(
          'ep.id',
          'ep.provider_name',
          'ep.mailbox',
          'ep.provider_type',
          'ep.is_active',
          'ep.status',
          'ep.last_sync_at',
          knex.raw('COUNT(epm.message_id)::int as processed_emails'),
          knex.raw('COUNT(epm.ticket_id)::int as tickets_created'),
          knex.raw("SUM(CASE WHEN epm.processing_status = 'failed' THEN 1 ELSE 0 END)::int as failed_emails"),
          knex.raw(
            'AVG(CASE WHEN epm.received_at IS NOT NULL AND t.entered_at IS NOT NULL THEN GREATEST(EXTRACT(EPOCH FROM (t.entered_at - epm.received_at)) / 60, 0) END) as avg_ticket_creation_minutes',
          ),
        )
        .groupBy(
          'ep.id',
          'ep.tenant',
          'ep.provider_name',
          'ep.mailbox',
          'ep.provider_type',
          'ep.is_active',
          'ep.status',
          'ep.last_sync_at',
        )
        .orderBy('processed_emails', 'desc')
        .orderBy('ep.provider_name', 'asc'),
    ]);

    const totalChannels = providerRows.length;
    const activeChannels = providerRows.filter((row) => row.is_active).length;
    const healthyChannels = providerRows.filter((row) => row.is_active && row.status === 'connected').length;
    const problemChannels = providerRows.filter((row) => row.is_active && row.status !== 'connected').length;

      return {
        rangeDays: reportWindow.rangeDays,
        range: reportWindow.range,
        summary: {
          totalChannels,
          activeChannels,
          healthyChannels,
          problemChannels,
          processedEmails: toCount((summaryRow as any)?.processed_emails),
          ticketsCreated: toCount((summaryRow as any)?.tickets_created),
          failedEmails: toCount((summaryRow as any)?.failed_emails),
          avgProcessingMinutes: toNullableNumber((summaryRow as any)?.avg_processing_minutes),
          avgTicketCreationMinutes: toNullableNumber((summaryRow as any)?.avg_ticket_creation_minutes),
        },
        byStatus: statusRows.map((row) => ({
          label: row.label || 'unknown',
          count: toCount(row.count),
        })),
        channels: channelRows.map((row) => ({
          providerId: row.id,
          providerName: row.provider_name || row.mailbox || 'Unnamed channel',
          mailbox: row.mailbox || '',
          providerType: row.provider_type || 'unknown',
          isActive: Boolean(row.is_active),
          status: row.status || 'unknown',
          processedEmails: toCount(row.processed_emails),
          ticketsCreated: toCount(row.tickets_created),
          failedEmails: toCount(row.failed_emails),
          avgTicketCreationMinutes: toNullableNumber(row.avg_ticket_creation_minutes),
          lastSyncAt: toIsoString(row.last_sync_at),
        })),
      };
    } catch (error) {
      const expected = reportingActionErrorFrom(error);
      if (expected) return expected;
      throw error;
    }
  },
);

export const getTicketAgingReport = withAuth(
  async (user, { tenant }, rangeInput?: ReportRangeInput): Promise<TicketAgingReport | ReportingActionError> => {
    try {
      const requestedWindow = resolveReportRange(rangeInput);
      const { knex } = await createTenantKnex();
      const report = await assertReportAccess(user, tenant, 'ticket-aging', knex);
      const { reportWindow, timeZone } = await windowForViewer(knex, tenant, user, requestedWindow);
      const requestCache = new RequestLocalAuthorizationCache();
      const scopedDb = await clientScopedTenantDb(knex, tenant, user, {
        reportId: 'helpdesk.ticket_aging',
        dataResources: report.dataResources ?? {},
        requestCache,
      });
      const withStatus = (query: Knex.QueryBuilder) =>
        scopedDb.tenantJoin(query, 'statuses as s', 't.status_id', 's.status_id');
      const withClient = (query: Knex.QueryBuilder) =>
        scopedDb.tenantJoin(query, 'clients as c', 't.client_id', 'c.client_id', { type: 'left' });

    const [agingRows, responseRows, oldestRows] = await Promise.all([
      withStatus(scopedDb.table('tickets as t'))
        .where('s.is_closed', false)
        .select(
          knex.raw("SUM(CASE WHEN t.entered_at >= NOW() - INTERVAL '2 days' THEN 1 ELSE 0 END)::int as under_2_days"),
          knex.raw("SUM(CASE WHEN t.entered_at < NOW() - INTERVAL '2 days' AND t.entered_at >= NOW() - INTERVAL '7 days' THEN 1 ELSE 0 END)::int as days_2_to_7"),
          knex.raw("SUM(CASE WHEN t.entered_at < NOW() - INTERVAL '7 days' AND t.entered_at >= NOW() - INTERVAL '30 days' THEN 1 ELSE 0 END)::int as days_8_to_30"),
          knex.raw("SUM(CASE WHEN t.entered_at < NOW() - INTERVAL '30 days' THEN 1 ELSE 0 END)::int as over_30_days"),
          knex.raw('COUNT(*)::int as open_count'),
        )
        .first(),
      withStatus(scopedDb.table('tickets as t'))
        .where('s.is_closed', false)
        .select(
          knex.raw(
            "CASE t.response_state WHEN 'awaiting_client' THEN 'Awaiting customer' WHEN 'awaiting_internal' THEN 'Awaiting internal' ELSE 'No response state' END as label",
          ),
        )
        .count<{ label: string; count: string }[]>('* as count')
        .groupBy('t.response_state')
        .orderBy('count', 'desc'),
      withinRange(withClient(withStatus(scopedDb.table('tickets as t'))).where('s.is_closed', false), 't.entered_at', reportWindow, timeZone)
        .select(
          't.ticket_id',
          't.client_id', 't.board_id', 't.assigned_to', 't.assigned_team_id',
          't.entered_by', 't.contact_name_id', 't.billing_profile_id', 't.attributes',
          't.ticket_number',
          't.title',
          't.entered_at',
          knex.raw("COALESCE(c.client_name, 'No client') as client_name"),
          knex.raw("GREATEST(FLOOR(EXTRACT(EPOCH FROM (NOW() - t.entered_at)) / 86400), 0)::int as age_days"),
        )
        .orderBy('t.entered_at', 'asc')
        .limit(10),
    ]);

    const aging = agingRows as {
      open_count?: number;
      under_2_days?: number;
      days_2_to_7?: number;
      days_8_to_30?: number;
      over_30_days?: number;
    } | undefined;

    const byAge = [
      { label: 'Under 2 days', count: toCount(aging?.under_2_days) },
      { label: '2 to 7 days', count: toCount(aging?.days_2_to_7) },
      { label: '8 to 30 days', count: toCount(aging?.days_8_to_30) },
      { label: 'Over 30 days', count: toCount(aging?.over_30_days) },
    ];
    const typedOldestRows = oldestRows as Array<TicketRecordRow & {
      ticket_id: string;
      ticket_number: string | number | null;
      title: string | null;
      client_name: string | null;
      entered_at: Date | string | null;
      age_days: number | string | null;
    }>;

    const tenantScope = await probeTenantAuthorizationScope(knex, tenant, requestCache);
    let projectedOldestRows = typedOldestRows;
    if (typedOldestRows.length && (tenantScope.publishedAssignments || tenantScope.resolverSubjects)) {
      const context = await createTicketAuthorizationContext(knex, tenant, user);
      const readable = await Promise.all(typedOldestRows.map(async (row) => {
        const decision = await context.authorizationKernel.authorizeResource({
          subject: context.authorizationSubject,
          resource: { type: 'ticket', action: 'read', id: row.ticket_id },
          record: toTicketAuthorizationRecord(row),
          requestCache: context.requestCache,
          selectedBoardIds: context.selectedBoardIds,
          contactVisibility: context.contactVisibility,
          knex,
        });
        return decision.allowed ? projectReadableRecord('ticket', row, decision.redactedFields ?? []) : null;
      }));
      projectedOldestRows = readable.filter((row) => row !== null);
    }

      return {
        rangeDays: reportWindow.rangeDays,
        range: reportWindow.range,
        summary: {
          open: toCount(aging?.open_count),
          under2Days: toCount(aging?.under_2_days),
          days2To7: toCount(aging?.days_2_to_7),
          days8To30: toCount(aging?.days_8_to_30),
          over30Days: toCount(aging?.over_30_days),
        },
        byAge,
        byResponseState: responseRows.map((row) => ({
          label: row.label,
          count: toCount(row.count),
        })),
        oldestOpenTickets: projectedOldestRows.map((row) => ({
          ticketId: row.ticket_id,
          ...('ticket_number' in row ? { ticketNumber: String(row.ticket_number ?? '') } : {}),
          ...('title' in row ? { title: row.title ?? '' } : {}),
          ...('client_name' in row ? { clientName: row.client_name ?? '' } : {}),
          ...('entered_at' in row ? { enteredAt: toIsoString(row.entered_at) } : {}),
          ...('entered_at' in row && 'age_days' in row ? { ageDays: toCount(row.age_days) } : {}),
        })),
      };
    } catch (error) {
      const expected = reportingActionErrorFrom(error);
      if (expected) return expected;
      throw error;
    }
  },
);

/**
 * Employee utilization, v1 semantics:
 * - roster: internal users that are active today (past employees are excluded,
 *   including any hours they logged inside the range),
 * - worked hours: every time entry in the range, whatever its approval status,
 * - capacity: the user's work schedule counted over the real calendar days in
 *   the range, falling back to the coarse weekly capacity override. Neither is
 *   effective-dated, so editing a schedule today also changes what last quarter
 *   looks like, and neither knows about PTO or holidays yet.
 *
 * Capacity deliberately does not come from `availability_settings`: that table
 * says when a client may book someone, not when they are working.
 */
export const getEmployeeUtilizationReport = withAuth(
  async (user, { tenant }, rangeInput?: ReportRangeInput): Promise<EmployeeUtilizationReport | ReportingActionError> => {
    try {
      const requestedWindow = resolveReportRange(rangeInput);
      const { knex } = await createTenantKnex();
      const report = await assertReportAccess(user, tenant, 'employee-utilization', knex);
      const roster = await resolveRosterScope(user, knex);
      const ownRows = rosterFilter(roster, 'user_id');
      const { reportWindow } = await windowForViewer(knex, tenant, user, requestedWindow);
      const scopedDb = await clientScopedTenantDb(knex, tenant, user, { reportId: 'helpdesk.employee_utilization', dataResources: report.dataResources ?? {} });

      // work_date is the canonical calendar day of the entry (NOT NULL since the
      // work_date migration), so the window matches the whole-day capacity
      // denominator instead of a rolling timestamp window. A custom window has
      // already been cut off at the viewer's today, so the worked-hours
      // numerator covers exactly the days capacity is counted over.
      const timeEntryWindow = reportWindow.range
        ? ownRows(scopedDb.table('time_entries'))
            .whereRaw('work_date >= ?::date', [reportWindow.range.from])
            .whereRaw('work_date <= ?::date', [reportWindow.range.to])
        : ownRows(scopedDb.table('time_entries'))
            .where('work_date', '>=', knex.raw('CURRENT_DATE - ?::int', [reportWindow.rangeDays - 1]))
            .where('work_date', '<=', knex.raw('CURRENT_DATE'));

      const [userRows, timeRows, capacityRows, scheduleRows, todayRow] = await Promise.all([
        ownRows(scopedDb.table('users'))
          .where('user_type', 'internal')
          .where('is_inactive', false)
          .select(
            'user_id',
            knex.raw("COALESCE(NULLIF(TRIM(CONCAT(first_name, ' ', last_name)), ''), email, '') as name"),
          ),
        timeEntryWindow
          .select(
            'user_id',
            knex.raw('COUNT(*)::int as entries'),
            knex.raw('COALESCE(SUM(EXTRACT(EPOCH FROM (end_time - start_time)) / 60), 0) as worked_minutes'),
            knex.raw('COALESCE(SUM(billable_duration), 0) as billable_minutes'),
          )
          .groupBy('user_id'),
        // One capacity row per user is guaranteed by the resources_tenant_user_unique index.
        scopedDb.table('resources').select('user_id', 'max_weekly_capacity'),
        scopedDb.table('user_work_schedules').select('user_id', 'day_of_week', 'start_time', 'end_time', 'is_working'),
        // The capacity denominator must be counted over the same calendar days
        // the work_date window above selected, so take today from the database
        // rather than from the app server's clock.
        knex.raw("SELECT CURRENT_DATE::text AS today").then((result: any) => result.rows?.[0]),
      ]);

      const timeByUser = new Map<string, { worked_minutes: unknown; billable_minutes: unknown; entries: unknown }>();
      for (const row of timeRows as any[]) {
        timeByUser.set(row.user_id, row);
      }
      const capacityByUser = new Map<string, number | null>();
      for (const row of capacityRows as any[]) {
        capacityByUser.set(row.user_id, toNullableNumber(row.max_weekly_capacity));
      }
      const scheduleByUser = new Map<string, WorkScheduleDay[]>();
      for (const row of scheduleRows as any[]) {
        const days = scheduleByUser.get(row.user_id) ?? [];
        days.push({
          dayOfWeek: Number(row.day_of_week) as WorkScheduleDay['dayOfWeek'],
          isWorking: Boolean(row.is_working),
          startTime: String(row.start_time).slice(0, 5),
          endTime: String(row.end_time).slice(0, 5),
        });
        scheduleByUser.set(row.user_id, days);
      }

      const inputRows: EmployeeUtilizationInputRow[] = (userRows as any[]).map((row) => {
        const time = timeByUser.get(row.user_id);
        return {
          userId: row.user_id,
          name: row.name,
          workedMinutes: Number(time?.worked_minutes ?? 0) || 0,
          billableMinutes: Number(time?.billable_minutes ?? 0) || 0,
          entries: toCount(time?.entries),
          maxWeeklyCapacity: capacityByUser.get(row.user_id) ?? null,
          workSchedule: scheduleByUser.get(row.user_id) ?? [],
        };
      });

      // Capacity is counted back from the last day the numerator covers: the
      // (already clamped) end of a custom window, or the database's today.
      const rangeEndDate = reportWindow.range
        ? reportWindow.range.to
        : String((todayRow as any)?.today ?? '').slice(0, 10);
      return buildEmployeeUtilizationReport(inputRows, reportWindow.rangeDays, rangeEndDate, reportWindow.range, roster.scope);
    } catch (error) {
      const expected = reportingActionErrorFrom(error);
      if (expected) return expected;
      throw error;
    }
  },
);
