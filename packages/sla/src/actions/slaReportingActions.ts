'use server';

/**
 * SLA Reporting Actions
 *
 * Server actions for SLA dashboard and reporting.
 * Provides metrics, compliance rates, breach statistics, and trend data.
 *
 * Every action here is the `sla` catalog report, so it is refused unless the caller is an internal user
 * holding `reports.read` + `ticket.read` on a tenant at or above the entry's tier, and the rows it reads are
 * narrowed to the clients that caller may see. The refusal is *returned* rather than thrown: Next.js replaces
 * a thrown message on the way to the browser, so a dashboard that wants to say "this report is not for you"
 * instead of "it broke" needs the catalogued sentence to travel as a payload.
 */

import { createTenantKnex, withTransaction } from '@alga-psa/db';
import { withAuth } from '@alga-psa/auth';
import { reportAccessRefusal } from '@alga-psa/reporting/catalog/assertReportAccess';
import {
  isActionMessageError,
  isActionPermissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { clientScopedTenantDb } from '@alga-psa/reporting/lib/reports/clientScope';
import { reportTimeZone, reportMidnight } from '@alga-psa/reporting/lib/reportExecutionClock';
import { exclusiveEndBound } from '@alga-psa/reporting/actions/reportRange';
import { Knex } from 'knex';
import {
  ISlaReportingFilters,
  ISlaComplianceRate,
  ISlaAverageTimeMetrics,
  ISlaBreachRateByDimension,
  ISlaTrendDataPoint,
  ISlaRecentBreach,
  ISlaTicketAtRisk,
  ISlaOverview
} from '../types';

// ============================================================================
// Helper Functions
// ============================================================================

/**
 * Apply common filters to a query builder.
 */
function applyFilters(
  tenant: string,
  query: Knex.QueryBuilder,
  filters: ISlaReportingFilters,
  tableAlias: string = 't'
): Knex.QueryBuilder {
  if (filters.dateFrom) {
    query.where(`${tableAlias}.entered_at`, '>=', reportMidnight(tenant, filters.dateFrom, filters?.timeZone));
  }
  if (filters.dateTo) {
    // `dateTo` is the window's last calendar day, inclusive. `entered_at` is a timestamptz, so a bare day
    // compared `<=` would be read as that day's midnight and every ticket entered on it — on the default
    // window, today's — would fall out of the figures the header says it is showing.
    query.where(`${tableAlias}.entered_at`, '<', reportMidnight(tenant, exclusiveEndBound(filters.dateTo), filters?.timeZone));
  }
  if (filters.boardId) {
    query.where(`${tableAlias}.board_id`, filters.boardId);
  }
  if (filters.clientId) {
    query.where(`${tableAlias}.client_id`, filters.clientId);
  }
  if (filters.priorityId) {
    query.where(`${tableAlias}.priority_id`, filters.priorityId);
  }
  if (filters.technicianId) {
    query.where(`${tableAlias}.assigned_to`, filters.technicianId);
  }
  if (filters.slaPolicyId) {
    query.where(`${tableAlias}.sla_policy_id`, filters.slaPolicyId);
  }

  return query;
}

/** The overview composes three of the actions below; none of them can refuse once its own gate passed. */
function assertNotRefused<T>(value: T, part: string): void {
  if (isActionMessageError(value) || isActionPermissionError(value)) {
    throw new Error(`SLA overview: ${part} was refused after the overview's own gate allowed it`);
  }
}

// ============================================================================
// Compliance Rate Metrics
// ============================================================================

/**
 * Get SLA compliance rate metrics.
 */
export const getSlaComplianceRate = withAuth(async (
  user,
  { tenant },
  filters: ISlaReportingFilters = {}
): Promise<ISlaComplianceRate | ActionPermissionError | ActionMessageError> => {
  const { knex: db } = await createTenantKnex();
  const refused = await reportAccessRefusal(user, tenant, 'sla', db);
  if (refused) return refused;

  return withTransaction(db, async (trx: Knex.Transaction) => {
    const scopedDb = await clientScopedTenantDb(trx, tenant, user, { reportId: 'sla' });

    // Get tickets with SLA tracking that have been closed/resolved
    let query = scopedDb.table<any>('tickets as t')
      .whereNotNull('t.sla_policy_id')
      .where(function() {
        this.whereNotNull('t.sla_response_met')
          .orWhereNotNull('t.sla_resolution_met');
      });

    query = applyFilters(tenant, query, filters);

    const tickets = await query.select(
      't.sla_response_met',
      't.sla_resolution_met'
    );

    const totalTickets = tickets.length;
    let responseMetCount = 0;
    let responseBreachedCount = 0;
    let resolutionMetCount = 0;
    let resolutionBreachedCount = 0;

    for (const ticket of tickets) {
      if (ticket.sla_response_met === true) responseMetCount++;
      if (ticket.sla_response_met === false) responseBreachedCount++;
      if (ticket.sla_resolution_met === true) resolutionMetCount++;
      if (ticket.sla_resolution_met === false) resolutionBreachedCount++;
    }

    const responseTotal = responseMetCount + responseBreachedCount;
    const resolutionTotal = resolutionMetCount + resolutionBreachedCount;

    const responseRate = responseTotal > 0 ? (responseMetCount / responseTotal) * 100 : 100;
    const resolutionRate = resolutionTotal > 0 ? (resolutionMetCount / resolutionTotal) * 100 : 100;
    const overallRate = (responseRate + resolutionRate) / 2;

    return {
      overallRate: Math.round(overallRate * 10) / 10,
      responseRate: Math.round(responseRate * 10) / 10,
      resolutionRate: Math.round(resolutionRate * 10) / 10,
      totalTickets,
      responseMetCount,
      responseBreachedCount,
      resolutionMetCount,
      resolutionBreachedCount
    };
  });
});

// ============================================================================
// Average Time Metrics
// ============================================================================

/**
 * Get average response and resolution time metrics.
 */
export const getAverageTimesMetrics = withAuth(async (
  user,
  { tenant },
  filters: ISlaReportingFilters = {}
): Promise<ISlaAverageTimeMetrics | ActionPermissionError | ActionMessageError> => {
  const { knex: db } = await createTenantKnex();
  const refused = await reportAccessRefusal(user, tenant, 'sla', db);
  if (refused) return refused;

  return withTransaction(db, async (trx: Knex.Transaction) => {
    const scopedDb = await clientScopedTenantDb(trx, tenant, user, { reportId: 'sla' });

    // Get average actual times
    let query = scopedDb.table<any>('tickets as t')
      .whereNotNull('t.sla_policy_id');

    query = applyFilters(tenant, query, filters);

    const avgTimes = await query
      .select(
        trx.raw(`
          AVG(EXTRACT(EPOCH FROM (t.sla_response_at - t.sla_started_at)) / 60) as avg_response_minutes,
          AVG(EXTRACT(EPOCH FROM (t.sla_resolution_at - t.sla_started_at)) / 60) as avg_resolution_minutes
        `)
      )
      .first() as unknown as { avg_response_minutes: number; avg_resolution_minutes: number } | undefined;

    // Get average target times from policy targets
    let targetQuery = scopedDb.table<any>('tickets as t')
      .whereNotNull('t.sla_policy_id');
    scopedDb.tenantJoin(targetQuery, 'sla_policy_targets as spt', 't.sla_policy_id', 'spt.sla_policy_id', {
      on: (join) => {
        join.andOn('t.priority_id', 'spt.priority_id');
      },
    });

    targetQuery = applyFilters(tenant, targetQuery, filters);

    const avgTargets = await targetQuery
      .select(
        trx.raw(`
          AVG(spt.response_time_minutes) as avg_target_response_minutes,
          AVG(spt.resolution_time_minutes) as avg_target_resolution_minutes
        `)
      )
      .first() as unknown as { avg_target_response_minutes: number; avg_target_resolution_minutes: number } | undefined;

    return {
      avgResponseMinutes: Math.round(avgTimes?.avg_response_minutes || 0),
      avgResolutionMinutes: Math.round(avgTimes?.avg_resolution_minutes || 0),
      avgTargetResponseMinutes: Math.round(avgTargets?.avg_target_response_minutes || 0),
      avgTargetResolutionMinutes: Math.round(avgTargets?.avg_target_resolution_minutes || 0)
    };
  });
});

// ============================================================================
// Breach Rate by Dimension
// ============================================================================

/**
 * Get breach rate grouped by priority.
 */
export const getBreachRateByPriority = withAuth(async (
  user,
  { tenant },
  filters: ISlaReportingFilters = {}
): Promise<ISlaBreachRateByDimension[] | ActionPermissionError | ActionMessageError> => {
  const { knex: db } = await createTenantKnex();
  const refused = await reportAccessRefusal(user, tenant, 'sla', db);
  if (refused) return refused;

  return withTransaction(db, async (trx: Knex.Transaction) => {
    const scopedDb = await clientScopedTenantDb(trx, tenant, user, { reportId: 'sla' });
    let query = scopedDb.table<any>('tickets as t')
      .whereNotNull('t.sla_policy_id')
      .where(function() {
        this.whereNotNull('t.sla_response_met')
          .orWhereNotNull('t.sla_resolution_met');
      });
    scopedDb.tenantJoin(query, 'priorities as p', 't.priority_id', 'p.priority_id');

    query = applyFilters(tenant, query, filters);

    const results = await query
      .select(
        't.priority_id as dimension_id',
        'p.priority_name as dimension_name',
        trx.raw('COUNT(*) as total_tickets'),
        trx.raw(`
          SUM(CASE WHEN t.sla_response_met = false OR t.sla_resolution_met = false THEN 1 ELSE 0 END) as breached_count
        `)
      )
      .groupBy('t.priority_id', 'p.priority_name', 'p.order_number')
      .orderBy('p.order_number');

    return results.map(row => ({
      dimensionId: row.dimension_id,
      dimensionName: row.dimension_name,
      totalTickets: parseInt(row.total_tickets),
      breachedCount: parseInt(row.breached_count),
      breachRate: Math.round((parseInt(row.breached_count) / parseInt(row.total_tickets)) * 1000) / 10
    }));
  });
});

/**
 * Get breach rate grouped by technician.
 */
export const getBreachRateByTechnician = withAuth(async (
  user,
  { tenant },
  filters: ISlaReportingFilters = {}
): Promise<ISlaBreachRateByDimension[] | ActionPermissionError | ActionMessageError> => {
  const { knex: db } = await createTenantKnex();
  const refused = await reportAccessRefusal(user, tenant, 'sla', db);
  if (refused) return refused;

  return withTransaction(db, async (trx: Knex.Transaction) => {
    const scopedDb = await clientScopedTenantDb(trx, tenant, user, { reportId: 'sla' });
    let query = scopedDb.table<any>('tickets as t')
      .whereNotNull('t.sla_policy_id')
      .whereNotNull('t.assigned_to')
      .where(function() {
        this.whereNotNull('t.sla_response_met')
          .orWhereNotNull('t.sla_resolution_met');
      });
    scopedDb.tenantJoin(query, 'users as u', 't.assigned_to', 'u.user_id', { type: 'left' });

    query = applyFilters(tenant, query, filters);

    const results = await query
      .select(
        't.assigned_to as dimension_id',
        trx.raw(`COALESCE(u.first_name || ' ' || u.last_name, 'Unknown') as dimension_name`),
        trx.raw('COUNT(*) as total_tickets'),
        trx.raw(`
          SUM(CASE WHEN t.sla_response_met = false OR t.sla_resolution_met = false THEN 1 ELSE 0 END) as breached_count
        `)
      )
      .groupBy('t.assigned_to', 'u.first_name', 'u.last_name')
      .orderBy('breached_count', 'desc')
      .limit(10);

    return results.map(row => ({
      dimensionId: row.dimension_id,
      dimensionName: row.dimension_name.trim(),
      totalTickets: parseInt(row.total_tickets),
      breachedCount: parseInt(row.breached_count),
      breachRate: Math.round((parseInt(row.breached_count) / parseInt(row.total_tickets)) * 1000) / 10
    }));
  });
});

/**
 * Get breach rate grouped by client.
 */
export const getBreachRateByClient = withAuth(async (
  user,
  { tenant },
  filters: ISlaReportingFilters = {}
): Promise<ISlaBreachRateByDimension[] | ActionPermissionError | ActionMessageError> => {
  const { knex: db } = await createTenantKnex();
  const refused = await reportAccessRefusal(user, tenant, 'sla', db);
  if (refused) return refused;

  return withTransaction(db, async (trx: Knex.Transaction) => {
    const scopedDb = await clientScopedTenantDb(trx, tenant, user, { reportId: 'sla' });
    let query = scopedDb.table<any>('tickets as t')
      .whereNotNull('t.sla_policy_id')
      .where(function() {
        this.whereNotNull('t.sla_response_met')
          .orWhereNotNull('t.sla_resolution_met');
      });
    scopedDb.tenantJoin(query, 'clients as c', 't.client_id', 'c.client_id');

    query = applyFilters(tenant, query, filters);

    const results = await query
      .select(
        't.client_id as dimension_id',
        'c.client_name as dimension_name',
        trx.raw('COUNT(*) as total_tickets'),
        trx.raw(`
          SUM(CASE WHEN t.sla_response_met = false OR t.sla_resolution_met = false THEN 1 ELSE 0 END) as breached_count
        `)
      )
      .groupBy('t.client_id', 'c.client_name')
      .orderBy('breached_count', 'desc')
      .limit(10);

    return results.map(row => ({
      dimensionId: row.dimension_id,
      dimensionName: row.dimension_name,
      totalTickets: parseInt(row.total_tickets),
      breachedCount: parseInt(row.breached_count),
      breachRate: Math.round((parseInt(row.breached_count) / parseInt(row.total_tickets)) * 1000) / 10
    }));
  });
});

// ============================================================================
// Trend Data
// ============================================================================

/**
 * Get SLA compliance trend over time.
 */
export const getSlaTrend = withAuth(async (
  user,
  { tenant },
  filters: ISlaReportingFilters = {},
  days: number = 30
): Promise<ISlaTrendDataPoint[] | ActionPermissionError | ActionMessageError> => {
  const { knex: db } = await createTenantKnex();
  const refused = await reportAccessRefusal(user, tenant, 'sla', db);
  if (refused) return refused;

  return withTransaction(db, async (trx: Knex.Transaction) => {
    const scopedDb = await clientScopedTenantDb(trx, tenant, user, { reportId: 'sla' });
    const zone = reportTimeZone(tenant, filters?.timeZone);
    const dateFrom = filters.dateFrom || new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString().split('T')[0];

    let query = scopedDb.table<any>('tickets as t')
      .whereNotNull('t.sla_policy_id')
      .whereNotNull('t.closed_at')
      .where('t.closed_at', '>=', reportMidnight(tenant, dateFrom, filters?.timeZone));

    if (filters.dateTo) {
      // Inclusive last day again: without the step to the following midnight the trend's final point —
      // today's — is always missing from a window that ends today.
      query.where('t.closed_at', '<', reportMidnight(tenant, exclusiveEndBound(filters.dateTo), filters?.timeZone));
    }
    if (filters.boardId) {
      query.where('t.board_id', filters.boardId);
    }
    if (filters.clientId) {
      query.where('t.client_id', filters.clientId);
    }

    const results = await query
      .select(
        zone ? trx.raw('(t.closed_at AT TIME ZONE ?)::date::text as date', [zone]) : trx.raw('DATE(t.closed_at) as date'),
        trx.raw('COUNT(*) as ticket_count'),
        trx.raw(`
          SUM(CASE WHEN t.sla_response_met = false OR t.sla_resolution_met = false THEN 1 ELSE 0 END) as breach_count
        `)
      )
      .groupByRaw('1')
      .orderBy('date') as any[];

    return results.map((row: any) => {
      const ticketCount = parseInt(row.ticket_count);
      const breachCount = parseInt(row.breach_count);
      const metCount = ticketCount - breachCount;
      const complianceRate = ticketCount > 0 ? (metCount / ticketCount) * 100 : 100;

      return {
        date: row.date instanceof Date ? row.date.toISOString().split('T')[0] : row.date,
        complianceRate: Math.round(complianceRate * 10) / 10,
        ticketCount,
        breachCount
      };
    });
  });
});

// ============================================================================
// Recent Breaches
// ============================================================================

/**
 * Get recent SLA breaches.
 */
export const getRecentBreaches = withAuth(async (
  user,
  { tenant },
  filters: ISlaReportingFilters = {},
  limit: number = 10
): Promise<ISlaRecentBreach[] | ActionPermissionError | ActionMessageError> => {
  const { knex: db } = await createTenantKnex();
  const refused = await reportAccessRefusal(user, tenant, 'sla', db);
  if (refused) return refused;

  return withTransaction(db, async (trx: Knex.Transaction) => {
    const scopedDb = await clientScopedTenantDb(trx, tenant, user, { reportId: 'sla' });
    let query = scopedDb.table<any>('tickets as t')
      .whereNotNull('t.sla_policy_id')
      .where(function() {
        this.where('t.sla_response_met', false)
          .orWhere('t.sla_resolution_met', false);
      });
    scopedDb.tenantJoin(query, 'clients as c', 't.client_id', 'c.client_id');
    scopedDb.tenantJoin(query, 'priorities as p', 't.priority_id', 'p.priority_id');
    scopedDb.tenantJoin(query, 'users as u', 't.assigned_to', 'u.user_id', { type: 'left' });

    query = applyFilters(tenant, query, filters);

    const results = await query
      .select(
        't.ticket_id',
        't.ticket_number',
        't.title as ticket_title',
        'c.client_name',
        'p.priority_name',
        trx.raw(`COALESCE(u.first_name || ' ' || u.last_name, NULL) as assignee_name`),
        't.sla_response_met',
        't.sla_resolution_met',
        trx.raw(`COALESCE(t.sla_resolution_at, t.sla_response_at, t.updated_at) as breached_at`)
      )
      .orderBy('breached_at', 'desc')
      .limit(limit);

    return results.map(row => ({
      ticketId: row.ticket_id,
      ticketNumber: row.ticket_number,
      ticketTitle: row.ticket_title,
      companyName: row.client_name,
      priorityName: row.priority_name,
      assigneeName: row.assignee_name?.trim() || null,
      responseBreached: row.sla_response_met === false,
      resolutionBreached: row.sla_resolution_met === false,
      breachedAt: row.breached_at instanceof Date ? row.breached_at.toISOString() : row.breached_at
    }));
  });
});

// ============================================================================
// Tickets at Risk
// ============================================================================

/**
 * Get tickets that are at risk of breaching SLA.
 */
export const getTicketsAtRisk = withAuth(async (
  user,
  { tenant },
  limit: number = 10
): Promise<ISlaTicketAtRisk[] | ActionPermissionError | ActionMessageError> => {
  const { knex: db } = await createTenantKnex();
  const refused = await reportAccessRefusal(user, tenant, 'sla', db);
  if (refused) return refused;

  return withTransaction(db, async (trx: Knex.Transaction) => {
    const scopedDb = await clientScopedTenantDb(trx, tenant, user, { reportId: 'sla' });
    const now = new Date();

    // Get open tickets with SLA tracking
    const ticketsQuery = scopedDb.table<any>('tickets as t');
    scopedDb.tenantJoin(ticketsQuery, 'clients as c', 't.client_id', 'c.client_id');
    scopedDb.tenantJoin(ticketsQuery, 'priorities as p', 't.priority_id', 'p.priority_id');
    scopedDb.tenantJoin(ticketsQuery, 'users as u', 't.assigned_to', 'u.user_id', { type: 'left' });
    scopedDb.tenantJoin(ticketsQuery, 'statuses as s', 't.status_id', 's.status_id');

    const tickets = await ticketsQuery
      .whereNotNull('t.sla_policy_id')
      .where('s.is_closed', false)
      .whereNull('t.sla_paused_at') // Not paused
      .where(function() {
        // Has pending response or resolution SLA
        this.where(function() {
          this.whereNull('t.sla_response_at')
            .whereNotNull('t.sla_response_due_at');
        }).orWhere(function() {
          this.whereNull('t.sla_resolution_at')
            .whereNotNull('t.sla_resolution_due_at');
        });
      })
      .select(
        't.ticket_id',
        't.ticket_number',
        't.title as ticket_title',
        'c.client_name',
        'p.priority_name',
        trx.raw(`COALESCE(u.first_name || ' ' || u.last_name, NULL) as assignee_name`),
        't.sla_response_at',
        't.sla_response_due_at',
        't.sla_resolution_due_at',
        't.sla_started_at'
      )
      .orderByRaw(`
        LEAST(
          COALESCE(t.sla_response_due_at, '9999-12-31'::timestamp),
          COALESCE(t.sla_resolution_due_at, '9999-12-31'::timestamp)
        ) ASC
      `)
      .limit(limit * 2); // Get more to filter

    const atRiskTickets: ISlaTicketAtRisk[] = [];

    for (const ticket of tickets) {
      // Check response SLA first (if not yet responded)
      if (!ticket.sla_response_at && ticket.sla_response_due_at) {
        const dueAt = new Date(ticket.sla_response_due_at);
        const startedAt = new Date(ticket.sla_started_at);
        const totalMinutes = (dueAt.getTime() - startedAt.getTime()) / (1000 * 60);
        const elapsedMinutes = (now.getTime() - startedAt.getTime()) / (1000 * 60);
        const minutesRemaining = (dueAt.getTime() - now.getTime()) / (1000 * 60);
        const percentElapsed = totalMinutes > 0 ? (elapsedMinutes / totalMinutes) * 100 : 0;

        // At risk if > 50% elapsed
        if (percentElapsed >= 50) {
          atRiskTickets.push({
            ticketId: ticket.ticket_id,
            ticketNumber: ticket.ticket_number,
            ticketTitle: ticket.ticket_title,
            companyName: ticket.client_name,
            priorityName: ticket.priority_name,
            assigneeName: ticket.assignee_name?.trim() || null,
            minutesRemaining: Math.round(minutesRemaining),
            percentElapsed: Math.round(percentElapsed * 10) / 10,
            slaType: 'response',
            dueAt: dueAt.toISOString()
          });
        }
      }

      // Check resolution SLA
      if (ticket.sla_resolution_due_at) {
        const dueAt = new Date(ticket.sla_resolution_due_at);
        const startedAt = new Date(ticket.sla_started_at);
        const totalMinutes = (dueAt.getTime() - startedAt.getTime()) / (1000 * 60);
        const elapsedMinutes = (now.getTime() - startedAt.getTime()) / (1000 * 60);
        const minutesRemaining = (dueAt.getTime() - now.getTime()) / (1000 * 60);
        const percentElapsed = totalMinutes > 0 ? (elapsedMinutes / totalMinutes) * 100 : 0;

        // At risk if > 50% elapsed
        if (percentElapsed >= 50) {
          atRiskTickets.push({
            ticketId: ticket.ticket_id,
            ticketNumber: ticket.ticket_number,
            ticketTitle: ticket.ticket_title,
            companyName: ticket.client_name,
            priorityName: ticket.priority_name,
            assigneeName: ticket.assignee_name?.trim() || null,
            minutesRemaining: Math.round(minutesRemaining),
            percentElapsed: Math.round(percentElapsed * 10) / 10,
            slaType: 'resolution',
            dueAt: dueAt.toISOString()
          });
        }
      }
    }

    // Sort by minutes remaining (most urgent first) and limit
    return atRiskTickets
      .sort((a, b) => a.minutesRemaining - b.minutesRemaining)
      .slice(0, limit);
  });
});

// ============================================================================
// Combined Overview
// ============================================================================

/**
 * Get combined SLA overview for dashboard.
 */
export const getSlaOverview = withAuth(async (
  user,
  { tenant },
  filters: ISlaReportingFilters = {}
): Promise<ISlaOverview | ActionPermissionError | ActionMessageError> => {
  const { knex: db } = await createTenantKnex();
  const refused = await reportAccessRefusal(user, tenant, 'sla', db);
  if (refused) return refused;

  return withTransaction(db, async (trx: Knex.Transaction) => {
    const scopedDb = await clientScopedTenantDb(trx, tenant, user, { reportId: 'sla' });

    // Get compliance metrics - call the wrapped functions directly with just filters
    // (they get user/tenant from session automatically)
    // Both re-run the gate this action just passed with the same report id, so a refusal here cannot
    // happen; assert it rather than fold a refusal payload into the overview.
    const complianceResult = await getSlaComplianceRate(filters);
    assertNotRefused(complianceResult, 'compliance rate');
    const averageTimesResult = await getAverageTimesMetrics(filters);
    assertNotRefused(averageTimesResult, 'average times');

    // Get active ticket counts
    let activeQuery = scopedDb.table<any>('tickets as t')
      .whereNotNull('t.sla_policy_id')
      .where('s.is_closed', false);
    scopedDb.tenantJoin(activeQuery, 'statuses as s', 't.status_id', 's.status_id');

    activeQuery = applyFilters(tenant, activeQuery, filters);

    const activeCounts = await activeQuery
      .select(
        trx.raw('COUNT(*) as active_count'),
        trx.raw(`
          SUM(CASE WHEN t.sla_paused_at IS NOT NULL THEN 1 ELSE 0 END) as paused_count
        `),
        trx.raw(`
          SUM(CASE
            WHEN t.sla_response_met = false OR t.sla_resolution_met = false THEN 1
            ELSE 0
          END) as breached_count
        `)
      )
      .first() as unknown as { active_count: string; paused_count: string; breached_count: string } | undefined;

    // Get at-risk count (simplified - tickets > 75% elapsed)
    const atRiskTickets = await getTicketsAtRisk(100);
    assertNotRefused(atRiskTickets, 'tickets at risk');
    const atRiskCount = atRiskTickets.filter(t => t.percentElapsed >= 75 && t.minutesRemaining > 0).length;

    return {
      compliance: complianceResult,
      averageTimes: averageTimesResult,
      activeTicketsCount: parseInt(activeCounts?.active_count || '0'),
      atRiskCount,
      breachedCount: parseInt(activeCounts?.breached_count || '0'),
      pausedCount: parseInt(activeCounts?.paused_count || '0')
    };
  });
});
