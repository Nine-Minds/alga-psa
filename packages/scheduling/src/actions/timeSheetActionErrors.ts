import {
  actionError,
  permissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import {
  bucketUsageErrorMessage,
  bucketUsageErrorMessageKey,
  findBucketUsageError,
} from '@alga-psa/shared/billingClients/bucketUsageErrors';
import { SELF_APPROVAL_DENIED_MESSAGE, isApproveSubjectDeniedError, isSelfApprovalDeniedError } from '../lib/selfApprovalDeniedError';

/** Thrown by `assertCanApproveSubject` (timeEntryDelegationCore) when the approver owns the subject's time. */
const SELF_APPROVAL_DENIED_MARKER = SELF_APPROVAL_DENIED_MESSAGE;

export type TimeSheetActionError = ActionMessageError | ActionPermissionError;

/**
 * Thrown by server-side code (e.g. resolveTimeSheetForWorkDate) that already
 * knows the user-facing expected error. Throwing - rather than returning - lets
 * a caller-owned transaction roll back; timeSheetActionErrorFrom hands the
 * carried error straight back so action boundaries convert it unchanged.
 */
export class TimeSheetResolutionError extends Error {
  readonly expected: TimeSheetActionError;

  constructor(message: string, expected: TimeSheetActionError) {
    super(message);
    this.name = 'TimeSheetResolutionError';
    this.expected = expected;
  }
}

export function timeSheetActionErrorFrom(error: unknown): TimeSheetActionError | null {
  if (error instanceof TimeSheetResolutionError) {
    return error.expected;
  }

  // Check the typed bucket failure first: it carries which of several unrelated
  // causes fired, so it can say something the user can act on. The string match
  // further down is the fallback for any throw not yet converted.
  const bucketError = findBucketUsageError(error);
  if (bucketError) {
    return actionError(bucketUsageErrorMessage(bucketError), bucketUsageErrorMessageKey(bucketError));
  }

  // Typed refusals first: a refused approval of someone else's time must not read as self-approval.
  if (isApproveSubjectDeniedError(error)) {
    return permissionError(
      "Permission denied: You are not authorized to approve this user's time",
      'msp/time-entry:errors.timeSheet.approveSubjectDenied',
    );
  }

  if (error instanceof Error) {
    const message = error.message;
    // Self-approval is refused for every approver; say so in words the approver can act on
    // (and localize it) instead of surfacing the engine's internal refusal sentence.
    if (isSelfApprovalDeniedError(error) || message.includes(SELF_APPROVAL_DENIED_MARKER)) {
      return permissionError(
        'Approvers cannot approve their own time submissions.',
        'msp/time-entry:errors.timeSheet.selfApprovalDenied',
      );
    }
    if (message.includes('Permission denied:')) {
      return permissionError(message);
    }
    if (message.includes('Time sheet not found') || message.includes('Time sheet with id')) {
      return actionError('Time sheet not found. It may have been deleted. Please refresh and try again.', 'msp/time-entry:errors.timeSheet.notFoundRefresh');
    }
    // The sheet is open (draft or changes requested) but this entry is not: it was submitted or
    // approved and not sent back. Saying the sheet is locked would contradict what the user sees.
    if (message.includes('Time entry is not editable')) {
      return actionError(
        'This entry was already submitted or approved and has not been sent back for changes, so it cannot be changed.',
        'msp/time-entry:errors.timeEntry.notEditable',
      );
    }
    if (
      message.includes('Time sheet is not editable') ||
      message.includes('Original time sheet is not editable') ||
      message.includes('Cannot delete approved time entries')
    ) {
      return actionError(
        'This time sheet is locked. Choose a draft sheet or a sheet with changes requested.',
        'msp/time-entry:errors.timeSheet.notEditable',
      );
    }
    if (
      message === 'Ticket not found' ||
      message === 'Project task not found' ||
      message === 'Interaction not found'
    ) {
      return actionError(message, 'msp/time-entry:errors.stopwatch.workItemNotFound');
    }
    if (message.includes('not in a submitted state')) {
      return actionError('Only submitted time sheets can be approved.', 'msp/time-entry:errors.timeSheet.onlySubmittedApprovable');
    }
    if (message.includes('Time sheet ID is required')) {
      return actionError('Time sheet ID is required.', 'msp/time-entry:errors.timeSheet.idRequired');
    }
    if (message.includes('Ticket ID is required')) {
      return actionError('Ticket ID is required.', 'msp/time-entry:errors.timeSheet.ticketIdRequired');
    }
    if (message.includes('Failed to delete work item')) {
      return actionError('Unable to remove that work item. Please refresh and try again.', 'msp/time-entry:errors.timeSheet.workItemRemoveFailed');
    }
    if (
      message.includes('Time entry not found') ||
      message.includes('Original time entry with ID') ||
      message.includes('not found for update')
    ) {
      return actionError('Time entry not found. It may have been deleted. Please refresh and try again.', 'msp/time-entry:errors.timeEntry.notFoundRefresh');
    }
    if (message.includes('Service is required for time entries')) {
      return actionError('Select a service before saving this time entry.', 'msp/time-entry:errors.timeEntry.serviceRequired');
    }
    if (message.includes('already been invoiced')) {
      return actionError('This time entry has already been invoiced and cannot be changed.', 'msp/time-entry:errors.timeEntry.alreadyInvoiced');
    }
    if (message.includes('Unknown work item type')) {
      return actionError('The selected work item type is not supported for time entries.', 'msp/time-entry:errors.timeEntry.workItemTypeUnsupported');
    }
    if (message.includes('Failed to update bucket usage') || message.includes('Bucket usage update failed')) {
      return actionError('Unable to update bucket usage for this time entry. Please refresh and try again.', 'msp/time-entry:errors.timeEntry.bucketUpdateFailed');
    }
    if (message.includes('Time sheet is not in an approved state')) {
      return actionError('Only approved time sheets can be reopened.', 'msp/time-entry:errors.timeSheet.onlyApprovedReopenable');
    }
    if (message.includes('contains invoiced time')) {
      return actionError('This time sheet contains invoiced time and cannot be reopened.', 'msp/time-entry:errors.timeSheet.invoicedCannotReopen');
    }
    if (message.includes('Time entry user does not match time sheet owner')) {
      return actionError('This time entry does not belong to the selected time sheet.', 'msp/time-entry:errors.timeEntry.wrongTimeSheet');
    }
    if (message.includes('Time entry must fall within the time period for the time sheet')) {
      return actionError('Time entry must fall within the selected time sheet period.', 'msp/time-entry:errors.timeEntry.outsidePeriod');
    }
    if (message.includes('Only draft time sheets can be removed')) {
      return actionError('Only draft time sheets can be removed.', 'msp/time-entry:errors.timeSheet.onlyDraftRemovable');
    }
    if (message.includes('Time sheet still has time entries')) {
      return actionError('Remove time entries before removing this time sheet.', 'msp/time-entry:errors.timeSheet.removeEntriesFirst');
    }
    if (message.includes('Validation failed')) {
      return actionError(message.replace(/^Validation failed:\s*/, ''));
    }
    // Remaining lifecycle refusals (wrong state, empty sheet) carry a user-facing message.
    if (error.name === 'TimeSheetTransitionError') {
      return actionError(message);
    }
  }

  const dbError = error as { code?: string; column?: string };
  if (dbError?.code === '22P02') {
    return actionError('The selected time entry, time sheet, or work item is invalid. Please refresh and try again.', 'msp/time-entry:errors.timeEntry.invalidReference');
  }
  if (dbError?.code === '23502') {
    return dbError.column
      ? actionError(
          `Missing required time sheet or time entry field: ${dbError.column}.`,
          'msp/time-entry:errors.timeEntry.missingFieldNamed',
          { field: dbError.column },
        )
      : actionError('Missing required time sheet or time entry field.', 'msp/time-entry:errors.timeEntry.missingField');
  }
  if (dbError?.code === '23503') {
    return actionError('The selected time sheet, time entry, work item, or user is no longer valid. Please refresh and try again.', 'msp/time-entry:errors.timeEntry.referenceMissing');
  }
  if (dbError?.code === '23505') {
    return actionError('A conflicting time entry already exists. Please refresh and try again.', 'msp/time-entry:errors.timeEntry.duplicate');
  }

  return null;
}
