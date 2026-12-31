// @vitest-environment node

import { describe, expect, it } from 'vitest';
import type { ColumnDefinition, ITicketListItem } from '@alga-psa/types';
import { computeColumnFit, getColumnLayout } from '@alga-psa/ui/components/dataTableColumnFit';
import { createTicketColumns } from '../lib/ticket-columns';
import { resolveTicketColumnOrder, TICKET_COLUMNS } from '../lib/ticketColumnCatalog';
import { createTicketActionsColumn } from './ticketActionsColumn';

/**
 * Which columns of the ticket list stay when the window is narrow.
 *
 * The column set is built the way TicketingDashboard builds it: the real
 * createTicketColumns (dashboard options) plus the real createTicketActionsColumn.
 * Only the selection column is stubbed (it is component-bound); it carries the
 * same dataIndex and kind as the dashboard's.
 */
const selectionColumn: ColumnDefinition<ITicketListItem> = {
  title: '',
  dataIndex: 'selection',
  kind: 'selection',
};

const buildDashboardColumns = (columnOrder?: string[]) => [
  selectionColumn,
  ...createTicketColumns({
    categories: [],
    boards: [],
    onTicketClick: () => {},
    showClient: true,
    t: (_key, fallback) => fallback,
    columnOrder,
  }),
  createTicketActionsColumn({ t: (_key, fallback) => fallback, onDuplicate: () => {} }),
];

describe('ticket list actions column fit', () => {
  const visible = (width: number, columnOrder?: string[]) => {
    const columns = buildDashboardColumns(columnOrder);
    return computeColumnFit(columns, width, getColumnLayout(columns, width)).visibleColumnIds;
  };

  it.each([1920, 1280, 966, 786, 278])('keeps selection, title and actions visible at %ipx', (width) => {
    expect(visible(width)).toEqual(expect.arrayContaining(['selection', 'title', 'actions']));
  });

  it('lets Board leave first and Status last', () => {
    // The narrowest width at which each column is still shown.
    const narrowest = new Map<string, number>();
    for (let width = 2400; width >= 278; width -= 2) {
      visible(width).forEach((id) => narrowest.set(id, width));
    }
    const leaveOrder = [...narrowest]
      .filter(([, width]) => width > 278)
      .sort((a, b) => b[1] - a[1])
      .map(([id]) => id);
    expect(leaveOrder).toEqual([
      'board_name', 'contact_name', 'priority_name', 'due_date', 'assigned_to_name', 'client_name', 'status_name',
    ]);
  });

  it('follows the order a person arranged', () => {
    const arranged = ['board', 'priority', 'status', 'client'];
    expect(visible(620, arranged)).toEqual(['selection', 'title', 'board_name', 'priority_name', 'actions']);
  });

  it('follows the person who moved only the title, and still never hides it', () => {
    const order = TICKET_COLUMNS.map((c): string => c.id).filter((key) => key !== 'title');
    order.splice(order.indexOf('priority'), 0, 'title');
    expect(visible(620, order)).toEqual(['selection', 'status_name', 'title', 'priority_name', 'actions']);
    expect(visible(278, order)).toEqual(expect.arrayContaining(['selection', 'title', 'actions']));
  });

  it('treats a stored order equal to the default as the default', () => {
    expect(visible(786, TICKET_COLUMNS.map((c) => c.id))).toEqual(visible(786));
  });

  describe('a view saved before the catalog gained a column', () => {
    const without = (...later: string[]) => TICKET_COLUMNS.map((c): string => c.id).filter((key) => !later.includes(key));
    // Loading a view completes its order, and saving it again stores the completed one.
    const saved = {
      'before contact group': resolveTicketColumnOrder(without('contact_group')),
      'before location and contact group': resolveTicketColumnOrder(without('location', 'contact_group')),
      'before contact, and again before location': resolveTicketColumnOrder(
        resolveTicketColumnOrder(without('contact', 'location', 'contact_group')).filter(
          (key) => key !== 'location' && key !== 'contact_group',
        ),
      ),
    };

    it.each(Object.entries(saved))('hides like the default when nobody moved a column: %s', (_when, order) => {
      for (const width of [1134, 966, 786]) {
        expect(visible(width, order)).toEqual(visible(width));
      }
    });

    it.each(Object.entries(saved))('follows the person who moved a column: %s', (_when, order) => {
      const boardFirst = ['board', ...order.filter((key) => key !== 'board')];
      const statusLast = [...order.filter((key) => key !== 'status'), 'status'];
      expect(visible(786, boardFirst)).toContain('board_name');
      expect(visible(786, statusLast)).not.toContain('status_name');
    });
  });

  it('is the last column and its id is not a catalog column', () => {
    const columns = buildDashboardColumns();
    expect(String(columns[columns.length - 1].dataIndex)).toBe('actions');
    expect(TICKET_COLUMNS.map((c) => c.id)).not.toContain('actions');
    expect(columns.filter((c) => c.dataIndex === 'actions')).toHaveLength(1);
  });
});
