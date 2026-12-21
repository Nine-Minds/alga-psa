import { csvFilename, type CsvDocument } from '@alga-psa/ui/lib/csv';
import type { SlaDashboardData } from '../components/dashboard/SlaDashboardView';

/** The dashboard's figures as CSV: headline compliance, breaches by priority, at-risk and recent breaches. */
export function buildSlaCsv(
  data: SlaDashboardData,
  /** The window, for the filename: a preset when this view owns the range, the bounds when a host does. */
  range: string,
  t: (key: string, options?: Record<string, unknown>) => string,
): CsvDocument {
  const compliance = data.overview?.compliance;
  return {
    filename: csvFilename(['sla-attainment', range]),
    sections: [
      {
        title: t('reportsPage.reportCatalog.sla.title', { defaultValue: 'SLA Attainment' }),
        headers: [
          t('reportsPage.table.metric', { defaultValue: 'Metric' }),
          t('reportsPage.table.value', { defaultValue: 'Value' }),
        ],
        rows: [
          [t('reportsPage.metrics.slaOverallRate', { defaultValue: 'Overall compliance %' }), compliance?.overallRate ?? 0],
          [t('reportsPage.metrics.slaResponseRate', { defaultValue: 'Response compliance %' }), compliance?.responseRate ?? 0],
          [t('reportsPage.metrics.slaResolutionRate', { defaultValue: 'Resolution compliance %' }), compliance?.resolutionRate ?? 0],
          [t('reportsPage.metrics.slaTrackedTickets', { defaultValue: 'Tracked tickets' }), compliance?.totalTickets ?? 0],
        ],
      },
      {
        title: t('reportsPage.sections.slaBreachByPriority', { defaultValue: 'Breach rate by priority' }),
        headers: [
          t('reportsPage.table.label', { defaultValue: 'Label' }),
          t('reportsPage.table.total', { defaultValue: 'Total' }),
          t('reportsPage.table.breached', { defaultValue: 'Breached' }),
          t('reportsPage.table.breachRate', { defaultValue: 'Breach rate %' }),
        ],
        rows: data.breachByPriority.map((row) => [row.dimensionName, row.totalTickets, row.breachedCount, row.breachRate]),
      },
      {
        title: t('reportsPage.sections.slaTrend', { defaultValue: 'Compliance trend' }),
        headers: [
          t('reportsPage.table.date', { defaultValue: 'Date' }),
          t('reportsPage.table.complianceRate', { defaultValue: 'Compliance %' }),
        ],
        rows: data.trend.map((point) => [point.date, point.complianceRate]),
      },
      {
        title: t('reportsPage.sections.slaTicketsAtRisk', { defaultValue: 'Tickets at risk' }),
        headers: [
          t('reportsPage.table.ticket', { defaultValue: 'Ticket' }),
          t('reportsPage.table.title', { defaultValue: 'Title' }),
          t('reportsPage.table.client', { defaultValue: 'Client' }),
          t('reportsPage.table.dueAt', { defaultValue: 'Due at' }),
        ],
        rows: data.atRisk.map((row) => [row.ticketNumber, row.ticketTitle, row.companyName, row.dueAt]),
      },
      {
        title: t('reportsPage.sections.slaRecentBreaches', { defaultValue: 'Recent breaches' }),
        headers: [
          t('reportsPage.table.ticket', { defaultValue: 'Ticket' }),
          t('reportsPage.table.title', { defaultValue: 'Title' }),
          t('reportsPage.table.client', { defaultValue: 'Client' }),
          t('reportsPage.table.breachedAt', { defaultValue: 'Breached at' }),
        ],
        rows: data.recentBreaches.map((row) => [row.ticketNumber, row.ticketTitle, row.companyName, row.breachedAt]),
      },
    ],
  };
}
