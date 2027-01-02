/* @vitest-environment jsdom */
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const fixtures = vi.hoisted(() => {
  const priorities = [
    { priority_id: 'prio-low', priority_name: 'Low' },
    { priority_id: 'prio-high', priority_name: 'High' },
  ];
  const categories = [
    { category_id: 'cat-a', category_name: 'Billing', board_id: 'b1', parent_category: null, standard_category_id: null },
    { category_id: 'cat-b', category_name: 'Network', board_id: 'b1', parent_category: null, standard_category_id: null },
  ];
  const tickets = [
    {
      ticket_id: 'cvb-exact',
      ticket_number: 'CVB2026-00028',
      title: 'Alpha unrelated subject',
      status_id: 'open',
      status_name: 'Open',
      priority_id: 'prio-low',
      priority_name: 'Low',
      response_state: 'awaiting_internal',
      category_id: 'cat-a',
      subcategory_id: null,
      entered_at: '2026-01-02',
    },
    {
      ticket_id: 'cvb-longer',
      ticket_number: 'CVB2026-00028971',
      title: 'Beta unrelated subject',
      status_id: 'open',
      status_name: 'Open',
      priority_id: 'prio-high',
      priority_name: 'High',
      response_state: 'awaiting_client',
      category_id: 'cat-b',
      subcategory_id: null,
      entered_at: '2026-01-01',
    },
    {
      ticket_id: 'num-exact',
      ticket_number: '2826',
      title: 'Gamma unrelated subject',
      status_id: 'open',
      status_name: 'Open',
      priority_id: 'prio-low',
      priority_name: 'Low',
      response_state: 'awaiting_internal',
      category_id: 'cat-a',
      subcategory_id: null,
      entered_at: '2026-01-03',
    },
    {
      ticket_id: 'alga-longer',
      ticket_number: 'ALGA-2026-0002826',
      title: 'Delta unrelated subject',
      status_id: 'open',
      status_name: 'Open',
      priority_id: 'prio-high',
      priority_name: 'High',
      response_state: 'awaiting_client',
      category_id: 'cat-b',
      subcategory_id: null,
      entered_at: '2026-01-04',
    },
  ];
  return { priorities, categories, tickets, translation: { t: (key: string) => key } };
});

vi.mock('next/navigation', () => ({ useSearchParams: () => null, useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useFormatters: () => ({ formatDate: (date: Date) => date.toISOString().slice(0, 10), formatNumber: String, formatCurrency: String }),
  useOptionalI18n: () => null,
  useTranslation: () => fixtures.translation,
}));
vi.mock('@alga-psa/client-portal/actions', () => ({
  getClientTickets: async () => fixtures.tickets,
  isInClientContactGroup: async () => false,
  updateTicketStatus: vi.fn(),
  getClientPortalTicketStatuses: async () => [],
}));
vi.mock('@alga-psa/reference-data/actions', () => ({
  getTicketStatuses: async () => [],
  getAllPriorities: async () => fixtures.priorities,
}));
vi.mock('@alga-psa/tickets/actions/ticketCategoryActions', () => ({ getTicketCategories: async () => fixtures.categories }));
vi.mock('@alga-psa/tickets/actions/ticketDisplaySettings', () => ({
  getTicketingDisplaySettings: async () => ({ responseStateTrackingEnabled: true }),
}));
vi.mock('@alga-psa/teams/actions', () => ({ getTeamAvatarUrlsBatchAction: async () => ({}) }));
vi.mock('@alga-psa/ui/components', () => ({ ResponseStateBadge: () => null }));
vi.mock('./ClientAddTicket', () => ({ ClientAddTicket: () => null }));
vi.mock('@alga-psa/ui/components/ConfirmationDialog', () => ({ ConfirmationDialog: () => null }));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ id, options, value, onValueChange, placeholder }: any) => (
    <select
      data-testid={id ?? placeholder}
      aria-label={placeholder}
      value={value ?? 'all'}
      onChange={(event) => onValueChange(event.target.value)}
    >
      {(options ?? []).map((option: any) => (
        <option key={option.value} value={option.value}>
          {typeof option.label === 'string' ? option.label : option.textValue ?? option.value}
        </option>
      ))}
    </select>
  ),
}));
vi.mock('@alga-psa/ui/components/Spinner', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/Button', () => ({ Button: ({ children, onClick }: any) => <button onClick={onClick}>{children}</button> }));
vi.mock('@alga-psa/ui/components/Input', () => ({
  Input: ({ containerClassName: _containerClassName, ...props }: any) => <input {...props} />,
}));
vi.mock('@alga-psa/ui/components/DataTable', () => ({
  DataTable: ({ data }: any) => (
    <div data-testid="rows">{data.map((row: any) => row.ticket_id).sort().join(',')}</div>
  ),
}));
vi.mock('@alga-psa/tickets/lib', async () => ({
  ...await import('@alga-psa/tickets/lib/ticketStatusFilter'),
  ...await import('@alga-psa/tickets/lib/ticketListPresentation'),
}));
vi.mock('@alga-psa/tickets/components/CategoryPicker', () => ({
  default: ({ onSelect }: any) => (
    <div>
      <button onClick={() => onSelect(['cat-b'], [])}>include cat-b</button>
      <button onClick={() => onSelect([], [])}>clear category</button>
    </div>
  ),
}));

import { TicketList } from './TicketList';

afterEach(cleanup);

describe('TicketList search scoped to active client filters', () => {
  it('scopes exact-number precedence to priority-visible rows and updates cache on filter changes', async () => {
    render(<TicketList />);
    await waitFor(() =>
      expect(screen.getByTestId('rows').textContent).toBe('alga-longer,cvb-exact,cvb-longer,num-exact')
    );

    const searchInput = screen.getByRole('textbox');
    const prioritySelect = screen.getByTestId('client-portal-tickets-filter-priority');

    // Filter to High priority first (excludes CVB2026-00028, includes CVB2026-00028971).
    fireEvent.change(prioritySelect, { target: { value: 'prio-high' } });
    await waitFor(() => expect(screen.getByTestId('rows').textContent).toBe('alga-longer,cvb-longer'));

    // Searching CVB2026-00028 must find the visible containing row CVB2026-00028971 rather than zero rows.
    fireEvent.change(searchInput, { target: { value: 'CVB2026-00028' } });
    await waitFor(() => expect(screen.getByTestId('rows').textContent).toBe('cvb-longer'));

    // Clearing the priority filter must invalidate the cache and resolve to exact CVB2026-00028.
    fireEvent.change(prioritySelect, { target: { value: 'all' } });
    await waitFor(() => expect(screen.getByTestId('rows').textContent).toBe('cvb-exact'));

    // Re-applying the priority filter must invalidate the cache again and return CVB2026-00028971.
    fireEvent.change(prioritySelect, { target: { value: 'prio-high' } });
    await waitFor(() => expect(screen.getByTestId('rows').textContent).toBe('cvb-longer'));
  });

  it('scopes exact-number precedence to category-visible rows and updates cache on clear/re-apply', async () => {
    render(<TicketList />);
    await waitFor(() =>
      expect(screen.getByTestId('rows').textContent).toBe('alga-longer,cvb-exact,cvb-longer,num-exact')
    );

    const searchInput = screen.getByRole('textbox');

    // Start with the search active (exact CVB2026-00028 wins when unfiltered).
    fireEvent.change(searchInput, { target: { value: 'CVB2026-00028' } });
    await waitFor(() => expect(screen.getByTestId('rows').textContent).toBe('cvb-exact'));

    // Filtering to cat-b excludes CVB2026-00028, so the cached predicate must re-resolve to CVB2026-00028971.
    fireEvent.click(screen.getByText('include cat-b'));
    await waitFor(() => expect(screen.getByTestId('rows').textContent).toBe('cvb-longer'));

    // Clearing category resolves back to exact CVB2026-00028.
    fireEvent.click(screen.getByText('clear category'));
    await waitFor(() => expect(screen.getByTestId('rows').textContent).toBe('cvb-exact'));

    // Re-applying category resolves to CVB2026-00028971 again.
    fireEvent.click(screen.getByText('include cat-b'));
    await waitFor(() => expect(screen.getByTestId('rows').textContent).toBe('cvb-longer'));
  });

  it('scopes hash-marked numeric #2826 precedence to response-filter-visible rows', async () => {
    render(<TicketList />);
    await waitFor(() =>
      expect(screen.getByTestId('rows').textContent).toBe('alga-longer,cvb-exact,cvb-longer,num-exact')
    );

    const searchInput = screen.getByRole('textbox');
    const responseSelect = screen.getByTestId('client-portal-tickets-filter-response');

    fireEvent.change(searchInput, { target: { value: '#2826' } });
    await waitFor(() => expect(screen.getByTestId('rows').textContent).toBe('num-exact'));

    fireEvent.change(responseSelect, { target: { value: 'awaiting_client' } });
    await waitFor(() => expect(screen.getByTestId('rows').textContent).toBe('alga-longer'));

    fireEvent.change(responseSelect, { target: { value: 'all' } });
    await waitFor(() => expect(screen.getByTestId('rows').textContent).toBe('num-exact'));
  });
});
