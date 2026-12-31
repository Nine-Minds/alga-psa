/* @vitest-environment jsdom */

import type { IUser } from '@alga-psa/types';
import { ListFilterToolbar } from '@alga-psa/ui/components/ListFilterToolbar';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}));
vi.mock('@alga-psa/tickets/lib', () => import('@alga-psa/tickets/lib/ticketStatusFilter'));
vi.mock('@alga-psa/tickets/components/CategoryPicker', () => ({ __esModule: true, default: () => null }));
const translation = { t: (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key };
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => translation,
  useFormatters: () => ({ formatDate: String }),
}));

import { useTicketTabList } from './useTicketTabList';

const users = [['u1', 'Ada'], ['u2', 'Ben'], ['u3', 'Cleo']].map(([user_id, first_name]) => ({
  user_id, first_name, last_name: 'Stone', user_type: 'internal', is_inactive: false, tenant: 't1',
})) as IUser[];

let filters: ReturnType<typeof useTicketTabList>['ticketFilters'];

function TicketTab() {
  const { list, ticketFilters } = useTicketTabList({
    id: 'tab-tickets', searchPlaceholder: 'Search tickets', boards: [], statuses: [], priorities: [], categories: [], tags: [], users,
  });
  filters = ticketFilters;
  return <ListFilterToolbar controller={list} />;
}

function open(address: string) {
  window.history.replaceState(null, '', address);
  render(<TicketTab />);
  const trigger = document.querySelector('#tab-tickets-filter-assigned-to-ids button, button#tab-tickets-filter-assigned-to-ids');
  fireEvent.click(trigger!);
}

describe('assignee filter of the client and contact ticket tabs', () => {
  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    window.history.replaceState(null, '', '/');
  });

  it('clears users and "Unassigned" together', () => {
    open('/?tickets.assignedToIds=u1&tickets.assignedToIds=u2&tickets.assignedToIds=unassigned');
    expect(filters).toMatchObject({ assignedToIds: ['u1', 'u2'], includeUnassigned: true });
    fireEvent.click(screen.getByText('Clear all'));
    expect(filters).toMatchObject({ assignedToIds: undefined, includeUnassigned: false });
    expect(window.location.search).toBe('');
  });

  it('clears chosen users when "Unassigned" is off', () => {
    open('/?tickets.assignedToIds=u1&tickets.assignedToIds=u2');
    fireEvent.click(screen.getByText('Clear all'));
    expect(filters.assignedToIds).toBeUndefined();
  });

  it('adds and removes one user and keeps the rest', () => {
    open('/?tickets.assignedToIds=u1&tickets.assignedToIds=unassigned');
    fireEvent.click(screen.getByText('Cleo Stone'));
    expect(filters).toMatchObject({ assignedToIds: ['u1', 'u3'], includeUnassigned: true });
    fireEvent.click(screen.getByText('Ada Stone'));
    expect(filters).toMatchObject({ assignedToIds: ['u3'], includeUnassigned: true });
  });
});
