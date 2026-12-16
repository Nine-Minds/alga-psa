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

/** Apply the common SLA reporting filters to a query over `tickets as <alias>`. */
export function applySlaMetricsFilters(
  query: Knex.QueryBuilder,
  filters: SlaMetricsFilters,
  tableAlias: string = 't',
): Knex.QueryBuilder {
  if (filters.dateFrom) {
    query.where(`${tableAlias}.entered_at`, '>=', filters.dateFrom);
  }
  if (filters.dateTo) {
    // A calendar day includes its whole final day; an instant retains its precision.
    const day = filters.dateTo.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(day)) {
      const next = new Date(`${day}T00:00:00.000Z`);
      next.setUTCDate(next.getUTCDate() + 1);
      query.where(`${tableAlias}.entered_at`, '<', next.toISOString().slice(0, 10));
    } else {
      query.where(`${tableAlias}.entered_at`, filters.endExclusive === false ? '<=' : '<', filters.dateTo);
    }
  }
  if (filters.boardId) {
    query.where(`${tableAlias}.board_id`, filters.boardId);
  }
  if (filters.boardIds) {
    // Empty list = nothing visible, which knex renders as a false predicate.
    query.whereIn(`${tableAlias}.board_id`, filters.boardIds);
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

/** Met and breached counts, and the rates they imply, for SLA-tracked tickets. */
export async function querySlaComplianceRate(
  conn: Knex | Knex.Transaction,
  tenant: string,
  filters: SlaMetricsFilters = {},
  scopedDb: ReturnType<typeof tenantDb> = tenantDb(conn, tenant),
): Promise<SlaComplianceCounts> {

  // Tickets with SLA tracking that have been responded to or resolved
  let query = scopedDb.table<any>('tickets as t')
    .whereNotNull('t.sla_policy_id')
    .where(function (this: Knex.QueryBuilder) {
      this.whereNotNull('t.sla_response_met')
        .orWhereNotNull('t.sla_resolution_met');
    });

  query = applySlaMetricsFilters(query, filters);

  const tickets = await query.select(
    't.sla_response_met',
    't.sla_resolution_met',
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
