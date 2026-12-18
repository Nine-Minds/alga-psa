// @vitest-environment jsdom
import * as React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, waitFor } from '@testing-library/react';

// useFormatters requires an I18nProvider; these tests render the component
// standalone, so substitute locale-stable formatters.
vi.mock('@alga-psa/ui/lib/i18n/client', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    useFormatters: () => ({
      formatDate: (date: Date | string, options?: Intl.DateTimeFormatOptions) =>
        new Intl.DateTimeFormat('en-US', options).format(typeof date === 'string' ? new Date(date) : date),
      formatNumber: (value: number, options?: Intl.NumberFormatOptions) =>
        new Intl.NumberFormat('en-US', options).format(value),
      formatCurrency: (value: number, currency: string, options?: Intl.NumberFormatOptions) =>
        new Intl.NumberFormat('en-US', { style: 'currency', currency, ...options }).format(value),
      formatRelativeTime: (date: Date | string) => String(date),
    }),
  };
});

vi.mock('@alga-psa/ui/components/Badge', () => ({
  Badge: ({ children }: { children: React.ReactNode }) => React.createElement('span', null, children),
}), { virtual: true });

vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, title, onClick, disabled }: { children: React.ReactNode; title?: string; onClick?: () => void; disabled?: boolean }) =>
    React.createElement('button', { type: 'button', title, onClick, disabled }, children),
}), { virtual: true });

vi.mock('@alga-psa/ui/components/Card', () => ({
  Card: ({ children }: { children: React.ReactNode }) => React.createElement('div', null, children),
  CardHeader: ({ children }: { children: React.ReactNode }) => React.createElement('div', null, children),
  CardTitle: ({ children }: { children: React.ReactNode }) => React.createElement('h3', null, children),
  CardContent: ({ children }: { children: React.ReactNode }) => React.createElement('div', null, children),
}), { virtual: true });

vi.mock('@alga-psa/ui/components/TextArea', () => ({
  TextArea: ({
    value,
    onChange,
    placeholder,
  }: {
    value?: string;
    onChange?: (event: { target: { value: string } }) => void;
    placeholder?: string;
  }) => React.createElement('textarea', {
    value,
    placeholder,
    onChange: (event: React.ChangeEvent<HTMLTextAreaElement>) => onChange?.({ target: { value: event.target.value } }),
  }),
}), { virtual: true });

const addCommentToTimeSheet = vi.fn();
const fetchTimeSheetComments = vi.fn();
const requestChangesForTimeSheet = vi.fn();
vi.mock('../src/actions/timeSheetActions', () => ({
  addCommentToTimeSheet,
  fetchTimeSheetComments,
  requestChangesForTimeSheet,
}));

const fetchWorkItemsForTimeSheet = vi.fn();
const updateTimeEntryApprovalStatus = vi.fn();
vi.mock('../src/actions/timeEntryActions', () => ({
  fetchWorkItemsForTimeSheet,
  updateTimeEntryApprovalStatus,
}));

const loadTimeEntryCorrection = vi.fn();
vi.mock('../src/actions/timeEntryCorrectionActions', () => ({
  loadTimeEntryCorrection,
}));

vi.mock('../src/components/time-management/time-entry/time-sheet/TimeEntryCorrectionDialog', () => ({
  default: ({ entryId }: { entryId: string }) =>
    React.createElement('div', { role: 'dialog', 'aria-label': 'Time entry correction' }, entryId),
}));

const workItems = [
  {
    work_item_id: 'ticket-1',
    type: 'ticket',
    name: 'Ticket 1',
    description: 'Ticket description',
  },
];

const timeEntry = {
  entry_id: 'entry-1',
  work_item_id: 'ticket-1',
  work_item_type: 'ticket',
  start_time: '2026-03-02T09:00:00.000Z',
  end_time: '2026-03-02T10:00:00.000Z',
  created_at: '2026-03-02T10:00:00.000Z',
  updated_at: '2026-03-02T10:00:00.000Z',
  work_date: '2026-03-02',
  billable_duration: 60,
  notes: 'Needs follow-up',
  user_id: 'user-1',
  time_sheet_id: 'sheet-1',
  approval_status: 'SUBMITTED',
  tenant: 'tenant-1',
} as const;

const { TimeSheetApproval } = await import('../src/components/time-management/approvals/TimeSheetApproval');

describe('TimeSheetApproval', () => {
  let container: HTMLElement;
  let view: ReturnType<typeof render>;

  beforeEach(() => {
    addCommentToTimeSheet.mockReset();
    fetchTimeSheetComments.mockReset();
    fetchWorkItemsForTimeSheet.mockReset();
    updateTimeEntryApprovalStatus.mockReset();
    requestChangesForTimeSheet.mockReset();
    loadTimeEntryCorrection.mockReset();

    fetchTimeSheetComments.mockResolvedValue([]);
    fetchWorkItemsForTimeSheet.mockResolvedValue(workItems);
    updateTimeEntryApprovalStatus.mockResolvedValue(undefined);
    requestChangesForTimeSheet.mockResolvedValue(undefined);
  });

  async function renderApprovalDrawer(
    timeEntriesOverride?: Array<Record<string, unknown>>,
  ) {
    view = render(React.createElement(TimeSheetApproval, {
      timeSheet: {
        id: 'sheet-1',
        period_id: 'period-1',
        user_id: 'user-1',
        approval_status: 'SUBMITTED',
        employee_name: 'Ada Lovelace',
        employee_email: 'ada@example.com',
        comments: [],
        tenant: 'tenant-1',
        time_period: {
          period_id: 'period-1',
          start_date: '2026-03-01',
          end_date: '2026-03-07',
          tenant: 'tenant-1',
        },
      },
      timeEntries: (timeEntriesOverride as any) ?? [timeEntry],
      currentUser: {
        user_id: 'manager-1',
        first_name: 'Grace',
        last_name: 'Hopper',
        email: 'grace@example.com',
        username: 'ghopper',
        is_inactive: false,
        tenant: 'tenant-1',
        user_type: 'internal',
      },
      onApprove: vi.fn(),
      onRequestChanges: vi.fn(),
    }));
    container = view.container;

    // Rows appear after work items load and React commits the resulting state.
    await waitFor(() => expect(view.getByTitle('Show Details')).toBeInTheDocument());
  }

  it('T001: renders a dedicated entry-level change suggestion input', async () => {
    await renderApprovalDrawer();

    expect(view.queryByTitle('Correct time entry')).not.toBeInTheDocument();

    const toggleButton = await waitFor(() => {
      const button = container.querySelector('button[title="Show Details"]');
      expect(button).not.toBeNull();
      return button as HTMLButtonElement;
    });
    fireEvent.click(toggleButton);

    expect(container.textContent).toContain('Entry Change Suggestion');
    expect(container.querySelector('textarea')?.getAttribute('placeholder')).toContain('Tell the employee exactly what to fix');
  });

  it('loads the permitted correction from the approval sheet without expanding the row', async () => {
    loadTimeEntryCorrection.mockResolvedValueOnce({
      entry: timeEntry,
      timePeriod: { period_id: 'period-1', start_date: '2026-03-01', end_date: '2026-03-07', tenant: 'tenant-1' },
    });
    await renderApprovalDrawer([{ ...timeEntry, can_correct: true }]);

    fireEvent.click(view.getByTitle('Correct time entry'));

    expect(loadTimeEntryCorrection).toHaveBeenCalledWith({ kind: 'approval', sheetId: 'sheet-1' }, 'entry-1');
    expect(await view.findByRole('dialog', { name: 'Time entry correction' })).toHaveTextContent('entry-1');
    expect(view.getByTitle('Show Details')).toBeInTheDocument();
  });

  it('updates entry approval status without requiring service_id in the approval drawer flow', async () => {
    await renderApprovalDrawer();

    expect(fetchWorkItemsForTimeSheet).toHaveBeenCalledWith('sheet-1');

    const toggleButton = container.querySelector('button[title="Show Details"]');
    if (!toggleButton) {
      throw new Error('Show Details button not found');
    }
    fireEvent.click(toggleButton);

    const requestChangesButton = Array.from(container.querySelectorAll('button')).find(
      node => node.textContent?.includes('Request Changes'),
    );
    if (!requestChangesButton) {
      throw new Error('Request Changes button not found');
    }
    fireEvent.click(requestChangesButton);

    await waitFor(() => expect(updateTimeEntryApprovalStatus).toHaveBeenCalledWith({
      entryId: 'entry-1',
      approvalStatus: 'CHANGES_REQUESTED',
      changeRequestComment: undefined,
    }));
    expect(requestChangesForTimeSheet).not.toHaveBeenCalled();
  });

  it('T002/T033: submits the entry id together with the optional suggestion and still supports an empty suggestion', async () => {
    await renderApprovalDrawer();

    const toggleButton = await waitFor(() => {
      const button = container.querySelector('button[title="Show Details"]');
      expect(button).not.toBeNull();
      return button as HTMLButtonElement;
    }, { timeout: 5_000 });
    fireEvent.click(toggleButton);

    const suggestionInput = await waitFor(() => {
      const input = container.querySelector('textarea');
      expect(input).not.toBeNull();
      return input as HTMLTextAreaElement;
    }, { timeout: 5_000 });

    fireEvent.change(suggestionInput, { target: { value: 'Please break out travel time separately.' } });

    let requestChangesButton = await waitFor(() => {
      const button = Array.from(container.querySelectorAll('button')).find(
        node => node.textContent?.includes('Request Changes'),
      );
      expect(button).toBeDefined();
      return button as HTMLButtonElement;
    }, { timeout: 5_000 });
    fireEvent.click(requestChangesButton);

    // The status update finishes asynchronously after the click.
    await waitFor(() => expect(updateTimeEntryApprovalStatus).toHaveBeenLastCalledWith({
      entryId: 'entry-1',
      approvalStatus: 'CHANGES_REQUESTED',
      changeRequestComment: 'Please break out travel time separately.',
    }), { timeout: 5_000 });

    updateTimeEntryApprovalStatus.mockClear();

    view.unmount();
    await renderApprovalDrawer();

    const freshToggleButton = await waitFor(() => {
      const button = container.querySelector('button[title="Show Details"]');
      expect(button).not.toBeNull();
      return button as HTMLButtonElement;
    }, { timeout: 5_000 });
    fireEvent.click(freshToggleButton);

    requestChangesButton = await waitFor(() => {
      const button = Array.from(container.querySelectorAll('button')).find(
        node => node.textContent?.includes('Request Changes'),
      );
      expect(button).toBeDefined();
      return button as HTMLButtonElement;
    }, { timeout: 5_000 });
    fireEvent.click(requestChangesButton);

    await waitFor(() => expect(updateTimeEntryApprovalStatus).toHaveBeenLastCalledWith({
      entryId: 'entry-1',
      approvalStatus: 'CHANGES_REQUESTED',
      changeRequestComment: undefined,
    }), { timeout: 5_000 });
  });

  it.each([0, 50])('shows existing per-entry feedback in the manager approval drawer (work items delayed %i ms)', async (loadDelayMs) => {
    // Cover both an already-resolved response and a real asynchronous load.
    fetchWorkItemsForTimeSheet.mockImplementationOnce(async () => {
      if (loadDelayMs > 0) {
        await new Promise(resolve => setTimeout(resolve, loadDelayMs));
      }
      return workItems;
    });
    await renderApprovalDrawer([
      {
        entry_id: 'entry-1',
        work_item_id: 'ticket-1',
        work_item_type: 'ticket',
        start_time: '2026-03-02T09:00:00.000Z',
        end_time: '2026-03-02T10:00:00.000Z',
        created_at: '2026-03-02T10:00:00.000Z',
        updated_at: '2026-03-02T10:00:00.000Z',
        work_date: '2026-03-02',
        billable_duration: 60,
        notes: 'Needs follow-up',
        user_id: 'user-1',
        time_sheet_id: 'sheet-1',
        approval_status: 'CHANGES_REQUESTED',
        tenant: 'tenant-1',
        change_request_state: 'unresolved',
        change_requests: [
          {
            change_request_id: 'cr-1',
            time_entry_id: 'entry-1',
            time_sheet_id: 'sheet-1',
            comment: 'Please split travel time from labor.',
            created_at: '2026-03-02T11:00:00.000Z',
            created_by: 'manager-1',
            created_by_name: 'Grace Hopper',
            tenant: 'tenant-1',
          },
        ],
      },
    ]);

    expect(container.querySelector('[data-feedback-state="unresolved"]')).not.toBeNull();

    const toggleButton = container.querySelector('button[title="Show Details"]');
    if (!toggleButton) {
      throw new Error('Show Details button not found');
    }
    fireEvent.click(toggleButton);

    expect(container.textContent).toContain('Approver feedback');
    expect(container.textContent).toContain('Please split travel time from labor.');
    expect(container.textContent).toContain('Change requested');
  });

  it('shows newly requested feedback immediately after the manager submits it', async () => {
    await renderApprovalDrawer();

    const toggleButton = await waitFor(() => {
      const button = container.querySelector('button[title="Show Details"]');
      expect(button).not.toBeNull();
      return button as HTMLButtonElement;
    });
    fireEvent.click(toggleButton);

    const suggestionInput = container.querySelector('textarea');
    if (!suggestionInput) {
      throw new Error('Suggestion input not found');
    }

    fireEvent.change(suggestionInput, { target: { value: 'Please correct the service classification.' } });

    const requestChangesButton = Array.from(container.querySelectorAll('button')).find(
      node => node.textContent?.includes('Request Changes'),
    );
    if (!requestChangesButton) {
      throw new Error('Request Changes button not found');
    }
    fireEvent.click(requestChangesButton);

    await waitFor(() => {
      expect(container.textContent).toContain('Please correct the service classification.');
      expect(container.querySelector('[data-feedback-state="unresolved"]')).not.toBeNull();
    }, { timeout: 5_000 });
  });
});
