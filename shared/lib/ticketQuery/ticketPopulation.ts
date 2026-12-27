import type { PredicateClause, PredicateGroup } from '@alga-psa/predicates';
import type { TicketReportScope, TicketStat, ITicketListFilters } from '@alga-psa/types';
import { encodeTicketWhere } from './ticketWhereUrl';

export const TICKET_STAT_KEYS = ['open', 'unassigned', 'slaAtRisk', 'slaBreached', 'awaitingCustomer'] as const;

export const openTicket: PredicateClause = { path: 'status_closed', operator: 'equals', value: false };

export function ticketStatPopulation(key: TicketStat): PredicateGroup {
  const clauses: PredicateClause[] = [openTicket];
  switch (key) {
    case 'unassigned':
      clauses.push({ path: 'assigned_to', operator: 'is_empty' });
      break;
    case 'awaitingCustomer':
      clauses.push({ path: 'response_state', operator: 'equals', value: 'awaiting_client' });
      break;
    case 'slaAtRisk':
      clauses.push({ path: 'sla_state', operator: 'equals', value: 'at_risk' });
      break;
    case 'slaBreached':
      clauses.push({ path: 'sla_state', operator: 'equals', value: 'breached' });
      break;
  }
  return { join: 'and', clauses };
}

export function ticketReportHref(scope: TicketReportScope, clauses: PredicateClause[]): string {
  const params = new URLSearchParams({
    reportScope: scope,
    statusId: 'all',
    boardFilterState: 'all',
    bundleView: 'individual',
    where: encodeTicketWhere({ join: 'and', clauses }),
  });
  return `/msp/tickets?${params}`;
}

export function readTicketPopulationParams(params: URLSearchParams, allowSla: boolean): Pick<ITicketListFilters, 'reportScope' | 'quickStat'> {
  const scope = params.get('reportScope');
  const reportScope = scope === 'client' || scope === 'roster' ? scope : undefined;
  const key = TICKET_STAT_KEYS.find(value => value === params.get('ticketStat'));
  const asOf = params.get('ticketStatAt');
  const validTime = asOf && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(asOf) && Number.isFinite(Date.parse(asOf))
    && new Date(asOf).toISOString() === asOf;
  return {
    ...(reportScope ? { reportScope } : {}),
    ...(key && validTime && asOf && (allowSla || (key !== 'slaAtRisk' && key !== 'slaBreached'))
      ? { quickStat: { key, asOf } } : {}),
  };
}

export function writeTicketPopulationParams(params: URLSearchParams, filters: Pick<ITicketListFilters, 'reportScope' | 'quickStat'>) {
  if (filters.reportScope) params.set('reportScope', filters.reportScope);
  if (filters.quickStat) {
    params.set('ticketStat', filters.quickStat.key);
    params.set('ticketStatAt', filters.quickStat.asOf);
  }
}
