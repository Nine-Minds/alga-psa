/**
 * The client service summary: what the MSP did for one client in one window.
 *
 * Deliberately NOT a 'use server' module. It is the one builder both surfaces
 * run — the MSP report (hub + client page) and the client portal report — so
 * the numbers a client reads in the portal are, to the row, the numbers the MSP
 * prints and hands them. The access decisions live in the two action wrappers;
 * everything here takes an already-resolved client, window and section list.
 *
 * Each section is individually omittable, and the result echoes both what it
 * carries and what was left out (with why), so a surface can say "SLA is not
 * shown here" instead of silently rendering a report with a hole in it.
 */

import type { PredicateClause } from '@alga-psa/predicates';
import { ticketReportHref } from '@alga-psa/shared/lib/ticketQuery/ticketPopulation';
import { filterReportTickets, ticketBucketDimension, ticketRange } from '../ticketReportPopulation';
import type { Knex } from 'knex';
import { commercialTimeEntrySql } from '@alga-psa/types';
import { tenantDb } from '@alga-psa/db';
import {
  applyTicketVisibilityFilter,
  type TicketVisibilityScope,
} from '@alga-psa/authorization/portal/visibility';
import {
  querySlaAverageTimes,
  querySlaComplianceRate,
  slaReportPopulation,
  SLA_TRACKED,
} from '@alga-psa/shared/lib/sla/slaMetricsQueries';
import { queryClientPrepaidPeriod } from '../../lib/clientMetrics/clientPrepaidPeriod';
import { queryClientSurveyPeriodSummary } from '@alga-psa/shared/lib/surveys/clientPeriodSummary';
import {
  queryClientHoursByService,
  zonedDayStart,
} from '../../lib/clientMetrics';
import { type ResolvedReportRange } from '../reportRange';
import type { ReportDateRange, ReportRangeEcho } from '../helpdeskReportActions';

export const CLIENT_SERVICE_SUMMARY_SECTIONS = [
  'tickets',
  'sla',
  'hours',
  'buckets',
  'projects',
  'csat',
] as const;

export type ClientServiceSummarySection = (typeof CLIENT_SERVICE_SUMMARY_SECTIONS)[number];

/**
 * Why a section is not in the report:
 * - `permission`: the viewer's role does not grant the underlying data,
 * - `setting`: the MSP switched this section off for the client portal,
 * - `scope`: the viewer only sees part of the client (a contact-scoped portal
 *   user), so a client-wide figure would tell them more than they may know.
 */
export type ClientServiceSummaryOmissionReason = 'permission' | 'setting' | 'scope';

export interface ClientServiceSummaryOmission {
  section: ClientServiceSummarySection;
  reason: ClientServiceSummaryOmissionReason;
}

export interface ClientServiceSummaryTicketRow {
  ticketId: string;
  ticketNumber: string;
  title: string;
  priority: string;
  status: string;
  openedAt: string;
  closedAt: string | null;
}

export interface ClientServiceSummaryTickets {
  openedInPeriod: number;
  links?: { opened: string; closed: string; openAtEnd: string };
  closedInPeriod: number;
  /** Still open when the window ended (entered by then, not closed before it). */
  openAtPeriodEnd: number;
  byStatus: Array<{ label: string; count: number }>;
  /** Per-ticket rows; only built when the caller asked for detail. */
  rows: ClientServiceSummaryTicketRow[];
}

export interface ClientServiceSummarySla {
  links?: {
    response: string;
    resolution: string;
    avgResponse: string;
    avgResolution: string;
    targetResponse: string;
    targetResolution: string;
  };
  responseMet: number;
  responseMissed: number;
  resolutionMet: number;
  resolutionMissed: number;
  responseRate: number | null;
  resolutionRate: number | null;
  avgResponseMinutes: number;
  avgResolutionMinutes: number;
  targetResponseMinutes: number;
  targetResolutionMinutes: number;
}

export interface ClientServiceSummaryHours {
  totalHours: number;
  billableHours: number;
  /**
   * Hours per service. Time logged without a service is its own row with an
   * empty `serviceId`/`serviceName`, which each surface labels in the viewer's
   * language; dropping it would make the lines disagree with the total.
   */
  byService: Array<{ serviceId: string; serviceName: string; hours: number }>;
}

export interface ClientServiceSummaryBucket {
  /**
   * Stable identity for list rendering. Two contract lines may name their pool
   * the same thing, so the label alone is not unique on one client.
   */
  bucketKey: string;
  label: string;
  serviceName: string;
  purchasedHours: number;
  /** Null when retained draws cannot be allocated to the requested dates. */
  usedHours: number | null;
  /** Null when the allowance's period, and so its carry, cannot be resolved. */
  rolloverHours: number | null;
  remainingHours: number | null;
  periodStart: string | null;
  periodEnd: string | null;
}

export interface ClientServiceSummaryProjectRow {
  projectId: string;
  projectNumber: string;
  projectName: string;
  statusName: string;
  startDate: string | null;
  endDate: string | null;
  /** A recorded transition into a closed status inside the report window. */
  completedInPeriod: boolean;
  /** Detail only: hours logged against the project's tasks, and its budget. */
  actualHours: number | null;
  budgetedHours: number | null;
  estimatedHours: number | null;
}

export interface ClientServiceSummaryProjects {
  open: number;
  /** Projects with a recorded completion in the window, including reopened projects. */
  completedInPeriod: number;
  rows: ClientServiceSummaryProjectRow[];
}

export interface ClientServiceSummaryCsat {
  periodAverage: number | null;
  responseCount: number;
  responseRate: number | null;
  allTimeAverage: number | null;
}

export interface ClientServiceSummary extends ReportRangeEcho {
  clientId: string;
  clientName: string;
  /** Zone used to resolve the window and display ticket instants. */
  timeZone: string;
  /** The window as calendar days, including for a rolling preset. */
  period: ReportDateRange;
  includedSections: ClientServiceSummarySection[];
  omittedSections: ClientServiceSummaryOmission[];
  tickets: ClientServiceSummaryTickets | null;
  sla: ClientServiceSummarySla | null;
  hours: ClientServiceSummaryHours | null;
  buckets: ClientServiceSummaryBucket[] | null;
  projects: ClientServiceSummaryProjects | null;
  csat: ClientServiceSummaryCsat | null;
}

export interface BuildClientServiceSummaryOptions {
  sections: readonly ClientServiceSummarySection[];
  omitted: readonly ClientServiceSummaryOmission[];
  /**
   * Internal-staff detail: per-ticket rows and per-project hours against
   * estimate. The portal never asks for it — those fields are not on any
   * portal page today.
   */
  detail: boolean;
  /**
   * The portal caller's resolved visibility context. Given, every ticket-derived
   * figure (ticket counts, SLA, satisfaction) is restricted to what that contact
   * may read — boards their visibility group exposes included, which is why the
   * client-wide `client_id` filter alone is not enough. Omitted for MSP staff,
   * who read the whole client.
   */
  ticketVisibility?: TicketVisibilityScope;
}

function toCount(value: unknown): number {
  return Number(value ?? 0) || 0;
}

function toNullableNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function minutesToHours(value: unknown): number {
  return Math.round(((Number(value ?? 0) || 0) / 60) * 10) / 10;
}

function toIsoString(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  return typeof value === 'string' ? value : '';
}

function toDayString(value: unknown): string | null {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).slice(0, 10);
}

/**
 * The window as two instants, for the helpers that take dates rather than the
 * resolved window (the SLA actions, the hours query, the survey summary). A
 * rolling preset is counted back from now; a custom window uses the viewer's
 * calendar days in their zone, using the same calendar-day boundaries as the reports hub.
 */
export interface ClientServiceSummaryWindowBounds {
  from: Date;
  to: Date;
  fromDay: string;
  toDay: string;
}

export function windowBounds(
  reportWindow: ResolvedReportRange,
  timeZone: string,
): ClientServiceSummaryWindowBounds {
  if (reportWindow.range) {
    // Midnight-to-midnight in the viewer's zone. Formatting the instant through
    // the zone and reading it back is how the rest of the reports pin a day.
    const from = zonedDayStart(reportWindow.range.from, timeZone);
    const to = zonedDayStart(reportWindow.range.to, timeZone, 1);
    return { from, to, fromDay: reportWindow.range.from, toDay: reportWindow.range.to };
  }
  const to = new Date();
  const from = new Date(to.getTime() - reportWindow.rangeDays * 86_400_000);
  return {
    from,
    to,
    fromDay: from.toISOString().slice(0, 10),
    toDay: to.toISOString().slice(0, 10),
  };
}

export async function buildClientServiceSummary(
  conn: Knex | Knex.Transaction,
  tenant: string,
  clientId: string,
  reportWindow: ResolvedReportRange,
  timeZone: string,
  options: BuildClientServiceSummaryOptions,
): Promise<ClientServiceSummary> {
  const scopedDb = tenantDb(conn, tenant);
  const wanted = new Set(options.sections);
  const omitted = [...options.omitted];
  const bounds = windowBounds(reportWindow, timeZone);
  const visibility = options.ticketVisibility;

  // Boards the viewer may read, or null for "every board". The ticket queries
  // get the whole visibility predicate; the SLA and satisfaction figures are
  // aggregates with no contact predicate available, so they take the board
  // restriction and are dropped outright for a viewer who only sees part of
  // the client's tickets — a client-wide rate would tell them more than they
  // may know.
  const visibleBoardIds = visibility ? visibility.visibleBoardIds : null;
  if (visibility && visibility.effectiveTicketScope !== 'client') {
    for (const section of ['sla', 'csat'] as const) {
      if (wanted.delete(section)) omitted.push({ section, reason: 'scope' });
    }
  }

  const clientRow = await scopedDb.table('clients')
    .where({ client_id: clientId })
    .select('client_name')
    .first();

  const [tickets, sla, hours, buckets, projects, csat] = await Promise.all([
    wanted.has('tickets')
      ? buildTickets(conn, tenant, scopedDb, reportWindow, timeZone, clientId, options.detail, visibility)
      : Promise.resolve(null),
    wanted.has('sla') ? buildSla(conn, tenant, clientId, bounds, visibleBoardIds) : Promise.resolve(null),
    wanted.has('hours') ? buildHours(conn, tenant, clientId, bounds) : Promise.resolve(null),
    wanted.has('buckets') ? queryClientPrepaidPeriod(conn, tenant, clientId, bounds) : Promise.resolve(null),
    wanted.has('projects')
      ? buildProjects(conn, scopedDb, clientId, bounds, options.detail)
      : Promise.resolve(null),
    wanted.has('csat')
      ? buildCsat(conn, tenant, clientId, bounds, visibleBoardIds, Boolean(visibility))
      : Promise.resolve(null),
  ]);

  return {
    rangeDays: reportWindow.rangeDays,
    range: reportWindow.range,
    clientId,
    clientName: (clientRow as any)?.client_name ?? '',
    timeZone,
    period: { from: bounds.fromDay, to: bounds.toDay },
    includedSections: CLIENT_SERVICE_SUMMARY_SECTIONS.filter((section) => wanted.has(section)),
    omittedSections: omitted,
    tickets,
    sla,
    hours,
    buckets,
    projects,
    csat,
  };
}

async function buildTickets(
  conn: Knex | Knex.Transaction,
  tenant: string,
  scopedDb: ReturnType<typeof tenantDb>,
  reportWindow: ResolvedReportRange,
  timeZone: string,
  clientId: string,
  detail: boolean,
  visibility?: TicketVisibilityScope,
): Promise<ClientServiceSummaryTickets> {
  const asOf = new Date();
  const entered = ticketRange('entered_at', reportWindow, timeZone, asOf);
  const closedWindow = ticketRange('closed_at', reportWindow, timeZone, asOf);
  const end = (closedWindow[1]?.value as string | undefined) ?? asOf.toISOString();
  const closed: PredicateClause[] = [{ path: 'closed_in_period', operator: 'in', value: closedWindow.map(clause => clause.value as string) }];
  const openAtEnd: PredicateClause[] = [
    { path: 'entered_at', operator: 'lt', value: end },
    { path: 'open_before', operator: 'equals', value: end },
  ];
  const client = ticketBucketDimension('client_id', clientId);

  // One client, and — for a portal viewer — only the tickets their visibility
  // group exposes. The shared predicate is used rather than a board `whereIn`
  // so every grant it already understands (and every one it learns) rides along.
  const byClient = () => {
    const query = scopedDb.table('tickets as t').where('t.client_id', clientId);
    if (visibility) {
      applyTicketVisibilityFilter(query, visibility, {
        boardColumn: 't.board_id',
        contactColumn: 't.contact_name_id',
        billingProfileColumn: 't.billing_profile_id',
        watchListColumn: 't.attributes',
        contactGroupColumn: 't.contact_group_id',
      });
    }
    return query;
  };

  const [openedRow, closedRow, openAtEndRow, statusRows, rows] = await Promise.all([
    filterReportTickets(byClient(), tenant, entered).count<{ count: string }[]>('* as count').first(),
    filterReportTickets(byClient(), tenant, closed).count<{ count: string }[]>('* as count').first(),
    filterReportTickets(byClient(), tenant, openAtEnd).count<{ count: string }[]>('* as count').first(),
    (() => {
      const query = filterReportTickets(byClient(), tenant, entered)
        .select(conn.raw("COALESCE(s.name, '') as label"))
        .count<{ label: string | null; count: string }[]>('* as count')
        .groupBy('s.name')
        .orderBy('count', 'desc');
      scopedDb.tenantJoin(query, 'statuses as s', 't.status_id', 's.status_id', { type: 'left' });
      return query;
    })(),
    detail
      ? (() => {
          const query = filterReportTickets(byClient(), tenant, entered)
            .select(
              't.ticket_id',
              't.ticket_number',
              't.title',
              't.entered_at',
              't.closed_at',
              conn.raw("COALESCE(p.priority_name, '') as priority"),
              conn.raw("COALESCE(s.name, '') as status"),
            )
            .orderBy('t.entered_at', 'desc');
          scopedDb.tenantJoin(query, 'statuses as s', 't.status_id', 's.status_id', { type: 'left' });
          scopedDb.tenantJoin(query, 'priorities as p', 't.priority_id', 'p.priority_id', { type: 'left' });
          return query;
        })()
      : Promise.resolve([] as any[]),
  ]);

  return {
    ...(!visibility ? { links: {
      opened: ticketReportHref('client', [client, ...entered]),
      closed: ticketReportHref('client', [client, ...closed]),
      openAtEnd: ticketReportHref('client', [client, ...openAtEnd]),
    } } : {}),
    openedInPeriod: toCount((openedRow as any)?.count),
    closedInPeriod: toCount((closedRow as any)?.count),
    openAtPeriodEnd: toCount((openAtEndRow as any)?.count),
    byStatus: (statusRows as any[]).map((row) => ({
      label: row.label || '',
      count: toCount(row.count),
    })),
    rows: (rows as any[]).map((row) => ({
      ticketId: row.ticket_id,
      ticketNumber: String(row.ticket_number ?? ''),
      title: row.title ?? '',
      priority: row.priority ?? '',
      status: row.status ?? '',
      openedAt: toIsoString(row.entered_at),
      closedAt: row.closed_at ? toIsoString(row.closed_at) : null,
    })),
  };
}

async function buildSla(
  conn: Knex | Knex.Transaction,
  tenant: string,
  clientId: string,
  bounds: ClientServiceSummaryWindowBounds,
  visibleBoardIds: string[] | null,
): Promise<ClientServiceSummarySla> {
  // The same two queries the SLA dashboard runs (they live in shared/ so both
  // read them); re-deriving them here would be a second definition of "met".
  const filters = {
    clientId,
    dateFrom: bounds.from.toISOString(),
    dateTo: bounds.to.toISOString(),
    endExclusive: true,
    ...(visibleBoardIds ? { boardIds: visibleBoardIds } : {}),
  };
  const [compliance, averages] = await Promise.all([
    querySlaComplianceRate(conn, tenant, filters),
    querySlaAverageTimes(conn, tenant, filters),
  ]);

  const population = [SLA_TRACKED, ...slaReportPopulation(filters)];
  return {
    ...(!visibleBoardIds ? { links: {
      response: ticketReportHref('client', [...population, { path: 'sla_response_met', operator: 'is_not_empty' }]),
      resolution: ticketReportHref('client', [...population, { path: 'sla_resolution_met', operator: 'is_not_empty' }]),
      avgResponse: ticketReportHref('client', [...population,
        { path: 'sla_started_at', operator: 'is_not_empty' },
        { path: 'sla_response_at', operator: 'is_not_empty' },
      ]),
      avgResolution: ticketReportHref('client', [...population,
        { path: 'sla_started_at', operator: 'is_not_empty' },
        { path: 'sla_resolution_at', operator: 'is_not_empty' },
      ]),
      targetResponse: ticketReportHref('client', [...population, { path: 'sla_target_sample', operator: 'equals', value: 'response' }]),
      targetResolution: ticketReportHref('client', [...population, { path: 'sla_target_sample', operator: 'equals', value: 'resolution' }]),
    } } : {}),
    responseMet: compliance.responseMetCount,
    responseMissed: compliance.responseBreachedCount,
    resolutionMet: compliance.resolutionMetCount,
    resolutionMissed: compliance.resolutionBreachedCount,
    responseRate: compliance.responseMetCount + compliance.responseBreachedCount > 0 ? compliance.responseRate : null,
    resolutionRate: compliance.resolutionMetCount + compliance.resolutionBreachedCount > 0 ? compliance.resolutionRate : null,
    avgResponseMinutes: averages.avgResponseMinutes,
    avgResolutionMinutes: averages.avgResolutionMinutes,
    targetResponseMinutes: averages.avgTargetResponseMinutes,
    targetResolutionMinutes: averages.avgTargetResolutionMinutes,
  };
}

async function buildHours(
  conn: Knex | Knex.Transaction,
  tenant: string,
  clientId: string,
  bounds: ClientServiceSummaryWindowBounds,
): Promise<ClientServiceSummaryHours> {
  const rows = await queryClientHoursByService(conn, tenant, clientId, {
    startDate: bounds.from.toISOString(),
    endDate: bounds.to.toISOString(),
    endExclusive: true,
    billableOnly: false,
    // Include nonbillable MSP effort. Time entered without a
    // service comes back as its own row so it is counted in the total and
    // visible in the breakdown instead of quietly disappearing.
    includeUnassigned: true,
  });

  const totalMinutes = rows.reduce((total, row) => total + row.worked_minutes, 0);
  const billableMinutes = rows.reduce((total, row) => total + row.billable_minutes, 0);

  return {
    totalHours: minutesToHours(totalMinutes),
    billableHours: minutesToHours(billableMinutes),
    byService: rows
      .map((row) => ({
        // Empty = time with no service on it; the surfaces name it in the
        // viewer's language rather than carry an English label from here.
        serviceId: row.service_id ?? '',
        serviceName: row.service_name ?? '',
        hours: minutesToHours(row.worked_minutes),
      }))
      .sort((left, right) => right.hours - left.hours),
  };
}

async function buildProjects(
  conn: Knex | Knex.Transaction,
  scopedDb: ReturnType<typeof tenantDb>,
  clientId: string,
  bounds: ClientServiceSummaryWindowBounds,
  detail: boolean,
): Promise<ClientServiceSummaryProjects> {
  const query = scopedDb.table('projects as p').where('p.client_id', clientId);
  // Archived projects are not exposed by the portal project list.
  if (!detail) query.where('p.is_inactive', false);
  scopedDb.tenantJoin(query, 'statuses as s', 'p.status', 's.status_id', { type: 'left' });
  const projectRows = await query
    .select(
      'p.is_inactive',
      'p.project_id',
      'p.completion_timestamps',
      'p.project_number',
      'p.project_name',
      'p.start_date',
      'p.end_date',
      conn.raw("COALESCE(s.name, '') as status_name"),
      conn.raw('COALESCE(s.is_closed, false) as is_closed'),
      conn.raw('COALESCE(p.budgeted_hours, 0) as budgeted_minutes'),
    )
    .orderBy('p.project_name', 'asc');

  const isClosedRow = (row: any): boolean => row.is_closed === true || row.is_closed === 'true';
  const completedInWindow = (row: any): boolean => (row.completion_timestamps ?? [])
    .some((value: string | Date) => {
      const instant = new Date(value).getTime();
      return instant >= bounds.from.getTime() && instant < bounds.to.getTime();
    });

  const rows: ClientServiceSummaryProjectRow[] = projectRows.map((row) => {
    const endDay = toDayString(row.end_date);
    return {
      projectId: row.project_id,
      projectNumber: row.project_number || '',
      projectName: row.project_name || '',
      statusName: row.status_name || '',
      startDate: toDayString(row.start_date),
      endDate: endDay,
      completedInPeriod: completedInWindow(row),
      actualHours: null,
      budgetedHours: detail ? minutesToHours(row.budgeted_minutes) : null,
      estimatedHours: null,
    };
  });

  if (detail && rows.length > 0) {
    const projectIds = rows.map((row) => row.projectId);
    // `project_tasks.actual_hours` is a frozen snapshot (see
    // projectReportActions), so actuals are rolled up live from time entries
    // using the same worked-duration expression.
    const effortQuery = scopedDb.table('project_phases as ph')
      .whereIn('ph.project_id', projectIds)
      .select(
        'ph.project_id',
        conn.raw('COALESCE(SUM(COALESCE(t.estimated_hours, 0)), 0) as estimated_minutes'),
        conn.raw('COALESCE(SUM(COALESCE(ta.actual_minutes, 0)), 0) as actual_minutes'),
      )
      .groupBy('ph.project_id');
    scopedDb.tenantJoin(effortQuery, 'project_tasks as t', 'ph.phase_id', 't.phase_id', { type: 'left' });
    const taskActuals = scopedDb.table('time_entries as te')
      .where('te.work_item_type', 'project_task')
      .whereRaw(commercialTimeEntrySql('te'))
      .groupBy('te.tenant', 'te.work_item_id')
      .select(
        'te.tenant',
        'te.work_item_id',
        conn.raw(
          'COALESCE(SUM(GREATEST(ROUND(EXTRACT(EPOCH FROM (te.end_time - te.start_time)) / 60.0), 0)), 0) as actual_minutes',
        ),
      )
      .as('ta');
    scopedDb.tenantJoinSubquery(effortQuery, taskActuals, 'ta.work_item_id', 't.task_id', {
      type: 'left',
      rootTenantColumn: 't.tenant',
      joinedTenantColumn: 'ta.tenant',
    });

    const effortByProject = new Map<string, { estimated: number; actual: number }>();
    for (const row of (await effortQuery) as any[]) {
      effortByProject.set(row.project_id, {
        estimated: minutesToHours(row.estimated_minutes),
        actual: minutesToHours(row.actual_minutes),
      });
    }
    for (const row of rows) {
      const effort = effortByProject.get(row.projectId);
      row.estimatedHours = effort?.estimated ?? 0;
      row.actualHours = effort?.actual ?? 0;
    }
  }

  return {
    open: projectRows.filter((row) => !row.is_inactive && !isClosedRow(row)).length,
    completedInPeriod: projectRows.filter((row) => completedInWindow(row)).length,
    rows,
  };
}

async function buildCsat(
  conn: Knex | Knex.Transaction,
  tenant: string,
  clientId: string,
  bounds: ClientServiceSummaryWindowBounds,
  visibleBoardIds: string[] | null,
  ticketSubjectsOnly: boolean,
): Promise<ClientServiceSummaryCsat> {
  // MSP aggregates include project surveys. Portal aggregates are ticket-only
  // because their permission and visibility gates authorize ticket subjects.
  const summary = await queryClientSurveyPeriodSummary(
    conn as Knex,
    tenant,
    clientId,
    { from: bounds.from, to: bounds.to, endExclusive: true },
    { boardIds: visibleBoardIds, ticketSubjectsOnly },
  );

  return {
    periodAverage: toNullableNumber(summary.periodAverageRating),
    responseCount: summary.periodResponseCount,
    responseRate: summary.periodResponseRate,
    allTimeAverage: toNullableNumber(summary.allTimeAverageRating),
  };
}
