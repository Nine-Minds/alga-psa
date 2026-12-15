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

import type { Knex } from 'knex';
import { tenantDb, resolveTenantToday } from '@alga-psa/db';
import {
  applyTicketVisibilityFilter,
  type TicketVisibilityScope,
} from '@alga-psa/authorization/portal/visibility';
import {
  querySlaAverageTimes,
  querySlaComplianceRate,
} from '@alga-psa/shared/lib/sla/slaMetricsQueries';
import { queryClientHourBlockBalances } from '@alga-psa/shared/billingClients/hourBlockReadQueries';
import { queryClientSurveyPeriodSummary } from '@alga-psa/shared/lib/surveys/clientPeriodSummary';
import {
  queryClientBucketUsage,
  queryClientHoursByService,
} from '../../lib/clientMetrics';
import { rangeConditionSql, type ResolvedReportRange } from '../reportRange';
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
  closedInPeriod: number;
  /** Still open when the window ended (entered by then, not closed before it). */
  openAtPeriodEnd: number;
  byStatus: Array<{ label: string; count: number }>;
  /** Per-ticket rows; only built when the caller asked for detail. */
  rows: ClientServiceSummaryTicketRow[];
}

export interface ClientServiceSummarySla {
  responseMet: number;
  responseMissed: number;
  resolutionMet: number;
  resolutionMissed: number;
  responseRate: number;
  resolutionRate: number;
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
  usedHours: number;
  rolloverHours: number;
  remainingHours: number;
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
  /** Closed now with a planned deadline in the period; NOT a completion date. */
  completedInPeriod: boolean;
  /** Detail only: hours logged against the project's tasks, and its budget. */
  actualHours: number | null;
  budgetedHours: number | null;
  estimatedHours: number | null;
}

export interface ClientServiceSummaryProjects {
  open: number;
  /** Closed now with a planned deadline in the period; NOT completion history. */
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
  /** The window as calendar days, including for a rolling preset. */
  period: ReportDateRange;
  includedSections: ClientServiceSummarySection[];
  omittedSections: ClientServiceSummaryOmission[];
  tickets: ClientServiceSummaryTickets | null;
  sla: ClientServiceSummarySla | null;
  hours: ClientServiceSummaryHours | null;
  buckets: ClientServiceSummaryBucket[] | null;
  /** Current ledger balances, explicitly separate from the activity window. */
  bucketBalanceAsOf?: string;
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

/** How many rows the per-ticket and per-project tables carry. */
const TICKET_ROW_LIMIT = 200;
const PROJECT_ROW_LIMIT = 50;
const STATUS_BUCKET_LIMIT = 10;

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
 * calendar days in their zone, exactly as {@link rangeConditionSql} does.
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

/** Midnight of `day` (plus `addDays`) in `timeZone`, as an instant. */
function zonedDayStart(day: string, timeZone: string, addDays = 0): Date {
  const base = new Date(`${day}T00:00:00Z`);
  base.setUTCDate(base.getUTCDate() + addDays);
  // The offset the zone had at that wall time; two passes settle DST edges.
  let instant = base;
  for (let pass = 0; pass < 2; pass += 1) {
    const offsetMinutes = zoneOffsetMinutes(instant, timeZone);
    instant = new Date(base.getTime() - offsetMinutes * 60_000);
  }
  return instant;
}

function zoneOffsetMinutes(instant: Date, timeZone: string): number {
  try {
    const formatted = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hour12: false,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).formatToParts(instant);
    const part = (type: string) => Number(formatted.find((entry) => entry.type === type)?.value ?? '0');
    const asUtc = Date.UTC(
      part('year'),
      part('month') - 1,
      part('day'),
      part('hour') % 24,
      part('minute'),
      part('second'),
    );
    return (asUtc - instant.getTime()) / 60_000;
  } catch {
    return 0;
  }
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
  // Billing periods use the tenant's calendar, just like the portal balance card.
  const balanceDay = wanted.has('buckets')
    ? (await resolveTenantToday(conn, tenant)).toString()
    : undefined;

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
      ? buildTickets(conn, scopedDb, reportWindow, timeZone, clientId, options.detail, visibility)
      : Promise.resolve(null),
    wanted.has('sla') ? buildSla(conn, tenant, clientId, bounds, visibleBoardIds) : Promise.resolve(null),
    wanted.has('hours') ? buildHours(conn, tenant, clientId, bounds) : Promise.resolve(null),
    wanted.has('buckets') ? buildBuckets(conn, tenant, clientId, balanceDay!) : Promise.resolve(null),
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
    period: { from: bounds.fromDay, to: bounds.toDay },
    includedSections: CLIENT_SERVICE_SUMMARY_SECTIONS.filter((section) => wanted.has(section)),
    omittedSections: omitted,
    tickets,
    sla,
    hours,
    buckets,
    ...(buckets ? { bucketBalanceAsOf: balanceDay } : {}),
    projects,
    csat,
  };
}

async function buildTickets(
  conn: Knex | Knex.Transaction,
  scopedDb: ReturnType<typeof tenantDb>,
  reportWindow: ResolvedReportRange,
  timeZone: string,
  clientId: string,
  detail: boolean,
  visibility?: TicketVisibilityScope,
): Promise<ClientServiceSummaryTickets> {
  const entered = rangeConditionSql('t.entered_at', reportWindow, timeZone);
  const closed = rangeConditionSql('t.closed_at', reportWindow, timeZone);
  const transition = rangeConditionSql('a.occurred_at', reportWindow, timeZone);
  // Open at the end of the window: raised by then and either still open or
  // closed only after the window ran out. A rolling preset ends at "now", so
  // its upper bound is NOW().
  const windowEnd = reportWindow.range
    ? { sql: '((?::date + 1)::timestamp AT TIME ZONE ?)', bindings: [reportWindow.range.to, timeZone] }
    : { sql: 'NOW()', bindings: [] as Array<string | number> };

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
      });
    }
    return query;
  };

  // A reopen clears tickets.closed_at. Recover the state at the boundary from
  // the first later transition's OLD status, then the last earlier NEW status.
  // Legacy/imported tickets with no activity retain the denormalized fallback.
  const closedAtEndSql = `COALESCE(
    (SELECT s.is_closed FROM ticket_audit_logs a
      JOIN statuses s ON s.tenant = a.tenant AND s.status_id::text = a.changes->'status_id'->>'old'
      WHERE a.tenant = t.tenant AND a.ticket_id = t.ticket_id AND a.occurred_at >= ${windowEnd.sql}
      ORDER BY a.occurred_at, a.created_at, a.audit_id LIMIT 1),
    (SELECT s.is_closed FROM ticket_audit_logs a
      JOIN statuses s ON s.tenant = a.tenant AND s.status_id::text = a.changes->'status_id'->>'new'
      WHERE a.tenant = t.tenant AND a.ticket_id = t.ticket_id AND a.occurred_at < ${windowEnd.sql}
      ORDER BY a.occurred_at DESC, a.created_at DESC, a.audit_id DESC LIMIT 1),
    t.closed_at < ${windowEnd.sql}, false)`;
  const closedAtEndBindings = [...windowEnd.bindings, ...windowEnd.bindings, ...windowEnd.bindings];
  const closureInPeriodSql = `EXISTS (
    SELECT 1 FROM ticket_audit_logs a
      JOIN statuses ns ON ns.tenant = a.tenant AND ns.status_id::text = a.changes->'status_id'->>'new'
      JOIN statuses os ON os.tenant = a.tenant AND os.status_id::text = a.changes->'status_id'->>'old'
    WHERE a.tenant = t.tenant AND a.ticket_id = t.ticket_id
      AND ns.is_closed = true AND COALESCE(os.is_closed, false) = false
      AND ${transition.sql})`;

  const [openedRow, closedRow, openAtEndRow, statusRows, rows] = await Promise.all([
    byClient().whereRaw(entered.sql, entered.bindings).count<{ count: string }[]>('* as count').first(),
    byClient()
      .whereRaw(`(${closureInPeriodSql} OR (${closed.sql}))`, [...transition.bindings, ...closed.bindings])
      .count<{ count: string }[]>('* as count')
      .first(),
    byClient()
      .whereRaw(`t.entered_at < ${windowEnd.sql}`, windowEnd.bindings)
      .whereRaw(`NOT ${closedAtEndSql}`, closedAtEndBindings)
      .count<{ count: string }[]>('* as count')
      .first(),
    (() => {
      const query = byClient()
        .whereRaw(entered.sql, entered.bindings)
        .select(conn.raw("COALESCE(s.name, '') as label"))
        .count<{ label: string | null; count: string }[]>('* as count')
        .groupBy('s.name')
        .orderBy('count', 'desc')
        .limit(STATUS_BUCKET_LIMIT);
      scopedDb.tenantJoin(query, 'statuses as s', 't.status_id', 's.status_id', { type: 'left' });
      return query;
    })(),
    detail
      ? (() => {
          const query = byClient()
            .whereRaw(entered.sql, entered.bindings)
            .select(
              't.ticket_id',
              't.ticket_number',
              't.title',
              't.entered_at',
              't.closed_at',
              conn.raw("COALESCE(p.priority_name, '') as priority"),
              conn.raw("COALESCE(s.name, '') as status"),
            )
            .orderBy('t.entered_at', 'desc')
            .limit(TICKET_ROW_LIMIT);
          scopedDb.tenantJoin(query, 'statuses as s', 't.status_id', 's.status_id', { type: 'left' });
          scopedDb.tenantJoin(query, 'priorities as p', 't.priority_id', 'p.priority_id', { type: 'left' });
          return query;
        })()
      : Promise.resolve([] as any[]),
  ]);

  return {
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

  return {
    responseMet: compliance.responseMetCount,
    responseMissed: compliance.responseBreachedCount,
    resolutionMet: compliance.resolutionMetCount,
    resolutionMissed: compliance.resolutionBreachedCount,
    responseRate: compliance.responseRate,
    resolutionRate: compliance.resolutionRate,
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
    // "Hours logged" has to be every hour logged. Time entered without a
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

async function buildBuckets(
  conn: Knex | Knex.Transaction,
  tenant: string,
  clientId: string,
  today: string,
): Promise<ClientServiceSummaryBucket[]> {
  // These ledgers and their allowance/configuration are mutable. They are
  // current balances, never an invented snapshot of the selected period end.
  const [rows, blocks] = await Promise.all([
    queryClientBucketUsage(conn, tenant, clientId, today),
    queryClientHourBlockBalances(conn, tenant, clientId, today, true),
  ]);
  return [
    ...rows.map((row) => ({
      bucketKey: `${row.contract_line_id}:${row.service_id}`,
      label: row.display_label,
      serviceName: row.service_name,
      purchasedHours: Math.round((row.total_minutes / 60) * 100) / 100,
      usedHours: row.hours_used,
      rolloverHours: Math.round((row.rolled_over_minutes / 60) * 100) / 100,
      remainingHours: row.hours_remaining,
      periodStart: row.period_start ?? null,
      periodEnd: row.period_end ?? null,
    })),
    ...blocks.map((row) => ({
      bucketKey: `block:${row.block_id}`,
      label: [row.contract_name, row.service_name].filter(Boolean).join(' - '),
      serviceName: row.service_name ?? '',
      purchasedHours: Number(row.total_minutes) / 60,
      usedHours: (Number(row.total_minutes) - Number(row.remaining_minutes)) / 60,
      rolloverHours: 0,
      remainingHours: Number(row.remaining_minutes) / 60,
      periodStart: toDayString(row.valid_from),
      periodEnd: toDayString(row.expiration_date),
    })),
  ];
}

async function buildProjects(
  conn: Knex | Knex.Transaction,
  scopedDb: ReturnType<typeof tenantDb>,
  clientId: string,
  bounds: ClientServiceSummaryWindowBounds,
  detail: boolean,
): Promise<ClientServiceSummaryProjects> {
  const activeProjects = () => {
    const query = scopedDb.table('projects as p')
      .where('p.client_id', clientId)
      .where('p.is_inactive', false);
    scopedDb.tenantJoin(query, 'statuses as s', 'p.status', 's.status_id', { type: 'left' });
    return query;
  };

  // The headline counts are taken over every active project, never over the
  // capped row list: a client with more projects than the cap would otherwise
  // be reported as having exactly the cap's worth of open work.
  const countsQuery = activeProjects().select(
    'p.end_date',
    conn.raw('COALESCE(s.is_closed, false) as is_closed'),
  );

  const rowsQuery = activeProjects()
    .select(
      'p.project_id',
      'p.project_number',
      'p.project_name',
      'p.start_date',
      'p.end_date',
      conn.raw("COALESCE(s.name, '') as status_name"),
      conn.raw('COALESCE(s.is_closed, false) as is_closed'),
      conn.raw('COALESCE(p.budgeted_hours, 0) as budgeted_minutes'),
    )
    .orderBy('p.project_name', 'asc')
    .limit(PROJECT_ROW_LIMIT);

  const [countRows, projectRows] = (await Promise.all([countsQuery, rowsQuery])) as [any[], any[]];

  // end_date is a planned deadline, not a completion timestamp. Without stored
  // completion transitions we can only report closed projects due in the window.
  // Every surface/export labels this explicitly; it is not completion history.
  const isClosedRow = (row: any): boolean => row.is_closed === true || row.is_closed === 'true';
  const closedWithDeadlineInWindow = (row: any): boolean => {
    const endDay = toDayString(row.end_date);
    return Boolean(isClosedRow(row) && endDay && endDay >= bounds.fromDay && endDay <= bounds.toDay);
  };

  const rows: ClientServiceSummaryProjectRow[] = projectRows.map((row) => {
    const endDay = toDayString(row.end_date);
    return {
      projectId: row.project_id,
      projectNumber: row.project_number || '',
      projectName: row.project_name || '',
      statusName: row.status_name || '',
      startDate: toDayString(row.start_date),
      endDate: endDay,
      completedInPeriod: closedWithDeadlineInWindow(row),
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
    open: countRows.filter((row) => !isClosedRow(row)).length,
    completedInPeriod: countRows.filter((row) => closedWithDeadlineInWindow(row)).length,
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
