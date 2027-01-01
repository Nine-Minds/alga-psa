// @vitest-environment jsdom
/**
 * Deleting an entry the server refuses because it is already invoiced: the server RETURNS the refusal
 * (as `timeSheetActionErrorFrom` builds it) and the dialog must show that specific message, not the
 * generic delete failure. Unkeyed or thrown failures keep the generic message.
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';
import toast, { Toaster } from 'react-hot-toast';

import { timeSheetActionErrorFrom } from '../../../../actions/timeSheetActionErrors';

const mocks = vi.hoisted(() => {
  const t = (key: string, options?: string | Record<string, any>) => {
    if (typeof options === 'string') return options;
    const template = options?.defaultValue ?? key;
    return template.replace(/\{\{(\w+)\}\}/g, (_m: string, name: string) => String(options?.[name] ?? ''));
  };
  return {
    t,
    deleteTimeEntry: vi.fn(),
    fetchTimeEntriesForTimeSheet: vi.fn(),
  };
});

vi.mock('../../../../actions/timeEntryActions', () => ({
  isServiceOptionalForWorkItem: vi.fn(async () => false),
  fetchServicesForTimeEntry: vi.fn(async () => [{ id: 'service-1', name: 'Implementation', billing_method: 'hourly' }]),
  fetchTaxRegions: vi.fn(async () => []),
  fetchClientTaxRateForWorkItem: vi.fn(async () => null),
  fetchScheduleEntryForWorkItem: vi.fn(async () => null),
  resolveDefaultTicketTimeEntryService: vi.fn(async () => null),
  deleteTimeEntry: (...args: unknown[]) => mocks.deleteTimeEntry(...args),
  fetchTimeEntriesForTimeSheet: (...args: unknown[]) => mocks.fetchTimeEntriesForTimeSheet(...args),
  fetchOrCreateTimeSheet: vi.fn(async () => ({ id: 'sheet-1' })),
  saveTimeEntry: vi.fn(),
  logStopwatchSession: vi.fn(),
}));

vi.mock('../../../../lib/contractLineDisambiguation', () => ({
  getClientIdForWorkItem: vi.fn(async () => null),
}));

vi.mock('../../../../actions/clientInteractionLookupActions', () => ({
  getSchedulingClientById: vi.fn(async () => null),
}));

vi.mock('../../../../context/SchedulingCrossFeatureContext', () => ({
  useSchedulingCrossFeatureOptional: () => undefined,
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: mocks.t }),
  useFormatters: () => ({
    locale: 'en',
    dateFormat: { dateOrder: 'mdy', timeFormat: '12h' },
    formatDate: (value: Date | string) => new Date(value).toISOString().slice(0, 10),
  }),
  translate: (_namespace: string, key: string, options?: any) => options?.defaultValue ?? key,
}));

// The form's pickers are not under test: the stub exposes the dialog's delete callback.
vi.mock('./SingleTimeEntryForm', () => ({
  default: (props: any) => (
    <button type="button" data-testid="delete-entry" onClick={() => props.onDelete(props.index ?? 0)}>
      remove entry
    </button>
  ),
}));

import TimeEntryDialog from './TimeEntryDialog';

const INVOICED_REFUSAL = timeSheetActionErrorFrom(
  new Error('This time entry has already been invoiced and cannot be deleted.'),
);
const SPECIFIC_TEXT = 'This time entry has already been invoiced and cannot be changed.';
const GENERIC_TEXT = 'Failed to delete time entry. Please try again.';

function renderDialog() {
  const onClose = vi.fn();
  render(
    <>
      <Toaster />
      <TimeEntryDialog
        isOpen={true}
        onClose={onClose}
        onSave={vi.fn()}
        workItem={{
          work_item_id: 'task-1',
          type: 'project_task',
          name: 'Build feature',
          description: '',
          service_id: 'service-1',
          service_name: 'Implementation',
          is_billable: true,
        } as any}
        date={new Date('2026-09-01T10:00:00.000Z')}
        isEditable={true}
        existingEntries={[{
          entry_id: 'entry-9',
          work_item_id: 'task-1',
          work_item_type: 'project_task',
          start_time: '2026-09-01T10:00:00.000Z',
          end_time: '2026-09-01T10:30:00.000Z',
          created_at: '2026-09-01T10:30:00.000Z',
          updated_at: '2026-09-01T10:30:00.000Z',
          billable_duration: 30,
          notes: 'earlier',
          user_id: 'user-1',
          time_sheet_id: 'sheet-1',
          service_id: 'service-1',
          approval_status: 'DRAFT',
        } as any]}
        inDrawer={true}
        workTimeZone="UTC"
      />
    </>,
  );
  return { onClose };
}

async function deleteTheEntry() {
  fireEvent.click(await screen.findByTestId('delete-entry'));
  fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
}

describe('TimeEntryDialog delete refusal', () => {
  beforeEach(() => {
    // jsdom has no matchMedia; the real Toaster reads prefers-reduced-motion.
    window.matchMedia = ((query: string) => ({
      matches: false, media: query, onchange: null,
      addEventListener: () => {}, removeEventListener: () => {},
      addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;
    toast.remove(); // toasts are module-global; an earlier test's message must not leak into this one
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockRestore();
  });

  it('shows the specific invoiced message when the action returns the refusal', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mocks.deleteTimeEntry.mockResolvedValue(INVOICED_REFUSAL);
    const { onClose } = renderDialog();

    await deleteTheEntry();

    expect(await screen.findByText(SPECIFIC_TEXT)).toBeInTheDocument();
    expect(screen.queryByText(GENERIC_TEXT)).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(mocks.fetchTimeEntriesForTimeSheet).not.toHaveBeenCalled();
  });

  it('shows the specific message when the action throws the keyed refusal', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mocks.deleteTimeEntry.mockRejectedValue(INVOICED_REFUSAL);
    renderDialog();

    await deleteTheEntry();

    expect(await screen.findByText(SPECIFIC_TEXT)).toBeInTheDocument();
    expect(screen.queryByText(GENERIC_TEXT)).toBeNull();
  });

  it('keeps the generic message for an unknown thrown failure', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mocks.deleteTimeEntry.mockRejectedValue(new Error('connection reset'));
    renderDialog();

    await deleteTheEntry();

    await waitFor(() => expect(screen.getByText(GENERIC_TEXT)).toBeInTheDocument());
    expect(screen.queryByText(SPECIFIC_TEXT)).toBeNull();
  });
});
