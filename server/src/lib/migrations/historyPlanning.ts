import { validateHistoricalDates, validateHistoricalStatus } from '@alga-psa/shared/lib/tickets/historicalTicket';
import { historicalCommentViolation } from '@alga-psa/shared/lib/tickets/historicalComment';
import type { PreflightIssue, TicketMigrationConfiguration } from './types';

interface HistoryRow {
  package_record_id: string;
  payload: Record<string, any> | string;
  existingEnteredAt?: Date | string | null;
}

/** Predict the same best-effort date fallback used by the ordinary appliers. */
export function predictHistoryIssues(
  tickets: HistoryRow[], comments: HistoryRow[], config: TicketMigrationConfiguration | undefined,
  statuses: Map<string, boolean>, now = new Date(), boardDefaultStatusId?: string | null,
): PreflightIssue[] {
  const issues: PreflightIssue[] = [];
  const effectiveOpening = new Map<string, Date | string>();
  const invalidTickets: string[] = [];
  const invalidComments: string[] = [];
  const payload = (row: HistoryRow) => typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload;
  for (const row of tickets) {
    const record = payload(row);
    if (row.existingEnteredAt) {
      effectiveOpening.set(row.package_record_id, row.existingEnteredAt);
      continue;
    }
    let enteredAt: Date | string = now;
    if (record.created_at) {
      try {
        const historical = { entered_at: record.created_at, closed_at: record.closed_at };
        const dates = validateHistoricalDates(historical, now);
        const statusId = record.status_name ? config?.statusMapping[record.status_name] : config?.defaultStatusId || boardDefaultStatusId;
        // Missing mappings are separately blocking; do not guess a status.
        if (statusId && statuses.has(statusId)) validateHistoricalStatus(historical, statuses.get(statusId)!);
        enteredAt = dates.enteredAt;
      } catch {
        invalidTickets.push(row.package_record_id);
      }
    }
    effectiveOpening.set(row.package_record_id, enteredAt);
  }
  for (const row of comments) {
    const record = payload(row);
    if (record.created_at && historicalCommentViolation(record.created_at, {
      now, ticketEnteredAt: effectiveOpening.get(record.ticket_package_record_id),
    })) invalidComments.push(row.package_record_id);
  }
  for (const [ids, entityType, code] of [
    [invalidTickets, 'tickets', 'TICKET_SOURCE_DATES_UNUSABLE'],
    [invalidComments, 'ticket_comments', 'COMMENT_SOURCE_DATE_UNUSABLE'],
  ] as const) {
    if (ids.length) issues.push({ severity: 'warning', code, message: code,
      entityType, recordCount: ids.length, sampleRecordIds: ids.slice(0, 20) });
  }
  return issues;
}
