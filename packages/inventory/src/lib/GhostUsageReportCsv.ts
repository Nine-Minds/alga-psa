import { csvFilename, type CsvDocument } from '@alga-psa/ui/lib/csv';
import type { GhostUsageReportResult, GhostUsageCandidateRow } from '../actions';
type InventoryTranslator = (key: string, fallback: string) => string;

/** The funnel plus every candidate and worklist row, for the window and filters on screen. */
export function buildGhostUsageCsv(
  report: GhostUsageReportResult,
  window: { from: string; to: string },
  t: InventoryTranslator,
  shortDate: (iso: string | null) => string,
): CsvDocument {
  const ticketHeaders = [
    t('ghostUsage.columns.ticketNumber', 'Ticket #'),
    t('ghostUsage.columns.title', 'Title'),
    t('ghostUsage.columns.board', 'Board'),
    t('ghostUsage.columns.category', 'Category'),
    t('ghostUsage.columns.client', 'Client'),
    t('ghostUsage.columns.closed', 'Closed'),
    t('ghostUsage.columns.closedBy', 'Closed by'),
    t('ghostUsage.columns.assignedTo', 'Assigned to'),
  ];
  const ticketRow = (row: GhostUsageCandidateRow) => [
    row.ticket_number,
    row.title ?? '',
    row.board_name ?? '',
    row.category_name ?? '',
    row.client_name ?? '',
    shortDate(row.closed_at),
    row.closed_by_name ?? '',
    row.assigned_to_name ?? '',
  ];

  return {
    filename: csvFilename(['ghost-usage', window.from || 'all-time', window.to || 'today']),
    sections: [
      {
        title: t('ghostUsage.title', 'Ghost Usage'),
        headers: [
          t('ghostUsage.funnel.closedInWindow', 'Closed in window'),
          t('ghostUsage.funnel.inHardwareScope', 'In hardware scope'),
          t('ghostUsage.funnel.hasMaterials', 'Has materials'),
          t('ghostUsage.funnel.ghostCandidates', 'Ghost candidates'),
        ],
        rows: [[
          report.funnel?.closed_in_scope ?? 0,
          report.funnel?.hardware_scoped ?? 0,
          report.funnel?.with_consumption ?? 0,
          report.funnel?.candidates ?? 0,
        ]],
      },
      {
        title: t('ghostUsage.candidatesTitle', 'Ghost candidates'),
        headers: [...ticketHeaders, t('ghostUsage.columns.aiVerdict', 'AI verdict')],
        rows: report.candidates.map((row) => [
          ...ticketRow(row),
          row.ai_classification ?? '',
        ]),
      },
      {
        title: t('ghostUsage.worklistTitle', 'Confirmed — record the material'),
        headers: ticketHeaders,
        rows: report.worklist.map(ticketRow),
      },
    ],
  };
}
