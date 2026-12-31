/* @vitest-environment jsdom */
/// <reference types="@testing-library/jest-dom/vitest" />

import '@testing-library/jest-dom/vitest';

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import PrefillFromTicketDialog from '../PrefillFromTicketDialog';
import { TicketIntegrationProvider, type TicketIntegrationContextType } from '../../context/TicketIntegrationContext';

function createMockTicketIntegration(
  overrides: Partial<TicketIntegrationContextType> = {}
): TicketIntegrationContextType {
  return {
    getTicketsForList: vi.fn().mockResolvedValue([]),
    getConsolidatedTicketData: vi.fn().mockResolvedValue({}),
    getTicketCategories: vi.fn().mockResolvedValue([]),
    getAllBoards: vi.fn().mockResolvedValue([]),
    openTicketInDrawer: vi.fn().mockResolvedValue(undefined),
    renderQuickAddTicket: vi.fn().mockReturnValue(null),
    renderCategoryPicker: vi.fn().mockReturnValue(null),
    renderPrioritySelect: vi.fn().mockReturnValue(null),
    deleteTicket: vi.fn(),
    ...overrides,
  };
}

vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ isOpen, children, footer }: any) => (isOpen ? <div>{children}{footer}</div> : null),
  DialogContent: ({ children }: any) => <div>{children}</div>,
  DialogHeader: ({ children }: any) => <div>{children}</div>,
  DialogTitle: ({ children }: any) => <div>{children}</div>,
  DialogFooter: ({ children }: any) => <div>{children}</div>,
}));

vi.mock('@alga-psa/reference-data/actions', () => ({
  getTicketStatuses: vi.fn().mockResolvedValue([]),
  getAllPriorities: vi.fn().mockResolvedValue([])
}));

vi.mock('@alga-psa/user-composition/actions', () => ({
  getUserAvatarUrlsBatchAction: vi.fn().mockResolvedValue([]),
  getCurrentUserAvatarUrl: vi.fn().mockResolvedValue(null)
}));

vi.mock('../TicketSelect', () => ({
  __esModule: true,
  default: ({ options, value, onValueChange, searchValue, onSearchChange }: any) => (
    <div>
      <input
        aria-label="ticket-search"
        value={searchValue}
        onChange={(event) => onSearchChange?.(event.target.value)}
      />
      <select
        aria-label="ticket-select"
        value={value}
        onChange={(event) => onValueChange(event.target.value)}
      >
        <option value="" />
        {options.map((option: any) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </div>
  )
}));

afterEach(() => {
  cleanup();
});

describe('PrefillFromTicketDialog', () => {
  let mockCtx: TicketIntegrationContextType;

  beforeEach(() => {
    mockCtx = createMockTicketIntegration();
  });


  it('offers one standard category and matches tickets from both ITIL boards', async () => {
    mockCtx = createMockTicketIntegration({
      getTicketCategories: vi.fn().mockResolvedValue([
        { category_id: 'hardware-a', category_name: 'Hardware', board_id: 'a', standard_category_id: 'standard-hardware', retained_filter_ids: ['old-hardware'] },
        { category_id: 'hardware-b', category_name: 'Hardware', board_id: 'b', standard_category_id: 'standard-hardware', retained_filter_ids: ['old-hardware'] },
        { category_id: 'printer-a', category_name: 'Printer', board_id: 'a', parent_category: 'hardware-a', standard_category_id: 'standard-printer', retained_filter_ids: ['old-printer'] },
        { category_id: 'printer-b', category_name: 'Printer', board_id: 'b', parent_category: 'hardware-b', standard_category_id: 'standard-printer', retained_filter_ids: ['old-printer'] },
        { category_id: 'own', category_name: 'Custom', board_id: 'c' },
        { category_id: 'old-hardware', category_name: 'Original Hardware', board_id: 'c', standard_category_id: null },
        { category_id: 'old-printer', category_name: 'Original Printer', board_id: null, standard_category_id: null },
      ]),
      getTicketsForList: vi.fn().mockResolvedValue([
        { ticket_id: 'a', title: 'First board ticket', ticket_number: '1', category_id: 'hardware-a', subcategory_id: 'printer-a', status_name: 'New' },
        { ticket_id: 'b', title: 'Second board ticket', ticket_number: '2', category_id: 'hardware-b', subcategory_id: 'printer-b', status_name: 'New' },
        { ticket_id: 'c', title: 'Custom ticket', ticket_number: '3', category_id: 'own', status_name: 'New' },
      ]),
      renderCategoryPicker: ({ categories, onSelect }: any) => <select aria-label="category-filter"
        onChange={event => onSelect([event.target.value])}>
        <option value="">All</option>
        {categories.map((category: any) => <option key={category.category_id} value={category.category_id}>
          {category.category_name}
        </option>)}
      </select>,
    });
    render(<TicketIntegrationProvider value={mockCtx}><PrefillFromTicketDialog open onOpenChange={() => undefined} onPrefill={() => undefined} users={[]} /></TicketIntegrationProvider>);

    await waitFor(() => expect(screen.getAllByRole('option', { name: 'Hardware' })).toHaveLength(1));
    fireEvent.change(screen.getByLabelText('category-filter'), { target: { value: 'hardware-a' } });
    await waitFor(() => {
      const select = screen.getByLabelText('ticket-select');
      expect(select.textContent).toContain('First board ticket');
      expect(select.textContent).toContain('Second board ticket');
      expect(select.textContent).not.toContain('Custom ticket');
    });
    expect(screen.getAllByRole('option', { name: 'Printer' })).toHaveLength(1);
    fireEvent.change(screen.getByLabelText('category-filter'), { target: { value: 'printer-a' } });
    expect(screen.getByLabelText('ticket-select').textContent).toContain('First board ticket');
    expect(screen.getByLabelText('ticket-select').textContent).toContain('Second board ticket');
    expect(screen.getByLabelText('ticket-select').textContent).not.toContain('Custom ticket');
    for (const id of ['old-hardware', 'old-printer']) {
      fireEvent.change(screen.getByLabelText('category-filter'), { target: { value: id } });
      expect(screen.getByLabelText('ticket-select').textContent).toContain('First board ticket');
      expect(screen.getByLabelText('ticket-select').textContent).toContain('Second board ticket');
      expect(screen.getByLabelText('ticket-select').textContent).not.toContain('Custom ticket');
    }
  });
  it('renders ticket search input and TicketSelect dropdown', () => {
    render(
      <TicketIntegrationProvider value={mockCtx}>
        <PrefillFromTicketDialog
          open={true}
          onOpenChange={() => undefined}
          onPrefill={() => undefined}
          users={[]}
        />
      </TicketIntegrationProvider>
    );

    expect(screen.getByLabelText('ticket-search')).toBeInTheDocument();
    expect(screen.getByLabelText('ticket-select')).toBeInTheDocument();
  });

  it('fetches tickets lazily when dialog opens', () => {
    const { rerender } = render(
      <TicketIntegrationProvider value={mockCtx}>
        <PrefillFromTicketDialog
          open={false}
          onOpenChange={() => undefined}
          onPrefill={() => undefined}
          users={[]}
        />
      </TicketIntegrationProvider>
    );

    expect(mockCtx.getTicketsForList).not.toHaveBeenCalled();

    rerender(
      <TicketIntegrationProvider value={mockCtx}>
        <PrefillFromTicketDialog
          open={true}
          onOpenChange={() => undefined}
          onPrefill={() => undefined}
          users={[]}
        />
      </TicketIntegrationProvider>
    );

    expect(mockCtx.getTicketsForList).toHaveBeenCalledTimes(1);
  });

  it('renders auto-link checkbox checked by default', () => {
    render(
      <TicketIntegrationProvider value={mockCtx}>
        <PrefillFromTicketDialog
          open={true}
          onOpenChange={() => undefined}
          onPrefill={() => undefined}
          users={[]}
        />
      </TicketIntegrationProvider>
    );

    const checkbox = screen.getByLabelText('Link this ticket to the task') as HTMLInputElement;
    expect(checkbox.checked).toBe(true);
  });

  it('excludes ticket link when auto-link is unchecked', async () => {
    mockCtx = createMockTicketIntegration({
      getTicketsForList: vi.fn().mockResolvedValue([
        { ticket_id: 'ticket-1', ticket_number: 'T-001', title: 'Printer issue', status_name: 'New' }
      ]),
      getConsolidatedTicketData: vi.fn().mockResolvedValue({
        ticket: {
          ticket_id: 'ticket-1',
          ticket_number: 'T-001',
          title: 'Printer issue',
          status_name: 'New',
          is_closed: false
        },
        additionalAgents: [],
        availableAgents: []
      }),
    });

    const onPrefill = vi.fn();

    render(
      <TicketIntegrationProvider value={mockCtx}>
        <PrefillFromTicketDialog
          open={true}
          onOpenChange={() => undefined}
          onPrefill={onPrefill}
          users={[]}
        />
      </TicketIntegrationProvider>
    );

    const ticketSelect = screen.getByLabelText('ticket-select');
    // The list call resolving is not the render: the option must exist
    // before the change event can select it.
    await waitFor(() => {
      expect(ticketSelect.querySelector('option[value="ticket-1"]')).not.toBeNull();
    });

    fireEvent.change(ticketSelect, {
      target: { value: 'ticket-1' }
    });

    const checkbox = screen.getByLabelText('Link this ticket to the task');
    fireEvent.click(checkbox);

    fireEvent.click(screen.getByRole('button', { name: 'Prefill' }));

    await waitFor(() =>
      expect(onPrefill).toHaveBeenCalledWith(
        expect.objectContaining({ shouldLink: false })
      )
    );
  });

  it('calls getConsolidatedTicketData for the selected ticket on confirm', async () => {
    mockCtx = createMockTicketIntegration({
      getTicketsForList: vi.fn().mockResolvedValue([
        { ticket_id: 'ticket-2', ticket_number: 'T-002', title: 'VPN issue', status_name: 'New' }
      ]),
      getConsolidatedTicketData: vi.fn().mockResolvedValue({
        ticket: {
          ticket_id: 'ticket-2',
          ticket_number: 'T-002',
          title: 'VPN issue'
        },
        additionalAgents: [],
        availableAgents: []
      }),
    });

    render(
      <TicketIntegrationProvider value={mockCtx}>
        <PrefillFromTicketDialog
          open={true}
          onOpenChange={() => undefined}
          onPrefill={() => undefined}
          users={[]}
        />
      </TicketIntegrationProvider>
    );

    const ticketSelect = screen.getByLabelText('ticket-select');
    // The list call resolving is not the render: the option must exist
    // before the change event can select it.
    await waitFor(() => {
      expect(ticketSelect.querySelector('option[value="ticket-2"]')).not.toBeNull();
    });

    fireEvent.change(ticketSelect, {
      target: { value: 'ticket-2' }
    });

    fireEvent.click(screen.getByRole('button', { name: 'Prefill' }));

    await waitFor(() => expect(mockCtx.getConsolidatedTicketData).toHaveBeenCalledWith('ticket-2'));
  });

  it('returns mapped fields via onPrefill', async () => {
    mockCtx = createMockTicketIntegration({
      getTicketsForList: vi.fn().mockResolvedValue([
        { ticket_id: 'ticket-3', ticket_number: 'T-003', title: 'WiFi outage', status_name: 'Open' }
      ]),
      getConsolidatedTicketData: vi.fn().mockResolvedValue({
        ticket: {
          ticket_id: 'ticket-3',
          ticket_number: 'T-003',
          title: 'WiFi outage',
          description: 'AP reboot required',
          assigned_to: 'user-9',
          due_date: '2026-02-05T08:00:00.000Z'
        },
        additionalAgents: [],
        availableAgents: []
      }),
    });

    const onPrefill = vi.fn();

    render(
      <TicketIntegrationProvider value={mockCtx}>
        <PrefillFromTicketDialog
          open={true}
          onOpenChange={() => undefined}
          onPrefill={onPrefill}
          users={[]}
        />
      </TicketIntegrationProvider>
    );

    const ticketSelect = screen.getByLabelText('ticket-select');
    await waitFor(() => {
      expect(ticketSelect.querySelector('option[value="ticket-3"]')).not.toBeNull();
    });

    fireEvent.change(ticketSelect, {
      target: { value: 'ticket-3' }
    });

    fireEvent.click(screen.getByRole('button', { name: 'Prefill' }));

    await waitFor(() => expect(onPrefill).toHaveBeenCalled());
    const payload = onPrefill.mock.calls[0][0];
    expect(payload.prefillData.task_name).toBe('WiFi outage');
    expect(payload.prefillData.description).toBe('AP reboot required');
    expect(payload.prefillData.assigned_to).toBe('user-9');
    expect(payload.prefillData.estimated_hours).toBe(0);
    expect(payload.prefillData.due_date).toBeInstanceOf(Date);
  });
});
