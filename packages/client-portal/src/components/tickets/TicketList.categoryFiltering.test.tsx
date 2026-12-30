/* @vitest-environment jsdom */
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const fixtures = vi.hoisted(() => {
  const categories = [
    { category_id: 'h1', category_name: 'Hardware', board_id: 'b1', parent_category: null, standard_category_id: 'hardware', retained_filter_ids: ['old-hardware'] },
    { category_id: 'h2', category_name: 'Hardware', board_id: 'b2', parent_category: null, standard_category_id: 'hardware', retained_filter_ids: ['old-hardware'] },
    { category_id: 's1', category_name: 'Server', board_id: 'b1', parent_category: 'h1', standard_category_id: 'server', retained_filter_ids: ['old-server'] },
    { category_id: 's2', category_name: 'Server', board_id: 'b2', parent_category: 'h2', standard_category_id: 'server', retained_filter_ids: ['old-server'] },
    { category_id: 'old-hardware', category_name: 'Original Hardware', board_id: 'b3', parent_category: null, standard_category_id: null },
    { category_id: 'old-server', category_name: 'Original Server', board_id: null, parent_category: null, standard_category_id: null },
    { category_id: 'own', category_name: 'Hardware custom', board_id: 'b3', parent_category: null, standard_category_id: null },
  ];
  const tickets = [
    { ticket_id: 'first', source_ticket_number: 'OLD-10421', category_id: 'h1', subcategory_id: 's1' },
    { ticket_id: 'second', category_id: 'h2', subcategory_id: 's2' },
    { ticket_id: 'custom', category_id: 'own', subcategory_id: null },
    { ticket_id: 'empty', category_id: null, subcategory_id: null },
  ].map(row => ({ ...row, title: row.ticket_id, entered_at: '2026-01-01', status_id: 'open' }));
  return { categories, tickets, translation: { t: (key: string) => key } };
});
vi.mock('next/navigation', () => ({ useSearchParams: () => null, useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useFormatters: () => ({ formatDate: (date: Date) => date.toISOString().slice(0, 10), formatNumber: String, formatCurrency: String }),
  useOptionalI18n: () => null,
  useTranslation: () => fixtures.translation,
}));
vi.mock('@alga-psa/client-portal/actions', () => ({ getClientTickets: async () => fixtures.tickets, isInClientContactGroup: async () => false, updateTicketStatus: vi.fn(), getClientPortalTicketStatuses: async () => [] }));
vi.mock('@alga-psa/reference-data/actions', () => ({ getTicketStatuses: async () => [], getAllPriorities: async () => [] }));
vi.mock('@alga-psa/tickets/actions/ticketCategoryActions', () => ({ getTicketCategories: async () => fixtures.categories }));
vi.mock('@alga-psa/tickets/actions/ticketDisplaySettings', () => ({ getTicketingDisplaySettings: async () => ({ responseStateTrackingEnabled: false }) }));
vi.mock('@alga-psa/teams/actions', () => ({ getTeamAvatarUrlsBatchAction: async () => ({}) }));
vi.mock('@alga-psa/ui/components', () => ({ ResponseStateBadge: () => null }));
vi.mock('./ClientAddTicket', () => ({ ClientAddTicket: () => null }));
vi.mock('@alga-psa/ui/components/ConfirmationDialog', () => ({ ConfirmationDialog: () => null }));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/Spinner', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/Button', () => ({ Button: ({ children, onClick }: any) => <button onClick={onClick}>{children}</button> }));
vi.mock('@alga-psa/ui/components/Input', () => ({ Input: (props: any) => <input {...props} /> }));
vi.mock('@alga-psa/ui/components/DataTable', () => ({ DataTable: ({ data }: any) => <div data-testid="rows">{data.map((row: any) => row.ticket_id).sort().join(',')}</div> }));
vi.mock('@alga-psa/tickets/lib', async () => ({
  ...await import('@alga-psa/tickets/lib/ticketStatusFilter'),
  ...await import('@alga-psa/tickets/lib/ticketListPresentation'),
}));
vi.mock('@alga-psa/tickets/components/CategoryPicker', () => ({ default: ({ categories, onSelect }: any) => <div>
  <div data-testid="options">{categories.map((row: any) => row.category_id).join(',')}</div>
  {['h1', 'h2', 's1', 's2', 'old-hardware', 'old-server', 'own', 'no-category'].map(id => <React.Fragment key={id}>
    <button onClick={() => onSelect([id], [])}>include {id}</button>
    <button onClick={() => onSelect([], [id])}>exclude {id}</button>
  </React.Fragment>)}
  <button onClick={() => onSelect(['no-category', 'h1'], [])}>include mixed</button>
  <button onClick={() => onSelect([], ['no-category', 'h1'])}>exclude mixed</button>
</div> }));
import { TicketList } from './TicketList';
afterEach(cleanup);
it('filters both boards by a standard parent or child, including exclusions and saved aliases', async () => {
  render(<TicketList />);
  await waitFor(() => expect(screen.getByTestId('rows').textContent).toBe('custom,empty,first,second'));
  expect(screen.getByTestId('options').textContent).toBe('h1,s1,old-hardware,old-server,own');
  for (const id of ['h1', 'h2', 's1', 's2', 'old-hardware', 'old-server']) {
    fireEvent.click(screen.getByText(`include ${id}`));
    await waitFor(() => expect(screen.getByTestId('rows').textContent).toBe('first,second'));
    fireEvent.click(screen.getByText(`exclude ${id}`));
    await waitFor(() => expect(screen.getByTestId('rows').textContent).toBe('custom,empty'));
  }
  for (const [selection, expected] of [['include own', 'custom'], ['include no-category', 'empty'], ['include mixed', 'empty,first,second'], ['exclude mixed', 'custom']]) {
    fireEvent.click(screen.getByText(selection));
    await waitFor(() => expect(screen.getByTestId('rows').textContent).toBe(expected));
  }
});

it('finds a ticket by its public source number even when the title and Alga number differ', async () => {
  render(<TicketList />);
  await waitFor(() => expect(screen.getByTestId('rows').textContent).toContain('first'));
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'old-10421' } });
  await waitFor(() => expect(screen.getByTestId('rows').textContent).toBe('first'));
});
