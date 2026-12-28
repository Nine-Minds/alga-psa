/* @vitest-environment jsdom */
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const state = vi.hoisted(() => ({
  inGroup: true,
  translation: { t: (key: string, options?: any) => (options?.group ? `${key}:${options.group}` : key) },
  tickets: [
    { ticket_id: 'mine', contact_group_name: null, shared_with_my_groups: false },
    { ticket_id: 'shared', contact_group_name: 'Finance', shared_with_my_groups: true },
    { ticket_id: 'other-group', contact_group_name: 'Board room', shared_with_my_groups: false },
  ].map((row) => ({ ...row, title: row.ticket_id, entered_at: '2026-01-01', status_id: 'open' })),
}));
vi.mock('next/navigation', () => ({ useSearchParams: () => null, useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({ useTranslation: () => state.translation }));
vi.mock('@alga-psa/client-portal/actions', () => ({
  getClientTickets: async () => state.tickets, isInClientContactGroup: async () => state.inGroup,
  updateTicketStatus: vi.fn(), getClientPortalTicketStatuses: async () => [],
}));
vi.mock('@alga-psa/reference-data/actions', () => ({ getTicketStatuses: async () => [], getAllPriorities: async () => [] }));
vi.mock('@alga-psa/tickets/actions/ticketCategoryActions', () => ({ getTicketCategories: async () => [] }));
vi.mock('@alga-psa/tickets/actions/ticketDisplaySettings', () => ({ getTicketingDisplaySettings: async () => ({ responseStateTrackingEnabled: false }) }));
vi.mock('@alga-psa/teams/actions', () => ({ getTeamAvatarUrlsBatchAction: async () => ({}) }));
vi.mock('@alga-psa/ui/components', () => ({ ResponseStateBadge: () => null }));
vi.mock('./ClientAddTicket', () => ({ ClientAddTicket: () => null }));
vi.mock('@alga-psa/ui/components/ConfirmationDialog', () => ({ ConfirmationDialog: () => null }));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ id, options, value, onValueChange }: any) => id
    ? <select data-testid={id} value={value} onChange={(event) => onValueChange(event.target.value)}>
        {options.map((option: any) => <option key={option.value} value={option.value}>{option.label}</option>)}
      </select>
    : null,
}));
vi.mock('@alga-psa/ui/components/Spinner', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/Button', () => ({ Button: ({ children, onClick }: any) => <button onClick={onClick}>{children}</button> }));
vi.mock('@alga-psa/ui/components/Input', () => ({ Input: (props: any) => <input {...props} /> }));
vi.mock('@alga-psa/ui/components/DataTable', () => ({
  DataTable: ({ data, columns }: any) => <div data-testid="rows">
    {data.map((row: any) => <div key={row.ticket_id} data-testid="row">{columns[0].render(row.title, row)}</div>)}
  </div>,
}));
vi.mock('@alga-psa/tickets/lib', async () => ({
  ...await import('@alga-psa/tickets/lib/ticketStatusFilter'),
  ...await import('@alga-psa/tickets/lib/ticketListPresentation'),
}));
vi.mock('@alga-psa/tickets/components', () => ({ CategoryPicker: () => null }));

import { TicketList } from './TicketList';

afterEach(cleanup);
const FILTER = 'client-portal-ticket-group-filter';

it('names the group on a shared ticket and filters to the tickets shared with my groups', async () => {
  state.inGroup = true;
  render(<TicketList />);
  await waitFor(() => expect(screen.getAllByTestId('row')).toHaveLength(3));
  expect(screen.getByText('contactGroup.sharedWithGroup:Finance')).toBeTruthy();
  expect(screen.getByText('contactGroup.sharedWithGroup:Board room')).toBeTruthy();

  fireEvent.change(await screen.findByTestId(FILTER), { target: { value: 'my-groups' } });
  await waitFor(() => expect(screen.getAllByTestId('row')).toHaveLength(1));
  expect(screen.getByText('shared')).toBeTruthy();

  fireEvent.click(screen.getByText('actions.reset'));
  await waitFor(() => expect(screen.getAllByTestId('row')).toHaveLength(3));
});

it('offers no group filter to someone who is in no group', async () => {
  state.inGroup = false;
  render(<TicketList />);
  await waitFor(() => expect(screen.getAllByTestId('row')).toHaveLength(3));
  expect(screen.queryByTestId(FILTER)).toBeNull();
});
