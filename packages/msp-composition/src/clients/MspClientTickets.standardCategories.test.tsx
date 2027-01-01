/* @vitest-environment jsdom */

/**
 * T109 (behaviour) — F057 of `ee/plans/2026-11-21-itil-remediation` (`category-filters`).
 *
 * The client profile's ticket tab, rendered: its category filter offers a standard category once
 * across ITIL boards (R9), and a ticket holding another ITIL board's copy of that standard
 * category still shows its name — the alias map the tab is handed resolves it, rather than the row
 * reading "Unknown Category".
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import type { ITicketCategory } from '@alga-psa/types';

const LISTED_HARDWARE = 'category-hardware-board-one';
const OTHER_BOARD_HARDWARE = 'category-hardware-board-two';

const tickets = [
  {
    ticket_id: 'ticket-on-board-one',
    ticket_number: '1001',
    title: 'Laptop will not boot',
    category_id: LISTED_HARDWARE,
    subcategory_id: null,
    board_id: 'board-itil-one',
    status_name: 'Open',
    priority_name: 'P3 - Medium',
    entered_at: null,
    updated_at: null,
  },
  {
    ticket_id: 'ticket-on-board-two',
    ticket_number: '1002',
    title: 'Monitor flickers',
    // The second ITIL board's own copy of the same standard category: not in the filter list.
    category_id: OTHER_BOARD_HARDWARE,
    subcategory_id: null,
    board_id: 'board-itil-two',
    status_name: 'Open',
    priority_name: 'P3 - Medium',
    entered_at: null,
    updated_at: null,
  },
];

vi.mock('@alga-psa/tickets/actions/optimizedTicketActions', () => ({
  getTicketsForListWithCursor: vi.fn(async () => ({ tickets, nextCursor: null })),
  getConsolidatedTicketData: vi.fn(),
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

// The tickets lib barrel re-exports server-coupled modules that drag the auth package (and
// next-auth) into a browser test. The tab needs two of its pieces, so load just those two — the
// real `createTicketColumns`, which is what renders the category label.
vi.mock('@alga-psa/tickets/lib', async () => {
  const [columns, statusFilter] = await Promise.all([
    import('@alga-psa/tickets/lib/ticket-columns'),
    import('@alga-psa/tickets/lib/ticketStatusFilter'),
  ]);
  return { ...columns, ...statusFilter };
});
vi.mock('react-hot-toast', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

const stableTranslation = {
  t: (key: string, optionsOrFallback?: unknown) =>
    typeof optionsOrFallback === 'string'
      ? optionsOrFallback
      : String((optionsOrFallback as Record<string, unknown> | undefined)?.defaultValue ?? key),
};
const stableFormatters = { locale: 'en-US', dateFormat: 'MM/dd/yyyy' };
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => stableTranslation,
  useFormatters: () => stableFormatters,
}));

vi.mock('@alga-psa/ui', () => ({
  useDrawer: () => ({ openDrawer: vi.fn(), closeDrawer: vi.fn() }),
}));

vi.mock('@alga-psa/ui/components', () => ({ TagFilter: () => null }));

/** Reports the category options the filter was offered. */
vi.mock('@alga-psa/tickets/components/CategoryPicker', () => ({
  __esModule: true,
  default: ({ categories }: { categories: ITicketCategory[] }) => (
    <ul data-testid="category-filter">
      {categories.map((category) => (
        <li key={category.category_id} data-category-id={category.category_id}>{category.category_name}</li>
      ))}
    </ul>
  ),
}));

/** Renders each row through the column the category label lives in. */
vi.mock('@alga-psa/ui/components/DataTable', () => ({
  DataTable: ({ data, columns }: { data: any[]; columns: any[] }) => {
    const titleColumn = columns.find((column) => column.dataIndex === 'title');
    return (
      <div data-testid="ticket-rows">
        {data.map((record) => (
          <div key={record.ticket_id} data-testid={`row-${record.ticket_id}`}>
            {titleColumn?.render?.(record.title, record)}
          </div>
        ))}
      </div>
    );
  },
}));

vi.mock('@alga-psa/ui/components/settings/general/BoardPicker', () => ({ BoardPicker: () => null }));
vi.mock('@alga-psa/ui/components/MultiUserAndTeamPicker', () => ({ __esModule: true, default: () => null }));
vi.mock('@alga-psa/tickets/components/ticket/TicketDetails', () => ({ __esModule: true, default: () => null }));
vi.mock('../tickets/ticketDetailsInitialProps', () => ({ ticketDetailsInitialProps: () => ({}) }));

import MspClientTickets from './MspClientTickets';

const categories: ITicketCategory[] = [
  {
    category_id: LISTED_HARDWARE,
    category_name: 'Hardware',
    board_id: 'board-itil-one',
    parent_category: null,
    tenant: 'tenant-1',
  } as ITicketCategory,
];

const boards = [
  { board_id: 'board-itil-one', board_name: 'ITIL One', is_inactive: false },
  { board_id: 'board-itil-two', board_name: 'ITIL Two', is_inactive: false },
];

function renderTab(aliases?: Record<string, string>) {
  return render(
    <MspClientTickets
      clientId="client-1"
      clientName="Client"
      initialBoards={boards as never}
      initialCategories={categories}
      initialCategoryAliases={aliases}
      initialStatuses={[]}
      initialPriorities={[]}
      initialUsers={[]}
      initialTags={[]}
    />
  );
}

// A list keeps its filters in the page address, so no test may see those of the one before.
beforeEach(() => window.history.replaceState(null, '', '/'));

describe('client profile ticket tab, standard categories across ITIL boards', () => {
  afterEach(() => cleanup());

  it('T109: the category filter offers the standard category once', async () => {
    renderTab({ [OTHER_BOARD_HARDWARE]: LISTED_HARDWARE });

    const options = await waitFor(() => {
      const list = screen.getByTestId('category-filter');
      if (list.querySelectorAll('li').length === 0) throw new Error('filter not populated');
      return Array.from(list.querySelectorAll('li'));
    });
    expect(options.map((option) => option.textContent)).toEqual(['Hardware']);
    expect(options.map((option) => option.getAttribute('data-category-id'))).toEqual([LISTED_HARDWARE]);
  });

  it("T109: a ticket holding the second ITIL board's copy still shows the category name", async () => {
    renderTab({ [OTHER_BOARD_HARDWARE]: LISTED_HARDWARE });

    const row = await waitFor(() => {
      const found = screen.getByTestId('row-ticket-on-board-two');
      if (!found.textContent?.trim()) throw new Error('row not rendered');
      return found;
    });
    expect(row.textContent).toContain('Hardware');
    expect(row.textContent).not.toContain('Unknown category');

    expect(screen.getByTestId('row-ticket-on-board-one').textContent).toContain('Hardware');
  });

  it('T109: without the alias map the same row cannot resolve its category', async () => {
    renderTab(undefined);

    const row = await waitFor(() => {
      const found = screen.getByTestId('row-ticket-on-board-two');
      if (!found.textContent?.trim()) throw new Error('row not rendered');
      return found;
    });
    expect(row.textContent).toContain('Unknown category');
  });
});
