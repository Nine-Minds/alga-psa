/**
 * A time entry's `approval_status` is owned by the time-sheet lifecycle engine: no save path may set it
 * (above all to APPROVED). A client that round-trips a whole entry (a REST PUT of a fetched entry, the UI
 * re-saving the row it loaded) still sends the field, so a save admits exactly the values that change nothing:
 *
 *  - a new entry: `DRAFT` (what every new entry starts as);
 *  - an existing entry: the status it already has.
 *
 * Admitted values are ignored, never written. Anything else is refused with the clear error below.
 */
export const APPROVAL_STATUS_MANAGED_MESSAGE = 'approval_status is managed by the time-sheet lifecycle';

/** `current` is the stored status of the entry being updated, or null/undefined for a new entry. */
export function isAdmissibleSubmittedApprovalStatus(submitted: unknown, current: string | null | undefined): boolean {
  if (submitted === undefined) return true;
  return submitted === (current ?? 'DRAFT');
}

export function assertAdmissibleSubmittedApprovalStatus(submitted: unknown, current: string | null | undefined): void {
  if (!isAdmissibleSubmittedApprovalStatus(submitted, current)) {
    throw new Error(`Validation failed: ${APPROVAL_STATUS_MANAGED_MESSAGE}`);
  }
}
