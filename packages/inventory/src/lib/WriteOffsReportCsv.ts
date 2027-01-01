import { csvFilename, type CsvDocument } from '@alga-psa/ui/lib/csv';
import type { WriteOffReportData, WriteOffRow } from '../actions';
/** Calendar dates from the payload; slicing the UTC instants shifts the end day. */
const windowDate = (date: string | undefined, instant: string): string => date ?? instant.slice(0, 10);
type InventoryTranslator = (key: string, fallback: string) => string;

/** The period's write-offs as CSV: the three totals, the per-user split, then every event. */
export function buildWriteOffsCsv(data: WriteOffReportData, t: InventoryTranslator): CsvDocument {
  const movementLabel = (row: WriteOffRow): string =>
    row.count_session_id
      ? t('writeOffs.badges.countCorrection', 'Count correction')
      : row.movement_type === 'retire'
        ? t('writeOffs.badges.retired', 'Retired')
        : t('writeOffs.badges.adjustment', 'Adjustment');

  return {
    filename: csvFilename(['write-offs', windowDate(data.from_date, data.from), windowDate(data.to_date, data.to)]),
    sections: [
      {
        title: t('writeOffs.title', 'Write-offs & adjustments'),
        headers: [
          t('writeOffs.columns.writtenOff', 'Written off'),
          t('writeOffs.columns.foundAdded', 'Found / added'),
          t('writeOffs.columns.net', 'Net'),
        ],
        rows: [[data.total_losses_cents, data.total_gains_cents, data.net_cents]],
      },
      {
        title: t('writeOffs.byUser', 'By user'),
        headers: [
          t('writeOffs.columns.user', 'User'),
          t('writeOffs.columns.events', 'Events'),
          t('writeOffs.columns.writtenOff', 'Written off'),
          t('writeOffs.columns.foundAdded', 'Found / added'),
          t('writeOffs.columns.net', 'Net'),
        ],
        rows: data.by_user.map((row) => [
          row.name || row.user_id || t('common.unknown', 'Unknown'),
          row.events,
          Number(row.losses_cents),
          Number(row.gains_cents),
          Number(row.net_cents),
        ]),
      },
      {
        title: t('writeOffs.eventsTitle', 'Events'),
        headers: [
          t('writeOffs.columns.when', 'When'),
          t('writeOffs.columns.product', 'Product'),
          t('writeOffs.columns.location', 'Location'),
          t('writeOffs.columns.type', 'Type'),
          t('writeOffs.columns.qty', 'Qty'),
          t('writeOffs.columns.value', 'Value'),
          t('writeOffs.columns.reason', 'Reason'),
          t('writeOffs.columns.by', 'By'),
        ],
        rows: data.rows.map((row) => [
          row.created_at,
          [row.service_name, row.serial_number].filter(Boolean).join(' · '),
          row.location_name ?? '',
          movementLabel(row),
          Number(row.quantity_delta),
          Number(row.value_cents),
          row.reason ?? '',
          row.performed_by_name || row.performed_by || '',
        ]),
      },
    ],
  };
}
