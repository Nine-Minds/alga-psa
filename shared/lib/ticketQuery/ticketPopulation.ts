import type { PredicateClause, PredicateGroup } from '@alga-psa/predicates';
import type { TicketReportScope, TicketStat, ITicketListFilters } from '@alga-psa/types';
import { decodeTicketWhere, encodeTicketWhere } from './ticketWhereUrl';

export const TICKET_STAT_KEYS = ['open', 'unassigned', 'slaAtRisk', 'slaBreached', 'awaitingCustomer'] as const;

export const openTicket: PredicateClause = { path: 'status_closed', operator: 'equals', value: false };

const REPORT_URL_VERSION = '1';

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
    statusId: 'all',
    boardFilterState: 'all',
    bundleView: 'individual',
  });
  writeTicketPopulationParams(params, { reportScope: scope, reportWhere: { join: 'and', clauses } });
  return `/msp/tickets?${params}`;
}

export function readTicketPopulationParams(params: URLSearchParams, allowSla: boolean): Pick<ITicketListFilters, 'reportScope' | 'reportWhere' | 'invalidReportLink' | 'where' | 'quickStat'> {
  const scope = params.get('reportScope');
  const reportScope = scope === 'client' || scope === 'roster' ? scope : undefined;
  // A reopened or reloaded URL evaluates the selected stat with a fresh clock.
  const key = TICKET_STAT_KEYS.find(value => value === params.get('ticketStat'));
  const versions = params.getAll('reportVersion');
  const hasVersion = versions.length > 0;
  if (hasVersion && (versions.length !== 1 || versions[0] !== REPORT_URL_VERSION)) {
    return { invalidReportLink: true };
  }
  // Only unversioned links can carry the report expression in where.
  const reportParam = hasVersion || params.has('reportWhere') ? 'reportWhere' : 'where';
  const hasReport = hasVersion || params.has('reportScope') || params.has('reportWhere');
  const report = hasReport ? decodeTicketWhere(params.get(reportParam), { strict: true }) : undefined;
  if (hasReport && (!reportScope || params.getAll('reportScope').length !== 1 ||
    params.getAll(reportParam).length !== 1 || !report?.where || report.dropped > 0)) {
    return { invalidReportLink: true };
  }
  const where = hasReport && reportParam === 'where' ? undefined : decodeTicketWhere(params.get('where')).where;
  return {
    where,
    ...(reportScope ? { reportScope, reportWhere: report?.where } : {}),
    ...(key && (allowSla || (key !== 'slaAtRisk' && key !== 'slaBreached'))
      ? { quickStat: { key } } : {}),
  };
}

export function writeTicketPopulationParams(params: URLSearchParams, filters: Pick<ITicketListFilters, 'reportScope' | 'reportWhere' | 'quickStat'>) {
  if (filters.reportScope) {
    params.set('reportScope', filters.reportScope);
    params.set('reportVersion', REPORT_URL_VERSION);
    params.set('reportWhere', encodeTicketWhere(filters.reportWhere));
  }
  if (filters.quickStat) {
    params.set('ticketStat', filters.quickStat.key);
  }
}
