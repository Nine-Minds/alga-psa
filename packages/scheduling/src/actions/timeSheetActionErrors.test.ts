import { describe, expect, it } from 'vitest';
import { timeSheetActionErrorFrom } from './timeSheetActionErrors';
import { ApproveSubjectDeniedError, SelfApprovalDeniedError } from '../lib/selfApprovalDeniedError';
import {
  BUCKET_USAGE_ERROR_MESSAGES,
  BucketUsageError,
  type BucketUsageErrorCode,
} from '@alga-psa/shared/billingClients/bucketUsageErrors';

describe('timeSheetActionErrorFrom', () => {
  it('maps expected permission, not-found, and workflow-state failures to action results', () => {
    expect(timeSheetActionErrorFrom(new Error('Permission denied: Cannot approve timesheets'))).toEqual({
      permissionError: 'Permission denied: Cannot approve timesheets',
    });

    expect(timeSheetActionErrorFrom(new Error('Time sheet not found'))).toEqual({
      actionError: 'Time sheet not found. It may have been deleted. Please refresh and try again.',
      messageKey: 'msp/time-entry:errors.timeSheet.notFoundRefresh',
    });

    expect(timeSheetActionErrorFrom(new Error('Time sheet is not in an approved state'))).toEqual({
      actionError: 'Only approved time sheets can be reopened.',
      messageKey: 'msp/time-entry:errors.timeSheet.onlyApprovedReopenable',
    });
  });

  it('maps self-approval to a localizable permission refusal an approver can act on', () => {
    expect(timeSheetActionErrorFrom(new Error('Permission denied: Cannot approve your own time submissions'))).toEqual({
      permissionError: 'Approvers cannot approve their own time submissions.',
      messageKey: 'msp/time-entry:errors.timeSheet.selfApprovalDenied',
    });
  });

  it('maps the typed self-approval refusal to the self-approval message', () => {
    expect(timeSheetActionErrorFrom(new SelfApprovalDeniedError())).toEqual({
      permissionError: 'Approvers cannot approve their own time submissions.',
      messageKey: 'msp/time-entry:errors.timeSheet.selfApprovalDenied',
    });
  });

  it('does not show the self-approval message when someone else\'s sheet is refused', () => {
    const mapped = timeSheetActionErrorFrom(new ApproveSubjectDeniedError('policy said no'));
    expect(mapped).toEqual({
      permissionError: "Permission denied: You are not authorized to approve this user's time",
      messageKey: 'msp/time-entry:errors.timeSheet.approveSubjectDenied',
    });
    expect(mapped).not.toMatchObject({ messageKey: 'msp/time-entry:errors.timeSheet.selfApprovalDenied' });
  });

  it('never matches the self-approval marker inside a non-self refusal', () => {
    const mapped = timeSheetActionErrorFrom(
      new ApproveSubjectDeniedError('Permission denied: Cannot approve your own time submissions'),
    );
    expect(mapped).toMatchObject({ messageKey: 'msp/time-entry:errors.timeSheet.approveSubjectDenied' });
  });

  it('says a locked entry is locked, not its open sheet', () => {
    expect(timeSheetActionErrorFrom(new Error('Validation failed: Time entry is not editable'))).toEqual({
      actionError: 'This entry was already submitted or approved and has not been sent back for changes, so it cannot be changed.',
      messageKey: 'msp/time-entry:errors.timeEntry.notEditable',
    });
    // A genuinely locked sheet keeps the sheet-level message.
    expect(timeSheetActionErrorFrom(new Error('Validation failed: Time sheet is not editable'))).toEqual({
      actionError: 'This time sheet is locked. Choose a draft sheet or a sheet with changes requested.',
      messageKey: 'msp/time-entry:errors.timeSheet.notEditable',
    });
  });

  it('leaves unexpected failures unhandled', () => {
    expect(timeSheetActionErrorFrom(new Error('database connection lost'))).toBeNull();
  });

  describe('bucket usage failures', () => {
    it('preserves the conflict translation key through a wrapped time-entry failure', () => {
      const wrapped = new Error('Bucket usage update failed', {
        cause: new BucketUsageError('BUCKET_USAGE_PERIOD_CONFLICT', 'private bucket details'),
      });
      expect(timeSheetActionErrorFrom(wrapped)).toEqual({
        actionError: BUCKET_USAGE_ERROR_MESSAGES.BUCKET_USAGE_PERIOD_CONFLICT,
        messageKey: 'msp/billing:errors.usage.bucketPeriodConflict',
      });
    });

    // Regression: alga0002175. These causes are unrelated and need different
    // actions from the user, but all used to surface as the single sentence
    // "Unable to update bucket usage for this time entry."
    const codes: BucketUsageErrorCode[] = [
      'NO_ACTIVE_CONTRACT_LINE',
      'AMBIGUOUS_ASSIGNMENT',
      'MISSING_PLAN_SERVICE_CONFIG',
      'MISSING_BUCKET_CONFIG',
      'UNSUPPORTED_BILLING_FREQUENCY',
    ];

    it.each(codes)('maps %s to its own message', (code) => {
      const result = timeSheetActionErrorFrom(
        new BucketUsageError(code, 'internal detail that must not reach the user'),
      );

      expect(result).toEqual({ actionError: BUCKET_USAGE_ERROR_MESSAGES[code] });
    });

    it('gives each code a distinct message', () => {
      const messages = codes.map((code) => BUCKET_USAGE_ERROR_MESSAGES[code]);
      expect(new Set(messages).size).toBe(messages.length);
    });

    it('never leaks the internal message to the user', () => {
      const result = timeSheetActionErrorFrom(
        new BucketUsageError('MISSING_BUCKET_CONFIG', 'config_id abc-123 in tenant xyz'),
      );

      expect(JSON.stringify(result)).not.toContain('abc-123');
    });

    it('recovers the code when the failure was wrapped on its way up', () => {
      const wrapped = new Error('Bucket usage update failed for time entry entry-1', {
        cause: new BucketUsageError('AMBIGUOUS_ASSIGNMENT', 'two assignments matched'),
      });

      expect(timeSheetActionErrorFrom(wrapped)).toEqual({
        actionError: BUCKET_USAGE_ERROR_MESSAGES.AMBIGUOUS_ASSIGNMENT,
      });
    });

    it('still handles an unconverted bucket failure via the string fallback', () => {
      expect(
        timeSheetActionErrorFrom(new Error('Bucket usage update failed for time entry entry-1')),
      ).toEqual({
        actionError: 'Unable to update bucket usage for this time entry. Please refresh and try again.',
      messageKey: 'msp/time-entry:errors.timeEntry.bucketUpdateFailed',
      });
    });
  });
});
