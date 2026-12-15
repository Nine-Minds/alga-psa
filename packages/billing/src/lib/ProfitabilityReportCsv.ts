import { csvFilename, type CsvDocument } from '@alga-psa/ui/lib/csv';
import type { ProfitabilitySummary, ClientProfitabilityRow, AgreementProfitabilityRow, TicketProfitabilityRow, ProfitabilityMetricFields } from '../actions/profitabilityReportActions';
type DateRange = { startDate: string; endDate: string };
type Translator = (key: string, options?: Record<string, unknown>) => string;

/** Summary, per-client and per-agreement margin for the loaded range. Money in major units. */
export function buildProfitabilityCsv(
  data: {
    summary: ProfitabilitySummary;
    clients: ClientProfitabilityRow[];
    agreements: AgreementProfitabilityRow[];
    tickets: TicketProfitabilityRow[];
  },
  range: DateRange,
  t: Translator,
): CsvDocument {
  const metricHeaders = [
    t('reportsPage.table.revenue', { defaultValue: 'Revenue' }),
    t('reportsPage.table.laborCost', { defaultValue: 'Labor cost' }),
    t('reportsPage.table.materialCost', { defaultValue: 'Material cost' }),
    t('reportsPage.table.margin', { defaultValue: 'Margin' }),
    t('reportsPage.table.marginPercent', { defaultValue: 'Margin %' }),
    t('reportsPage.table.hours', { defaultValue: 'Hours' }),
  ];
  const metrics = (row: ProfitabilityMetricFields) => [
    row.revenue / 100,
    row.laborCost / 100,
    row.materialCost / 100,
    row.margin / 100,
    row.marginPct ?? '',
    Math.round((row.totalMinutes / 60) * 10) / 10,
  ];

  return {
    filename: csvFilename(['profitability', range.startDate, range.endDate]),
    sections: [
      {
        title: t('reportsPage.reportCatalog.profitability.title', { defaultValue: 'Profitability' }),
        headers: [t('reportsPage.table.scope', { defaultValue: 'Scope' }), ...metricHeaders],
        rows: [[t('reportsPage.table.total', { defaultValue: 'Total' }), ...metrics(data.summary)]],
      },
      {
        title: t('reportsPage.sections.profitabilityByClient', { defaultValue: 'Profitability by client' }),
        headers: [t('reportsPage.table.client', { defaultValue: 'Client' }), ...metricHeaders],
        rows: data.clients.map((row) => [row.clientName, ...metrics(row)]),
      },
      {
        title: t('reportsPage.sections.profitabilityByAgreement', { defaultValue: 'Profitability by agreement' }),
        headers: [
          t('reportsPage.table.client', { defaultValue: 'Client' }),
          t('reportsPage.table.contract', { defaultValue: 'Contract' }),
          ...metricHeaders,
        ],
        rows: data.agreements.map((row) => [row.clientName, row.contractName, ...metrics(row)]),
      },
    ],
  };
}
