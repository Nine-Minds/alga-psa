// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, waitFor } from '@testing-library/react';
import { actionError } from '@alga-psa/ui/lib/errorHandling';
import TimeSheetClient from '../src/components/time-management/time-entry/time-sheet/TimeSheetClient';
import { TimeEntrySaveRejectedError } from '../src/lib/timeEntrySaveAdapter';
import { timeSheetActionErrorFrom } from '../src/actions/timeSheetActionErrors';

// The time-sheet page saves through TimeSheetClient. A refusal the server returns (here: editing an
// approved entry on a sheet that is open for changes) must reach the entry dialog as a
// TimeEntrySaveRejectedError, the one error type the dialog shows verbatim. A plain Error is replaced by
// "Failed to save time entry. Please try again.", which tells the employee nothing and invites a pointless retry.

const mocks = vi.hoisted(() => ({
  saveTimeEntry: vi.fn(),
  fetchOrCreateTimeSheet: vi.fn(),
  timeSheetProps: { current: null as null | { onSaveTimeEntry: (entry: unknown) => Promise<void> } },
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
  useSearchParams: () => ({ get: () => null }),
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key }),
  translate: (_ns: string, key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key,
}));

vi.mock('@alga-psa/ui/hooks', () => ({ useFeatureFlag: () => ({ enabled: false, loading: false }) }));

vi.mock('@alga-psa/scheduling/actions/timeEntryActions', () => ({
  saveTimeEntry: mocks.saveTimeEntry,
  fetchOrCreateTimeSheet: mocks.fetchOrCreateTimeSheet,
}));
vi.mock('../src/actions/timeEntryActions', () => ({
  saveTimeEntry: mocks.saveTimeEntry,
  fetchOrCreateTimeSheet: mocks.fetchOrCreateTimeSheet,
  logStopwatchSession: vi.fn(),
}));

vi.mock('@alga-psa/scheduling/actions/timeEntryDelegationActions', () => ({
  fetchEligibleTimeEntrySubjects: vi.fn().mockResolvedValue([]),
}));

vi.mock('@alga-psa/scheduling/actions/timeSheetActions', () => ({
  fetchTimeSheet: vi.fn(),
  reverseTimeSheetApproval: vi.fn(),
}));

vi.mock('react-hot-toast', () => ({ toast: { success: vi.fn(), error: vi.fn() }, default: { success: vi.fn(), error: vi.fn() } }));

vi.mock('../src/components/time-management/time-entry/time-sheet/TimeSheet', () => ({
  TimeSheet: (props: { onSaveTimeEntry: (entry: unknown) => Promise<void> }) => {
    mocks.timeSheetProps.current = props;
    return <div data-testid="timesheet" />;
  },
}));

vi.mock('@alga-psa/ui/components/ConfirmationDialog', () => ({ ConfirmationDialog: () => null }));

const owner = { user_id: 'user-1', first_name: 'Employee', last_name: 'One', email: 'e@example.test' };
const sheet = { id: 'sheet-1', user_id: 'user-1', period_id: 'period-1', approval_status: 'CHANGES_REQUESTED' };
const approvedEntry = {
  entry_id: 'entry-b', work_item_id: 'wi-b', work_item_type: 'ad_hoc', user_id: 'user-1',
  start_time: '2026-12-16T16:45:00Z', end_time: '2026-12-16T17:45:00Z', billable_duration: 0, notes: 'changed',
};

async function saveThroughTimeSheetClient() {
  render(<TimeSheetClient timeSheet={sheet as any} currentUser={owner as any} isManager={false} isDelegated={false} />);
  await waitFor(() => expect(mocks.timeSheetProps.current).not.toBeNull());
  return mocks.timeSheetProps.current!.onSaveTimeEntry({ ...approvedEntry });
}

describe('time-sheet page save: a locked entry explains itself', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.timeSheetProps.current = null;
    mocks.fetchOrCreateTimeSheet.mockResolvedValue(sheet);
  });

  it('turns the returned locked-entry refusal into a rejection the dialog shows verbatim', async () => {
    // Built by the real mapper from the write core's refusal, as the server action does.
    const refusal = timeSheetActionErrorFrom(new Error('Validation failed: Time entry is not editable'));
    expect(refusal).toEqual({
      actionError: 'This entry was already submitted or approved and has not been sent back for changes, so it cannot be changed.',
      messageKey: 'msp/time-entry:errors.timeEntry.notEditable',
    });
    mocks.saveTimeEntry.mockResolvedValue(refusal);

    const failure = await saveThroughTimeSheetClient().then(() => null, (error: unknown) => error);

    expect(failure).toBeInstanceOf(TimeEntrySaveRejectedError);
    expect((failure as Error).message).toBe(
      'This entry was already submitted or approved and has not been sent back for changes, so it cannot be changed.',
    );
  });

  it('keeps any other returned refusal as a rejection carrying its own message', async () => {
    mocks.saveTimeEntry.mockResolvedValue(actionError('Time entry must fall within the selected time sheet period.'));

    const failure = await saveThroughTimeSheetClient().then(() => null, (error: unknown) => error);

    expect(failure).toBeInstanceOf(TimeEntrySaveRejectedError);
    expect((failure as Error).message).toBe('Time entry must fall within the selected time sheet period.');
  });
});
