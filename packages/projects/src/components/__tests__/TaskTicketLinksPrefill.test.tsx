/* @vitest-environment jsdom */
/// <reference types="@testing-library/jest-dom/vitest" />

import '@testing-library/jest-dom/vitest';

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import TaskTicketLinks from '../TaskTicketLinks';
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

vi.mock('../TicketSelect', () => ({
  default: ({ options }: any) => <select aria-label="ticket-select">
    {options.map((option: any) => <option key={option.value} value={option.value}>{option.label}</option>)}
  </select>,
}));

vi.mock('@alga-psa/user-composition/actions', () => ({
  getCurrentUser: vi.fn().mockResolvedValue({ user_id: 'user-1' }),
  getUserAvatarUrlsBatchAction: vi.fn().mockResolvedValue([]),
}));
vi.mock('@alga-psa/reference-data/actions', () => ({
  getTicketStatuses: vi.fn().mockResolvedValue([]),
  getAllPriorities: vi.fn().mockResolvedValue([]),
}));

const getProjectMock = vi.fn();

vi.mock('../../actions/projectActions', () => ({
  getProject: (...args: unknown[]) => getProjectMock(...args)
}));

vi.mock('@alga-psa/ui', () => ({
  useDrawer: () => ({ openDrawer: vi.fn() })
}));

afterEach(() => {
  cleanup();
});

describe('TaskTicketLinks prefill', () => {
  let mockCtx: TicketIntegrationContextType;

  beforeEach(() => {
    mockCtx = createMockTicketIntegration();
    getProjectMock.mockResolvedValue({
      client_id: 'client-1',
      client_name: 'Acme'
    });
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
    render(<TicketIntegrationProvider value={mockCtx}><TaskTicketLinks phaseId="phase-1" projectId="project-1" users={[]} /></TicketIntegrationProvider>);
    fireEvent.click(screen.getByRole('button', { name: 'Link Ticket' }));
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
  it('accepts taskData prop without error', () => {
    render(
      <TicketIntegrationProvider value={mockCtx}>
        <TaskTicketLinks
          phaseId="phase-1"
          projectId="project-1"
          users={[]}
          taskData={{
            task_name: 'Task A',
            description: 'Desc',
            assigned_to: 'user-1',
            due_date: new Date('2026-02-05T00:00:00.000Z'),
          }}
        />
      </TicketIntegrationProvider>
    );

    expect(screen.getByRole('button', { name: 'Create Ticket' })).toBeInTheDocument();
  });

  it('fetches project client before opening QuickAddTicket', async () => {
    render(
      <TicketIntegrationProvider value={mockCtx}>
        <TaskTicketLinks
          phaseId="phase-1"
          projectId="project-1"
          users={[]}
          taskData={{
            task_name: 'Task A',
            description: 'Desc',
            assigned_to: 'user-1',
            due_date: new Date('2026-02-05T00:00:00.000Z'),
          }}
        />
      </TicketIntegrationProvider>
    );

    fireEvent.click(screen.getByRole('button', { name: 'Create Ticket' }));
    expect(getProjectMock).toHaveBeenCalledWith('project-1');
  });

  it('passes task prefill data to renderQuickAddTicket', async () => {
    render(
      <TicketIntegrationProvider value={mockCtx}>
        <TaskTicketLinks
          phaseId="phase-1"
          projectId="project-1"
          users={[]}
          taskData={{
            task_name: 'Task A',
            description: 'Desc',
            assigned_to: 'user-1',
            due_date: new Date('2026-02-05T00:00:00.000Z'),
          }}
        />
      </TicketIntegrationProvider>
    );

    fireEvent.click(screen.getByRole('button', { name: 'Create Ticket' }));

    await waitFor(() => expect(mockCtx.renderQuickAddTicket).toHaveBeenCalled());
    const renderProps = (mockCtx.renderQuickAddTicket as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(renderProps.prefilledTitle).toBe('Task A');
    expect(renderProps.prefilledDescription).toBe('Desc');
    expect(renderProps.prefilledAssignedTo).toBe('user-1');
    expect(renderProps.prefilledDueDate).toEqual(new Date('2026-02-05T00:00:00.000Z'));
  });

  it('passes project client as prefilledClient', async () => {
    render(
      <TicketIntegrationProvider value={mockCtx}>
        <TaskTicketLinks
          phaseId="phase-1"
          projectId="project-1"
          users={[]}
          taskData={{
            task_name: 'Task A',
            description: 'Desc',
            assigned_to: 'user-1',
            due_date: new Date('2026-02-05T00:00:00.000Z'),
          }}
        />
      </TicketIntegrationProvider>
    );

    fireEvent.click(screen.getByRole('button', { name: 'Create Ticket' }));

    await waitFor(() => expect(mockCtx.renderQuickAddTicket).toHaveBeenCalled());
    const renderProps = (mockCtx.renderQuickAddTicket as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(renderProps.prefilledClient).toEqual({ id: 'client-1', name: 'Acme' });
  });

  it('E2E: create ticket from task prefills key fields', async () => {
    render(
      <TicketIntegrationProvider value={mockCtx}>
        <TaskTicketLinks
          phaseId="phase-1"
          projectId="project-1"
          users={[]}
          taskData={{
            task_name: 'Task A',
            description: 'Desc',
            assigned_to: 'user-1',
            due_date: new Date('2026-02-05T00:00:00.000Z'),
          }}
        />
      </TicketIntegrationProvider>
    );

    fireEvent.click(screen.getByRole('button', { name: 'Create Ticket' }));

    await waitFor(() => expect(mockCtx.renderQuickAddTicket).toHaveBeenCalled());
    const renderProps = (mockCtx.renderQuickAddTicket as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(renderProps.prefilledTitle).toBe('Task A');
    expect(renderProps.prefilledDescription).toBe('Desc');
    expect(renderProps.prefilledClient).toEqual({ id: 'client-1', name: 'Acme' });
  });

  it('does not prefill priority in renderQuickAddTicket props', async () => {
    render(
      <TicketIntegrationProvider value={mockCtx}>
        <TaskTicketLinks
          phaseId="phase-1"
          projectId="project-1"
          users={[]}
          taskData={{
            task_name: 'Task A',
            description: 'Desc',
            assigned_to: 'user-1',
            due_date: new Date('2026-02-05T00:00:00.000Z'),
          }}
        />
      </TicketIntegrationProvider>
    );

    fireEvent.click(screen.getByRole('button', { name: 'Create Ticket' }));

    await waitFor(() => expect(mockCtx.renderQuickAddTicket).toHaveBeenCalled());
    const renderProps = (mockCtx.renderQuickAddTicket as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(renderProps.prefilledPriority).toBeUndefined();
  });
});
