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

import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import { withAuth } from '@alga-psa/auth';
import { reportAccessRefusal } from '@alga-psa/reporting/catalog/assertReportAccess';
import {
  permissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import type { IUserWithRoles } from '@alga-psa/types';
import type { PredicateClause } from '@alga-psa/predicates';
import { resolveTicketPopulationScope, TicketPopulationPermissionError } from '@alga-psa/shared/lib/ticketQuery/ticketPopulationScope';
import { SLA_AT_RISK_REMAINING_FRACTION } from '@alga-psa/shared/lib/ticketQuery/ticketSlaSql';
import { openTicket, ticketReportHref } from '@alga-psa/shared/lib/ticketQuery/ticketPopulation';
import { filterReportTickets, ticketBucketDimension, ticketReportCount } from '@alga-psa/reporting/actions/ticketReportPopulation';
import { reportTimeZone, reportMidnight } from '@alga-psa/reporting/lib/reportExecutionClock';
import { exclusiveEndBound } from '@alga-psa/reporting/actions/reportRange';
import { Knex } from 'knex';
import {
  applySlaMetricsFilters,
  slaReportPopulation,
  SLA_TRACKED,
  SLA_MEASURED,
  SLA_RECORDED_BREACH,
  querySlaAverageTimes,
  querySlaComplianceRate,
} from '@alga-psa/shared/lib/sla/slaMetricsQueries';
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
 * Resolve the window's calendar days to instants in the report's time zone.
 * Without a zone the bare days pass through: the shared predicate already
 * treats `dateTo` as an inclusive last day, so advancing it here too would
 * count an extra day.
 */
function zonedFilters(tenant: string, filters: ISlaReportingFilters): ISlaReportingFilters {
  if (!reportTimeZone(tenant, filters.timeZone)) return filters;
  return {
    ...filters,
    dateFrom: filters.dateFrom && reportMidnight(tenant, filters.dateFrom, filters.timeZone),
    dateTo: filters.dateTo && reportMidnight(tenant, exclusiveEndBound(filters.dateTo), filters.timeZone),
  };
}

/**
 * Apply common filters to a query builder. The predicate itself is shared with
 * the client service summary (@alga-psa/shared/lib/sla/slaMetricsQueries), so
 * both read the same rows for the same filters.
 */
function applyFilters(
  tenant: string,
  query: Knex.QueryBuilder,
  filters: ISlaReportingFilters,
  tableAlias: string = 't'
): Knex.QueryBuilder {
  return applySlaMetricsFilters(query, zonedFilters(tenant, filters), tableAlias);
}

function ticketPopulationError(error: unknown) {
  if (error instanceof TicketPopulationPermissionError) return permissionError(error.message);
  throw error;
}

async function slaScopedDb(trx: Knex.Transaction, tenant: string, user: IUserWithRoles) {
  const db = tenantDb(trx, tenant);
  const scope = await resolveTicketPopulationScope(trx, tenant, user, 'client');
  return new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === 'table') return (name: string) => scope.apply(target.table(name));
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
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
    const scopedDb = await slaScopedDb(trx, tenant, user);
    return querySlaComplianceRate(trx, tenant, zonedFilters(tenant, filters), scopedDb);
  }).catch(ticketPopulationError);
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
    const scopedDb = await slaScopedDb(trx, tenant, user);
    return querySlaAverageTimes(trx, tenant, zonedFilters(tenant, filters), scopedDb);
  }).catch(ticketPopulationError);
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
    const scopedDb = await slaScopedDb(trx, tenant, user);
    const population: PredicateClause[] = [SLA_TRACKED, SLA_MEASURED, ...slaReportPopulation(zonedFilters(tenant, filters)),
      { path: 'priority_id', operator: 'is_not_empty' }];
    const query = filterReportTickets(scopedDb.table('tickets as t'), tenant, population);
    scopedDb.tenantJoin(query, 'priorities as p', 't.priority_id', 'p.priority_id');

    const results = await query
      .select(
        't.priority_id as dimension_id',
        'p.priority_name as dimension_name',
        trx.raw('COUNT(*) as total_tickets'),
        ticketReportCount(trx, tenant, 'breached_count', [SLA_RECORDED_BREACH]),
      )
      .groupBy('t.priority_id', 'p.priority_name', 'p.order_number')
      .orderBy('p.order_number');

    return results.map(row => ({
      dimensionId: row.dimension_id,
      ticketsHref: ticketReportHref('client', [...population, ticketBucketDimension('priority_id', row.dimension_id)]),
      breachesHref: ticketReportHref('client', [...population, ticketBucketDimension('priority_id', row.dimension_id), SLA_RECORDED_BREACH]),
      dimensionName: row.dimension_name,
      totalTickets: parseInt(row.total_tickets),
      breachedCount: parseInt(row.breached_count),
      breachRate: Math.round((parseInt(row.breached_count) / parseInt(row.total_tickets)) * 1000) / 10
    }));
  }).catch(ticketPopulationError);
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
    const scopedDb = await slaScopedDb(trx, tenant, user);
    const population: PredicateClause[] = [SLA_TRACKED, SLA_MEASURED, ...slaReportPopulation(zonedFilters(tenant, filters)),
      { path: 'assigned_to', operator: 'is_not_empty' }];
    const query = filterReportTickets(scopedDb.table('tickets as t'), tenant, population);
    scopedDb.tenantJoin(query, 'users as u', 't.assigned_to', 'u.user_id', { type: 'left' });

    const results = await query
      .select(
        't.assigned_to as dimension_id',
        trx.raw(`COALESCE(u.first_name || ' ' || u.last_name, 'Unknown') as dimension_name`),
        trx.raw('COUNT(*) as total_tickets'),
        ticketReportCount(trx, tenant, 'breached_count', [SLA_RECORDED_BREACH]),
      )
      .groupBy('t.assigned_to', 'u.first_name', 'u.last_name')
      .orderBy('breached_count', 'desc')
      .limit(10);

    return results.map(row => ({
      dimensionId: row.dimension_id,
      ticketsHref: ticketReportHref('client', [...population, ticketBucketDimension('assigned_to', row.dimension_id)]),
      breachesHref: ticketReportHref('client', [...population, ticketBucketDimension('assigned_to', row.dimension_id), SLA_RECORDED_BREACH]),
      dimensionName: row.dimension_name.trim(),
      totalTickets: parseInt(row.total_tickets),
      breachedCount: parseInt(row.breached_count),
      breachRate: Math.round((parseInt(row.breached_count) / parseInt(row.total_tickets)) * 1000) / 10
    }));
  }).catch(ticketPopulationError);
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
    const scopedDb = await slaScopedDb(trx, tenant, user);
    const population: PredicateClause[] = [SLA_TRACKED, SLA_MEASURED, ...slaReportPopulation(zonedFilters(tenant, filters)),
      { path: 'client_id', operator: 'is_not_empty' }];
    const query = filterReportTickets(scopedDb.table('tickets as t'), tenant, population);
    scopedDb.tenantJoin(query, 'clients as c', 't.client_id', 'c.client_id');

    const results = await query
      .select(
        't.client_id as dimension_id',
        'c.client_name as dimension_name',
        trx.raw('COUNT(*) as total_tickets'),
        ticketReportCount(trx, tenant, 'breached_count', [SLA_RECORDED_BREACH]),
      )
      .groupBy('t.client_id', 'c.client_name')
      .orderBy('breached_count', 'desc')
      .limit(10) as Array<{ dimension_id: string; dimension_name: string; total_tickets: string; breached_count: string }>;

    return results.map(row => ({
      dimensionId: row.dimension_id,
      ticketsHref: ticketReportHref('client', [...population, ticketBucketDimension('client_id', row.dimension_id)]),
      breachesHref: ticketReportHref('client', [...population, ticketBucketDimension('client_id', row.dimension_id), SLA_RECORDED_BREACH]),
      dimensionName: row.dimension_name,
      totalTickets: parseInt(row.total_tickets),
      breachedCount: parseInt(row.breached_count),
      breachRate: Math.round((parseInt(row.breached_count) / parseInt(row.total_tickets)) * 1000) / 10
    }));
  }).catch(ticketPopulationError);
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
    const scopedDb = await slaScopedDb(trx, tenant, user);
    const zone = reportTimeZone(tenant, filters?.timeZone) ?? 'UTC';
    const dateFrom = filters.dateFrom || new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
    const population = [SLA_TRACKED, ...slaReportPopulation(zonedFilters(tenant, { ...filters, dateFrom, timeZone: zone }), 'closed_at')];
    const query = filterReportTickets(scopedDb.table('tickets as t'), tenant, population);

    const results = await query
      .select(
        trx.raw('(t.closed_at AT TIME ZONE ?)::date::text as date', [zone]),
        trx.raw('COUNT(*) as ticket_count'),
        ticketReportCount(trx, tenant, 'breach_count', [SLA_RECORDED_BREACH]),
      )
      .groupByRaw('1')
      .orderBy('date') as any[];

    return results.map((row: any) => {
      const ticketCount = parseInt(row.ticket_count);
      const breachCount = parseInt(row.breach_count);
      const metCount = ticketCount - breachCount;
      const complianceRate = ticketCount > 0 ? (metCount / ticketCount) * 100 : 100;

      const date: string = row.date;
      const day = slaReportPopulation(zonedFilters(tenant, { dateFrom: date, dateTo: date, timeZone: zone }), 'closed_at');
      return {
        date,
        ticketsHref: ticketReportHref('client', [...population, ...day]),
        breachesHref: ticketReportHref('client', [...population, ...day, SLA_RECORDED_BREACH]),
        complianceRate: Math.round(complianceRate * 10) / 10,
        ticketCount,
        breachCount
      };
    });
  }).catch(ticketPopulationError);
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
    const scopedDb = await slaScopedDb(trx, tenant, user);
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
  }).catch(ticketPopulationError);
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
    const scopedDb = await slaScopedDb(trx, tenant, user);
    const now = new Date();

    const risk: PredicateClause = { path: 'sla_at_risk_at', operator: 'equals', value: now.toISOString() };
    const ticketsQuery = filterReportTickets(scopedDb.table('tickets as t'), tenant, [openTicket, risk]);
    scopedDb.tenantJoin(ticketsQuery, 'clients as c', 't.client_id', 'c.client_id', { type: 'left' });
    scopedDb.tenantJoin(ticketsQuery, 'priorities as p', 't.priority_id', 'p.priority_id', { type: 'left' });
    scopedDb.tenantJoin(ticketsQuery, 'users as u', 't.assigned_to', 'u.user_id', { type: 'left' });

    const tickets = await ticketsQuery
      .select(
        't.ticket_id',
        't.ticket_number',
        't.title as ticket_title',
        'c.client_name',
        'p.priority_name',
        trx.raw(`COALESCE(u.first_name || ' ' || u.last_name, NULL) as assignee_name`),
        't.sla_response_at',
        't.sla_resolution_at',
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
      .limit(Math.max(1, Math.min(500, Math.floor(Number(limit) || 10))));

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

        if (Math.floor(minutesRemaining) <= Math.floor(totalMinutes) * SLA_AT_RISK_REMAINING_FRACTION) {
          atRiskTickets.push({
            ticketId: ticket.ticket_id,
            ticketNumber: ticket.ticket_number,
            ticketTitle: ticket.ticket_title,
            companyName: ticket.client_name ?? '',
            priorityName: ticket.priority_name ?? '',
            assigneeName: ticket.assignee_name?.trim() || null,
            minutesRemaining: Math.round(minutesRemaining),
            percentElapsed: Math.round(percentElapsed * 10) / 10,
            slaType: 'response',
            dueAt: dueAt.toISOString()
          });
        }
      }

      // Check resolution SLA
      if (!ticket.sla_resolution_at && ticket.sla_resolution_due_at) {
        const dueAt = new Date(ticket.sla_resolution_due_at);
        const startedAt = new Date(ticket.sla_started_at);
        const totalMinutes = (dueAt.getTime() - startedAt.getTime()) / (1000 * 60);
        const elapsedMinutes = (now.getTime() - startedAt.getTime()) / (1000 * 60);
        const minutesRemaining = (dueAt.getTime() - now.getTime()) / (1000 * 60);
        const percentElapsed = totalMinutes > 0 ? (elapsedMinutes / totalMinutes) * 100 : 0;

        // At risk if > 50% elapsed
        if (Math.floor(minutesRemaining) <= Math.floor(totalMinutes) * SLA_AT_RISK_REMAINING_FRACTION) {
          atRiskTickets.push({
            ticketId: ticket.ticket_id,
            ticketNumber: ticket.ticket_number,
            ticketTitle: ticket.ticket_title,
            companyName: ticket.client_name ?? '',
            priorityName: ticket.priority_name ?? '',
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
  }).catch(ticketPopulationError);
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
    const scopedDb = await slaScopedDb(trx, tenant, user);

    const normalized = zonedFilters(tenant, filters);
    const entered = slaReportPopulation(normalized);
    const measured = [SLA_TRACKED, SLA_MEASURED, ...entered];
    const open = [openTicket, SLA_TRACKED, ...entered];
    const risk: PredicateClause = { path: 'sla_at_risk_at', operator: 'equals', value: new Date().toISOString() };
    const paused: PredicateClause = { path: 'sla_state', operator: 'equals', value: 'paused' };
    const [compliance, averageTimes, counts] = await Promise.all([
      querySlaComplianceRate(trx, tenant, normalized, scopedDb),
      querySlaAverageTimes(trx, tenant, normalized, scopedDb),
      filterReportTickets(scopedDb.table('tickets as t'), tenant, open).select(
        trx.raw('COUNT(*)::int AS active'),
        ticketReportCount(trx, tenant, 'paused', [paused]),
        ticketReportCount(trx, tenant, 'breached', [SLA_RECORDED_BREACH]),
        ticketReportCount(trx, tenant, 'at_risk', [risk]),
      ).first(),
    ]);

    return {
      compliance,
      averageTimes,
      activeTicketsCount: Number(counts?.active ?? 0),
      atRiskCount: Number(counts?.at_risk ?? 0),
      breachedCount: Number(counts?.breached ?? 0),
      pausedCount: Number(counts?.paused ?? 0),
      links: {
        tracked: ticketReportHref('client', measured),
        responseMeasured: ticketReportHref('client', [...measured, { path: 'sla_response_met', operator: 'is_not_empty' }]),
        resolutionMeasured: ticketReportHref('client', [...measured, { path: 'sla_resolution_met', operator: 'is_not_empty' }]),
        responseMet: ticketReportHref('client', [...measured, { path: 'sla_response_met', operator: 'equals', value: true }]),
        responseBreached: ticketReportHref('client', [...measured, { path: 'sla_response_met', operator: 'equals', value: false }]),
        atRisk: ticketReportHref('client', [...open, risk]),
        paused: ticketReportHref('client', [...open, paused]),
      },
    };
  }).catch(ticketPopulationError);
});
