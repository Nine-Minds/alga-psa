import { compareHistoricalTimestamps } from './historicalTimestamp';

/** Shared historical ticket rules for model writes and migration preflight. */
export interface HistoricalTicketDates {
  entered_at: string;
  closed_at?: string | null;
  closed_by?: string | null;
}

export const HISTORICAL_TICKET_ERROR_PREFIX = 'Invalid historical ticket';

export function historicalTicketError(field: 'entered_at' | 'closed_at' | 'closed_by' | 'historical', message: string): Error {
  return new Error(`${HISTORICAL_TICKET_ERROR_PREFIX} [${field}]: ${message}`);
}

/**
 * Checks the date invariants of `historical` that do not depend on the status.
 * Returns the parsed instants.
 */
export function validateHistoricalDates(
  historical: HistoricalTicketDates,
  now: Date,
): { enteredAt: Date; closedAt: Date | null } {
  const enteredAt = new Date(historical.entered_at);
  if (Number.isNaN(enteredAt.getTime())) {
    throw historicalTicketError('entered_at', 'entered_at must be a valid datetime');
  }
  if (compareHistoricalTimestamps(historical.entered_at, now) > 0) {
    throw historicalTicketError('entered_at', 'entered_at must not be in the future');
  }
  let closedAt: Date | null = null;
  if (historical.closed_at) {
    closedAt = new Date(historical.closed_at);
    if (Number.isNaN(closedAt.getTime())) {
      throw historicalTicketError('closed_at', 'closed_at must be a valid datetime');
    }
    if (compareHistoricalTimestamps(historical.closed_at, now) > 0) {
      throw historicalTicketError('closed_at', 'closed_at must not be in the future');
    }
    if (compareHistoricalTimestamps(historical.closed_at, historical.entered_at) < 0) {
      throw historicalTicketError('closed_at', 'closed_at must not be before entered_at');
    }
  }
  return { enteredAt, closedAt };
}


export function validateHistoricalStatus(historical: HistoricalTicketDates, isClosed: boolean): void {
  if (isClosed && !historical.closed_at) {
    throw historicalTicketError('closed_at', 'closed_at is required when status_id is a closed status');
  }
  if (!isClosed && (historical.closed_at || historical.closed_by)) {
    throw historicalTicketError(historical.closed_at ? 'closed_at' : 'closed_by',
      'closed_at and closed_by are only allowed when status_id is a closed status');
  }
}
