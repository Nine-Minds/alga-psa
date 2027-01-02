/* @vitest-environment jsdom */

import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SWRConfig } from 'swr';

const listMaintenanceOccurrences = vi.fn();
const listAssets = vi.fn();
const setOccurrenceTicketAssignee = vi.fn();
const toastError = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}));
vi.mock('../actions/assetTypeRegistryActions', () => ({ getAssetTypes: vi.fn(async () => []) }));
vi.mock('react-hot-toast', () => ({ default: { error: (...args: unknown[]) => toastError(...args) } }));

vi.mock('next/link', () => ({
  __esModule: true,
  default: ({ children, ...props }: any) => <a {...props}>{children}</a>,
}));

vi.mock('../actions/assetActions', () => ({
  listMaintenanceOccurrences: (...args: unknown[]) => listMaintenanceOccurrences(...args),
  getMaintenanceAggregates: vi.fn(async () => ({ overdue: 0, due_today: 0, upcoming_7d: 0, open_maintenance_tickets: 0, compliance_90d: 0 })),
  completeOccurrence: vi.fn(),
  createOccurrenceTicket: vi.fn(),
  setSchedulePaused: vi.fn(),
  skipOccurrence: vi.fn(),
  listAssets: (...args: unknown[]) => listAssets(...args),
  listMaintenanceAssignableUsers: async () => [{ user_id: 'new-agent', first_name: 'New', last_name: 'Agent' }],
  setOccurrenceTicketAssignee: (...args: unknown[]) => setOccurrenceTicketAssignee(...args),
}));

vi.mock('../context/AssetCrossFeatureContext', () => ({
  useAssetCrossFeature: () => ({ renderQuickAddTicket: () => null }),
}));

vi.mock('./MaintenanceCompletionDialog', () => ({
  MaintenanceCompletionDialog: () => null,
  checklistItems: () => [],
}));
vi.mock('./tabs/CreateMaintenanceScheduleDialog', () => ({ CreateMaintenanceScheduleDialog: () => null }));

vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, ...props }: any) => <button {...props}>{children}</button>,
}));
vi.mock('@alga-psa/ui/components/Card', () => ({
  Card: ({ children }: any) => <section>{children}</section>,
  CardContent: ({ children }: any) => <div>{children}</div>,
  CardHeader: ({ children }: any) => <header>{children}</header>,
  CardTitle: ({ children }: any) => <h2>{children}</h2>,
}));
vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ children, footer }: any) => <div>{children}{footer}</div>,
  DialogContent: ({ children }: any) => <div>{children}</div>,
}));
vi.mock('@alga-psa/ui/components/Input', () => ({
  Input: (props: any) => <input {...props} />,
}));
vi.mock('@alga-psa/ui/components/Label', () => ({ Label: ({ children }: any) => <label>{children}</label> }));
vi.mock('@alga-psa/ui/components/TextArea', () => ({ TextArea: (props: any) => <textarea {...props} /> }));
vi.mock('@alga-psa/ui/components/Badge', () => ({ Badge: ({ children }: any) => <span>{children}</span> }));
vi.mock('@alga-psa/core', () => ({
  formatCalendarDate: (value: string) => value,
  toCalendarDateString: (value: string) => value,
  toCalendarDisplayDate: (value: string) => new Date(value),
}));

import { MaintenanceCommandCenter } from './MaintenanceCommandCenter';

const completedOccurrence = {
  occurrence_id: '00000000-0000-4000-8000-000000000001',
  tenant: '00000000-0000-4000-8000-000000000002',
  schedule_id: '00000000-0000-4000-8000-000000000003',
  asset_id: '00000000-0000-4000-8000-000000000004',
  schedule_name: 'Completed workstation cleaning',
  asset_name: 'History workstation',
  due_date: '2026-08-20T00:00:00.000Z',
  status: 'completed',
  maintenance_type: 'preventive',
  frequency: 'monthly',
  frequency_interval: 1,
};

// A list keeps its filters in the page address, so no test may see those of the one before.
beforeEach(() => window.history.replaceState(null, '', '/'));

describe('MaintenanceCommandCenter', () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it.each([
    'Die ausgewählte Gruppe hat keine Teamleitung.',
    'Dieser Techniker darf dieses Ticket nicht bearbeiten.',
  ])('displays the localized assignment refusal and keeps the saved assignee (%s)', async message => {
    listMaintenanceOccurrences.mockResolvedValue({
      occurrences: [{ ...completedOccurrence, status: 'open', ticket_id: 'ticket-1', ticket_assigned_to: null }], total: 1,
    });
    setOccurrenceTicketAssignee.mockResolvedValueOnce({ actionError: message });
    const user = userEvent.setup();
    const { container } = render(<SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}><MaintenanceCommandCenter /></SWRConfig>);
    await screen.findByRole('option', { name: 'New Agent' });
    const picker = container.querySelector<HTMLSelectElement>('#maintenance-assignee-select')!;
    const reads = listMaintenanceOccurrences.mock.calls.length;
    await user.selectOptions(picker, 'new-agent');
    await waitFor(() => expect(toastError).toHaveBeenCalledExactlyOnceWith(message));
    expect(setOccurrenceTicketAssignee).toHaveBeenCalledExactlyOnceWith(completedOccurrence.occurrence_id, 'new-agent');
    expect(picker.value).toBe('');
    expect(listMaintenanceOccurrences).toHaveBeenCalledTimes(reads);
  });

  it('does not carry an invisible work-queue search filter into History', async () => {
    listMaintenanceOccurrences.mockImplementation(async (filters: { search?: string }) => ({
      occurrences: filters.search ? [] : [completedOccurrence],
      total: filters.search ? 0 : 1,
    }));

    vi.useFakeTimers();
    try {
      await act(async () => {
        render(
          <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
            <MaintenanceCommandCenter />
          </SWRConfig>,
        );
      });

      const search = screen.getByPlaceholderText('Search plans, assets, or clients');
      const query = 'no matching queue occurrence';
      fireEvent.change(search, { target: { value: query } });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(500);
      });
      expect(listMaintenanceOccurrences).toHaveBeenLastCalledWith(expect.objectContaining({ search: query, limit: 100 }));
      expect(screen.getByText('No maintenance occurrences match these filters. Clear a filter or widen the due-date range.')).toBeTruthy();

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /History/ }));
      });
      expect(listMaintenanceOccurrences).toHaveBeenLastCalledWith({ limit: 100 });
      expect(screen.getAllByText('Completed workstation cleaning').length).toBeGreaterThan(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows the queue empty state instead of an empty calendar grid for a no-match search', async () => {
    listMaintenanceOccurrences.mockImplementation(async (filters: { search?: string }) => ({
      occurrences: filters.search ? [] : [completedOccurrence],
      total: filters.search ? 0 : 1,
    }));

    const user = userEvent.setup();
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <MaintenanceCommandCenter />
      </SWRConfig>,
    );

    await user.click(await screen.findByRole('button', { name: /Calendar/ }));
    await user.type(screen.getByPlaceholderText('Search plans, assets, or clients'), 'NO_MATCH_SMOKE_20260824');

    await waitFor(() => expect(screen.getByText('No maintenance occurrences match these filters. Clear a filter or widen the due-date range.')).toBeTruthy());
    expect(screen.queryByText('0 due')).toBeNull();
    expect(screen.queryByText('Sunday')).toBeNull();
  });

  it('resets the asset picker search after Cancel', async () => {
    listMaintenanceOccurrences.mockResolvedValue({ occurrences: [], total: 0 });
    listAssets.mockResolvedValue({ assets: [], total: 0 });
    const user = userEvent.setup();
    render(<SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}><MaintenanceCommandCenter /></SWRConfig>);

    await user.click(await screen.findByRole('button', { name: 'New maintenance plan' }));
    const pickerSearch = await screen.findByPlaceholderText('Search by name, tag, or serial number');
    await user.type(pickerSearch, 'Ruby');
    await user.click(document.getElementById('maintenance-plan-asset-select-cancel')!);
    await user.click(screen.getByRole('button', { name: 'New maintenance plan' }));

    expect((await screen.findByPlaceholderText('Search by name, tag, or serial number') as HTMLInputElement).value).toBe('');
  });

  it.each([
    ['restricted', { ticket_restricted: true }],
    ['readable', { ticket_restricted: false, ticket_id: 'ticket-1', ticket_number: 'T-100', ticket_closed: false }],
    ['absent', { ticket_restricted: false }],
  ])('renders the linked ticket when it is %s', async (state, ticket) => {
    listMaintenanceOccurrences.mockResolvedValue({
      occurrences: [{ ...completedOccurrence, status: 'open', ...ticket }], total: 1,
    });
    const { container } = render(<SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}><MaintenanceCommandCenter /></SWRConfig>);
    await screen.findByRole('button', { name: 'Complete maintenance' });

    const restricted = screen.queryByText('A ticket is linked, but you do not have access to it.');
    expect(Boolean(restricted)).toBe(state === 'restricted');
    expect(Boolean(screen.queryByText('None yet'))).toBe(state === 'absent');
    expect(Boolean(screen.queryByText('Assign via ticket'))).toBe(state === 'absent');
    expect(Boolean(container.querySelector('#maintenance-create-ticket'))).toBe(state === 'absent');
    expect(Boolean(container.querySelector('#maintenance-linked-ticket'))).toBe(state === 'readable');
    expect(Boolean(container.querySelector('#maintenance-assignee-select'))).toBe(state === 'readable');
  });
});
