/**
 * SLA compliance and average-time figures for a filtered set of tickets.
 *
 * The SLA dashboard (@alga-psa/sla) and the client service summary
 * (@alga-psa/reporting) ask these two questions of the same rows, so the
 * arithmetic lives here rather than in either package: a package-level import
 * of the SLA actions from reporting closes a dependency cycle
 * (reporting -> sla -> notifications -> telephony -> clients -> reporting),
 * and a second copy would be a second definition of "met".
 *
 * These are plain queries on a caller-supplied connection — no authorization,
 * no transaction of their own. Every caller decides who may ask.
 */

import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import type { PredicateClause } from '@alga-psa/predicates';
import { compilePredicateFragment } from '@alga-psa/predicates/sql';
import { createTicketQuerySchema } from '../ticketQuery/ticketQuerySchema';

export interface SlaMetricsFilters {
  /** Tickets raised at or after this instant */
  dateFrom?: string;
  /** Inclusive calendar day or exclusive timestamp by default. */
  dateTo?: string;
  endExclusive?: boolean;
  boardId?: string;
  /** Boards the caller may read; an empty list means nothing is visible */
  boardIds?: string[];
  clientId?: string;
  priorityId?: string;
  technicianId?: string;
  slaPolicyId?: string;
}

export interface SlaComplianceCounts {
  overallRate: number;
  responseRate: number;
  resolutionRate: number;
  totalTickets: number;
  responseMetCount: number;
  responseBreachedCount: number;
  resolutionMetCount: number;
  resolutionBreachedCount: number;
}

export interface SlaAverageTimes {
  avgResponseMinutes: number;
  avgResolutionMinutes: number;
  avgTargetResponseMinutes: number;
  avgTargetResolutionMinutes: number;
}

export const SLA_TRACKED: PredicateClause = { path: 'sla_policy_id', operator: 'is_not_empty' };
export const SLA_MEASURED: PredicateClause = { path: 'sla_measured', operator: 'equals', value: true };
export const SLA_RECORDED_BREACH: PredicateClause = { path: 'sla_recorded_breach', operator: 'equals', value: true };

/** Calendar-only values are interpreted in UTC after any caller-specific zone conversion. */
export function slaReportPopulation(filters: SlaMetricsFilters, datePath: 'entered_at' | 'closed_at' = 'entered_at'): PredicateClause[] {
  const clauses: PredicateClause[] = [];
  if (filters.dateFrom) clauses.push({ path: datePath, operator: 'gte', value: filters.dateFrom });
  if (filters.dateTo) {
    const day = filters.dateTo.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(day)) {
      const next = new Date(`${day}T00:00:00.000Z`);
      next.setUTCDate(next.getUTCDate() + 1);
      clauses.push({ path: datePath, operator: 'lt', value: next.toISOString().slice(0, 10) });
    } else {
      clauses.push({ path: datePath, operator: filters.endExclusive === false ? 'lte' : 'lt', value: filters.dateTo });
    }
  }
  if (filters.boardIds) clauses.push({ path: 'board_id', operator: 'in', value: filters.boardIds });
  const dimensions = {
    board_id: filters.boardId,
    client_id: filters.clientId,
    priority_id: filters.priorityId,
    assigned_to: filters.technicianId,
    sla_policy_id: filters.slaPolicyId,
  };
  for (const [path, value] of Object.entries(dimensions)) {
    if (value) clauses.push({ path, operator: 'equals', value });
  }
  return clauses;
}

export function applySlaMetricsFilters(
  query: Knex.QueryBuilder,
  filters: SlaMetricsFilters,
  tableAlias = 't',
): Knex.QueryBuilder {
  const { sql, bindings } = compilePredicateFragment(createTicketQuerySchema(),
    { join: 'and', clauses: slaReportPopulation(filters) }, { rootAlias: tableAlias });
  return query.whereRaw(sql, bindings as Knex.RawBinding[]);
}

/** Met and breached counts, and the rates they imply, for SLA-tracked tickets. */
export async function querySlaComplianceRate(
  conn: Knex | Knex.Transaction,
  tenant: string,
  filters: SlaMetricsFilters = {},
  scopedDb: ReturnType<typeof tenantDb> = tenantDb(conn, tenant),
): Promise<SlaComplianceCounts> {

  const query = scopedDb.table<any>('tickets as t');
  const clauses = [SLA_TRACKED, SLA_MEASURED, ...slaReportPopulation(filters)];
  const { sql, bindings } = compilePredicateFragment(createTicketQuerySchema(), { join: 'and', clauses }, { rootAlias: 't', tenant });
  const counts = await query.whereRaw(sql, bindings as Knex.RawBinding[]).select(conn.raw(`
    COUNT(*)::int AS total,
    COUNT(*) FILTER (WHERE t.sla_response_met IS TRUE)::int AS response_met,
    COUNT(*) FILTER (WHERE t.sla_response_met IS FALSE)::int AS response_breached,
    COUNT(*) FILTER (WHERE t.sla_resolution_met IS TRUE)::int AS resolution_met,
    COUNT(*) FILTER (WHERE t.sla_resolution_met IS FALSE)::int AS resolution_breached
  `)).first();
  const totalTickets = Number(counts?.total ?? 0);
  const responseMetCount = Number(counts?.response_met ?? 0);
  const responseBreachedCount = Number(counts?.response_breached ?? 0);
  const resolutionMetCount = Number(counts?.resolution_met ?? 0);
  const resolutionBreachedCount = Number(counts?.resolution_breached ?? 0);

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
    resolutionBreachedCount,
  };
}

/** Average response and resolution times, beside the averages of their targets. */
export async function querySlaAverageTimes(
  conn: Knex | Knex.Transaction,
  tenant: string,
  filters: SlaMetricsFilters = {},
  scopedDb: ReturnType<typeof tenantDb> = tenantDb(conn, tenant),
): Promise<SlaAverageTimes> {

  let query = scopedDb.table<any>('tickets as t')
    .whereNotNull('t.sla_policy_id');

  query = applySlaMetricsFilters(query, filters);

  const avgTimes = await query
    .select(
      conn.raw(`
        AVG(EXTRACT(EPOCH FROM (t.sla_response_at - t.sla_started_at)) / 60) as avg_response_minutes,
        AVG(EXTRACT(EPOCH FROM (t.sla_resolution_at - t.sla_started_at)) / 60) as avg_resolution_minutes
      `),
    )
    .first() as unknown as { avg_response_minutes: number; avg_resolution_minutes: number } | undefined;

  // Target times come from the policy targets that match the ticket's priority
  let targetQuery = scopedDb.table<any>('tickets as t')
    .whereNotNull('t.sla_policy_id');
  scopedDb.tenantJoin(targetQuery, 'sla_policy_targets as spt', 't.sla_policy_id', 'spt.sla_policy_id', {
    on: (join) => {
      join.andOn('t.priority_id', 'spt.priority_id');
    },
  });

  targetQuery = applySlaMetricsFilters(targetQuery, filters);

  const avgTargets = await targetQuery
    .select(
      conn.raw(`
        AVG(spt.response_time_minutes) as avg_target_response_minutes,
        AVG(spt.resolution_time_minutes) as avg_target_resolution_minutes
      `),
    )
    .first() as unknown as { avg_target_response_minutes: number; avg_target_resolution_minutes: number } | undefined;

  return {
    avgResponseMinutes: Math.round(avgTimes?.avg_response_minutes || 0),
    avgResolutionMinutes: Math.round(avgTimes?.avg_resolution_minutes || 0),
    avgTargetResponseMinutes: Math.round(avgTargets?.avg_target_response_minutes || 0),
    avgTargetResolutionMinutes: Math.round(avgTargets?.avg_target_resolution_minutes || 0),
  };
}
