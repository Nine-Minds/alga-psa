/* @vitest-environment jsdom */

/** Client ticket history opens the ticket drawer with the shared wide drawer width. */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { TICKET_DRAWER_WIDTH } from '@alga-psa/tickets/lib/ticketDrawer';

const openDrawer = vi.fn();

vi.mock('@alga-psa/tickets/actions/optimizedTicketActions', () => ({
  getTicketsForListWithCursor: vi.fn(async () => ({ tickets: [], nextCursor: null })),
  getConsolidatedTicketData: vi.fn(async () => ({
    ticket: { ticket_id: 't1' }, comments: [], board: null, client: null, contacts: [],
    contactInfo: null, displayTags: [], additionalAgents: [], availableAgents: [], userMap: {},
    options: { status: [], agent: [], board: [], priority: [] }, categories: [], locations: [],
  })),
}));
vi.mock('@alga-psa/user-composition/actions/userQueryActions', () => ({
  getCurrentUser: vi.fn(async () => ({ user_id: 'user-1', user_type: 'internal' })),
}));
vi.mock('@alga-psa/tickets/actions/ticketDisplaySettings', () => ({
  getTicketingDisplaySettings: vi.fn(async () => ({})),
}));
vi.mock('@alga-psa/tags/actions/tagActions', () => ({ findTagsByEntityIds: vi.fn(async () => []) }));
vi.mock('@alga-psa/tags/actions/tagActionErrors', () => ({ isTagActionError: () => false }));
vi.mock('@alga-psa/tags/hooks', () => ({ useTagPermissions: () => ({ canAddExisting: false, canCreateNew: false }) }));
vi.mock('@alga-psa/tags/components', () => ({ TagManager: () => null }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}));
vi.mock('@alga-psa/tickets/lib', async () => {
  const [columns, statusFilter] = await Promise.all([
    import('@alga-psa/tickets/lib/ticket-columns'),
    import('@alga-psa/tickets/lib/ticketStatusFilter'),
  ]);
  return { ...columns, ...statusFilter };
});
vi.mock('react-hot-toast', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

const stableTranslation = {
  t: (key: string, o?: unknown) =>
    typeof o === 'string' ? o : String((o as Record<string, unknown> | undefined)?.defaultValue ?? key),
};
const stableFormatters = { locale: 'en-US', dateFormat: 'MM/dd/yyyy' };
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => stableTranslation,
  useFormatters: () => stableFormatters,
}));
vi.mock('@alga-psa/ui', () => ({ useDrawer: () => ({ openDrawer, closeDrawer: vi.fn() }) }));
vi.mock('@alga-psa/ui/components', () => ({ TagFilter: () => null }));
vi.mock('@alga-psa/tickets/components/CategoryPicker', () => ({ __esModule: true, default: () => null }));
vi.mock('@alga-psa/ui/components/DataTable', () => ({ DataTable: () => null }));
vi.mock('@alga-psa/ui/components/settings/general/BoardPicker', () => ({ BoardPicker: () => null }));
vi.mock('@alga-psa/ui/components/MultiUserAndTeamPicker', () => ({ __esModule: true, default: () => null }));
vi.mock('@alga-psa/tickets/components/ticket/TicketDetails', () => ({ __esModule: true, default: () => null }));
vi.mock('../tickets/ticketDetailsInitialProps', () => ({ ticketDetailsInitialProps: () => ({}) }));

// Capture the click handler MspClientTickets hands to the column factory.
let onTicketClick: ((id: string) => Promise<void>) | undefined;
vi.mock('@alga-psa/tickets/lib/ticket-columns', () => ({
  createTicketColumns: (opts: { onTicketClick: (id: string) => Promise<void> }) => {
    onTicketClick = opts.onTicketClick;
    return [];
  },
}));

import MspClientTickets from './MspClientTickets';

// A list keeps its filters in the page address, so no test may see those of the one before.
beforeEach(() => window.history.replaceState(null, '', '/'));

describe('client ticket history drawer width', () => {
  afterEach(() => cleanup());

  it('opens the ticket drawer with TICKET_DRAWER_WIDTH as the width argument', async () => {
    render(
      <MspClientTickets
        clientId="client-1"
        clientName="Client"
        initialBoards={[]}
        initialCategories={[]}
        initialStatuses={[]}
        initialPriorities={[]}
        initialUsers={[]}
        initialTags={[]}
      />
    );
    await waitFor(() => expect(onTicketClick).toBeDefined());
    // current user loads asynchronously; retry until the handler opens the drawer
    await waitFor(async () => {
      await onTicketClick!('t1');
      expect(openDrawer).toHaveBeenCalled();
    });
    const args = openDrawer.mock.calls[0];
    expect(args[1]).toBeUndefined();
    expect(args[2]).toBeUndefined();
    expect(args[3]).toBe(TICKET_DRAWER_WIDTH);
    expect(screen).toBeDefined();
  });
});
