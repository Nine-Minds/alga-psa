export type TimeEntryCorrectionSurface =
  | { kind: 'ticket'; ticketId: string }
  | { kind: 'approval'; sheetId: string };

export const MAX_TIME_ENTRY_CORRECTION_REASON_LENGTH = 2000;

export function isCorrectableTimeEntryStatus(status: unknown): boolean {
  return status === 'DRAFT' || status === 'CHANGES_REQUESTED' || status === 'SUBMITTED';
}
