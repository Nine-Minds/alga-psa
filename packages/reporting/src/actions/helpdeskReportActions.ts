'use server';

import { projectReadableTicketRows, TICKET_AUTHORIZATION_COLUMNS, type TicketRecordRow } from '@alga-psa/authorization/ticketRecordAuthorization';
import { canUseTicketFields } from '@alga-psa/authorization/ticketSearchAuthorization';
import { RequestLocalAuthorizationCache, builtinClosedFields, matchRulesForAction } from '@alga-psa/authorization/kernel';
import { resolveNarrowedReadScope } from '@alga-psa/authorization/readScope';
import { isReadFieldHidden, isResourceHidden } from '@alga-psa/authorization/recordProjection';
import type { PredicateClause } from '@alga-psa/predicates';
import { tenantDb } from '@alga-psa/db';
import { openTicket, ticketReportHref, ticketStatPopulation } from '@alga-psa/shared/lib/ticketQuery/ticketPopulation';
import { filterTimeEntryReportWindow } from '@alga-psa/shared/lib/ticketQuery/ticketTimeEntries';
import type { TimeEntryReportWindow } from '@alga-psa/shared/lib/ticketQuery/ticketWhereUrl';
import { resolveTicketPopulationScope, TicketPopulationPermissionError } from '@alga-psa/shared/lib/ticketQuery/ticketPopulationScope';
import { reportTimestampBounds, filterReportTickets, ticketAgeGroups, ticketBucketDimension, ticketRange, ticketReportCount, ticketReportPredicate } from './ticketReportPopulation';

import { hasPermission, withAuth } from '@alga-psa/auth';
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
  href?: string;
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
  summaryLinks?: Partial<Record<keyof TicketWorkloadReport['summary'], string>>;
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
  summaryLinks?: Partial<Record<keyof TicketAgingReport['summary'], string>>;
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
    ticketsCreated: number | null;
    failedEmails: number;
    avgProcessingMinutes: number | null;
    avgTicketCreationMinutes: number | null;
  };
  ticketsHref?: string;
  avgTicketCreationHref?: string;
  byStatus: ReportBucket[];
  channels: Array<{
    providerId: string;
    providerName: string;
    mailbox: string;
    providerType: string;
    isActive: boolean;
    status: string;
    ticketsHref?: string;
    avgTicketCreationHref?: string;
    processedEmails: number;
    ticketsCreated: number | null;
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
  summaryLinks?: Partial<Record<keyof TeamPerformanceReport['summary'], string>>;
  byAssignee: Array<{
    userId: string;
    name: string;
    nameKey?: string;
    createdTickets: number;
    closedTickets: number;
    openTickets: number;
    links?: { created: string; closed: string; open: string; resolutionTime: string };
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

/** Ticket-derived figures are optional in reports that can run with email or time access alone. */
async function optionalTicketPopulationScope(knex: Knex, tenant: string, user: IUserWithRoles) {
  if (!await hasPermission(user, 'ticket', 'read', knex)) return undefined;
  try {
    return await resolveTicketPopulationScope(knex, tenant, user, 'client');
  } catch (error) {
    if (error instanceof TicketPopulationPermissionError) return undefined;
    throw error;
  }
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
  if (value == null) return null;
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

const WORKLOAD_TICKET_FIELDS = [
  'status_id', 'status', 'is_closed', 'priority_id', 'priority',
  'assigned_to', 'assignee_name', 'entered_at', 'closed_at', 'response_state',
].flatMap((field) => [field, `tickets.${field}`]);

export const getTicketWorkloadReport = withAuth(
  async (user, { tenant }, rangeInput?: ReportRangeInput): Promise<TicketWorkloadReport | ReportingActionError> => {
    try {
      const requestedWindow = resolveReportRange(rangeInput);
      const { knex } = await createTenantKnex();
      const report = await assertReportAccess(user, tenant, 'ticket-workload', knex);
      const { reportWindow, timeZone } = await windowForViewer(knex, tenant, user, requestedWindow);
      const requestCache = new RequestLocalAuthorizationCache();
      const ticketScope = await resolveNarrowedReadScope(knex, { tenant, user, resourceType: 'ticket', requestCache });
      if (ticketScope) {
        const hidden = [
          ...matchRulesForAction(ticketScope.bundleRules, 'ticket', 'read').flatMap((rule) => rule.redactedFields ?? []),
          ...builtinClosedFields({ subject: ticketScope.subject, resource: { type: 'ticket', action: 'read' } }),
        ];
        if (isResourceHidden(hidden, ['ticket', 'ticket.*']) || isReadFieldHidden(hidden, WORKLOAD_TICKET_FIELDS)) {
          throw new TicketPopulationPermissionError();
        }
      }
      const db = await clientScopedTenantDb(knex, tenant, user, {
        reportId: 'helpdesk.ticket_workload',
        dataResources: report.dataResources ?? {},
        requestCache,
      });
      const base = db.table('tickets as t');
      const open = filterReportTickets(base.clone(), tenant, [openTicket]);
      const asOf = new Date();
      const metrics = {
        created: ticketRange('entered_at', reportWindow, timeZone, asOf),
        closed: ticketRange('closed_at', reportWindow, timeZone, asOf),
        open: [openTicket],
        awaitingCustomer: ticketStatPopulation('awaitingCustomer').clauses as PredicateClause[],
        awaitingInternal: [openTicket, ticketBucketDimension('response_state', 'awaiting_internal')],
      };

      const status = db.tenantJoin(open.clone(), 'statuses as s', 't.status_id', 's.status_id');
      const priority = db.tenantJoin(open.clone(), 'priorities as p', 't.priority_id', 'p.priority_id', { type: 'left' });
      const assignee = db.tenantJoin(open.clone(), 'users as u', 't.assigned_to', 'u.user_id', { type: 'left' });
      const bucketCounts = (query: Knex.QueryBuilder, column: string) => query
        .select({ id: column }).count('* as count').groupBy(column).orderBy('count', 'desc').orderBy(column).limit(8);
      const [counts, statuses, priorities, assignees] = await Promise.all([
        base.select(Object.entries(metrics).map(([key, clauses]) => ticketReportCount(knex, tenant, key, clauses))).first(),
        status.select('s.name as label', knex.raw('ARRAY_AGG(DISTINCT t.status_id ORDER BY t.status_id) as ids'))
          .count('* as count').groupBy('s.name').orderBy('count', 'desc').orderBy('s.name').limit(8),
        bucketCounts(priority, 't.priority_id').select('p.priority_name as label').groupBy('p.priority_name'),
        bucketCounts(assignee, 't.assigned_to')
          .select(knex.raw("NULLIF(TRIM(CONCAT(u.first_name, ' ', u.last_name)), '') as label"))
          .groupBy('u.first_name', 'u.last_name'),
      ]);

      const buckets = (rows: Array<{ id: string | null; label: string | null; count: string }>,
        path: 'priority_id' | 'assigned_to', fallback: string, labelKey: string): ReportBucket[] =>
        rows.map(row => ({
          label: row.label || (row.id ? 'Unknown' : fallback),
          ...(!row.label ? { labelKey: row.id ? 'scheduledReports.labels.unknown' : labelKey } : {}),
          count: toCount(row.count),
          href: ticketReportHref('client', [openTicket, ticketBucketDimension(path, row.id)]),
        }));

      return {
        rangeDays: reportWindow.rangeDays,
        range: reportWindow.range,
        summary: {
          created: toCount(counts?.created),
          closed: toCount(counts?.closed),
          open: toCount(counts?.open),
          awaitingCustomer: toCount(counts?.awaitingCustomer),
          awaitingInternal: toCount(counts?.awaitingInternal),
        },
        summaryLinks: Object.fromEntries(Object.entries(metrics).map(([key, clauses]) => [key, ticketReportHref('client', clauses)])),
        byStatus: statuses.map((row: { label: string | null; ids: string[]; count: string }) => ({
          label: row.label || 'Unknown',
          ...(!row.label ? { labelKey: 'scheduledReports.labels.unknown' } : {}),
          count: toCount(row.count),
          href: ticketReportHref('client', [openTicket, { path: 'status_id', operator: 'in', value: row.ids }]),
        })),
        byPriority: buckets(priorities, 'priority_id', 'No priority', 'scheduledReports.labels.noPriority'),
        byAssignee: buckets(assignees, 'assigned_to', 'Unassigned', 'scheduledReports.labels.unassigned'),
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
      const ownAliasedRows = rosterFilter(roster, 'te.user_id');
      const { reportWindow } = await windowForViewer(knex, tenant, user, requestedWindow);
      const window: TimeEntryReportWindow = reportWindow.range
        ? ['work_date', reportWindow.range.from, reportWindow.range.to]
        : ['start_time', new Date().toISOString(), String(reportWindow.rangeDays)];
      const db = await clientScopedTenantDb(knex, tenant, user, { reportId: 'helpdesk.time_utilization', dataResources: report.dataResources ?? {} });
      const entries = ownAliasedRows(db.table('time_entries as te'));
      const inWindow = filterTimeEntryReportWindow(entries, window);
      const withUser = (query: Knex.QueryBuilder) =>
        db.tenantJoin(query, 'users as u', 'te.user_id', 'u.user_id', { type: 'left' });
      const withService = (query: Knex.QueryBuilder) =>
        db.tenantJoin(query, 'service_catalog as sc', 'te.service_id', 'sc.service_id', { type: 'left' });

      const [summaryRow, userRows, serviceRows, workTypeRows] = await Promise.all([
        inWindow.clone()
          .select(
            knex.raw('COUNT(*)::int as entries'),
            knex.raw('COALESCE(SUM(EXTRACT(EPOCH FROM (end_time - start_time)) / 60), 0) as total_minutes'),
            knex.raw('COALESCE(SUM(billable_duration), 0) as billable_minutes'),
          )
          .first(),
        withUser(inWindow.clone())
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
        withService(inWindow.clone())
          .select('sc.service_name as label')
          .sum<{ label: string | null; count: string }[]>({ count: 'te.billable_duration' })
          .groupBy('sc.service_name')
          .orderBy('count', 'desc')
          .limit(8),
        inWindow.clone()
          .select(knex.raw("NULLIF(work_item_type, '') as label"))
          .count<{ label: string | null; count: string }[]>('* as count')
          .groupBy('work_item_type')
          .orderBy('count', 'desc')
          .limit(8),
      ]);

      const ticketHref = workTypeRows.some(row => row.label === 'ticket') &&
        await optionalTicketPopulationScope(knex, tenant, user)
        ? ticketReportHref('client', [{ path: 'time_entry_report_window', operator: 'in', value: window }])
        : undefined;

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
          ...(row.label === 'ticket' && ticketHref ? { href: ticketHref } : {}),
        })),
      };
    } catch (error) {
      const expected = reportingActionErrorFrom(error);
      if (expected) return expected;
      throw error;
    }
  },
);

const TEAM_PERFORMANCE_TICKET_FIELDS = [
  'assigned_to', 'assignee_name', 'assigned_to_name',
  'entered_at', 'closed_at', 'is_closed',
  'status_id', 'status', 'status_is_closed',
] as const;

export const getTeamPerformanceReport = withAuth(
  async (user, { tenant }, rangeInput?: ReportRangeInput): Promise<TeamPerformanceReport | ReportingActionError> => {
    try {
      const requestedWindow = resolveReportRange(rangeInput);
      const { knex } = await createTenantKnex();
      const report = await assertReportAccess(user, tenant, 'team-performance', knex);
      const roster = await resolveRosterScope(user, knex);
      const ownAssigned = rosterFilter(roster, 't.assigned_to');
      const { reportWindow, timeZone } = await windowForViewer(knex, tenant, user, requestedWindow);
      const requestCache = new RequestLocalAuthorizationCache();
      if (!await canUseTicketFields(knex, tenant, user, TEAM_PERFORMANCE_TICKET_FIELDS, requestCache)) {
        throw new TicketPopulationPermissionError();
      }
      const db = await clientScopedTenantDb(knex, tenant, user, {
        reportId: 'helpdesk.team_performance',
        dataResources: report.dataResources ?? {},
        requestCache,
      });
      const base = ownAssigned(db.table('tickets as t'));
      const withAssignee = () => db.tenantJoin(base.clone(), 'users as u', 't.assigned_to', 'u.user_id', { type: 'left' });
      const userNameExpression = knex.raw("NULLIF(TRIM(CONCAT(u.first_name, ' ', u.last_name)), '') as name");
      const asOf = new Date();
      const created = ticketRange('entered_at', reportWindow, timeZone, asOf);
      const closed = ticketRange('closed_at', reportWindow, timeZone, asOf);
      const resolved: PredicateClause[] = [...closed, { path: 'entered_at', operator: 'is_not_empty' }];
      const assignedOpen: PredicateClause[] = [openTicket, { path: 'assigned_to', operator: 'is_not_empty' }];
      const { from, to } = reportTimestampBounds(reportWindow, timeZone, asOf);
      const activityWindow: PredicateClause = { path: 'team_activity_window', operator: 'in', value: [from, to ?? ''] };
      const activeAssigned: PredicateClause[] = [activityWindow, { path: 'assigned_to', operator: 'is_not_empty' }];
      const resolutionPredicate = ticketReportPredicate(tenant, resolved);
      const activityPredicate = ticketReportPredicate(tenant, activeAssigned);

    const [assigneeRows, summaryRow] = await Promise.all([
      filterReportTickets(withAssignee(), tenant, [activityWindow])
        .select(
          knex.raw("COALESCE(t.assigned_to::text, 'unassigned') as user_id"),
          userNameExpression,
          ticketReportCount(knex, tenant, 'created_tickets', created),
          ticketReportCount(knex, tenant, 'closed_tickets', closed),
          ticketReportCount(knex, tenant, 'open_tickets', [openTicket]),
          knex.raw(
            `AVG(EXTRACT(EPOCH FROM (t.closed_at - t.entered_at)) / 3600) FILTER (WHERE ${resolutionPredicate.sql}) as avg_resolution_hours`,
            resolutionPredicate.bindings,
          ),
        )
        .groupBy('t.assigned_to', 'u.first_name', 'u.last_name') as PromiseLike<Array<{
          user_id: string;
          name: string | null;
          created_tickets: string;
          closed_tickets: string;
          open_tickets: string;
          avg_resolution_hours: string | null;
        }>>,
      base
        .select(
          ticketReportCount(knex, tenant, 'created_tickets', created),
          ticketReportCount(knex, tenant, 'closed_tickets', closed),
          ticketReportCount(knex, tenant, 'open_assigned_tickets', assignedOpen),
          knex.raw(
            `COUNT(DISTINCT t.assigned_to) FILTER (WHERE ${activityPredicate.sql})::int as active_assignees`,
            activityPredicate.bindings,
          ),
          knex.raw(
            `AVG(EXTRACT(EPOCH FROM (t.closed_at - t.entered_at)) / 3600) FILTER (WHERE ${resolutionPredicate.sql}) as avg_resolution_hours`,
            resolutionPredicate.bindings,
          ),
        )
        .first(),
    ]);

    const assignee = (id: string) => ticketBucketDimension('assigned_to', id === 'unassigned' ? null : id);
    const allAssignees: TeamPerformanceReport['byAssignee'] = assigneeRows.map(row => ({
      userId: row.user_id,
      name: row.name || 'Unassigned',
      ...(!row.name ? { nameKey: 'scheduledReports.labels.unassigned' } : {}),
      createdTickets: toCount(row.created_tickets),
      closedTickets: toCount(row.closed_tickets),
      openTickets: toCount(row.open_tickets),
      links: {
        created: ticketReportHref('roster', [...created, assignee(row.user_id)]),
        closed: ticketReportHref('roster', [...closed, assignee(row.user_id)]),
        open: ticketReportHref('roster', [openTicket, assignee(row.user_id)]),
        resolutionTime: ticketReportHref('roster', [...resolved, assignee(row.user_id)]),
      },
      avgResolutionHours: toNullableNumber(row.avg_resolution_hours),
    }));
    const activity = (row: typeof allAssignees[number]) => row.createdTickets + row.closedTickets + row.openTickets;
    const byAssignee = [...allAssignees].sort((left, right) =>
      activity(right) - activity(left) || left.userId.localeCompare(right.userId)).slice(0, 10);
    const topBuckets = (metric: 'open' | 'closed', countKey: 'openTickets' | 'closedTickets'): ReportBucket[] =>
      allAssignees.filter(row => row[countKey] > 0)
        .sort((left, right) => right[countKey] - left[countKey] || left.userId.localeCompare(right.userId))
        .slice(0, 10)
        .map(row => ({
          label: row.name,
          labelKey: row.nameKey,
          count: row[countKey],
          href: row.links?.[metric],
        }));

      return {
        rangeDays: reportWindow.rangeDays,
        range: reportWindow.range,
        rosterScope: roster.scope,
        summaryLinks: {
          createdTickets: ticketReportHref('roster', created),
          closedTickets: ticketReportHref('roster', closed),
          openAssignedTickets: ticketReportHref('roster', assignedOpen),
          activeAssignees: ticketReportHref('roster', activeAssigned),
          avgResolutionHours: summaryRow?.avg_resolution_hours == null ? undefined : ticketReportHref('roster', resolved),
        },
        summary: {
          createdTickets: toCount((summaryRow as any)?.created_tickets),
          closedTickets: toCount((summaryRow as any)?.closed_tickets),
          openAssignedTickets: toCount((summaryRow as any)?.open_assigned_tickets),
          activeAssignees: toCount((summaryRow as any)?.active_assignees),
          avgResolutionHours: toNullableNumber((summaryRow as any)?.avg_resolution_hours),
        },
        byAssignee,
        openByAssignee: topBuckets('open', 'openTickets'),
        closedByAssignee: topBuckets('closed', 'closedTickets'),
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
      const ticketScope = await optionalTicketPopulationScope(knex, tenant, user);
      const readableTickets = ticketScope?.apply(tenantDb(knex, tenant).table('tickets as t')).select('t.ticket_id');
      const withTicketFromProcessedMessage = (query: Knex.QueryBuilder) =>
        readableTickets ? scopedDb.tenantJoin(query, 'tickets as t', 'epm.ticket_id', 't.ticket_id', {
          type: 'left',
          on: (join) => {
            join.andOn(knex.raw('t.ticket_id IN (?)', [readableTickets.clone()]));
          },
        }) : query;
      const ticketAggregates = readableTickets ? [
        knex.raw('COUNT(DISTINCT t.ticket_id)::int as tickets_created'),
        knex.raw(
          'AVG(CASE WHEN epm.received_at IS NOT NULL AND t.entered_at IS NOT NULL THEN GREATEST(EXTRACT(EPOCH FROM (t.entered_at - epm.received_at)) / 60, 0) END) as avg_ticket_creation_minutes',
        ),
      ] : [];
      const { from, to } = reportTimestampBounds(reportWindow, timeZone, new Date());
      const ticketsHref = (provider = '', measured = false) => ticketScope ? ticketReportHref('client', [
        { path: 'email_processed_window', operator: 'in', value: [from, to ?? '', provider, ...(measured ? ['ticket_creation'] : [])] },
      ]) : undefined;
      const processedInRange = knex.raw(
        `epm.processed_at >= ?::timestamptz ${to ? 'AND epm.processed_at < ?::timestamptz' : ''}`,
        to ? [from, to] : [from],
      );
      // Keep channels with no messages by applying the window inside the join.
      const withRecentProcessedMessages = (query: Knex.QueryBuilder) =>
        scopedDb.tenantJoinSubquery(
          query,
          scopedDb.table('email_processed_messages as epm').where(processedInRange).select('epm.*').as('epm'),
          'ep.id',
          'epm.provider_id',
          { type: 'left', rootTenantColumn: 'ep.tenant', joinedTenantColumn: 'epm.tenant' },
        );

    const [providerRows, summaryRow, statusRows, channelRows] = await Promise.all([
      scopedDb.table('email_providers')
        .select('id', 'is_active', 'status'),
      withTicketFromProcessedMessage(scopedDb.table('email_processed_messages as epm')).where(processedInRange)
        .select(
          knex.raw('COUNT(*)::int as processed_emails'),
          ...ticketAggregates,
          knex.raw("SUM(CASE WHEN epm.processing_status = 'failed' THEN 1 ELSE 0 END)::int as failed_emails"),
          knex.raw(
            'AVG(CASE WHEN epm.received_at IS NOT NULL AND epm.processed_at IS NOT NULL THEN GREATEST(EXTRACT(EPOCH FROM (epm.processed_at - epm.received_at)) / 60, 0) END) as avg_processing_minutes',
          ),
        )
        .first(),
      scopedDb.table('email_processed_messages as epm').where(processedInRange)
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
          ...ticketAggregates,
          knex.raw("SUM(CASE WHEN epm.processing_status = 'failed' THEN 1 ELSE 0 END)::int as failed_emails"),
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
          ticketsCreated: ticketScope ? toCount(summaryRow?.tickets_created) : null,
          failedEmails: toCount((summaryRow as any)?.failed_emails),
          avgProcessingMinutes: toNullableNumber((summaryRow as any)?.avg_processing_minutes),
          avgTicketCreationMinutes: toNullableNumber((summaryRow as any)?.avg_ticket_creation_minutes),
        },
        ticketsHref: ticketsHref(),
        avgTicketCreationHref: summaryRow?.avg_ticket_creation_minutes == null ? undefined : ticketsHref('', true),
        byStatus: statusRows.map((row) => ({
          label: row.label || 'unknown',
          count: toCount(row.count),
        })),
        channels: channelRows.map((row) => ({
          providerId: row.id,
          ticketsHref: ticketsHref(row.id),
          avgTicketCreationHref: row.avg_ticket_creation_minutes == null ? undefined : ticketsHref(row.id, true),
          providerName: row.provider_name || row.mailbox || 'Unnamed channel',
          mailbox: row.mailbox || '',
          providerType: row.provider_type || 'unknown',
          isActive: Boolean(row.is_active),
          status: row.status || 'unknown',
          processedEmails: toCount(row.processed_emails),
          ticketsCreated: ticketScope ? toCount(row.tickets_created) : null,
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
      const db = await clientScopedTenantDb(knex, tenant, user, {
        reportId: 'helpdesk.ticket_aging',
        dataResources: report.dataResources ?? {},
        requestCache,
      });
      const base = db.table('tickets as t');
      const open = filterReportTickets(base, tenant, [openTicket]);
      const asOf = new Date();
      const ageKeys = ['under2Days', 'days2To7', 'days8To30', 'over30Days'] as const;
      const ageLabels = ['Under 2 days', '2 to 7 days', '8 to 30 days', 'Over 30 days'];
      const ages = ticketAgeGroups(asOf);
      const responses: Array<{ label: string; clauses: PredicateClause[] }> = [
        { label: 'Awaiting customer', clauses: [ticketBucketDimension('response_state', 'awaiting_client')] },
        { label: 'Awaiting internal', clauses: [ticketBucketDimension('response_state', 'awaiting_internal')] },
        { label: 'No response state', clauses: [{ path: 'response_state', operator: 'not_in', value: ['awaiting_client', 'awaiting_internal'] }] },
      ];
      const oldest = db.tenantJoin(open.clone(), 'clients as c', 't.client_id', 'c.client_id', { type: 'left' });

      const [counts, oldestRows] = await Promise.all([
        open.select(
          knex.raw('COUNT(*)::int as open'),
          ...ageKeys.map((key, i) => ticketReportCount(knex, tenant, key, ages[i])),
          ...responses.map(({ clauses }, i) => ticketReportCount(knex, tenant, `response_${i}`, clauses)),
        ).first(),
        filterReportTickets(oldest, tenant, ticketRange('entered_at', reportWindow, timeZone, asOf))
          .select(
            ...TICKET_AUTHORIZATION_COLUMNS.map((column) => `t.${column}`),
            't.ticket_number', 't.title', 't.entered_at',
            knex.raw("COALESCE(c.client_name, 'No client') as client_name"),
            knex.raw("GREATEST(FLOOR(EXTRACT(EPOCH FROM (?::timestamptz - t.entered_at)) / 86400), 0)::int as age_days", [asOf.toISOString()]),
          )
          .orderBy('t.entered_at', 'asc')
          .limit(10),
      ]);
      const byAge = ageKeys.map((key, i) => ({
        label: ageLabels[i],
        count: toCount(counts?.[key]),
        href: ticketReportHref('client', [openTicket, ...ages[i]]),
      }));

    const typedOldestRows = oldestRows as Array<TicketRecordRow & {
      ticket_id: string;
      ticket_number: string | number | null;
      title: string | null;
      client_name: string | null;
      entered_at: Date | string | null;
      age_days: number | string | null;
    }>;

    const projectedOldestRows = await projectReadableTicketRows(knex, tenant, user, typedOldestRows, requestCache);

      return {
        rangeDays: reportWindow.rangeDays,
        range: reportWindow.range,
        summary: {
          open: toCount(counts?.open),
          under2Days: byAge[0].count,
          days2To7: byAge[1].count,
          days8To30: byAge[2].count,
          over30Days: byAge[3].count,
        },
        summaryLinks: {
          open: ticketReportHref('client', [openTicket]),
          ...Object.fromEntries(ageKeys.map((key, i) => [key, byAge[i].href])),
        },
        byAge,
        byResponseState: responses.map(({ label, clauses }, i) => ({
          label,
          count: toCount(counts?.[`response_${i}`]),
          href: ticketReportHref('client', [openTicket, ...clauses]),
        })).filter(row => row.count > 0).sort((a, b) => b.count - a.count),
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
