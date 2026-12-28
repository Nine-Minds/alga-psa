// @vitest-environment node

import { describe, expect, it } from 'vitest';
import type { ColumnDefinition, ITicketListItem } from '@alga-psa/types';
import { computeColumnFit, getColumnLayout } from '@alga-psa/ui/components/dataTableColumnFit';
import { createTicketColumns } from '../lib/ticket-columns';
import { TICKET_COLUMNS } from '../lib/ticketColumnCatalog';
import { createTicketActionsColumn } from './ticketActionsColumn';

/**
 * Which columns of the ticket list stay when the window is narrow.
 *
 * The column set is built the way TicketingDashboard builds it: the real
 * createTicketColumns (dashboard options) plus the real createTicketActionsColumn.
 * Only the selection column is stubbed (it is component-bound); it carries the
 * same dataIndex and width as the dashboard's.
 */
const selectionColumn: ColumnDefinition<ITicketListItem> = {
  title: '',
  dataIndex: 'selection',
  width: '4%',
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
    expect(visible(786, arranged)).toEqual(['selection', 'title', 'board_name', 'priority_name', 'actions']);
  });

  it('treats a stored order equal to the default as the default', () => {
    expect(visible(786, TICKET_COLUMNS.map((c) => c.key))).toEqual(visible(786));
  });

  it('is the last column and its id is not a catalog column', () => {
    const columns = buildDashboardColumns();
    expect(String(columns[columns.length - 1].dataIndex)).toBe('actions');
    expect(TICKET_COLUMNS.map((c) => c.key)).not.toContain('actions');
    expect(columns.filter((c) => c.dataIndex === 'actions')).toHaveLength(1);
  });
});
