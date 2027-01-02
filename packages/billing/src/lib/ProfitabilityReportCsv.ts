import { csvFilename, type CsvDocument } from '@alga-psa/ui/lib/csv';
import type { ProfitabilitySummary, ClientProfitabilityRow, AgreementProfitabilityRow, TicketProfitabilityRow, ProfitabilityMetricFields } from '../actions/profitabilityReportActions';
type DateRange = { startDate: string; endDate: string };
type Translator = (key: string, options?: Record<string, unknown>) => string;

/**
 * A name the product invented ("No client", "Ad-hoc / manual") carries a key and
 * is translated; a name the customer chose is printed as it stands.
 */
function systemName(row: { name: string; nameKey?: string }, t: Translator): string {
  return row.nameKey ? t(row.nameKey, { defaultValue: row.name }) : row.name;
}

function ticketLabel(row: TicketProfitabilityRow, t: Translator): string {
  const title = row.title
    || t('contractReports.profitability.fallbacks.untitledTicket', { defaultValue: 'Untitled ticket' });
  return row.ticketNumber
    ? t('contractReports.profitability.formats.ticketWithNumber', {
      defaultValue: '#{{number}} {{title}}', number: row.ticketNumber, title,
    })
    : title;
}

function attributionLabel(row: TicketProfitabilityRow, t: Translator): string {
  const attribution = row.attribution === 'exact'
    ? t('contractReports.profitability.attribution.exact', { defaultValue: 'Exact' })
    : row.attribution === 'allocated'
      ? t('contractReports.profitability.attribution.allocated', { defaultValue: 'Allocated' })
      : t('contractReports.profitability.attribution.none', { defaultValue: 'None' });
  return row.uncosted
    ? t('contractReports.profitability.formats.attributionUncosted', {
      defaultValue: '{{attribution}} (uncosted)', attribution,
    })
    : attribution;
}

/** Summary, per-client, per-agreement and per-ticket margin for the loaded range. Money in major units. */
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
  // The columns stay when cost is hidden, so the layout does not depend on who ran the report.
  const hidden = t('contractReports.profitability.hidden', { defaultValue: 'Hidden' });
  const cost = (cents: number | null) => (cents === null ? hidden : cents / 100);
  const metrics = (row: ProfitabilityMetricFields) => [
    row.revenue / 100,
    cost(row.laborCost),
    cost(row.materialCost),
    cost(row.margin),
    row.costHidden ? hidden : row.marginPct ?? '',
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
        rows: data.clients.map((row) => [
          systemName({ name: row.clientName, nameKey: row.clientNameKey }, t),
          ...metrics(row),
        ]),
      },
      {
        title: t('reportsPage.sections.profitabilityByAgreement', { defaultValue: 'Profitability by agreement' }),
        headers: [
          t('reportsPage.table.client', { defaultValue: 'Client' }),
          t('reportsPage.table.contract', { defaultValue: 'Contract' }),
          ...metricHeaders,
        ],
        rows: data.agreements.map((row) => [
          systemName({ name: row.clientName, nameKey: row.clientNameKey }, t),
          systemName({ name: row.contractName, nameKey: row.contractNameKey }, t),
          ...metrics(row),
        ]),
      },
      {
        // The screen and the print view both end on tickets; an attachment that
        // stopped at agreements hid the ticket-level margin entirely.
        title: t('contractReports.profitability.sections.tickets', { defaultValue: 'Tickets' }),
        headers: [
          t('contractReports.profitability.table.ticket', { defaultValue: 'Ticket' }),
          t('reportsPage.table.client', { defaultValue: 'Client' }),
          ...metricHeaders,
          t('contractReports.profitability.table.attribution', { defaultValue: 'Attribution' }),
        ],
        rows: data.tickets.map((row) => [
          ticketLabel(row, t),
          systemName({ name: row.clientName, nameKey: row.clientNameKey }, t),
          ...metrics(row),
          attributionLabel(row, t),
        ]),
      },
    ],
  };
}
