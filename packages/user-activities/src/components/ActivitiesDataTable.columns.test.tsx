/* @vitest-environment jsdom */
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/react';
import { normalizeListColumns } from '@alga-psa/list-views';
import { ActivityType, type Activity } from '@alga-psa/types';

const t = (_key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? '';
const formatDate = (date: string) => `on ${date.slice(0, 10)}`;
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t }),
  useFormatters: () => ({ formatDate }),
  useOptionalI18n: () => null,
}));
vi.mock('./ActivityDrawerProvider', () => ({ useActivityDrawer: () => ({ openActivityDrawer: vi.fn() }) }));
vi.mock('./ActivityActionMenu', () => ({ ActivityActionMenu: () => null }));
vi.mock('./InlinePriorityPicker', () => ({ InlinePriorityPicker: () => null }));
vi.mock('./InlineStatusPicker', () => ({ InlineStatusPicker: () => null }));

import { ACTIVITY_LIST_COLUMNS } from '../lib/activityListColumns';
import { ActivitiesDataTable } from './ActivitiesDataTable';

afterEach(cleanup);

const activities = [
  { id: 't1', type: ActivityType.TICKET, title: 'Printer', clientName: 'Acme', assignedToNames: ['Dorothy Gale'], boardName: 'Service desk', createdAt: '2026-12-01T00:00:00Z' },
  { id: 'p1', type: ActivityType.PROJECT_TASK, title: 'Rack', projectName: 'Office move', assignedToNames: [], createdAt: '2026-12-02T00:00:00Z' },
  { id: 's1', type: ActivityType.SCHEDULE, title: 'Lunch', createdAt: '2026-12-03T00:00:00Z' },
] as unknown as Activity[];

const texts = (container: HTMLElement, selector: string) => [...container.querySelectorAll(selector)].map((cell) => cell.textContent?.trim());
const headers = (container: HTMLElement) => texts(container, 'thead th');

describe('columns of the activities table', () => {
  it('shows the six columns it always had until more are chosen', () => {
    const { container } = render(<ActivitiesDataTable activities={activities} onViewDetails={vi.fn()} />);
    expect(headers(container)).toEqual(['Type', 'Title', 'Status', 'Priority', 'Due date', 'Actions']);
  });

  it('shows the chosen columns in their order, and follows a change of the choice alone', () => {
    const chosen = (columnVisibility: Record<string, boolean>, columnOrder: string[]) =>
      normalizeListColumns(ACTIVITY_LIST_COLUMNS.columns, { columnVisibility, columnOrder });
    const others = { type: false, status: false, priority: false, dueDate: false };
    const { container, rerender } = render(
      <ActivitiesDataTable activities={activities} onViewDetails={vi.fn()}
        columnState={chosen({ ...others, clientName: true, assignedToNames: true, boardOrProject: true, createdAt: true },
          ['createdAt', 'title', 'clientName', 'assignedToNames', 'boardOrProject'])} />
    );
    expect(headers(container)).toEqual(['Created', 'Title', 'Client', 'Assignee', 'Board / project', 'Actions']);
    expect([...container.querySelectorAll('tbody tr')].map((row) => texts(row as HTMLElement, 'td').slice(0, 5))).toEqual([
      ['on 2026-12-01', 'Printer', 'Acme', 'Dorothy Gale', 'Service desk'],
      ['on 2026-12-02', 'Rack', '—', '—', 'Office move'],
      ['on 2026-12-03', 'Lunch', '—', '—', '—'],
    ]);

    rerender(<ActivitiesDataTable activities={activities} onViewDetails={vi.fn()} columnState={chosen({ ...others, clientName: true }, ['clientName', 'title'])} />);
    expect(headers(container)).toEqual(['Client', 'Title', 'Actions']);
  });

  it('shows no sort once the page is back in its own order', () => {
    const onSortChange = vi.fn();
    const table = (sort: { sortBy?: string; sortDirection?: 'asc' | 'desc' }) =>
      <ActivitiesDataTable activities={activities} onViewDetails={vi.fn()} onSortChange={onSortChange} {...sort} />;
    const { container, rerender } = render(table({ sortBy: 'title', sortDirection: 'asc' }));
    expect(headers(container)[1]).toBe('Title↑');
    rerender(table({ sortDirection: 'asc' }));
    expect(headers(container)[1]).toBe('Title');
    fireEvent.click([...container.querySelectorAll('thead th')][1]);
    expect(onSortChange).toHaveBeenCalledWith('title', 'asc');
  });
});
