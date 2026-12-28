import type { Knex } from 'knex';
import type { PredicateClause } from '@alga-psa/predicates';
import { compilePredicateFragment } from '@alga-psa/predicates/sql';
import { createTicketQuerySchema } from '@alga-psa/shared/lib/ticketQuery/ticketQuerySchema';
import { toZonedInstant } from '@alga-psa/shared/lib/recurrence/toZonedInstant';
import { exclusiveEndBound, type ResolvedReportRange } from './reportRange';

const DAY_MS = 86_400_000;

export function reportTimestampBounds(window: ResolvedReportRange, timeZone: string, asOf: Date) {
  if (!window.range) return { from: new Date(asOf.getTime() - window.rangeDays * DAY_MS).toISOString() };

  const { from, to } = window.range;
  return {
    from: toZonedInstant(from, '00:00', timeZone).toISOString(),
    to: toZonedInstant(exclusiveEndBound(to), '00:00', timeZone).toISOString(),
  };
}

export function ticketRange(
  path: 'entered_at' | 'closed_at',
  window: ResolvedReportRange,
  timeZone: string,
  asOf: Date,
): PredicateClause[] {
  const { from, to } = reportTimestampBounds(window, timeZone, asOf);
  return [
    { path, operator: 'gte', value: from },
    ...(to ? [{ path, operator: 'lt' as const, value: to }] : []),
  ];
}

export function ticketAgeGroups(asOf: Date): PredicateClause[][] {
  const cutoff = (days: number) => new Date(asOf.getTime() - days * DAY_MS).toISOString();
  const from = (days: number): PredicateClause => ({ path: 'entered_at', operator: 'gte', value: cutoff(days) });
  const before = (days: number): PredicateClause => ({ path: 'entered_at', operator: 'lt', value: cutoff(days) });
  return [[from(2)], [before(2), from(7)], [before(7), from(30)], [before(30)]];
}

export function ticketReportPredicate(tenant: string, clauses: PredicateClause[]) {
  const fragment = compilePredicateFragment(createTicketQuerySchema(), { join: 'and', clauses }, { rootAlias: 't', tenant });
  return { sql: fragment.sql, bindings: fragment.bindings as Knex.RawBinding[] };
}

export function filterReportTickets(query: Knex.QueryBuilder, tenant: string, clauses: PredicateClause[]) {
  const { sql, bindings } = ticketReportPredicate(tenant, clauses);
  return query.whereRaw(sql, bindings);
}

export function ticketReportCount(knex: Knex, tenant: string, name: string, clauses: PredicateClause[]) {
  const { sql, bindings } = ticketReportPredicate(tenant, clauses);
  return knex.raw(`COUNT(*) FILTER (WHERE ${sql}) AS ??`, [...bindings, name]);
}

export function ticketBucketDimension(path: 'status_id' | 'priority_id' | 'assigned_to' | 'response_state' | 'client_id', value: string | null): PredicateClause {
  return value === null ? { path, operator: 'is_empty' } : { path, operator: 'equals', value };
}
