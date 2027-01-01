// @vitest-environment node

import { describe, expect, it } from 'vitest';
import { createTicketColumns } from './ticket-columns';
import { TICKET_COLUMNS } from './ticketColumnCatalog';

/**
 * Column ordering had no authoring surface anywhere before board-level view
 * configuration: on-screen order was the catalog's declaration order, full stop.
 * These cases pin the contract: a stored order moves every column on screen, the
 * title too, and an order that does not name the title leaves it first.
 */

const baseOptions = {
  categories: [],
  boards: [],
  onTicketClick: () => {},
  t: (_key: string, fallback: string) => fallback,
};

const keysOf = (columns: ReturnType<typeof createTicketColumns>) =>
  columns.map((column) => String(column.dataIndex));

describe('createTicketColumns column ordering', () => {
  it('falls back to catalog declaration order when no order is stored', () => {
    const withoutOrder = keysOf(createTicketColumns({ ...baseOptions }));
    const withEmptyOrder = keysOf(createTicketColumns({ ...baseOptions, columnOrder: [] }));
    expect(withEmptyOrder).toEqual(withoutOrder);
  });

  it('reorders the optional columns to match the stored order', () => {
    const columns = keysOf(createTicketColumns({
      ...baseOptions,
      columnOrder: ['client', 'assigned_to', 'status', 'priority', 'board', 'due_date'],
    }));

    // client_name is `client`, assigned_to_name is `assigned_to`, etc.
    expect(columns.indexOf('client_name')).toBeLessThan(columns.indexOf('assigned_to_name'));
    expect(columns.indexOf('assigned_to_name')).toBeLessThan(columns.indexOf('status_name'));
    expect(columns.indexOf('status_name')).toBeLessThan(columns.indexOf('priority_name'));
  });

  it('puts the title where the stored order has it', () => {
    const columns = keysOf(createTicketColumns({
      ...baseOptions,
      columnOrder: ['client', 'status', 'title'],
    }));

    expect(columns.slice(0, 3)).toEqual(['client_name', 'status_name', 'title']);
  });

  it('keeps the title first when the stored order does not name it', () => {
    const columns = keysOf(createTicketColumns({
      ...baseOptions,
      columnOrder: ['due_date', 'client', 'status'],
    }));

    expect(columns.slice(0, 4)).toEqual(['title', 'due_date', 'client_name', 'status_name']);
  });

  it('never shows a folded column or the tags as a column of their own', () => {
    const columns = keysOf(createTicketColumns({ ...baseOptions, columnOrder: TICKET_COLUMNS.map((c) => c.id) }));
    for (const { kind, dataIndex } of TICKET_COLUMNS) {
      if (kind === 'folded' || kind === 'tags') expect(columns).not.toContain(dataIndex);
    }
  });

  it('ignores stored keys the catalog no longer knows', () => {
    const columns = keysOf(createTicketColumns({
      ...baseOptions,
      columnOrder: ['a_deleted_column', 'client', 'status'],
    }));

    expect(columns.indexOf('client_name')).toBeLessThan(columns.indexOf('status_name'));
    expect(columns).not.toContain('a_deleted_column');
  });

  it('still renders a column that was added to the catalog after the order was saved', () => {
    const columns = keysOf(createTicketColumns({
      ...baseOptions,
      // An order saved before `created`, `created_by` and `contact` existed.
      columnOrder: ['status', 'priority'],
      displaySettings: { list: { columnVisibility: { created: true, created_by: true, contact: true } } },
    }));

    expect(columns).toContain('entered_at');
    expect(columns).toContain('entered_by_name');
    expect(columns).toContain('contact_name');
  });
});
